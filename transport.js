import {deltaCodec,reconstruct} from "./state-sync.js";
import {newRoom, publicState, simulate, update} from "./game.js";

const movementVectors={up:[0,-1],down:[0,1],left:[-1,0],right:[1,0]};

// Filter local intentions only. The authoritative transport still processes
// every allocated command, including no-ops and rejections.
export function movementFilter() {
  const blocked = new Map();
  return {
    reset:()=>blocked.clear(),
    suppress(state,player,direction,now,repeat=true) {
      const move=Object.hasOwn(movementVectors,direction) && movementVectors[direction];
      if(!move)return false;
      if(!repeat){
        blocked.delete(direction);
        return false;
      }
      const size=state?.size;
      if(state?.phase!=="playing" || !player?.alive || !state.field ||
        state.environment?.[player.y*size+player.x]){
        blocked.delete(direction);
        return false;
      }
      const x=player.x+move[0], y=player.y+move[1];
      const tile=y*size+x;
      const outside=x<0 || y<0 || x>=size || y>=size;
      const obstacle=outside?1:state.field[tile];
      if(obstacle!==1 && obstacle!==2 && obstacle!==3){
        blocked.delete(direction);
        return false;
      }
      const key=[state.startedAt,player.slot,player.x,player.y,obstacle].join(":");
      const previous=blocked.get(direction);
      if(previous?.key===key && now<previous.retryAt)return true;
      blocked.set(direction,{key,retryAt:now+(obstacle===2?400:900)});
      return previous?.key!==key;
    }
  };
}

export function httpTransport(request = (...args) => fetch(...args)) {
  return {
    async dispatch(payload) {
      const response = await request("/room", {
        method: "POST",
        headers: {"content-type": "application/json"},
        body: JSON.stringify(payload),
        ...(payload.action === "leave" ? {keepalive: true} : {signal: AbortSignal.timeout(6000)})
      });
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(result.error), {status: response.status});
      return result;
    }
  };
}

export function soloTransport(clock = () => performance.now()) {
  let room, token, lastSnapshot;
  let pausedAt, pausedTime = 0;
  const epoch = Date.now();

  function time() {
    return epoch + (pausedAt ?? clock()) - pausedTime;
  }

  function snapshot(now) {
    lastSnapshot = now;
    // Match HTTP snapshot isolation, including mutable bomb and flame collections.
    return {state: JSON.parse(JSON.stringify(publicState(room, token, now)))};
  }

  function check(result) {
    if (result.error) throw new Error(result.error);
    return result;
  }

  return {
    time,
    setHidden(hidden) {
      if (hidden) pausedAt ??= clock();
      else if (pausedAt !== undefined) {
        pausedTime += clock() - pausedAt;
        pausedAt = undefined;
      }
    },
    dispatch(payload) {
      const now = time();
      if (payload.action === "solo") {
        const next = newRoom("solo", payload.sudden, payload);
        token = check(update(next, {...payload, action: "join"}, now, () => "local-pilot")).token;
        room = next;
      } else if (payload.action === "leave") {
        room = token = lastSnapshot = undefined;
        pausedAt = undefined;
        pausedTime = 0;
        return;
      } else if (payload.action === "start") {
        check(update(room, {action: "start", token}, now));
      } else if (pausedAt === undefined) {
        const outcome={};
        simulate(room, now, room.players.find(player => player.token === token), payload.action,outcome);
        check(outcome);
      }
      return snapshot(now);
    },
    tick() {
      if (pausedAt !== undefined || room?.phase !== "playing") return;
      const now = time();
      if (simulate(room, now) || now - lastSnapshot >= 135) return snapshot(now);
    }
  };
}
export function webSocketTransport(endpoint, {onSnapshot, onStatus, onSessionEnd} = {}) {
  const root = new URL(endpoint, location.href);
  if (root.protocol === "https:") root.protocol = "wss:";
  if (root.protocol === "http:") root.protocol = "ws:";
  if (root.protocol !== "wss:" && !(root.protocol === "ws:" &&
      ["localhost","127.0.0.1","[::1]"].includes(root.hostname))) {
    throw new Error("Multiplayer requires a secure WebSocket endpoint.");
  }
  root.search = root.hash = "";
  let socket, credentials, slot, command, received, codec, opening, pending, reconnect, heartbeat, expires;
  let clockAt, clockSample, lastHeard, resyncPending = false, recoveryPending=false, established = false, attempts = 0;
  const metrics = {snapshots:0,deltas:0,resyncs:0,heartbeats:0,reconstructMs:0,bytes:0,reconnects:0,commandAcks:0,ackToFrameMs:0,inputToFrameMs:0,maxInputToFrameMs:0};

  function send(message) {
    socket.send(JSON.stringify({v:1,...message}));
  }

  function requestSync(failed) {
    if(failed!==undefined && codec){
      if(recoveryPending)return;
      recoveryPending=true;
    }else{
      if(resyncPending)return;
      resyncPending=true;
    }
    metrics.resyncs++;
    send({type:"sync",failed:codec?failed:undefined});
  }

  function clear() {
    clearTimeout(reconnect);
    clearInterval(heartbeat);
    reconnect = heartbeat = undefined;
    const previous = socket;
    socket = undefined;
    previous?.close();
    opening?.reject(new Error("Connection closed."));
    clearTimeout(pending?.timeout);
    pending?.reject(new Error("Connection closed."));
    opening = pending = credentials = undefined;
    expires = undefined;
    attempts = 0;
    established = false;
  }

  function retry() {
    if (!credentials || reconnect) return;
    expires ??= performance.now()+29000;
    if (performance.now() >= expires) {
      clear();
      onSessionEnd?.("The reconnect window closed. You can start a new match or play Solo.");
      return;
    }
    onStatus?.("Connection lost. Reconnecting…");
    const delay = Math.min(3000, 250*2**attempts++, Math.max(1, expires-performance.now()));
    reconnect = setTimeout(()=>{
      reconnect = undefined;
      metrics.reconnects++;
      connect({action:"resume",...credentials,reconnecting:true}).catch(()=>retry());
    },delay);
  }

  function connect(payload) {
    if (opening) return opening.promise;
    let resolve, reject;
    const promise = new Promise((yes,no)=>{resolve=yes;reject=no;});
    opening = {promise, resolve, reject};
    const route = payload.action === "quick" ? "quick?mode="+encodeURIComponent(payload.gameMode) :
      payload.action === "create" ? "create" : "rooms/"+encodeURIComponent(payload.code);
    const address = new URL(root.href.replace(/\/$/,"")+"/v1/"+route);
    let current;
    try {
      current = new WebSocket(address);
    } catch (error) {
      opening = undefined;
      reject(error);
      return promise;
    }
    socket = current;
    received=codec=undefined;
    resyncPending=recoveryPending=false;
    const timeout = setTimeout(()=>current.close(4008,"Connection timed out."),6000);
    current.onopen = () => {
      if (socket!==current) return;
      const {code,reconnecting,...hello} = payload;
      send({...hello,type:"hello",stateCodec:deltaCodec});
    };
    current.onmessage = event => {
      if (socket!==current) return;
      lastHeard = performance.now();
      let message;
      try {
        if(typeof event.data!=="string" || event.data.length>196608)throw Error("Server frame exceeds limit.");
        message=JSON.parse(event.data);
      } catch { current.close(4002,"Invalid server message."); return; }
      if (message?.v !== 1) {current.close(4002,"Protocol version mismatch."); return;}
      if (message.type === "ready") {
        if(message.stateCodec!==undefined && message.stateCodec!==deltaCodec ||
          typeof message.code!=="string" || !/^[A-F0-9]{7}$/.test(message.code) ||
          (!["create","quick"].includes(payload.action) && message.code!==payload.code) ||
          !Number.isInteger(message.slot) || message.slot<0 || message.slot>3 ||
          typeof message.token!=="string" || !Number.isSafeInteger(message.nextCommand) || message.nextCommand<1){
          current.close(4002,"Invalid session response.");
          return;
        }
        credentials = {code:message.code,token:message.token};
        codec=message.stateCodec;
        slot = message.slot;
        command = message.nextCommand;
      } else if ((message.type === "snapshot" || message.type === "delta") && credentials) {
        const started=performance.now();
        let next;
        try {
          next=reconstruct(message,credentials.code,codec,received);
          if(next && !next.state.players.some(p=>p.slot===slot))throw Error("Missing local participant.");
        } catch {
          if(Number.isSafeInteger(message.revision) && message.revision>0)requestSync(message.revision);
          else current.close(4002,"Invalid state frame.");
          return;
        }
        if(!next)return;
        const silent=recoveryPending || resyncPending || (!received && payload.reconnecting);
        received=next;
        resyncPending=recoveryPending=false;
        send({type:"seen",revision:message.revision});
        metrics.reconstructMs+=performance.now()-started;
        metrics.snapshots++;
        if(message.type==="delta")metrics.deltas++;
        metrics.bytes += new TextEncoder().encode(event.data).length;
        clockSample = performance.now();
        clockAt = Math.max(message.now, (clockAt ?? -Infinity)+(clockSample-(previousClockSample ?? clockSample)));
        previousClockSample = clockSample;
        const result = {state:{...next.state,now:clockAt,you:slot},cues:silent?[]:next.cues,silent};
        if (opening) {
          clearTimeout(timeout);
          const initial = opening;
          opening = undefined;
          expires = undefined;
          attempts = 0;
          clearInterval(heartbeat);
          heartbeat = setInterval(()=>{
            if (socket!==current) return;
            const quiet=performance.now()-lastHeard;
            if (quiet>25000) current.close(4008,"Connection timed out.");
            else if(quiet>=9000){metrics.heartbeats++;send({type:"ping"});}
          },10000);
          established = true;
          initial.resolve({...credentials,...result});
          onStatus?.("");
          if (payload.reconnecting) onSnapshot?.(result);
        } else onSnapshot?.(result);
      } else if (message.type === "ack" && pending?.id === message.id) {
        const done = pending;
        pending = undefined;
        clearTimeout(done.timeout);
        const ackAt = performance.now();
        requestAnimationFrame(()=>{
          const now = performance.now();
          metrics.commandAcks++;
          metrics.ackToFrameMs += now-ackAt;
          metrics.inputToFrameMs += now-done.sent;
          metrics.maxInputToFrameMs = Math.max(metrics.maxInputToFrameMs,now-done.sent);
        });
        done.resolve();
      } else if (message.type === "error") {
        if (message.code==="STALE_COMMAND" && current.readyState===1)requestSync();
        const error = new Error(message.error);
        if (opening) {
          opening.reject(error);
          opening = undefined;
          if (payload.action==="resume") {
            clear();
            onSessionEnd?.(error.message);
          } else current.close();
        } else if (pending && message.id===pending.id) {
          clearTimeout(pending.timeout);
          pending.reject(error);
          pending = undefined;
        } else onStatus?.(error.message);
      }
    };
    current.onclose = event => {
      clearTimeout(timeout);
      if (socket!==current) return;
      socket = undefined;
      clearInterval(heartbeat);
      if (pending) {
        clearTimeout(pending.timeout);
        pending.reject(new Error("Connection lost. Reconnecting…"));
        pending = undefined;
      }
      opening?.reject(new Error("Multiplayer connection unavailable. The room may be full, expired, or at capacity. Solo is available."));
      opening = undefined;
      if ([4001,4004].includes(event.code)) {
        clear();
        onSessionEnd?.(event.reason || "Room session ended.");
      } else if (established && credentials) retry();
    };
    return promise;
  }

  let previousClockSample;
  return {
    push:true,
    key:root.href,
    time:()=>clockAt+Math.max(0,performance.now()-clockSample),
    metrics:()=>({...metrics}),
    cancel:clear,
    async directory(signal){
      const address=new URL(root.href.replace(/\/$/,"")+"/v1/directory");
      address.protocol=root.protocol==="wss:"?"https:":"http:";
      const response=await fetch(address,{signal,credentials:"omit",cache:"no-store"});
      if(!response.ok)throw new Error("Room directory is unavailable.");
      return response.json();
    },
    get ready() { return socket?.readyState===1 && !opening && !recoveryPending; },
    dispatch(payload) {
      const {action} = payload;
      if (action==="create" || action==="join" || action==="quick") {
        clockAt = previousClockSample = undefined;
        return connect(payload);
      }
      if (action==="state") {
        if (socket?.readyState===1 && !opening) {
          requestSync();
          return;
        }
        return connect({action:"resume",code:payload.code,token:payload.token});
      }
      if (action==="leave") {
        if (socket?.readyState===1 && !opening) {
          send({type:"command",id:command++,action});
        }
        clear();
        return;
      }
      if (socket?.readyState!==1 || opening) throw new Error("Connection lost. Reconnecting…");
      return new Promise((resolve,reject)=>{
        const id = command++;
        const sent = performance.now();
        const timeout = setTimeout(()=>socket?.close(4008,"Action timed out."),5000);
        pending = {id,resolve,reject,timeout,sent};
        send({...payload,type:"command",id,code:undefined,token:undefined});
      });
    }
  };
}

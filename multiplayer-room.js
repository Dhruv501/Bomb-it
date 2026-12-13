import {DurableObject} from "cloudflare:workers";
import {newRoom, nextSimulationDeadline, publicState, simulate, update} from "./game.js";
import {rulesFor} from "./modes.js";
import {add,limits,measuredCost,newMeter,roundHold,validVector,vector} from "./resource-budget.js";
import {deltaCodec,stateChanges,stateIdentity} from "./state-sync.js";
import {decode, motion, VERSION} from "./protocol.js";

const reconnectWindow = 30000;
const checkpointInterval = 1000;
const recoveryInterval = 5000;
const handshakeWindow = 5000;
const snapshotTimeout = 15000;
const retainedOutcomes = 32;
const revisionBlock = 1000000;
const transportPresence = {trackPresence:false};
const encoder = new TextEncoder();

function restoreOutcomes(session) {
  if (Array.isArray(session.outcomes)) {
    session.outcomeCount=session.outcomes.length;
    const first=session.last-session.outcomeCount+1;
    for (const [offset,error] of session.outcomes.entries()) {
      if(error)(session.rejections??={})[first+offset]=error;
    }
    delete session.outcomes;
  }
  if(session.rejected?.id===session.last && !session.outcomeCount) {
    const {id,...error}=session.rejected;
    session.outcomeCount=1;
    session.rejections={[id]:error};
    delete session.rejected;
  }
  return session;
}

export class MultiplayerRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx,env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS checkpoint (id INTEGER PRIMARY KEY, data TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS revision (id INTEGER PRIMARY KEY, ceiling INTEGER NOT NULL)");
    const reader = this.sql.exec("SELECT data FROM checkpoint WHERE id=1");
    const checkpoint = reader.toArray()[0];
    const saved = checkpoint ? JSON.parse(checkpoint.data) : {};
    this.room = saved.room;
    this.code = saved.code;
    this.expires = saved.expires;
    if(this.room)this.room.hardExpiresAt=this.expires;
    this.created = saved.created;
    this.lobbyActivity=saved.lobbyActivity ?? this.created;
    this.sessions = new Map((saved.sessions??[]).map(([token,session])=>[token,restoreOutcomes(session)]));
    this.closed = saved.closed ?? false;
    this.policy=limits(env);
    this.grant=saved.grant;
    this.meter=saved.meter ?? newMeter(Date.now());
    this.total=saved.total ?? {active:0,cost:vector()};
    this.limitedAt=saved.limitedAt;
    this.budgetRetryAt=saved.budgetRetryAt ?? 0;
    if(saved.grant)this.meter.recoveries++;
    if(saved.meter && this.room?.phase!=="playing")this.meter.since=Date.now();
    const revisions = this.sql.exec(`INSERT INTO revision VALUES(1,?) ON CONFLICT(id)
      DO UPDATE SET ceiling=ceiling+excluded.ceiling RETURNING ceiling`,revisionBlock);
    this.revision = revisions.one().ceiling - revisionBlock;
    this.sequence = this.revision;
    this.delivery = new Map();
    this.baselines = new Map();
    this.stateCues = [];
    this.syncAt = new Map();
    this.rate = new Map();
    this.lastSave = Date.now();
    this.lastLog = this.lastSave;
    this.metrics = {upgrades:0,incoming:0,outgoing:0,alarms:0,checkpointReads:1,checkpointWrites:0,alarmWrites:0,sqliteRowsRead:reader.rowsRead+revisions.rowsRead,sqliteRowsWritten:revisions.rowsWritten,
      bytes:0,snapshots:0,deltas:0,fullFrames:0,deltaFallbacks:0,deltaBytes:0,maxDeltaBytes:0,deltaMs:0,resyncs:0,baselinePeak:0,outstandingPeak:0,maxSnapshotBytes:0,simulationSteps:0,simulationMs:0,timerActiveMs:0};
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"v":1,"type":"ping"}','{"v":1,"type":"pong"}'));
  }

  fetch(request) {
    if (this.closed) return new Response("Room expired.",{status:404});
    const now = Date.now();
    this.step(now);
    const expires = Number(request.headers.get("X-Fuse-Expiry"));
    const creating = expires > now && !this.room;
    if ((!this.room && !creating) || (this.expires && this.expires <= now)) {
      return new Response("Room not found or expired.",{status:404});
    }
    const quick=request.headers.get("X-Fuse-Quick")==="1";
    const quickMode=request.headers.get("X-Fuse-Quick-Mode");
    if(quick && !creating && (this.room.visibility!=="public" || this.room.phase!=="lobby" ||
      this.room.settings.gameMode!==quickMode || this.room.resourceNotice || this.openSlots(now)<1))return new Response("Lobby no longer available.",{status:409});
    if (this.ctx.getWebSockets().filter(socket=>socket.readyState===1).length >= 8) {
      return new Response("Room connections are full.",{status:429});
    }
    if (creating) {
      const grant=JSON.parse(request.headers.get("X-Fuse-Grant")??"null");
      if(!grant?.ok || grant.epoch!==0 || grant.until!==expires || !validVector(grant.cap))
        return new Response("Multiplayer is unavailable. Solo is available.",{status:503});
      this.grant=grant;
      this.meter=newMeter(now);
      this.meter.recoveries=1;
      this.code = request.headers.get("X-Fuse-Room");
      this.expires = expires;
      this.created = now;
      this.lobbyActivity=now;
      this.save(now);
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({creating,quick,quickMode,until:now+handshakeWindow});
    this.metrics.upgrades++;
    this.meter.upgrades++;
    this.schedule(now);
    return new Response(null,{status:101,webSocket:client});
  }

  save(now) {
    this.deferredCheckpoint=undefined;
    try {
      this.writeCheckpoint(now);
    } catch {
      // A failed checkpoint leaves the in-memory command outcome uncertain.
      // Invalidate the instance before any acknowledgement or snapshot escapes.
      this.ctx.abort("Room checkpoint write failed.");
    }
  }

  writeCheckpoint(now) {
    this.meter.saves++;
    const checkpoint = this.sql.exec("INSERT OR REPLACE INTO checkpoint VALUES(1,?)",JSON.stringify({
      room:this.room, code:this.code, expires:this.expires, created:this.created,lobbyActivity:this.lobbyActivity,
      sessions:[...this.sessions], closed:this.closed,grant:this.grant,meter:this.meter,total:this.total,
      limitedAt:this.limitedAt,budgetRetryAt:this.budgetRetryAt
    }));
    this.metrics.checkpointWrites++;
    this.metrics.sqliteRowsRead += checkpoint.rowsRead;
    this.metrics.sqliteRowsWritten += checkpoint.rowsWritten;
    this.lastSave = now;
    this.dirty = false;
  }

  connected() {
    return this.ctx.getWebSockets().filter(socket=>socket.readyState===1 && this.sessions.has(socket.deserializeAttachment()?.token));
  }

  flushCheckpoint() {
    if(this.deferredCheckpoint!==undefined)this.save(this.deferredCheckpoint);
  }

  send(socket, message, frameType) {
    this.flushCheckpoint();
    const data = typeof message === "string" ? message : JSON.stringify({v:VERSION,...message});
    try {
      socket.send(data);
      this.metrics.outgoing++;
      this.metrics.bytes += encoder.encode(data).length;
      return true;
    } catch {
      this.closeSocket(socket,1011,"Connection lost.");
      return false;
    }
  }

  openSlots(now,except) {
    const held=this.ctx.getWebSockets().filter(socket=>{
      if(socket===except || socket.readyState!==1)return false;
      const pending=socket.deserializeAttachment();
      return pending?.quick && !pending.token && pending.until>now;
    }).length;
    return this.room.settings.humanSlots-this.room.players.filter(p=>!p.bot).length-held;
  }

  advertise(revision) {
    if(this.room.visibility!=="public")return;
    const {settings,phase,resourceNotice}=this.room;
    const count=this.room.players.length;
    const metadata=this.directoryMetadata;
    if(metadata?.settings===settings && metadata.phase===phase && metadata.count===count && metadata.resourceNotice===resourceNotice && this.directoryKey)return;
    this.directoryMetadata={settings,phase,count,resourceNotice};
    const humans=this.room.players.filter(p=>!p.bot).length;
    const data={gameMode:settings.gameMode,humans,bots:phase==="lobby"?settings.botCount:this.room.players.filter(p=>p.bot).length,
      arenaSize:phase==="lobby"?settings.arenaSize:this.room.size>11?"large":"normal",
      status:resourceNotice?"unavailable":phase,slots:phase==="lobby" && !resourceNotice?settings.humanSlots-humans:0};
    const key=JSON.stringify(data);
    if(key===this.directoryKey)return;
    this.directoryKey=key;
    this.ctx.waitUntil(this.env.ADMISSION.getByName("global").advertise(this.code,revision,data).catch(()=>{
      if(this.directoryKey===key)this.directoryKey=undefined;
    }));
  }

  visible(now) {
    const {you, now: timestamp, ...state} = publicState(this.room, undefined, now);
    if(this.room.lobbyMvp){
      state.lobbyMvp=true;
      state.visibility=this.room.visibility;
      if(state.phase==="lobby")for(const player of state.players){
        const pilot=this.room.players.find(p=>p.slot===player.slot);
        player.ready=Boolean(pilot.ready);
        player.connected=this.sessions.get(pilot.token)?.until===0;
      }
    }
    state.bombs = state.bombs.map(({id,tile,owner,range,due,placedAt,previous,movedAt,thrown,remote,pierce})=>
      ({id,tile,owner,range,due,placedAt,previous,movedAt,thrown,remote,pierce}));
    for (const player of state.players) {
      if (player.invincibleUntil <= now) player.invincibleUntil = 0;
      if (player.shieldUntil <= now) player.shieldUntil = 0;
      if (player.passUntil <= now) player.passUntil=0;
      if (player.curseUntil <= now) player.curseUntil=0;
      if (player.spawnUntil <= now) player.spawnUntil=0;
    }
    return JSON.stringify(state);
  }

  publish(now) {
    const visible = this.visible(now);
    if (visible === this.visibleKey) return;
    this.visibleKey = visible;
    const next=JSON.parse(visible);
    const match=stateIdentity(next);
    const previous=this.publicFrame;
    const revision = this.revision = ++this.sequence;
    this.advertise(revision);
    this.snapshot = JSON.stringify({v:VERSION,type:"snapshot",revision,now,state:next});
    this.publicFrame={state:next,revision,match,now};
    this.deltaCache=new WeakMap();
    this.deltaVariants=new Map();
    this.fullDeltaFrame=undefined;
    if(previous?.match!==match)this.stateCues=[];
    else this.recordCues(previous.state,next,revision);
    for (const socket of this.connected()) this.deliver(socket, now);
  }

  recordCues(before,state,revision) {
    const push=(kind,at,index)=>this.stateCues.push({revision,cue:[kind,at,index]});
    const blasts=new Set();
    for(const [tile,center] of Object.entries(state.centers??{})){
      if(before.centers?.[tile]?.at!==center.at && !blasts.has(center.at)){
        blasts.add(center.at);
        push("blast",center.at,Number(tile));
      }
    }
    for(const player of state.players){
      const old=before.players.find(p=>p.slot===player.slot);
      if(player.pickup && old?.pickup?.at!==player.pickup.at)push("pickup",player.pickup.at,player.slot);
      if(!player.alive && old?.alive && Number.isFinite(player.eliminatedAt))push("elimination",player.eliminatedAt,player.slot);
    }
    if(this.stateCues.length>128)this.stateCues.splice(0,this.stateCues.length-128);
  }

  missedCues(base,target) {
    if(!base || base.match!==target.match)return [];
    const state=target.state;
    return this.stateCues.filter(({revision,cue:[kind,at,index]})=>{
      if(revision<=base.sharedRevision || revision>=target.revision)return false;
      if(kind==="blast")return state.centers?.[index]?.at!==at;
      const player=state.players.find(p=>p.slot===index);
      return kind==="pickup"?player?.pickup?.at!==at:player?.eliminatedAt!==at || player?.alive;
    }).map(event=>event.cue);
  }

  deltaDelivery(socket,target,revision,now,resync) {
    const base=resync?undefined:this.baselines.get(socket);
    const cues=this.missedCues(base,target);
    const envelope={v:VERSION,revision,now,room:this.code,match:target.match,...(cues.length?{cues}:{})};
    const full=()=>JSON.stringify({...envelope,type:"snapshot",state:target.state});
    const shared=!resync && !cues.length;
    const fullFrame=()=>shared?(this.fullDeltaFrame??=full()):full();
    if(!base || base.match!==target.match || (target.state.phase==="lobby" && base.state.phase!=="lobby"))
      return {frame:fullFrame()};
    if(shared && this.deltaVariants.has(base.revision))return this.deltaVariants.get(base.revision);
    const started=performance.now();
    if(!this.deltaCache.has(base.state))this.deltaCache.set(base.state,stateChanges(base.state,target.state));
    const ops=this.deltaCache.get(base.state);
    const patch=ops && JSON.stringify({...envelope,type:"delta",base:base.revision,ops});
    this.metrics.deltaMs+=performance.now()-started;
    if(patch){
      const bytes=encoder.encode(patch).length;
      // The legacy full frame is a lower byte bound on the negotiated full frame.
      if(bytes<this.snapshot.length || bytes<encoder.encode(fullFrame()).length){
        const delivery={frame:patch,delta:true};
        if(shared && this.deltaVariants.size<8)this.deltaVariants.set(base.revision,delivery);
        return delivery;
      }
    }
    this.metrics.deltaFallbacks++;
    return {frame:fullFrame()};
  }

  deliver(socket, now, resync = false, recoveryDeadline) {
    if (!this.snapshot || this.delivery.has(socket)) return;
    const revision = resync ? ++this.sequence : this.revision;
    const target=this.publicFrame;
    const codec=socket.deserializeAttachment()?.stateCodec===deltaCodec;
    const payload=codec?this.deltaDelivery(socket,target,revision,resync?now:target.now,resync):
      {frame:resync?JSON.stringify({v:VERSION,type:"snapshot",revision,now,state:target.state}):this.snapshot};
    if (this.send(socket,payload.frame,payload.delta?"delta":"snapshot")) {
      this.delivery.set(socket,{revision,sharedRevision:this.revision,expires:recoveryDeadline??now+snapshotTimeout,
        state:codec?target.state:undefined,match:target.match,recovery:recoveryDeadline!==undefined});
      this.metrics.outstandingPeak=Math.max(this.metrics.outstandingPeak,this.delivery.size);
      const bytes=encoder.encode(payload.frame).length;
      this.metrics.snapshots++;
      if(payload.delta){
        this.metrics.deltas++;
        this.metrics.deltaBytes+=bytes;
        this.metrics.maxDeltaBytes=Math.max(this.metrics.maxDeltaBytes,bytes);
      }else{
        this.metrics.fullFrames++;
        this.metrics.maxSnapshotBytes=Math.max(this.metrics.maxSnapshotBytes,bytes);
      }
    }
  }

  resync(socket,now) {
    this.publish(now);
    if (!this.delivery.has(socket)) this.deliver(socket,now,true);
  }

  closeSocket(socket, code, reason) {
    this.delivery.delete(socket);
    this.baselines.delete(socket);
    this.rate.delete(socket);
    this.syncAt.delete(socket);
    try { socket.close(code,reason); } catch {}
  }

  disconnect(socket, now) {
    const token = socket.deserializeAttachment()?.token;
    this.delivery.delete(socket);
    this.baselines.delete(socket);
    this.rate.delete(socket);
    const session = this.sessions.get(token);
    if (session && !session.until && !this.connected().some(other=>other!==socket && other.deserializeAttachment()?.token===token)) {
      session.until = now+reconnectWindow;
      this.save(now);
    }
  }

  critical() {
    return JSON.stringify([this.room.phase,this.room.finishedAt,this.room.objective?.wave,this.room.objective?.intermissionAt,
      this.room.objective?.points,this.room.objective?.kills,this.room.objective?.captures,this.room.objective?.flags,this.room.nextBombId,this.room.closedLayer,this.room.bombs.length,
      this.room.bombs.map(bomb=>[bomb.id,bomb.thrown?bomb.movedAt:null]),
      this.room.players.map(player=>[player.alive,player.shield,player.invincibleUntil,player.pickup?.at]),this.room.seriesStatus]);
  }

  step(now, broadcast = true, deferCheckpoint = false) {
    if (!this.expires || this.closed) return;
    if(this.limitedAt && now>=this.limitedAt+30000)return this.expire(now,"Room closed by multiplayer resource protection.");
    this.account(now);
    if (now >= this.expires) return this.expire(now,"Room time limit reached. Start a new room.");
    if (this.room?.phase==="lobby" && now>=this.lobbyActivity+300000)
      return this.expire(now,"Lobby closed after five minutes of inactivity.");
    if (this.room?.phase==="finished" && now>=this.room.finishedAt+120000)
      return this.expire(now,"Room closed after two minutes between rounds.");
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment();
      if ((!attachment?.token && attachment?.until <= now) || this.delivery.get(socket)?.expires <= now) {
        this.disconnect(socket,now);
        this.closeSocket(socket,4008,"Connection timed out.");
      }
    }
    const sockets = this.connected();
    if (!this.room) {
      if (!this.ctx.getWebSockets().some(socket=>socket.readyState===1)) this.expire(now);
      return;
    }
    const online = new Set(sockets.map(socket=>socket.deserializeAttachment().token));
    for (const [token, session] of this.sessions) {
      if (online.has(token)) continue;
      if (!session.until) {
        session.until = now+reconnectWindow;
        this.save(now);
      }
      if (session.until <= now) this.remove(token,now);
    }
    if (!this.sessions.size) return this.expire(now);
    const deadlineDue=this.room.phase==="playing" && this.room.endsAt<=now;
    if(!this.limitedAt && !deadlineDue)this.checkBudget(now);
    let criticalChange=false;
    if (this.room.phase === "playing" && (deadlineDue || sockets.length || !this.suspended) &&
        (deadlineDue || !this.nextGame || this.nextGame <= now || !sockets.length)) {
      const before = this.critical();
      const started = performance.now();
      this.dirty = simulate(this.room,now) || this.dirty;
      this.metrics.simulationSteps++;
      this.meter.steps++;
      this.metrics.simulationMs += performance.now()-started;
      criticalChange=this.critical() !== before;
    }
    if(!this.limitedAt && deadlineDue)this.checkBudget(now);
    this.suspended = !sockets.length;
    if (criticalChange || this.dirty && now-this.lastSave >= checkpointInterval) {
      if(deferCheckpoint)this.deferredCheckpoint=now;
      else this.save(now);
    }
    if (broadcast && sockets.length) this.publish(now);
    if (now-this.lastLog >= (Number(this.env.METRICS_INTERVAL_SECONDS)||60)*1000) this.log(now,"room_sample");
  }

  remove(token, now) {
    update(this.room,{action:"leave",token},now,undefined,transportPresence);
    this.sessions.delete(token);
    this.save(now);
  }

  expire(now,reason="Room expired.") {
    this.closed = true;
    this.room = undefined;
    this.sessions.clear();
    for (const socket of this.ctx.getWebSockets()) this.closeSocket(socket,4004,reason);
    clearTimeout(this.timer);
    this.timer = undefined;
    // The configured compatibility date makes deleteAll clear the alarm atomically.
    this.ctx.waitUntil(this.ctx.storage.deleteAll());
    const used=add(measuredCost(this.meter),vector(0,1,128,4,6));
    if(this.grant)this.ctx.waitUntil(this.env.ADMISSION.getByName("global").release(this.code,this.grant.epoch,used).catch(()=>{}));
    this.log(now,"room_closed");
  }

  log(now, event) {
    console.log(JSON.stringify({event, roomAgeMs:now-this.created, participants:this.sessions.size,...this.metrics,resource:this.meter}));
    this.lastLog = now;
  }

  schedule(now) {
    if (this.closed || !this.expires) return;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.metrics.timerActiveMs += now-this.timerStarted;
      this.timer = undefined;
    }
    const sockets = this.connected();
    this.nextGame = sockets.length && this.room ? nextSimulationDeadline(this.room,now) : Infinity;
    let lifecycle = this.expires;
    if(this.limitedAt)lifecycle=Math.min(lifecycle,this.limitedAt+30000);
    else if(this.grant)lifecycle=Math.min(lifecycle,(this.room?.phase==="playing"?this.grant.playUntil:undefined)??this.grant.until);
    if (this.room?.phase==="lobby") lifecycle=Math.min(lifecycle,this.lobbyActivity+300000);
    if (this.room?.phase==="finished") lifecycle=Math.min(lifecycle,this.room.finishedAt+120000);
    let quickDeadline=Infinity;
    for (const session of this.sessions.values()) if (session.until) lifecycle = Math.min(lifecycle,session.until);
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment();
      if (socket.readyState===1 && !attachment?.token) {
        lifecycle=Math.min(lifecycle,attachment?.until ?? Infinity);
        if(attachment?.quick)quickDeadline=Math.min(quickDeadline,attachment.until);
      }
    }
    const delivery = Math.min(...Array.from(this.delivery.values(),entry=>entry.expires));
    const budgetDeadline=!this.limitedAt && this.room?.phase==="playing" ? this.grant?.playUntil??Infinity : Infinity;
    const due = Math.min(this.nextGame,delivery,budgetDeadline,quickDeadline,this.dirty ? this.lastSave+checkpointInterval : Infinity);
    if (due < Infinity) {
      this.timerStarted = now;
      this.timer = setTimeout(()=>{
        const dueAt=Date.now();
        this.account(dueAt);
        this.metrics.timerActiveMs += dueAt-this.timerStarted;
        this.timer = undefined;
        this.run();
      },Math.max(1,due-now));
    }
    const alarm = Number.isFinite(due) ? Math.min(lifecycle,now+recoveryInterval) : lifecycle;
    // Keep a previously armed earlier wakeup. Back-to-back snapshots and seen
    // messages can otherwise rewrite the same recovery alarm many times per second.
    if (this.alarmAt === undefined || alarm < this.alarmAt) {
      this.alarmAt = alarm;
      this.metrics.alarmWrites++;
      this.meter.alarmWrites++;
      this.ctx.waitUntil(this.ctx.storage.setAlarm(alarm));
    }
  }

  run() {
    const now = Date.now();
    this.step(now);
    this.schedule(now);
  }

  alarm() {
    this.alarmAt = undefined;
    this.metrics.alarms++;
    this.meter.alarms++;
    this.run();
  }

  hello(socket, message, attachment, now) {
    let token = message.token;
    if (message.action === "resume") {
      if (!this.sessions.has(token)) throw new Error("Your room session has ended.");
      for (const other of this.connected()) {
        if (other.deserializeAttachment().token===token) {
          other.serializeAttachment({});
          this.closeSocket(other,4001,"Session resumed elsewhere.");
        }
      }
    } else {
      if(attachment.quick){
        if(message.action!=="quick")throw new Error("Invalid matchmaking entry.");
        message.action=attachment.creating?"create":"join";
        message.gameMode=attachment.quickMode;
        message.visibility="public";
        message.lobbyMvp=true;
      }
      if (!["create","join"].includes(message.action) || attachment.creating !== (message.action === "create") || (!attachment.creating && !this.room)) {
        throw new Error("Invalid room entry.");
      }
      if(this.room && (this.openSlots(now,socket)<1 ||
        attachment.quick && (this.room.visibility!=="public" || this.room.settings.gameMode!==attachment.quickMode)))
        throw new Error("This lobby is full or no longer available.");
      const room = this.room ?? newRoom("online",message.sudden,message);
      if(!this.room && (message.lobbyMvp || message.visibility==="public")){
        room.lobbyMvp=true;
        room.visibility=message.visibility??"private";
      }
      const result = update(room,{action:"join",name:message.name},now,()=>crypto.randomUUID(),transportPresence);
      if (result.error) throw new Error(result.error);
      this.room = room;
      this.room.hardExpiresAt=this.expires;
      this.lobbyActivity=now;
      token = result.token;
      this.sessions.set(token,{last:0,until:0});
    }
    const session = this.sessions.get(token);
    session.until = 0;
    socket.serializeAttachment({token,stateCodec:message.stateCodec});
    this.suspended = false;
    this.nextGame = undefined;
    this.step(now,false);
    this.save(now);
    this.send(socket,{type:"ready",code:this.code,token,slot:this.room.players.find(player=>player.token===token).slot,nextCommand:session.last+1,stateCodec:message.stateCodec});
    this.publish(now);
    this.deliver(socket,now);
  }

  async webSocketMessage(socket, raw) {
    let now = Date.now();
    this.metrics.incoming++;
    this.meter.messages++;
    let message;
    try {
      const rate = this.rate.get(socket);
      const window = !rate || now-rate.start >= 1000 ? {start:now,count:0} : rate;
      this.rate.set(socket,window);
      if (++window.count > 80) {
        this.disconnect(socket,now);
        this.closeSocket(socket,4008,"Message rate exceeded.");
        return;
      }
      const attachment = socket.deserializeAttachment() ?? {};
      this.step(now,false,true);
      if (this.closed || socket.readyState!==1) return;
      message = decode(raw);
      if (!attachment.token) {
        if (message.type !== "hello") throw new Error("Authenticate first.");
        this.hello(socket,message,attachment,now);
        return;
      }
      const token = attachment.token;
      const session = this.sessions.get(token);
      if (!session) throw new Error("Your room session has ended.");
      if (message.type === "sync") {
        const pending=this.delivery.get(socket);
        if(message.failed!==undefined){
          if(attachment.stateCodec===deltaCodec && pending?.revision===message.failed && !pending.recovery){
            this.delivery.delete(socket);
            this.baselines.delete(socket);
            this.metrics.resyncs++;
            this.deliver(socket,now,true,pending.expires);
          }
        }else{
          if (now-(this.syncAt.get(socket) ?? 0) < 1000) throw new Error("Resynchronization sent too quickly.");
          this.syncAt.set(socket,now);
          this.metrics.resyncs++;
          if (pending) pending.resync=true;
          else this.resync(socket,now);
        }
      } else if (message.type === "seen") {
        const pending = this.delivery.get(socket);
        if (pending?.revision === message.revision) {
          this.delivery.delete(socket);
          if(pending.state){
            this.baselines.set(socket,pending);
            this.metrics.baselinePeak=Math.max(this.metrics.baselinePeak,this.baselines.size);
          }
          if (pending.resync) this.resync(socket,now);
          else if (this.revision > pending.sharedRevision) this.deliver(socket,now);
        }
      } else if (message.type === "ping") {
        this.send(socket,{type:"pong"});
      } else if (message.type === "command") {
        if (message.id <= session.last) {
          const retained=message.id>session.last-(session.outcomeCount??0);
          const original=retained ? (session.rejections?.[message.id]??null) : undefined;
          if (original===null) this.send(socket,{type:"ack",id:message.id,duplicate:true});
          else if (original || session.rejected?.id===message.id)
            this.send(socket,{type:"error",id:message.id,...(original ?? session.rejected),duplicate:true});
          else this.send(socket,{type:"error",id:message.id,status:409,code:"STALE_COMMAND",
            error:"Original command outcome is no longer retained. Synchronize state."});
          return;
        }
        if(this.limitedAt && message.action!=="leave")throw new Error("This room reached a multiplayer resource limit. Return to the menu or play Solo.");
        if (message.id !== session.last+1) throw new Error("Command sequence gap. Reconnect to synchronize.");
        const category = motion.has(message.action) ? "moveAt" : message.action==="bomb" ? "bombAt" : "lobbyAt";
        const minimumMs = category==="moveAt" ? 55 : category==="bombAt" ? 100 : 250;
        if (message.action!=="leave" && now-(session[category] ?? 0) < minimumMs) {
          this.disconnect(socket,now);
          this.closeSocket(socket,4008,"Input sent too quickly.");
          return;
        }
        const waiting=message.action==="start" && this.room.host===this.room.players.find(p=>p.token===token)?.slot &&
          this.room.phase==="finished" && !this.room.matchComplete && rulesFor(this.room).team &&
          [...this.sessions.values()].some(session=>session.until>now);
        let accepted;
        if(waiting)accepted={error:"Waiting for a teammate or opponent to reconnect.",status:409};
        else if(message.action==="start" && this.room.host===this.room.players.find(p=>p.token===token)?.slot){
          this.flushCheckpoint();
          await this.ctx.blockConcurrencyWhile(async()=>{
            accepted=await this.startWithBudget(message,token,now);
            now=Date.now();
            this.commitCommand(socket,message,token,session,category,accepted,now);
          });
          return;
        }else accepted=update(this.room,{...message,token},now,undefined,transportPresence);
        this.commitCommand(socket,message,token,session,category,accepted,now);
      } else throw new Error("Invalid message for an authenticated session.");
    } catch (error) {
      const authenticated = Boolean(socket.deserializeAttachment()?.token);
      this.send(socket,{type:"error",id:message?.id,error:error instanceof SyntaxError ? "Invalid JSON." : error.message});
      if (!authenticated) this.closeSocket(socket,4003,"Session rejected.");
    } finally {
      this.flushCheckpoint();
      if (this.room && !this.closed) this.publish(now);
      this.schedule(now);
    }
  }

  commitCommand(socket,message,token,session,category,accepted,now) {
    this.meter[accepted.error?"rejected":"accepted"]++;
    if(!accepted.error && this.room.phase==="lobby")this.lobbyActivity=now;
    session.last = message.id;
    session[category] = now;
    const rejection=accepted.error ? {error:accepted.error,status:accepted.status ?? 429} : null;
    delete session.rejected;
    session.outcomeCount=Math.min(retainedOutcomes,(session.outcomeCount??0)+1);
    if(rejection)(session.rejections??={})[message.id]=rejection;
    if(session.rejections?.[message.id-retainedOutcomes]){
      delete session.rejections[message.id-retainedOutcomes];
      if(!Object.keys(session.rejections).length)delete session.rejections;
    }
    if (!accepted.error && message.action === "leave") this.sessions.delete(token);
    this.save(now);
    if (rejection) this.send(socket,{type:"error",id:message.id,...rejection});
    else this.send(socket,{type:"ack",id:message.id});
    if (!accepted.error && message.action === "leave") {
      socket.serializeAttachment({});
      this.closeSocket(socket,1000,"Left room.");
      if (!this.sessions.size) this.expire(now);
    }
  }

  account(now) {
    const elapsed=Math.max(0,now-this.meter.since);
    if(this.room?.phase==="playing")this.meter.active+=elapsed;
    else if(this.timer!==undefined)this.meter.pinned=(this.meter.pinned??0)+elapsed;
    this.meter.since=now;
  }

  checkBudget(now) {
    const current=measuredCost(this.meter);
    const totalRequests=this.total.cost[1]+current[1];
    const totalWrites=this.total.cost[4]+current[4];
    const remaining=this.policy.roomSeconds*1000-this.total.active-this.meter.active;
    const playing=this.room.phase==="playing";
    if(!this.grant || now>=this.grant.until || (playing && now>=this.grant.playUntil) ||
      current.some((n,i)=>n>=this.grant.cap[i]) || remaining<=0 ||
      totalRequests>=this.policy.roomRequests || totalWrites>=this.policy.roomWrites){
      this.resourceStop(now);
      return;
    }
    if(playing && !this.room.resourceWarning &&
      (current.some((n,i)=>n*10>=this.grant.cap[i]*9) ||
       totalRequests*10>=this.policy.roomRequests*9 || totalWrites*10>=this.policy.roomWrites*9 ||
       (this.room.endsAt<=now && Math.min(remaining,this.grant.playUntil-now)<=10000))){
      this.room.resourceWarning="This match is near its multiplayer resource limit.";
    }
  }

  resourceStop(now) {
    this.limitedAt=now;
    delete this.room.resourceWarning;
    this.room.resourceNotice="Multiplayer resource limit reached. Return to the menu or play Solo.";
    if(this.room.phase==="playing" || (this.room.phase==="finished" && !this.room.matchComplete)){
      const wasPlaying=this.room.phase==="playing";
      this.room.phase="finished";
      this.room.finishedAt=now;
      if(wasPlaying){
        this.room.winner=null;
        this.room.winnerSlot=null;
      }
      this.room.matchWinner=null;
      this.room.matchComplete=true;
      this.room.seriesStatus="resource-limited";
      this.room.seriesReason=this.room.resourceNotice;
    }
    this.save(now);
  }

  async startWithBudget(message,token,now) {
    const previous=this.room;
    if(previous.lobbyMvp && previous.phase==="lobby" && [...this.sessions.values()].some(session=>session.until>now))
      return {error:"Wait for disconnected pilots to reconnect.",status:409};
    const candidate=structuredClone(previous);
    const result=update(candidate,{...message,token},now,undefined,transportPresence);
    if(result.error)return result;
    if(candidate.phase!=="playing"){
      this.room=candidate;
      return result;
    }
    const label=previous.phase==="lobby"?"a match":previous.matchComplete?"a rematch":"another round";
    const fail=error=>({status:503,error});
    const unavailable=()=>fail("Insufficient multiplayer capacity for "+label+". Solo is available.");
    if(this.budgetRetryAt>now || !this.grant)return unavailable();
    const humans=candidate.players.filter(player=>!player.bot).length;
    const rule=rulesFor(candidate);
    const plan=roundHold(candidate.settings,humans,candidate.players.length-humans,rule.coop,this.policy);
    const used=measuredCost(this.meter);
    if(!plan || this.total.active+this.meter.active+plan.seconds*1000>this.policy.roomSeconds*1000 ||
      this.total.cost[1]+used[1]+plan.hold[1]>this.policy.roomRequests ||
      this.total.cost[4]+used[4]+plan.hold[4]>this.policy.roomWrites)return unavailable();
    let grant;
    try{
      grant=await this.env.ADMISSION.getByName("global").reserveRound(this.code,this.grant.epoch+1,
        now+plan.seconds*1000+120000,plan.hold,used);
    }catch{
      this.budgetRetryAt=now+15000;
      return fail("Multiplayer resource accounting is unavailable. Solo is available.");
    }
    if(!grant.ok || grant.cap.some((n,i)=>n<plan.hold[i]) || grant.until<now+plan.seconds*1000){
      this.budgetRetryAt=now+15000;
      return unavailable();
    }
    this.total={active:this.total.active+this.meter.active,cost:add(this.total.cost,used)};
    this.grant={...grant,playUntil:Math.min(now+plan.seconds*1000,grant.until)};
    this.meter=newMeter(now);
    delete candidate.resourceWarning;
    this.room=candidate;
    return result;
  }

  webSocketClose(socket) {
    if (this.closed) return;
    this.disconnect(socket,Date.now());
    this.closeSocket(socket,1000,"Connection closed.");
    this.run();
  }

  webSocketError(socket) {
    this.webSocketClose(socket);
  }
}

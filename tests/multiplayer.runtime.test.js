import {deliveryRegression,replayRegression,seriesRuntimeRegression} from "./correctness.test.js";
import WebSocket,{WebSocketServer} from "ws";
import {once} from "node:events";
import {reconstruct} from "../state-sync.js";
import assert from "node:assert/strict";
import {copyFile, mkdir, mkdtemp, readdir, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {DatabaseSync} from "node:sqlite";
import {unstable_dev} from "wrangler";
import {benchmark, closeClients, connect, group, integration, modeIntegration, leave, setEndpoint, start} from "./multiplayer.integration.js";

process.env.WRANGLER_SEND_METRICS = "false";
const directory = await mkdtemp(join(tmpdir(),"fuse-wrangler-"));
const source = join(directory,"source");
await mkdir(source);
for (const file of ["modes.js","game.js","protocol.js","state-sync.js","multiplayer-worker.js","multiplayer-room.js","resource-budget.js","resource-ledger.js","wrangler.toml"]) {
  await copyFile(file,join(source,file));
}
let worker;
const budgetCase=process.argv.includes("--resource-budget");
const completedCase=process.argv.includes("--resource-completed");
const failureCase=process.argv.includes("--resource-unavailable");
const expiryCase=process.argv.includes("--expiry");
const budgetVars=budgetCase?{BUDGET_WRITES:"2600"}:expiryCase?{ROOM_LIFETIME_SECONDS:"60"}:{};
if(failureCase){
  const path=join(source,"multiplayer-worker.js");
  const {readFile,writeFile}=await import("node:fs/promises");
  const original=await readFile(path,"utf8");
  await writeFile(path,original.replace("    return this.ledger.advance(",`    throw Error("Test coordinator outage");
    return this.ledger.advance(`));
}

async function boot() {
  worker = await unstable_dev(join(source,"multiplayer-worker.js"), {
    config:join(source,"wrangler.toml"),ip:"127.0.0.1",port:0,local:true,inspect:false,
    persistTo:join(directory,"storage"),vars:{ROOMS_PER_IP_PER_MINUTE:"30",METRICS_INTERVAL_SECONDS:"10",...budgetVars},
    experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  setEndpoint("ws://127.0.0.1:"+worker.port);
}
try {
  await boot();
  if(expiryCase)await expiryTest();
  else if(process.argv.includes("--network-delay"))await networkDelay();
  else if(process.argv.includes("--admission-cap"))await admissionCap();
  else if(process.argv.includes("--delta-regression"))await deltaRuntime();
  else if(budgetCase)await resourceRuntime();
  else if(failureCase)await resourceUnavailable();
  else if(completedCase)await resourceCompleted();
  else if(process.argv.includes("--replay-regression") || process.argv.includes("--legacy-outcomes"))
    await replayRegression(async()=>{
      await worker.stop();
      if(process.argv.includes("--legacy-outcomes"))await writeLegacyOutcomes();
      await boot();
    });
  else if(process.argv.includes("--series-regression")) await seriesRuntimeRegression(async()=>{await worker.stop();await boot();});
  else if(process.argv.includes("--outcome-storage")) await outcomeStorage();
  else if(process.argv.includes("--delivery-regression")) await deliveryRegression(worker.port);
  else if (process.argv.includes("--modes-benchmark")) {
    await Promise.all([
      benchmark(4,0,.75,{gameMode:"deathmatch"}),
      benchmark(4,0,.75,{gameMode:"tiles"}),
      benchmark(2,2,.75,{gameMode:"hill"}),
      benchmark(4,0,.75,{gameMode:"ctf"})
    ]);
  } else if (process.argv.includes("--modes")) {
    await modeIntegration();
    await recoverTerritory();
  } else if (process.argv.includes("--benchmark")) {
    await Promise.all([benchmark(4,0,3),benchmark(2,2,5)]);
  } else {
    await verifyRecovery();
  }
} finally {
  closeClients();
  await worker?.stop();
  await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}

async function expiryTest(){
  const make=()=>connect("/v1/create",{action:"create",name:"Expiry"});
  const host=await make();
  const route="/v1/rooms/"+host.ready.code;
  const expiry=host.snapshot.state.hardExpiresAt;
  assert.ok(expiry>Date.now());
  const [code,reason]=await once(host.socket,"close",{signal:AbortSignal.timeout(70000)});
  assert.equal(code,4004);
  assert.match(reason.toString(),/time limit/i);
  await assert.rejects(connect(route,{action:"resume",token:host.ready.token}),/unavailable|expired|404/i);
  const fresh=await make();
  await leave([fresh]);
  console.log("Passed shortened hard expiry on a real idle room, invalidated resume and fresh admission.");
}

// A local relay adds half the configured RTT to each direction and keeps frame order.
async function networkDelay(){
  const direct="ws://127.0.0.1:"+worker.port;
  for(const scenario of [
    {rtt:50,jitter:0,bytesPerSecond:Infinity},{rtt:100,jitter:15,bytesPerSecond:Infinity},
    {rtt:200,jitter:30,bytesPerSecond:16000},{rtt:350,jitter:45,bytesPerSecond:12000}
  ]){
    const {host,clients,route}=await group(2,0,"medium",{gameMode:"deathmatch"});
    await start(host,clients);
    const guest=clients.pop();
    const token=guest.ready.token;
    guest.close();
    const relay=new WebSocketServer({host:"127.0.0.1",port:0});
    await once(relay,"listening");
    const links=new Set(),timers=new Set();
    relay.on("connection",(incoming,request)=>{
      const upstream=new WebSocket(direct+request.url,{origin:"http://127.0.0.1:8080"});
      links.add(upstream);
      const pipe=(from,to)=>{
        let next=0,index=0;
        from.on("message",(data,binary)=>{
          const now=performance.now();
          const latency=scenario.rtt/2+scenario.jitter*((index++%3)-1);
          next=Math.max(now+latency,next)+data.length/scenario.bytesPerSecond*1000;
          const timer=setTimeout(async()=>{
            timers.delete(timer);
            if(to.readyState===WebSocket.CONNECTING){
              await once(to,"open",{signal:AbortSignal.timeout(4000)}).catch(()=>{});
            }
            if(to.readyState===WebSocket.OPEN)to.send(data,{binary});
          },Math.ceil(next-now));
          timers.add(timer);
        });
        from.on("close",()=>to.close());
        from.on("error",()=>to.close());
      };
      pipe(incoming,upstream);
      pipe(upstream,incoming);
    });
    try{
      setEndpoint("ws://127.0.0.1:"+relay.address().port);
      const slow=await connect(route,{action:"resume",token});
      const id=slow.ready.nextCommand;
      const began=performance.now();
      const [ack,healthy]=await Promise.all([slow.command("bomb"),host.command("right")]);
      const ackMs=performance.now()-began;
      assert.equal(ack.type,"ack");
      assert.equal(healthy.type,"ack");
      assert.ok(ackMs>=scenario.rtt*.66);
      assert.equal((await slow.command("bomb",{},id)).duplicate,true);
      const observed=await slow.state(state=>state.bombs.some(b=>b.owner===slow.ready.slot));
      assert.equal(observed.bombs.filter(b=>b.owner===slow.ready.slot).length,1);
      assert.equal(slow.ready.stateCodec,"delta1");
      slow.close();
      setEndpoint(direct);
      const recovered=await connect(route,{action:"resume",token});
      assert.equal((await recovered.command("bomb",{},id)).duplicate,true);
      await leave([host,recovered]);
      console.log(JSON.stringify({event:"network_delay",rtt:scenario.rtt,jitterOneWay:scenario.jitter,
        bytesPerSecond:Number.isFinite(scenario.bytesPerSecond)?scenario.bytesPerSecond:null,ackMs}));
    }finally{
      setEndpoint(direct);
      for(const timer of timers)clearTimeout(timer);
      for(const client of relay.clients)client.terminate();
      for(const link of links)link.terminate();
      await new Promise(resolve=>relay.close(resolve));
    }
  }
}

async function admissionCap() {
  const make=()=>connect("/v1/create",{action:"create",name:"Capacity"});
  const lobbies=await Promise.all(Array.from({length:16},make));
  assert.equal(new Set(lobbies.map(p=>p.ready.code)).size,16);
  assert.ok(lobbies.every(p=>p.snapshot.state.players.length===1));
  await assert.rejects(make(),/Room creation limit reached/);
  await leave([lobbies.pop()]);
  const another=await make();
  assert.ok(!lobbies.some(p=>p.ready.code===another.ready.code));
  await leave([...lobbies,another]);
  console.log("Passed sixteen concurrent admissions, refusal at the cap and admission after release.");
}

async function verifyRecovery() {
  await integration();
  const {host,clients,route}=await group(2,0,"medium",{victory:2,environment:true,advanced:true});
  await start(host,clients);
  assert.equal((await host.command("bomb")).type,"ack");
  const before=await host.state(state=>state.bombs.length===1);
  const revision=host.snapshot.revision;
  const hostIdentity={...host.ready}, guestIdentity={...clients[1].ready};
  const advanced=await group(2,0,"hard",{advanced:true,environment:true,victory:2});
  await start(advanced.host,advanced.clients);
  const equipped={...advanced.host.ready};
  const witness={...advanced.clients[1].ready};
  closeClients();
  await worker.stop();
  worker=undefined;
  await equipCheckpoint(equipped.code);
  await sleep(2700);
  await boot();
  const returning=await connect(route,{action:"resume",token:hostIdentity.token});
  const guest=await connect(route,{action:"resume",token:guestIdentity.token});
  const result=await returning.state(state=>state.phase==="finished");
  assert.equal(result.seed,before.seed);
  assert.equal(result.winnerSlot,guestIdentity.slot);
  assert.equal(result.bombs.length,0);
  assert.equal(result.scores[guestIdentity.slot],1);
  assert.equal(result.matchComplete,false);
  assert.deepEqual(result.environment,before.environment);
  assert.ok(returning.snapshot.revision>revision);
  assert.equal(returning.ready.nextCommand,hostIdentity.nextCommand);
  await start(returning,[returning,guest]);
  assert.equal((await guest.state(state=>state.roundNumber===2)).scores[guestIdentity.slot],1);
  await leave([returning,guest]);
  console.log("Passed actual SQLite recovery across Wrangler restart, including overdue bomb, environment, score and persisted command sequence.");

  const bomber=await connect(advanced.route,{action:"resume",token:equipped.token});
  const observer=await connect(advanced.route,{action:"resume",token:witness.token});
  assert.ok(bomber.snapshot.state.players.find(player=>player.slot===equipped.slot).throw);
  assert.equal((await bomber.command("bomb")).type,"ack");
  const original=(await observer.state(state=>state.bombs.length===1)).bombs[0];
  assert.ok(original.remote && original.pierce);
  const throwId=bomber.ready.nextCommand;
  assert.equal((await bomber.command("throw")).type,"ack");
  assert.equal((await bomber.command("throw",{},throwId)).duplicate,true);
  const thrown=(await observer.state(state=>state.bombs[0]?.thrown)).bombs[0];
  assert.equal(thrown.id,original.id);
  assert.equal(thrown.due,original.due);
  bomber.close();
  const rejoined=await connect(advanced.route,{action:"resume",token:equipped.token});
  assert.equal(rejoined.snapshot.state.bombs[0].tile,thrown.tile);
  await sleep(260);
  assert.equal((await rejoined.command("remote")).type,"ack");
  await observer.state(state=>state.bombs.length===0 && Object.keys(state.centers).length);
  await sleep(450);
  for (const x of [3,6,8]) {
    assert.equal((await rejoined.command("right")).type,"ack");
    await observer.state(state=>state.players.some(player=>player.slot===equipped.slot && player.x===x));
    await sleep(185);
  }
  await leave([rejoined,observer]);
  console.log("Passed live WS throw, duplicate command protection, reconnect with an armed bomb, remote detonation, ice, portal and conveyor.");

  const ongoing=await group(2,2,"hard");
  const initial=await start(ongoing.host,ongoing.clients);
  ongoing.host.close();
  const remaining=ongoing.clients[1];
  await remaining.state(state=>state.players.some((player,index)=>player.bot &&
    (player.x!==initial.players[index].x || player.y!==initial.players[index].y)));

  const abandoned=await group(2,0);
  await start(abandoned.host,abandoned.clients);
  for(const client of abandoned.clients)client.close();
  await sleep(31500);
  await assert.rejects(connect(abandoned.route,{action:"resume",token:abandoned.host.ready.token}),/404/);
  await remaining.state(state=>state.host===remaining.ready.slot && state.players.every(player=>player.slot!==0));
  await leave([remaining]);
  console.log("Passed abandoned-room cleanup and host transfer after the 30-second disconnect grace, with bots acting during the grace period.");
}


async function deltaRuntime() {
  const {host,route}=await group(1,0,"medium",{humanSlots:2,gameMode:"tiles"});
  const socket=new WebSocket("ws://127.0.0.1:"+worker.port+route,{origin:"http://127.0.0.1:8080"});
  const frames=[];
  let closed;
  const send=(type,data={})=>socket.send(JSON.stringify({v:1,type,...data}));
  socket.on("open",()=>send("hello",{action:"join",name:"Delta pilot",stateCodec:"delta1"}));
  socket.on("message",raw=>frames.push(JSON.parse(raw)));
  socket.on("close",code=>{closed=code;});
  const wait=async fn=>{
    const deadline=Date.now()+19000;
    while(Date.now()<deadline){
      const result=fn();
      if(result)return result;
      await sleep(20);
    }
    assert.fail("Timed out waiting on delta fixture");
  };
  const stateFrames=()=>frames.filter(f=>f.type==="snapshot" || f.type==="delta");
  try{
    const lobby=await wait(()=>stateFrames()[0]);
    const ready=frames.find(f=>f.type==="ready");
    assert.equal(ready.stateCodec,"delta1");
    assert.equal(lobby.type,"snapshot");
    send("seen",{revision:lobby.revision});
    await host.state(s=>s.players.length===2);
    await start(host,[host]);
    const round=await wait(()=>stateFrames()[1]);
    assert.equal(round.type,"snapshot");
    assert.notEqual(round.match,lobby.match);
    const baseline=reconstruct(round,ready.code,ready.stateCodec);
    await host.command("right");
    const moved=await host.state(s=>s.players[0].x===2);
    await sleep(1200);
    send("seen",{revision:round.revision+999});
    assert.equal(stateFrames().length,2);
    send("seen",{revision:round.revision});
    const patch=await wait(()=>stateFrames()[2]);
    assert.equal(patch.type,"delta");
    assert.equal(patch.base,round.revision);
    const movedBase=reconstruct(patch,ready.code,ready.stateCodec,baseline);
    assert.deepEqual(movedBase.state,moved);
    await host.command("bomb");
    await host.state(s=>Object.keys(s.centers).length>0);
    await host.state(s=>Object.keys(s.centers).length===0);
    send("seen",{revision:patch.revision});
    const catchup=await wait(()=>stateFrames()[3]);
    const outstandingAt=Date.now();
    const caught=reconstruct(catchup,ready.code,ready.stateCodec,movedBase);
    assert.ok(caught.cues.some(([kind])=>kind==="blast"));

    send("sync");
    await sleep(1100);
    assert.equal(stateFrames().length,4);
    send("sync",{failed:catchup.revision});
    const recovery=await wait(()=>stateFrames()[4]);
    assert.equal(recovery.type,"snapshot");
    assert.ok(recovery.revision>catchup.revision);
    assert.deepEqual(reconstruct(recovery,ready.code,ready.stateCodec,caught).cues,[]);
    while(!closed && Date.now()-outstandingAt<18000){
      if(socket.readyState===1){
        send("sync",{failed:recovery.revision});
        send("seen",{revision:patch.revision});
      }
      await sleep(1100);
    }
    assert.equal(closed,4008);
    assert.equal(stateFrames().length,5);
    assert.ok(Date.now()-outstandingAt<17500);
    assert.equal(host.socket.readyState,1);
    const resumed=await connect(route,{action:"resume",token:ready.token,stateCodec:"delta1"});
    assert.equal(resumed.snapshot.type,"snapshot");
    await resumed.state(s=>s.players.length===2 && s.phase==="playing");
    assert.equal(resumed.snapshot.state.seed,host.snapshot.state.seed);
    await leave([host,resumed]);
    console.log("Passed mixed codecs, exact base, delayed ACK, missed blast cue, bounded full retry, timeout and full reconnect.");
  }finally{socket.close();}
}

async function writeLegacyOutcomes() {
  const entries=await readdir(join(directory,"storage"),{recursive:true,withFileTypes:true});
  let converted=0;
  for(const entry of entries){
    if(!entry.isFile() || !entry.name.endsWith(".sqlite"))continue;
    const db=new DatabaseSync(join(entry.parentPath,entry.name));
    try{
      if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='checkpoint'").get())continue;
      const row=db.prepare("SELECT data FROM checkpoint WHERE id=1").get();
      if(!row)continue;
      const checkpoint=JSON.parse(row.data);
      for(const [,session] of checkpoint.sessions){
        if(!session.outcomeCount)continue;
        const first=session.last-session.outcomeCount+1;
        session.outcomes=Array.from({length:session.outcomeCount},(_,offset)=>session.rejections?.[first+offset]??null);
        converted++;
        delete session.outcomeCount;
        delete session.rejections;
      }
      db.prepare("UPDATE checkpoint SET data=? WHERE id=1").run(JSON.stringify(checkpoint));
    }finally{db.close();}
  }
  assert.ok(converted>0);
  console.log("Restored a Step 5.5C outcome-array checkpoint for migration testing.");
}

async function resourceCompleted() {
  const {host,clients,route}=await group(2,0,"medium",{duration:60});
  await start(host,clients);
  await clients[1].command("bomb");
  const result=await host.state(state=>state.matchComplete);
  assert.ok(result.matchWinner);
  const tokens=clients.map(client=>client.ready.token);
  closeClients();
  await sleep(150);
  await worker.stop();
  budgetVars.ROOM_ACTIVE_SECONDS="1";
  await boot();
  const resumed=await Promise.all(tokens.map(token=>connect(route,{action:"resume",token})));
  await resumed[0].state(state=>state.resourceNotice);
  await leave([resumed[1]]);
  const surviving=await resumed[0].state(state=>state.players.length===1);
  assert.equal(surviving.matchWinner,result.matchWinner);
  assert.equal(surviving.winner,result.winner);
  assert.deepEqual(surviving.scores,result.scores);
  assert.equal(surviving.seriesStatus,result.seriesStatus);
  await leave([resumed[0]]);
  console.log("Passed resource exhaustion after a completed result, restart and subsequent leave.");
}

async function resourceUnavailable() {
  const invalid=await group(3,0,"medium",{gameMode:"team",duration:60});
  assert.match((await invalid.host.command("start")).error,/two or four participants/);
  await leave(invalid.clients);
  const room=await group(2,0,"medium",{duration:60});
  const response=await room.host.command("start");
  assert.match(response.error,/accounting is unavailable/);
  assert.equal(room.host.snapshot.state.phase,"lobby");
  const duplicate=await room.host.command("start",{},response.id);
  assert.equal(duplicate.error,response.error);
  assert.equal(duplicate.duplicate,true);
  await leave(room.clients);
  console.log("Passed fail-closed start and durable rejection during accounting outage.");
}

async function resourceRuntime() {
  const rooms=await Promise.all([group(2,0,"medium",{duration:60}),group(2,0,"medium",{duration:60})]);
  const races=await Promise.all(rooms.map(room=>room.host.command("start")));
  assert.equal(races.filter(frame=>frame.type==="ack").length,1);
  const allowed=rooms[races.findIndex(frame=>frame.type==="ack")];
  const denied=rooms.find(room=>room!==allowed);
  const rejection=races.find(frame=>frame.type==="error");
  assert.match(rejection.error,/capacity for a match/);
  const gatewayError=await new Promise((resolve,reject)=>{
    const socket=new WebSocket("ws://127.0.0.1:"+worker.port+"/v1/create",{origin:"http://127.0.0.1:8080"});
    socket.once("message",raw=>{resolve(JSON.parse(raw));socket.close();});
    socket.once("error",reject);
    socket.once("close",()=>reject(Error("Gateway closed without resource feedback.")));
  });
  assert.match(gatewayError.error,/Daily estimated multiplayer capacity reached/);
  const deniedGuest=denied.clients[1];
  deniedGuest.close();
  denied.clients[1]=await connect(denied.route,{action:"resume",token:deniedGuest.ready.token});
  assert.equal((await denied.host.command("start",{},rejection.id)).error,rejection.error);

  await allowed.clients[1].command("bomb");
  const finished=await allowed.host.state(state=>state.phase==="finished");
  assert.equal(finished.matchWinner,allowed.host.snapshot.state.players[0].name);
  await Promise.all(allowed.clients.map(client=>client.command("start",{},1)));
  await start(allowed.host,allowed.clients);

  // Restart both real Durable Objects, then trigger the configured emergency
  // room ceiling without waiting for a full load test to consume it.
  const credentials=allowed.clients.map(client=>client.ready.token);
  await sleep(1400);
  closeClients();
  await sleep(150);
  await worker.stop();
  budgetVars.ROOM_ACTIVE_SECONDS="1";
  await boot();
  const resumed=await Promise.all(credentials.map(token=>connect(allowed.route,{action:"resume",token})));
  const limited=await resumed[0].state(state=>state.seriesStatus==="resource-limited");
  assert.equal(limited.matchWinner,null);
  assert.match(limited.resourceNotice,/resource limit/);
  assert.match((await resumed[0].command("start")).error,/resource limit/);
  for(const client of resumed)client.close();
  console.log("Passed real concurrent reservations, denied replay, reconnect, rematch, restart and resource-limited result.");
}

async function outcomeStorage() {
  const {host,clients,route}=await group(4,0);
  const code=host.ready.code;
  const tokens=clients.map(client=>client.ready.token);
  async function inspect(stage, expected, full=false) {
    const files=await readdir(join(directory,"storage"),{recursive:true,withFileTypes:true});
    for(const entry of files){
      if(!entry.isFile() || !entry.name.endsWith(".sqlite"))continue;
      const db=new DatabaseSync(join(entry.parentPath,entry.name),{readOnly:true});
      try{
        if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='checkpoint'").get())continue;
        const row=db.prepare("SELECT data FROM checkpoint WHERE id=1").get();
        if(!row)continue;
        const data=JSON.parse(row.data);
        if(data.code!==code)continue;
        assert.deepEqual(data.sessions.map(([token])=>tokens.indexOf(token)).sort(),expected);
        const counts=data.sessions.map(([,session])=>session.outcomeCount??session.outcomes?.length??0);
        assert.ok(counts.every(count=>count<=32 && (!full || count===32)));
        for(const [,session] of data.sessions){
          delete session.outcomeCount;
          delete session.rejections;
          delete session.outcomes;
        }
        console.log(JSON.stringify({event:"outcome_checkpoint",stage,sessions:counts.length,counts,
          bytes:Buffer.byteLength(row.data),outcomeBytes:Buffer.byteLength(row.data)-Buffer.byteLength(JSON.stringify(data))}));
        return;
      }finally{db.close();}
    }
    assert.fail("Could not locate persisted room");
  }
  for(let round=0;round<3;round++){
    await start(host,clients);
    for(let step=0;step<40;step++){
      await Promise.all(clients.map(client=>client.command("left")));
      await sleep(65);
    }
    await inspect("round-"+(round+1),[0,1,2,3],true);
    // Arm three fuses in place and let the fourth pilot win the round.
    await Promise.all(clients.slice(1).map(client=>client.command("bomb")));
    await host.state(state=>state.phase==="finished");
  }
  clients[3].close();
  clients[3]=await connect(route,{action:"resume",token:tokens[3]});
  await inspect("resumed",[0,1,2,3],true);
  await leave([clients[2]]);
  await inspect("explicit-leave",[0,1,3],true);
  clients[3].close();
  await host.wait(()=>host.snapshot.state.players.length===2,35000);
  await inspect("expired",[0,1],true);
  await leave(clients.slice(0,2));
}

// Seed only the disposable SQLite fixture. Commands still travel over the real
// WebSocket and are validated by the same room and engine used in production.
async function equipCheckpoint(code) {
  const entries=await readdir(join(directory,"storage"),{recursive:true,withFileTypes:true});
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".sqlite")) continue;
    const db=new DatabaseSync(join(entry.parentPath,entry.name));
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='checkpoint'").get()) continue;
      const checkpoint=db.prepare("SELECT data FROM checkpoint WHERE id=1").get();
      if (!checkpoint) continue;
      const saved=JSON.parse(checkpoint.data);
      if (saved.code!==code) continue;
      const player=saved.room.players.find(p=>p.slot===saved.room.host);
      Object.assign(player,{throw:true,remote:true,pierce:true,facing:"right"});
      const row=saved.room.size;
      for(let x=2;x<=8;x++)saved.room.field[row+x]=0;
      Object.assign(saved.room.environment,{
        [row+2]:{kind:"ice"},
        [row+4]:{kind:"portal",exit:row+6},
        [row+6]:{kind:"portal",exit:row+4},
        [row+7]:{kind:"conveyor",dx:1,dy:0}
      });
      db.prepare("UPDATE checkpoint SET data=? WHERE id=1").run(JSON.stringify(saved));
      return;
    } finally {db.close();}
  }
  throw new Error("Could not locate the disposable room checkpoint.");
}


async function recoverTerritory() {
  const {host,clients,route}=await group(2,0,"medium",{gameMode:"tiles"});
  await start(host,clients);
  assert.equal((await host.command("right")).type,"ack");
  const claimed=await clients[1].state(state=>state.objective.points[host.ready.slot]===1);
  const identity={...host.ready}, guest={...clients[1].ready};
  closeClients();
  await worker.stop();
  await boot();
  const owner=await connect(route,{action:"resume",token:identity.token});
  const other=await connect(route,{action:"resume",token:guest.token});
  assert.deepEqual(owner.snapshot.state.objective.territory,claimed.objective.territory);
  assert.equal(owner.ready.nextCommand,identity.nextCommand);
  assert.equal((await owner.command("right",{},identity.nextCommand-1)).duplicate,true);
  assert.equal(owner.snapshot.state.objective.points[identity.slot],1);
  await leave([owner,other]);
  console.log("Passed SQLite restart recovery and duplicate protection for territory scores.");
}

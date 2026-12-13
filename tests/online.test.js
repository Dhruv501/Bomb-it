import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {unstable_dev} from "wrangler";
import WebSocket from "ws";
import {closeClients,connect,leave,setEndpoint} from "./multiplayer.integration.js";

const origin="http://127.0.0.1:8080";
const storage=await mkdtemp(join(tmpdir(),"fuse-mvp-"));
process.env.WRANGLER_SEND_METRICS="false";
process.env.FUSE_CODEC="delta1";
const holds=new Set();
let worker;
try{
  worker=await unstable_dev("multiplayer-worker.js",{
    config:"wrangler.toml",ip:"127.0.0.1",port:0,local:true,inspect:false,persistTo:storage,
    vars:{APPROVED_ORIGINS:origin,MAX_ACTIVE_ROOMS:"4",ROOMS_PER_IP_PER_MINUTE:"20"},
    experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  const http="http://127.0.0.1:"+worker.port;
  const ws=http.replace("http:","ws:");
  setEndpoint(ws);
  const fetchRooms=source=>fetch(http+"/v1/directory",{headers:{origin:source}});
  async function listed(predicate){
    for(let i=0;i<9;i++){
      const response=await fetchRooms(origin);
      assert.equal(response.status,200);
      assert.equal(response.headers.get("access-control-allow-origin"),origin);
      const rooms=await response.json();
      if(predicate(rooms))return rooms;
      await sleep(450);
    }
    assert.fail("Expected directory state");
  }
  async function hold(mode){
    const socket=new WebSocket(ws+"/v1/quick?mode="+mode,{origin});
    holds.add(socket);
    await once(socket,"open",{signal:AbortSignal.timeout(5000)});
    return socket;
  }

  assert.equal((await fetchRooms("https://example.invalid")).status,403);
  const privateRoom=await connect("/v1/create",{action:"create",lobbyMvp:true,name:"Private host"});
  const began=performance.now();
  const host=await connect("/v1/create",{action:"create",visibility:"public",lobbyMvp:true,name:"Public host",duration:60});
  const code=host.ready.code;
  const rooms=await listed(rows=>rows.some(room=>room.code===code));
  assert.ok(rooms.every(room=>room.code!==privateRoom.ready.code));
  assert.deepEqual(Object.keys(rooms.find(room=>room.code===code)).sort(),["arenaSize","bots","code","gameMode","humans","slots","status"]);
  const createAndListMs=performance.now()-began;
  const listStart=performance.now();
  const cached=await Promise.all(Array.from({length:4},()=>fetchRooms(origin)));
  for(const response of cached)assert.equal(response.status,200);
  const fourCachedReadsMs=performance.now()-listStart;

  const cancelled=await hold("classic");
  cancelled.close();
  await once(cancelled,"close");
  console.log("Cancelled handshake closed.");
  const pending=await hold("classic");
  let expiredWelcome=false;
  pending.on("message",raw=>{if(JSON.parse(raw).type==="ready")expiredWelcome=true;});
  const direct=new WebSocket(ws+"/v1/rooms/"+code,{origin});
  holds.add(direct);
  await once(direct,"open");
  direct.send(JSON.stringify({v:1,type:"hello",action:"join",name:"Racing pilot"}));
  const [rejected]=await once(direct,"message",{signal:AbortSignal.timeout(5000)});
  assert.match(JSON.parse(rejected).error,/full/i);
  console.log("Direct join respected the outstanding Quick Play hold.");
  await sleep(5100);
  if(pending.readyState===WebSocket.OPEN)
    pending.send(JSON.stringify({v:1,type:"hello",action:"quick",name:"Expired claimant"}));

  const race=performance.now();
  const contenders=await Promise.all([
    connect("/v1/quick?mode=classic",{action:"quick",name:"Jade"}),
    connect("/v1/quick?mode=classic",{action:"quick",name:"Cyan"})
  ]);
  const existing=contenders.filter(client=>client.ready.code===code);
  assert.equal(existing.length,1);
  assert.equal(expiredWelcome,false);
  console.log("Expired hold could not authenticate and its slot was available.");
  const [guest]=existing;
  const fallback=contenders.find(client=>client!==guest);
  assert.notEqual(fallback.ready.code,privateRoom.ready.code);
  assert.ok(await fallback.state(s=>s.visibility==="public" && s.players.length===1));
  const quickRaceMs=performance.now()-race;

  assert.equal((await host.command("start")).type,"error");
  assert.equal((await guest.command("configure",{botCount:2})).type,"error");
  await sleep(270);
  assert.equal((await guest.command("ready")).type,"ack");
  await host.state(s=>s.players.some(p=>p.slot===guest.ready.slot && p.ready && p.connected));
  assert.equal((await host.command("configure",{botCount:1})).type,"ack");
  await host.state(s=>s.players.some(p=>p.slot===guest.ready.slot && !p.ready));
  await sleep(270);
  assert.equal((await guest.command("ready")).type,"ack");
  await sleep(270);
  assert.equal((await host.command("start")).type,"ack");
  const started=await host.state(s=>s.phase==="playing");
  assert.equal(started.players.filter(p=>p.bot).length,1);
  assert.equal((await host.command("start",{},host.ready.nextCommand-1)).duplicate,true);

  await leave([host]);
  await guest.state(s=>s.host===guest.ready.slot);
  const resumedToken=guest.ready.token;
  guest.close();
  await once(guest.socket,"close");
  const resumed=await connect("/v1/rooms/"+code,{action:"resume",token:resumedToken});
  assert.equal(resumed.ready.slot,guest.ready.slot);

  await sleep(300);
  assert.equal((await fallback.command("configure",{botCount:1})).type,"ack");
  await sleep(270);
  assert.equal((await fallback.command("start")).type,"ack");
  await fallback.state(s=>s.phase==="playing" && s.players.some(p=>p.bot));
  const byCode=await connect("/v1/rooms/"+privateRoom.ready.code,{action:"join"});
  assert.equal(byCode.ready.code,privateRoom.ready.code);
  const last=await connect("/v1/create",{action:"create"});
  const refused=new WebSocket(ws+"/v1/quick?mode=coins",{origin});
  holds.add(refused);
  const [unavailable]=await once(refused,"message",{signal:AbortSignal.timeout(5000)});
  assert.equal(JSON.parse(unavailable).status,503);
  await leave([byCode,privateRoom,resumed,fallback,last]);
  await listed(rows=>rows.length===0);
  console.log(JSON.stringify({event:"online_mvp",createAndListMs,fourCachedReadsMs,quickRaceMs,
    fetchRoomMetadataFields:Object.keys(rooms[0]).length,listedRooms:rooms.length,boundedClaims:true,
    directoryBytes:Buffer.byteLength(JSON.stringify(rooms)),timeouts:0}));
}finally{
  for(const socket of holds)socket.terminate();
  closeClients();
  await worker?.stop();
  await rm(storage,{recursive:true,force:true,maxRetries:6,retryDelay:250});
}

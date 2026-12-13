import assert from "node:assert/strict";
import WebSocket from "ws";
import {setTimeout as sleep} from "node:timers/promises";
import {newRoom,update,simulate,publicState} from "../game.js";
import {connect,group,start,leave} from "./multiplayer.integration.js";

const t=100000;
const apply=(room,action,token,at=t,settings={})=>update(room,{action,token,...settings},at,undefined,{trackPresence:false});
function series(mode){
  const room=newRoom("online",false,{gameMode:mode,humanSlots:4,botCount:0,victory:5});
  for(let i=0;i<4;i++)update(room,{action:"join",name:"P"+i},t,()=>""+i);
  assert.equal(apply(room,"start","0").error,undefined);
  return room;
}
export function rosterRegression(){
  for(const mode of ["team","ctf"]){
    const room=series(mode);
    apply(room,"leave","0",t+10);
    assert.equal(room.host,1);
    assert.equal(room.phase,"playing");
    if(mode==="team"){
      for(const p of room.players)if(p.team===0)p.alive=false;
      simulate(room,t+20);
    }else simulate(room,room.endsAt);
    assert.equal(publicState(room,undefined,room.finishedAt).seriesStatus,"incomplete");
    assert.equal(room.matchWinner,null);
    const scores={...room.scores};
    const restored=JSON.parse(JSON.stringify(room));
    assert.ok(apply(restored,"reopen","2",room.finishedAt+1).error);
    assert.equal(apply(restored,"reopen","1",room.finishedAt+2).error,undefined);
    assert.equal(restored.phase,"lobby");
    assert.deepEqual(restored.scores,scores);
    assert.ok(apply(restored,"start","1",room.finishedAt+3).error);
    assert.equal(apply(restored,"configure","1",room.finishedAt+4,{humanSlots:3,botCount:1}).error,undefined);
    assert.equal(apply(restored,"start","1",room.finishedAt+5).error,undefined);
    assert.equal(restored.players.length,4);
    assert.deepEqual(restored.scores,{});
  }
  const intermission=series("team");
  for(const p of intermission.players)if(p.team===1)p.alive=false;
  simulate(intermission,t+5);
  apply(intermission,"leave","3",t+6);
  apply(intermission,"leave","2",t+7);
  assert.equal(intermission.seriesStatus,"incomplete");
  assert.deepEqual(intermission.scores,{team0:1});
  const valid=series("team");
  apply(valid,"leave","0",t+1);
  apply(valid,"leave","3",t+2);
  valid.players.find(p=>p.slot===2).alive=false;
  simulate(valid,t+3);
  assert.equal(valid.seriesStatus,undefined);
  assert.equal(apply(valid,"start","1",t+4).error,undefined);
  assert.deepEqual(valid.players.map(p=>[p.slot,p.team]),[[1,1],[2,0]]);
  const lastFlagPilot=series("ctf");
  for(const token of ["1","2","3"])apply(lastFlagPilot,"leave",token,t+10);
  assert.equal(lastFlagPilot.seriesStatus,"incomplete");
  assert.equal(lastFlagPilot.matchWinner,null);
  assert.deepEqual(lastFlagPilot.scores,{});
  const completed=series("team");
  for(let round=0;round<5;round++){
    const at=t+20+round*20;
    for(const player of completed.players)if(player.team===1)player.alive=false;
    simulate(completed,at);
    if(round<4)assert.equal(apply(completed,"start","0",at+1).error,undefined);
  }
  assert.equal(completed.matchWinner,"Team 1");
  for(const token of ["0","1","2"])apply(completed,"leave",token,t+140);
  assert.equal(completed.seriesStatus,undefined,"leaving after a completed series must preserve its result");
  assert.equal(completed.matchWinner,"Team 1");
  const overtime=series("team");
  for(const player of overtime.players)if(player.team===1)player.alive=false;
  simulate(overtime,t+8);
  overtime.hardExpiresAt=t+60000;
  assert.equal(apply(overtime,"start","0",t+9).error,undefined);
  assert.equal(overtime.seriesStatus,"incomplete");
  assert.match(overtime.seriesReason,/time budget/);
  assert.deepEqual(overtime.scores,{team0:1});
  console.log("Passed Team Battle and CTF incomplete-series recovery");
}
export async function replayRegression(restart){
  const {host,clients,route}=await group(2,0);
  let guest=clients[1];
  const rejected=guest.ready.nextCommand;
  const original=await guest.command("start");
  assert.equal(original.type,"error");
  const accepted=guest.ready.nextCommand;
  assert.equal((await guest.command("right")).type,"ack");
  const duplicate=await guest.command("start",{},rejected);
  assert.equal(duplicate.type,"error");
  assert.equal(duplicate.error,original.error);
  assert.equal(duplicate.duplicate,true);
  await sleep(260);
  assert.equal((await guest.command("start")).type,"error");
  assert.equal((await guest.command("right",{},accepted)).duplicate,true);
  const token=guest.ready.token;
  if(restart){
    const hostToken=host.ready.token;
    host.close();guest.close();
    await restart();
    const recovered=await connect(route,{action:"resume",token:hostToken});
    guest=await connect(route,{action:"resume",token});
    assert.equal((await guest.command("start",{},rejected)).type,"error");
    assert.equal((await guest.command("right",{},accepted)).type,"ack");
    for(let i=0;i<33;i++){
      await sleep(65);
      assert.equal((await guest.command("right")).type,"ack");
    }
    const stale=await guest.command("start",{},rejected);
    assert.equal(stale.type,"error");
    assert.equal(stale.code,"STALE_COMMAND");
    await leave([recovered,guest]);
  }else await leave([host,guest]);
  console.log("Passed exact accepted and rejected replay outcomes");
}
export async function seriesRuntimeRegression(restart) {
  const {host,clients,route}=await group(4,0,"medium",{gameMode:"team",victory:5});
  await start(host,clients);
  const remote=clients[3];
  await Promise.all([clients[1].command("bomb"),remote.command("bomb")]);
  remote.close();
  await host.state(state=>state.phase==="finished");
  const waiting=await host.command("start");
  assert.match(waiting.error,/reconnect/);
  assert.equal(host.snapshot.state.seriesStatus,undefined);
  clients[3]=await connect(route,{action:"resume",token:remote.ready.token});
  await sleep(260);
  await start(host,clients);
  await Promise.all([host.command("bomb"),clients[2].command("bomb")]);
  host.close();
  await clients[1].state(state=>state.phase==="finished");
  await clients[1].wait(()=>clients[1].snapshot.state.seriesStatus==="incomplete",34000);
  assert.equal(clients[1].snapshot.state.host,clients[1].ready.slot);
  assert.deepEqual(clients[1].snapshot.state.scores,{team0:1,team1:1});
  const tokens=clients.slice(1).map(client=>client.ready.token);
  for(const client of clients.slice(1))client.close();
  await restart();
  const remaining=await Promise.all(tokens.map(token=>connect(route,{action:"resume",token})));
  const newHost=remaining[0];
  assert.equal(newHost.snapshot.state.seriesStatus,"incomplete");
  assert.equal(newHost.snapshot.state.matchWinner,null);
  assert.equal((await remaining[1].command("reopen")).type,"error");
  assert.equal((await newHost.command("reopen")).type,"ack");
  await newHost.state(state=>state.phase==="lobby");
  const newcomer=await connect(route,{action:"join",name:"New pilot"});
  await sleep(260);
  await start(newHost,[...remaining,newcomer]);
  assert.deepEqual(newHost.snapshot.state.scores,{});
  await leave([...remaining,newcomer]);
  console.log("Passed real Team Battle grace, resume, expiry, host transfer, restart, and fresh match");
}

export async function deliveryRegression(port){
  const {host,route}=await group(1,0,"medium",{humanSlots:3});
  function raw(name, token){
    const socket=new WebSocket("ws://127.0.0.1:"+port+route,{origin:"http://127.0.0.1:8080"});
    const messages=[];
    const send=(type,fields={})=>socket.send(JSON.stringify({v:1,type,...fields}));
    const client={socket,messages,send};
    socket.on("message",data=>messages.push(JSON.parse(data)));
    socket.on("error",error=>{client.error=error;});
    socket.on("close",code=>{client.closed=code;});
    socket.on("open",()=>send("hello",{...(token?{action:"resume",token}:{action:"join",name}),stateCodec:process.env.FUSE_CODEC}));
    return client;
  }
  const bad=raw("Slow"), good=raw("Also slow");
  const snaps=p=>p.messages.filter(m=>m.type==="snapshot" || m.type==="delta");
  try{
    await host.state(s=>s.players.length===3);
    await sleep(100);
    const first=snaps(bad)[0].revision;
    for(let k=0;k<3;k++){
      bad.send("sync");
      bad.send("seen",{revision:first+100000});
      await sleep(1050);
    }
    assert.equal(snaps(bad).length,1,"sync must not replace a snapshot while awaiting its ACK");
    good.send("sync");
    good.send("seen",{revision:snaps(good)[0].revision});
    await sleep(200);
    assert.equal(snaps(good).length,2);
    good.send("seen",{revision:snaps(good)[1].revision});
    await start(host,[host]);
    for(let i=0;i<14&&!bad.closed;i++){
      bad.send("sync");
      await sleep(1050);
    }
    assert.equal(bad.closed,4008);
    assert.equal(host.socket.readyState,1);
    const resumed=await connect(route,{action:"resume",token:bad.messages.find(m=>m.type==="ready").token});
    assert.ok(resumed.snapshot.state);
    await leave([resumed,host]);
  } finally {bad.socket.close();good.socket.close();}
  console.log("Passed bounded snapshot ACK progress and reconnect");
}

if(process.argv.includes("--roster"))rosterRegression();

import {reconstruct} from "../state-sync.js";
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
import WebSocket from "ws";
import {pathToFileURL} from "node:url";

let endpoint = process.env.FUSE_TEST_WS || "ws://127.0.0.1:8787";
const origin = process.env.FUSE_TEST_ORIGIN || "http://127.0.0.1:8080";
const name = slot => "Pilot "+slot;

class Client {
  constructor(route, hello, clientOrigin=origin) {
    this.socket = new WebSocket(endpoint+route,{origin:clientOrigin});
    this.messages = [];
    this.stats = {sent:0,received:0,snapshotBytes:0,maxSnapshot:0,snapshots:0,commands:0,ackMs:0,maxAckMs:0};
    this.socket.on("error",error=>{this.error=error;});
    this.socket.on("close",(code,reason)=>{this.closed={code,reason:reason.toString()};});
    this.socket.on("open",()=>this.send({type:"hello",stateCodec:process.env.FUSE_CODEC,...hello}));
    this.socket.on("message",raw=>{
      const arrival=this.observeFrame?performance.now():0;
      const message=JSON.parse(raw);
      this.observeFrame?.(message,arrival);
      this.stats.received++;
      this.messages.push(message);
      if (message.type==="ready") this.ready=message;
      if (message.type==="snapshot" || message.type==="delta") {
        const began=performance.now();
        const next=reconstruct(message,this.ready.code,this.ready.stateCodec,this.received);
        assert.ok(next);
        this.received=next;
        this.stats.reconstructMs=(this.stats.reconstructMs??0)+performance.now()-began;
        assert.ok(!this.snapshot || this.snapshot.revision<=message.revision);
        assert.equal(Object.hasOwn(next.state,"hidden"),false);
        assert.equal(Object.hasOwn(next.state.players[0],"token"),false);
        this.snapshot={...message,state:next.state};
        this.stats.snapshots++;
        this.stats.snapshotBytes+=raw.length;
        this.stats.maxSnapshot=Math.max(this.stats.maxSnapshot,raw.length);
        this.send({type:"seen",revision:message.revision});
      }
    });
  }
  send(message) {
    const data=JSON.stringify({v:1,...message});
    this.stats.sent++;
    this.stats.sentBytes=(this.stats.sentBytes??0)+Buffer.byteLength(data);
    if(this.observeSend)this.observeSend(message,performance.now());
    this.socket.send(data);
  }
  async wait(predicate, deadline=8000) {
    const until=Date.now()+deadline;
    while (Date.now()<until) {
      if (this.error) throw this.error;
      const result=predicate();
      if (result) return result;
      if (this.closed) throw new Error("Connection closed ("+this.closed.code+"): "+this.closed.reason);
      await sleep(15);
    }
    throw new Error("Timed out waiting on "+(this.ready?.code ?? "handshake")+"; recent types "+this.messages.slice(-5).map(m=>m.type));
  }
  async command(action, settings={}, id=this.ready.nextCommand) {
    const offset=this.messages.length;
    const start=performance.now();
    this.send({type:"command",action,id,...settings});
    const reply=await this.wait(()=>this.messages.slice(offset).find(message=>message.id===id))
      .catch(error=>{throw new Error(action+" #"+id+": "+error.message,{cause:error});});
    if (id===this.ready.nextCommand) this.ready.nextCommand++;
    const elapsed=performance.now()-start;
    this.stats.commands++;
    this.stats.ackMs+=elapsed;
    this.stats.maxAckMs=Math.max(this.stats.maxAckMs,elapsed);
    return reply;
  }
  state(predicate) { return this.wait(()=>this.snapshot?.state && predicate(this.snapshot.state) && this.snapshot.state); }
  close() {this.socket.close();}
}

const active = new Set();
export function setEndpoint(address) { endpoint = address; }
export function closeClients() { for (const client of active) client.close(); active.clear(); }
export {connect, group, start, leave, integration, benchmark};
async function connect(route, hello) {
  const client=new Client(route,hello);
  active.add(client);
  client.socket.once("close",()=>active.delete(client));
  await client.wait(()=>client.ready && client.snapshot,Number(process.env.FUSE_TEST_HANDSHAKE_MS??8000));
  return client;
}
async function group(humans, botCount, difficulty="medium", extra={}) {
  const host=await connect("/v1/create",{action:"create",name:name(0),humanSlots:humans,botCount,difficulty,arenaSize:"large",...extra});
  const route="/v1/rooms/"+host.ready.code;
  const clients=[host];
  for(let i=1;i<humans;i++) clients.push(await connect(route,{action:"join",name:name(i)}));
  return {host,route,clients};
}
async function start(host, clients, size=17) {
  const started=await host.command("start");
  assert.equal(started.type,"ack",started.error);
  const states=await Promise.all(clients.map(client=>client.state(state=>state.phase==="playing")));
  assert.ok(states.every(state=>state.size===size && state.seed===states[0].seed && JSON.stringify(state.field)===JSON.stringify(states[0].field)));
  return states[0];
}
async function leave(clients) {
  await Promise.all(clients.map(async client=>{
    if (client.socket.readyState===1) {
      try { assert.equal((await client.command("leave")).type,"ack"); }
      finally {client.close();}
    }
  }));
}

async function benchmark(humans,bots,minutes,settings={}) {
  const {host,clients}=await group(humans,bots,"hard",process.env.FUSE_ARCADE_BENCHMARK==="1"?
    {advanced:true,environment:true,victory:3}:settings);
  await start(host,clients);
  const began=Date.now();
  let rounds=1, cycles=0;
  while(Date.now()-began<minutes*60000) {
    const board=host.snapshot.state;
    if(board.phase==="finished") {
      await host.command("start");
      await host.state(state=>state.phase==="playing");
      rounds++;
    } else {
      await Promise.all(clients.map(async client=>{
        const state=client.snapshot.state;
        const player=state.players.find(p=>p.slot===client.ready.slot);
        if(!player?.alive || state.phase!=="playing")return;
        const moves=["right","down","left","up"];
        if(cycles%15===0)await client.command("bomb");
        else await client.command(moves[(cycles+player.slot)%4]);
      }));
    }
    cycles++;
    await sleep(200);
  }
  const totals={};
  for(const client of clients) {
    for(const [key,value] of Object.entries(client.stats)) totals[key]=key.startsWith("max") ?
      Math.max(totals[key]??0,value) : (totals[key]??0)+value;
  }
  console.log(JSON.stringify({benchmark:{gameMode:settings.gameMode??"classic",humans,bots,minutes,elapsedMs:Date.now()-began,rounds,cycles,...totals,
    meanObservedAckMs:totals.ackMs/totals.commands}}));
  await leave(clients);
}
export async function modeIntegration() {
  for(const gameMode of ["team","deathmatch","coins","tiles","hill","survival","ctf"]){
    const bots=["team","ctf","survival"].includes(gameMode)?2:0;
    const {host,clients,route}=await group(2,bots,"medium",{gameMode});
    const initial=await start(host,clients);
    assert.equal(initial.settings.gameMode,gameMode);
    assert.ok(initial.objective);
    const identity={...host.ready};
    host.close();
    const resumed=await connect(route,{action:"resume",token:identity.token});
    assert.equal(resumed.snapshot.state.seed,initial.seed);
    assert.equal(resumed.snapshot.state.settings.gameMode,gameMode);
    assert.deepEqual(resumed.snapshot.state.objective,initial.objective);
    await leave([resumed,clients[1]]);
  }
  console.log("Passed all seven objective modes over real local WebSockets, including reconnect.");
}

async function integration() {
  const two=await group(2,2,"hard");
  const three=await group(3,0);
  const four=await group(4,0);
  assert.notEqual(two.host.ready.code,three.host.ready.code);
  const denied=new Client(two.route,{action:"join"},"https://invalid.example");
  await sleep(150);
  assert.match(denied.error.message,/403/);
  assert.equal((await three.clients[1].command("start")).type,"error");
  assert.equal((await two.host.command("configure",{humanSlots:2,botCount:2,arenaSize:"normal",difficulty:"hard"})).type,"ack");
  await two.clients[1].state(state=>state.settings.arenaSize==="normal");
  const wrongToken=new Client(three.route,{action:"resume",token:two.host.ready.token});
  active.add(wrongToken);
  await wrongToken.wait(()=>wrongToken.messages.find(message=>message.type==="error"));
  await sleep(260);
  const initial=await start(two.host,two.clients,11);
  await start(three.host,three.clients);
  await start(four.host,four.clients);
  assert.equal(initial.players.filter(player=>player.bot).length,2);
  assert.ok(await two.host.state(state=>state.players.some((player,i)=>player.bot &&
    (player.x!==initial.players[i].x || player.y!==initial.players[i].y))));
  const bombId=two.host.ready.nextCommand;
  assert.equal((await two.host.command("bomb")).type,"ack");
  assert.equal((await two.host.command("bomb",{},bombId)).duplicate,true);
  assert.equal((await two.host.state(state=>state.bombs.length===1)).bombs.length,1);
  const blast=await two.clients[1].state(state=>state.players.some(player=>player.slot===0&&!player.alive));
  assert.ok(Object.keys(blast.centers).length);
  assert.equal(three.host.snapshot.state.players.length,3);
  const invalidOffset=three.host.messages.length;
  three.host.socket.send("x".repeat(1025));
  assert.match((await three.host.wait(()=>three.host.messages.slice(invalidOffset)
    .find(message=>message.type==="error"))).error,/1 KiB/);
  const gapOffset=three.host.messages.length;
  three.host.send({type:"command",action:"bomb",id:three.host.ready.nextCommand+1});
  assert.match((await three.host.wait(()=>three.host.messages.slice(gapOffset)
    .find(message=>message.type==="error"))).error,/sequence gap/);
  const previous=two.host.ready;
  two.host.close();
  const resumed=await connect(two.route,{action:"resume",token:previous.token});
  assert.equal(resumed.ready.slot,previous.slot);
  assert.equal(resumed.ready.nextCommand,previous.nextCommand);
  const beforeSync=resumed.stats.snapshots;
  resumed.send({type:"sync"});
  await resumed.wait(()=>resumed.stats.snapshots>beforeSync);
  await resumed.state(state=>state.players.length===4);
  const replacement=await connect(two.route,{action:"resume",token:previous.token});
  await replacement.wait(()=>resumed.closed);
  assert.equal(resumed.closed.code,4001);
  await leave([replacement]);
  await two.clients[1].state(state=>state.host===1);
  for(const group of [three,four]) {
    const players=group.clients;
    await Promise.all(players.slice(0,-1).map(client=>client.command("bomb")));
    const winner=await players.at(-1).state(state=>state.phase==="finished");
    assert.equal(winner.winnerSlot,players.at(-1).ready.slot);
    const old=players[0].snapshot.state.seed;
    await start(players[0],players);
    assert.notEqual(players[0].snapshot.state.seed,old);
    await leave(players);
  }
  await leave([two.clients[1]]);
  console.log("Passed local SQLite Durable Objects with two, three and four humans, mixed bots, matching boards, idle blasts, duplicate IDs, reconnect, room isolation, host transfer and rematches.");
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) try {
  if (process.argv.includes("--benchmark")) await Promise.all([benchmark(4,0,3),benchmark(2,2,5)]);
  else await integration();
} finally {
  closeClients();
}

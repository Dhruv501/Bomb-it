import assert from "node:assert/strict";
import http from "node:http";
import {once} from "node:events";
import {listen} from "../local.js";
import {newRoom,update,publicState,generateArena,validArena} from "../game.js";

import {mkdtempSync,readdirSync,unlinkSync,rmdirSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {roomStore} from "../storage.js";
const directory=mkdtempSync(join(tmpdir(),"fuse-test-"));
let now = 100000;
const server = listen(0,"127.0.0.1",()=>now,directory);
await once(server,"listening");
const port = server.address().port;
function request(body) {
  return new Promise((resolve,reject)=>{
    const req=http.request({port,hostname:"127.0.0.1",method:body?"POST":"GET",path:body?"/room":"/"},res=>{
      let data="";
      res.on("data",chunk=>data+=chunk);
      res.on("end",()=>resolve({status:res.statusCode,data:body?JSON.parse(data):data}));
    });
    req.on("error",reject);
    req.end(body?JSON.stringify(body):undefined);
  });
}
try {
  assert.match((await request()).data,/<title>Fuse Circuit/);
  const {data:host}=await request({action:"create",name:"Nova"});
  const {code}=host;
  const {data:guest}=await request({action:"join",code,name:"Echo"});
  const act=(action,token=host.token)=>request({action,code,token});
  assert.equal((await act("start",guest.token)).status,409);
  assert.equal((await act("state","invalid")).status,403);
  assert.equal((await act("start")).data.state.phase,"playing");
  await Promise.all([act("bomb"),act("left",guest.token)]);
  assert.equal((await act("state")).data.state.bombs.length,1);
  assert.equal((await act("state")).data.state.players[1].x,8);
  now+=2500;
  const finish=(await act("state",guest.token)).data.state;
  assert.equal(finish.winner,"Echo");
  assert.equal(finish.phase,"finished");
  assert.equal((await act("start")).data.state.phase,"playing");
  await act("leave");
  const remaining=(await act("state",guest.token)).data.state;
  assert.equal(remaining.host,guest.state.you);
  assert.equal(remaining.winner,"Echo");

  const {data:series}=await request({action:"create",name:"Series",victory:2,advanced:true,environment:true});
  const {data:challenger}=await request({action:"join",code:series.code,name:"Challenger"});
  const seriesAction=(action,token=series.token)=>request({code:series.code,token,action});
  const initialized=(await seriesAction("start")).data.state;
  assert.equal(initialized.roundNumber,1);
  assert.ok(Object.values(initialized.environment).some(feature=>feature.kind==="portal"));
  assert.equal((await seriesAction("remote")).status,409);
  const seriesStore=roomStore(directory);
  const seriesEntry=seriesStore.read(series.code);
  const seriesState=JSON.parse(seriesEntry.state);
  Object.assign(seriesState.players[0],{throw:true,remote:true,facing:"right"});
  for(let tile=13;tile<=16;tile++)seriesState.field[tile]=0;
  assert.equal(seriesStore.write(series.code,seriesEntry.revision,seriesState,now+3600000),true);
  const armed=(await seriesAction("bomb")).data.state.bombs[0];
  assert.equal(armed.due-now,8000);
  assert.equal((await seriesAction("throw")).data.state.bombs[0].tile,16);
  assert.equal((await seriesAction("remote")).data.state.bombs.length,0);
  // Return to the original tile and let an ordinary round finish over the same HTTP API.
  const current=seriesStore.read(series.code);
  const prepared=JSON.parse(current.state);
  prepared.players[0].remote=false;
  prepared.recovering=[];
  assert.equal(seriesStore.write(series.code,current.revision,prepared,now+3600000),true);
  await seriesAction("bomb");
  now+=2500;
  const scored=(await seriesAction("state",challenger.token)).data.state;
  assert.equal(scored.scores[challenger.state.you],1);
  assert.equal(scored.matchComplete,false);
  assert.equal((await seriesAction("start")).data.state.roundNumber,2);

  for(const gameMode of ["team","deathmatch","coins","tiles","hill","survival","ctf"]){
    const {data:owner}=await request({action:"create",gameMode,botCount:gameMode==="survival"?2:0});
    await request({action:"join",code:owner.code});
    const started=await request({action:"start",code:owner.code,token:owner.token});
    assert.equal(started.status,200);
    assert.equal(started.data.state.settings.gameMode,gameMode);
    assert.ok(started.data.state.objective);
  }
  const {data:solo}=await request({action:"solo",name:"Solo",botCount:1});
  assert.equal(solo.state.mode,"solo");
  assert.equal(solo.state.players.filter(p=>p.bot).length,1);
  assert.equal((await request({action:"join",code:solo.code,name:"Intruder"})).status,409);
  assert.equal((await request({action:"state",code:solo.code})).status,403);
  let activity=false;
  for(let i=0;i<40;i++){
    now+=260;
    const {data}=await request({action:"state",code:solo.code,token:solo.token});
    activity ||= data.state.bombs.length>0;
  }
  assert.equal(activity,true,"The solo opponent must place bombs.");
  const restored=roomStore(directory);
  const saved=restored.read(code);
  assert.ok(saved && JSON.parse(saved.state).players.some(p=>p.token===guest.token));
  assert.equal(restored.write(code,saved.revision-1,{},now),false);
} finally {
  server.close();
  for(const file of readdirSync(directory))unlinkSync(join(directory,file));
  rmdirSync(directory);
}

const tile = (x,y) => y*11+x;
function fixture(count=3,sudden=false) {
  const room=newRoom("online",sudden,{humanSlots:count,arenaSize:"normal"});
  const tokens=Array.from({length:count},(_,i)=>"pilot-"+i);
  for(const token of tokens) update(room,{action:"join",name:token},now,()=>token);
  const perform=(action,ms,slot=0)=>update(room,{action,token:tokens[slot]},now+ms,()=>{});
  perform("start",0);
  return {room,perform};
}

{
  const {room,perform}=fixture();
  const original=[...room.field];
  room.field[tile(3,1)]=2;
  room.field[tile(4,1)]=0;
  room.hidden={ [tile(3,1)]:"capacity" };
  assert.deepEqual(original,generateArena(room.arenaIndex,room.size,room.seed).field);
  const p=room.players[0];
  perform("up",1);
  assert.equal(p.y,1,"Permanent walls stop movement.");
  perform("right",2);
  assert.equal(p.x,2);
  perform("right",200);
  assert.equal(p.x,2,"Crates stop movement.");
  perform("bomb",210);
  perform("left",220);
  perform("down",420);
  assert.deepEqual([p.x,p.y],[1,2],"The bomb owner can walk off the tile.");
  perform("bomb",430);
  assert.equal(room.bombs.length,1);
  perform("up",620);
  perform("right",820);
  assert.deepEqual([p.x,p.y],[1,1],"The bomb tile cannot be re-entered.");
  perform("down",1020);
  perform("state",2710);
  assert.equal(room.field[tile(3,1)],0);
  assert.equal(room.boosts[tile(3,1)],"capacity");
  assert.equal(room.flames[tile(4,1)],undefined,"Crates stop a blast.");
  assert.equal(room.flames[tile(2,2)],undefined,"Walls stop a blast.");
  perform("bomb",2910);
  assert.equal(room.bombs.length,0,"Capacity remains used while flames burn.");
  perform("up",3200);
  perform("right",3400);
  perform("right",3600);
  assert.equal(p.capacity,2);
  assert.equal(room.boosts[tile(3,1)],undefined);
  Object.assign(room.players[1],{x:2,y:1});
  perform("right",3800,1);
  assert.equal(room.players[1].capacity,1,"A pickup is only collected once.");
  perform("bomb",4000);
  perform("left",4200);
  perform("bomb",4400);
  assert.equal(room.bombs.length,2,"Extra Bomb increases concurrent capacity.");
  perform("state",6500,1);
  assert.equal(p.alive,false);
  assert.equal(room.bombs.length,0,"The blast triggers the second bomb early.");
  perform("left",6700);
  perform("bomb",6800);
  assert.equal(p.x,2);
  assert.equal(room.bombs.length,0);
  perform("leave",6900,1);
  assert.equal(room.winner,"pilot-2");
  perform("start",7000);
  assert.notDeepEqual(room.field,original,"Restart rotates the arena.");
  assert.deepEqual(room.bombs,[]);
  assert.deepEqual(room.flames,{});
  assert.deepEqual(room.boosts,{});
  assert.deepEqual(room.recovering,[]);
  assert.equal(p.capacity,1);
}

{
  const {room,perform}=fixture(2);
  Object.assign(room.players[1],{x:1,y:2});
  perform("bomb",0);
  perform("state",2500);
  assert.equal(room.phase,"finished");
  assert.equal(room.winner,null,"Simultaneous final eliminations draw.");
  assert.ok(room.players.every(p=>!p.alive));
}

{
  const {room,perform}=fixture(4);
  room.players[0].x=2;
  room.players[0].y=1;
  room.players[1].x=1;
  room.players[1].y=2;
  room.players[0].capacity=2;
  perform("bomb",10,0);
  Object.assign(room.players[0],{x:1,y:2});
  perform("bomb",1000,0);
  Object.assign(room.players[0],{x:2,y:1});
  perform("state",2510);
  assert.equal(room.players[0].alive,false);
  assert.equal(room.players[1].alive,true);
  assert.equal(room.bombs[0].owner,0);
  perform("state",3500,2);
  assert.equal(room.players[1].alive,false,"An eliminated player's bomb still works.");
  assert.equal(room.phase,"playing");
}

{
  const {room,perform}=fixture();
  const p=room.players[0];
  room.field[tile(3,1)]=room.field[tile(4,1)]=0;
  room.boosts[tile(2,1)]="range";
  room.boosts[tile(3,1)]="speed";
  perform("right",175);
  perform("right",350);
  assert.equal(p.range,3);
  assert.equal(p.speed,1);
  perform("right",505);
  assert.equal(p.x,4,"Speed boost shortens movement interval.");
  p.x=0;
  perform("bomb",550);
  assert.equal(room.bombs.length,0,"Bombs require a floor tile.");
}
console.log("Passed online and solo matches, seeded map, collision, life cycle, power-ups, chain reactions, draws and restart.");



{
  const {room,perform}=fixture(4);
  for(let x=1;x<=9;x++)room.field[tile(x,1)]=0;
  const kicker=room.players[0];
  const owner=room.players[1];
  Object.assign(owner,{x:2,y:1});
  perform("bomb",0,1);
  Object.assign(owner,{x:1,y:7});
  perform("right",120);
  assert.equal(kicker.x,1,"Bombs are solid without the pickup.");
  room.boosts[tile(1,2)]="kick";
  perform("down",205);
  perform("up",405);
  assert.equal(kicker.kick,true);
  const other=room.players[2];
  Object.assign(other,{x:7,y:1,range:6});
  perform("bomb",1000,2);
  Object.assign(other,{x:7,y:3});
  perform("right",2210);
  assert.equal(kicker.x,2);
  assert.equal(room.bombs[0].tile,tile(3,1));
  assert.equal(room.bombs[0].due,now+2500);
  assert.equal(room.bombs[0].range,2);
  perform("state",2500);
  assert.ok(room.centers[tile(5,1)],"The kicked bomb explodes at its current tile before its next slide.");
  assert.ok(room.centers[tile(7,1)],"The kicked bomb triggers the other bomb.");
  assert.equal(room.bombs.length,0);
  assert.equal(room.recovering.length,2);
  assert.ok(room.flames[tile(2,1)],"The chained bomb uses its own Fire Power.");
  perform("state",2530,3);
  assert.equal(room.recovering.length,2,"Each bomb detonates once.");
}

{
  const {room,perform}=fixture();
  const p=room.players[0];
  room.boosts[tile(2,1)]="shield";
  perform("right",175);
  room.boosts[tile(1,1)]="shield";
  perform("left",350);
  perform("bomb",400);
  perform("state",2900);
  assert.equal(p.alive,true,"A shield blocks the owner's blast.");
  assert.equal(p.shield,false);
  perform("state",3200);
  assert.equal(p.alive,true,"Ongoing flames do not immediately hit again.");
  perform("bomb",3400);
  perform("state",5900);
  assert.equal(p.alive,false,"A duplicate pickup did not add a shield charge.");
}

{
  const {room,perform}=fixture(4);
  for(let x=1;x<=8;x++)room.field[tile(x,1)]=0;
  const p=room.players[0], second=room.players[1];
  room.boosts[tile(2,1)]="invincible";
  perform("right",175);
  room.boosts[tile(3,1)]="invincible";
  perform("right",350);
  assert.equal(p.invincibleUntil,now+5350,"A second pickup refreshes the five-second timer.");
  Object.assign(second,{x:5,y:1,range:4});
  perform("bomb",700,1);
  Object.assign(second,{x:1,y:9});
  perform("bomb",1000);
  perform("state",3200);
  assert.equal(room.bombs.length,0);
  assert.equal(p.alive,true,"Invincibility withstands a chain.");
  perform("bomb",3700);
  perform("state",6200);
  assert.equal(p.alive,false,"Expired invincibility no longer protects.");
}

{
  const {room,perform}=fixture();
  room.field[tile(3,1)]=0;
  room.boosts[tile(2,1)]="speed";
  room.players[1].x=3;room.players[1].y=1;
  perform("right",180);
  perform("left",180,1);
  assert.equal(room.players[0].speed,1);
  assert.equal(room.players[1].speed,0);
  room.players[0].kick=true;
  room.players[0].shield=true;
  room.players[0].invincibleUntil=now+6000;
  for(const opponent of room.players.slice(1))opponent.alive=false;
  perform("state",250);
  assert.equal(room.winnerSlot,0);
  perform("start",260);
  assert.equal(room.players[0].kick,false);
  assert.equal(room.players[0].shield,false);
  assert.equal(room.players[0].invincibleUntil,0);
  assert.equal(room.players[0].speed,0);
}

{
  const {room,perform}=fixture(3,true);
  const keep = ms => { for(const p of room.players)p.lastSeen=now+ms; };
  keep(155000);
  Object.assign(room.players[1],{x:4,y:3});
  Object.assign(room.players[2],{x:5,y:5});
  room.players[0].shield=true;
  perform("bomb",155000);
  perform("state",156000,1);
  assert.equal(room.closedLayer,1);
  assert.equal(room.field[tile(1,1)],3);
  assert.equal(room.field[tile(3,1)],3,"A closing ring replaces the previous floor or block.");
  assert.equal(room.players[0].alive,false);
  assert.equal(room.bombs.length,0,"Closing removes its bombs without a blast.");
  assert.deepEqual(room.flames,{});
  perform("state",167999,1);
  assert.equal(room.closedLayer,1);
  perform("state",168000,1);
  assert.equal(room.closedLayer,2);
  perform("state",180000,1);
  assert.equal(room.winnerSlot,2);
}

{
  const {room,perform}=fixture();
  for(const p of room.players)p.lastSeen=now+180001;
  perform("state",180001);
  assert.equal(room.phase,"finished");
  assert.equal(room.roundReason,"timeout");
  assert.equal(room.winner,null);
  assert.equal(room.closedLayer,0);
}

{
  const {room,perform}=fixture();
  const signatures=new Set();
  for(let round=0;round<3;round++){
    signatures.add(room.field.join(""));
    for(const [x,y] of [[1,1],[9,9],[9,1],[1,9]]) {
      assert.equal(room.field[tile(x,y)],0);
      assert.equal(room.field[tile(x+(x===1?1:-1),y)],0);
      assert.equal(room.field[tile(x,y+(y===1?1:-1))],0);
    }
    for(const p of room.players.slice(1))p.alive=false;
    perform("state",100+round*200);
    perform("start",200+round*200);
  }
  assert.equal(signatures.size,3);
  assert.ok(!signatures.has(room.field.join("")),"Returning to the same permanent-wall layout rolls fresh obstacles.");
}
console.log("Passed Bomb Kick, sliding chains, shields, timed invincibility, pickup contention and optional sudden death.");



for(const size of [11,17]){
  for(let layout=0;layout<3;layout++){
    const signatures=new Set();
    for(let seed=1;seed<=48;seed++){
      const generated=generateArena(layout,size,seed);
      assert.ok(generated && validArena(generated.field,size));
      assert.deepEqual(generated,generateArena(layout,size,seed));
      signatures.add(generated.field.join(""));
      assert.ok(Object.keys(generated.hidden).every(cell=>generated.field[cell]===2));
      const crates=generated.field.filter(cell=>cell===2).length;
      const floors=generated.field.filter(cell=>cell===0).length;
      const density=crates/(crates+floors-20);
      assert.ok(size===17 ? density>=.61 && density<=.69 : density>=.45 && density<=.60);
      if(size===17)assert.ok(crates>=90);
    }
    assert.ok(signatures.size>=44,"Different seeds should produce varied maps.");
  }
}

function rosterFixture(humans,bots,arenaSize="auto") {
  const room=newRoom("online",false,{humanSlots:humans,botCount:bots,arenaSize});
  const tokens=Array.from({length:humans},(_,i)=>"online-"+i);
  for(const token of tokens) assert.ok(update(room,{action:"join",name:token},now,()=>token).token);
  const perform=(action,ms,seat=0)=>update(room,{action,token:tokens[seat]},now+ms,()=>{});
  perform("start",0);
  return {room,perform};
}
for(const [humans,bots,choice,expected] of [[2,0,"auto",11],[2,0,"large",17],[3,0,"large",17],[2,2,"auto",17],[3,1,"auto",17],[4,0,"auto",17],[4,0,"normal",11]]){
  const {room}=rosterFixture(humans,bots,choice);
  assert.equal(room.players.length,humans+bots);
  assert.equal(room.size,expected);
  assert.ok(validArena(room.field,room.size));
  assert.equal(new Set(room.players.map(p=>p.x+","+p.y)).size,humans+bots);
  assert.equal(new Set(room.players.filter(p=>p.bot).map(p=>p.id)).size,bots);
  if(humans+bots===2)assert.deepEqual(room.players.map(p=>[p.x,p.y]),[[1,1],[expected-2,expected-2]]);
}

for(const count of [1,2,3]){
  const room=newRoom("solo",false,{botCount:count});
  update(room,{action:"join",name:"Solo"},now,()=>"human");
  assert.equal(room.players.length,count+1);
  assert.equal(room.size,count===3?17:11);
}
{
  const room=newRoom("solo");
  update(room,{action:"join",name:"Solo"},now,()=>"human");
  assert.equal(room.players.filter(p=>p.bot).length,3);
}
{
  const room=newRoom();
  update(room,{action:"join"},now,()=>"host");
  update(room,{action:"join"},now,()=>"guest");
  assert.equal(update(room,{action:"join"},now,()=>"overflow").status,409);
  assert.equal(update(room,{action:"configure",token:"guest",humanSlots:3},now,()=>{}).status,409);
  update(room,{action:"configure",token:"host",humanSlots:3,botCount:2,arenaSize:"large"},now,()=>{});
  assert.equal(room.settings.botCount,1);
  update(room,{action:"join"},now,()=>"third");
  assert.equal(update(room,{action:"configure",token:"host",humanSlots:2},now,()=>{}).status,409);
  update(room,{action:"start",token:"host"},now,()=>{});
  assert.equal(room.size,17);
  assert.equal(room.players.length,4);
  assert.deepEqual(publicState(room,"host",now).field,publicState(room,"guest",now).field);
}
{
  const {room,perform}=rosterFixture(2,2);
  const bots=room.players.filter(p=>p.bot);
  perform("leave",100);
  assert.equal(room.host,1);
  assert.equal(room.phase,"playing");
  const scheduled=bots.map(p=>p.nextTurn);
  perform("state",1500,1);
  assert.ok(bots.every((p,i)=>p.nextTurn>scheduled[i]),"Bots continue with the host disconnected.");
}
{
  const {room,perform}=rosterFixture(2,2);
  const size=room.size, cell=(x,y)=>y*size+x;
  for(let x=1;x<size-1;x++)room.field[cell(x,1)]=0;
  const [host,guest,firstBot,secondBot]=room.players;
  Object.assign(host,{x:1,y:1,range:2});
  Object.assign(guest,{x:2,y:3});
  Object.assign(firstBot,{x:3,y:1,range:6,nextTurn:Infinity});
  Object.assign(secondBot,{x:9,y:1,nextTurn:Infinity});
  room.bombs.push({id:9,tile:cell(3,1),owner:firstBot.slot,range:6,due:now+3500});
  perform("bomb",0);
  perform("state",2500,1);
  assert.equal(host.alive,false);
  assert.equal(firstBot.alive,false,"The human bomb can eliminate a bot.");
  assert.equal(secondBot.alive,false,"A bot's chained blast can eliminate another bot.");
  assert.equal(room.winner,guest.name);
  assert.ok(room.centers[cell(1,1)] && room.centers[cell(3,1)]);
}
{
  const {room,perform}=rosterFixture(2,2);
  const [host,guest,firstBot,secondBot]=room.players;
  Object.assign(host,{x:1,y:1});
  Object.assign(guest,{x:1,y:2});
  firstBot.alive=false;
  secondBot.nextTurn=Infinity;
  const scheduled=firstBot.nextTurn;
  perform("bomb",0);
  perform("state",1200,1);
  assert.equal(firstBot.nextTurn,scheduled,"Eliminated bots cannot act.");
  perform("state",2500,1);
  assert.equal(room.winner,secondBot.name);
}
console.log("Passed seeded map validation, all participant mixes, bot synchronization and large-arena chain reactions.");

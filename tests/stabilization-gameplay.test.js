import assert from "node:assert/strict";
import {newRoom,simulate,update,nextSimulationDeadline,publicState} from "../game.js";
import {maximumRounds} from "../modes.js";
import {application} from "../api.js";
import {deltaCodec,reconstruct,stateChanges,stateIdentity} from "../state-sync.js";
const t=1000000;
const presence={trackPresence:false};
const cmd=(room,action,token="a",at=t)=>update(room,{action,token},at,undefined,presence);
function roomFor(gameMode="classic",opts={}){
  const room=newRoom("online",opts.sudden??false,{gameMode,humanSlots:2,botCount:0,duration:60,...opts});
  for(const token of ["a","b"])update(room,{action:"join",name:token},t,()=>token,presence);
  assert.equal(cmd(room,"start").error,undefined);
  return room;
}
{
  const r=roomFor("classic",{botCount:1,difficulty:"hard"});
  const bot=r.players.find(p=>p.bot);
  const origin=2*r.size+2;
  r.field.fill(1);
  for(let x=2;x<=6;x++)r.field[2*r.size+x]=0;
  Object.assign(bot,{x:2,y:2,nextTurn:t,recentTiles:[origin,origin+1,origin,origin+1,origin,origin+1,origin]});
  simulate(r,t);
  assert.equal(bot.x,3);
  assert.ok(bot.loopRoute.tile>=origin+2);
  simulate(r,bot.nextTurn);
  assert.equal(bot.x,4);
}
{
  const r=roomFor("hill",{botCount:1,difficulty:"hard"});
  const bot=r.players.find(p=>p.bot);
  const origin=5*r.size+5;
  r.field.fill(1);
  for(let x=4;x<=6;x++)r.field[5*r.size+x]=0;
  r.objective.zone=[origin];
  Object.assign(bot,{x:5,y:5,nextTurn:t,nextBomb:t+4000,recentTiles:Array(8).fill(origin)});
  simulate(r,t+1000);
  assert.equal(bot.x,5);
  assert.equal(bot.y,5);
  assert.equal(bot.loopRoute,undefined);
  assert.deepEqual(bot.recentTiles,[]);
}
{
  const r=roomFor("classic",{victory:2});
  for(let round=1;round<maximumRounds(2);round++){
    simulate(r,r.endsAt);
    assert.equal(cmd(r,"start","a",r.finishedAt+1).error,undefined);
  }
  const snapshot=()=>{ const {now,you,...state}=publicState(r,undefined,r.endsAt); return JSON.parse(JSON.stringify(state)); };
  const before=snapshot();
  const header={v:1,room:"123ABCD",match:stateIdentity(before),now:r.endsAt};
  const client=reconstruct({...header,type:"snapshot",revision:1,state:before},header.room,deltaCodec);
  simulate(r,r.endsAt);
  const after=snapshot();
  const frame={...header,type:"delta",revision:2,base:1,ops:stateChanges(before,after)};
  const reconstructed=reconstruct(frame,header.room,deltaCodec,client);
  assert.equal(reconstructed.state.roundReason,"timeout");
  assert.equal(reconstructed.state.matchReason,"round-cap");
  assert.deepEqual(reconstructed.state.scores,after.scores);
}
for(const mode of ["classic","team"]){
  const room=roomFor(mode);
  assert.equal(nextSimulationDeadline(room,t),room.endsAt);
  simulate(room,room.endsAt+50000);
  assert.equal(room.finishedAt,room.endsAt);
  assert.equal(room.roundReason,"timeout");
  assert.equal(room.winner,null);
  assert.equal(room.closedLayer,0);
  cmd(room,"leave","a",room.endsAt+60000);
  assert.equal(room.matchWinner,null);
}
{
  const r=roomFor("classic",{sudden:true});
  assert.equal(nextSimulationDeadline(r,t),r.endsAt-24000);
  Object.assign(r.players[0],{x:5,y:5});
  Object.assign(r.players[1],{x:4,y:5});
  simulate(r,r.endsAt+500);
  assert.equal(r.finishedAt,r.endsAt);
  assert.equal(r.closedLayer,3);
  assert.equal(r.winner,null);
}
{
  const r=roomFor();
  const at=r.endsAt;
  r.field.fill(0);
  Object.assign(r.players[0],{x:2,y:3});
  Object.assign(r.players[1],{x:4,y:3});
  r.bombs.push({id:1,tile:3*r.size+2,owner:0,range:2,due:at},{id:2,tile:3*r.size+4,owner:1,range:1,due:at+20});
  simulate(r,at+40,r.players[1],"down");
  assert.equal(r.finishedAt,at);
  assert.equal(r.bombs.length,0);
  assert.equal(r.winner,null);
  assert.ok(r.players.every(p=>!p.alive));
  const result=JSON.stringify(r);
  simulate(r,at+80,r.players[0],"bomb");
  assert.equal(JSON.stringify(r),result);
}
for(const unique of [false,true]){
  const r=roomFor("classic",{victory:2,repeatArena:true});
  for(let round=1;round<=7;round++){
    if(unique && round===1)r.players[1].alive=false;
    simulate(r,round===1 && unique?r.startedAt+1:r.endsAt);
    assert.equal(r.matchComplete,round===maximumRounds(2));
    if(!r.matchComplete)assert.equal(cmd(r,"start","a",r.finishedAt+1).error,undefined);
  }
  assert.equal(r.matchReason,"round-cap");
  assert.equal(r.matchWinner,unique?"a":null);
  assert.deepEqual(r.scores,unique?{0:1}:{});
  cmd(r,"leave","a",r.finishedAt+1);
  assert.equal(r.matchWinner,unique?"a":null);
}
for(const mode of ["coins","tiles"]){
  const r=roomFor(mode);
  const pilot=r.players[0];
  const dest=pilot.y*r.size+pilot.x+1;
  r.field[dest]=0;
  if(mode==="coins")r.objective.coins[dest]=1;
  Object.assign(pilot,{forcedAt:r.endsAt,forcedX:1,forcedY:0});
  simulate(r,r.endsAt,pilot,"down");
  assert.equal(r.winner,"a");
  assert.equal(r.objective.points[0],1);
  assert.equal(pilot.x,2);
}
{
  const r=roomFor("coins");
  const available=r.field.flatMap((v,i)=>v===0?[i]:[]);
  r.objective.coins=Object.fromEntries(available.slice(0,11).map(i=>[i,1]));
  simulate(r,r.objective.coinAt);
  assert.equal(Object.keys(r.objective.coins).length,12);
}
{
  const r=roomFor("ctf");
  const [own,enemy]=r.objective.flags;
  const p=r.players[0];
  Object.assign(p,{x:own.base%r.size,y:Math.floor(own.base/r.size)});
  Object.assign(own,{state:"dropped",tile:own.base+1,returnAt:r.endsAt});
  Object.assign(enemy,{state:"carried",tile:null,carrier:p.slot});
  simulate(r,r.endsAt+200);
  assert.equal(r.objective.captures[0],1);
  assert.equal(r.winner,"Team 1");
  simulate(r,r.endsAt+500);
  assert.equal(r.objective.captures[0],1);
}
{
  const r=roomFor("hill");
  const i=r.objective.zone[0];
  Object.assign(r.players[0],{x:i%r.size,y:Math.floor(i/r.size)});
  simulate(r,r.endsAt+40000);
  assert.equal(r.finishedAt,r.endsAt);
  assert.equal(r.objective.points[0],60);
}
{
  const r=roomFor();
  let stored;
  const store={
    read:async()=>({state:JSON.stringify(r),revision:1,expires:r.endsAt+100000}),
    write:async(_code,_revision,state)=>{stored=state;return true;}
  };
  for(const p of r.players)p.lastSeen=r.endsAt;
  const api=application(store,"",()=>"",()=>r.endsAt);
  const response=await api({url:"http://localhost/room",method:"POST",
    headers:{get:()=>null},text:async()=>JSON.stringify({code:"ABCDEF0",action:"throw",token:"a"})});
  assert.equal(response.status,409);
  assert.equal(stored.phase,"finished");
  assert.equal(stored.finishedAt,r.endsAt);
  assert.equal(stored.winner,null);
}
console.log("Passed bounded rounds and series, exact deadline ordering, result preservation and HTTP rejected-action persistence.");

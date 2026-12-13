import assert from "node:assert/strict";
import {soloTransport} from "../transport.js";
import {newRoom,simulate,update,nextSimulationDeadline} from "../game.js";
const now=1000000;
function create(gameMode,options={}) {
  const r=newRoom("online",false,{gameMode,...options});
  for(const token of ["a","b"])assert.equal(update(r,{action:"join",name:token},now,()=>token).changed,true);
  const result=update(r,{action:"start",token:"a"},now);
  assert.equal(result.error,undefined);
  return r;
}
function blast(r,targets,owner,team,at=now+30) {
  for(const p of targets){
    const tile=p.y*r.size+p.x;
    r.bombs.push({id:r.bombs.length+1,tile,due:at,range:0,owner,team});
  }
  simulate(r,at);
}
const team=create("team",{botCount:2});
assert.equal(team.players.filter(p=>p.team===0).length,2);
const [host,guest]=team.players;
const friendly=team.players.find(p=>p!==host && p.team===host.team);
blast(team,[friendly],host.slot,host.team);
assert.equal(friendly.alive,true);
blast(team,team.players.filter(p=>p.team===guest.team),host.slot,host.team,now+50);
assert.equal(team.winner,"Team 1");
if(process.argv.includes("deathmatch")){
  const r=create("deathmatch");
  blast(r,[r.players[1]],0);
  assert.equal(r.objective.kills[0],1);
  assert.equal(r.players[1].respawnAt,now+3030);
  simulate(r,now+3030);
  assert.ok(r.players[1].alive);
  assert.equal(r.players[1].spawnUntil,now+5030);
  simulate(r,r.endsAt);
  assert.equal(r.winner,"a");
}
{
  const r=create("deathmatch");
  r.objective.kills={0:9,1:9};
  const at=now+100;
  for(const p of r.players)r.bombs.push({id:p.slot+1,tile:p.y*r.size+p.x,due:at,range:0,owner:1-p.slot});
  simulate(r,at);
  assert.deepEqual(r.objective.kills,{0:10,1:10});
  assert.equal(r.winner,null);
  assert.equal(r.phase,"finished");
}
{
  const r=newRoom("online",false,{gameMode:"team",humanSlots:3,botCount:0});
  for(const id of ["a","b","c"])update(r,{action:"join"},now,()=>id);
  assert.match(update(r,{action:"start",token:"a"},now).error,/two or four/);
}
{
  const r=newRoom("online",false,{gameMode:"deathmatch",victory:5,duration:300});
  for(const id of ["a","b"])update(r,{action:"join"},now,()=>id);
  r.hardExpiresAt=now+120000;
  assert.match(update(r,{action:"start",token:"a"},now).error,/time budget/);
}
{
  const r=create("deathmatch",{botCount:1,difficulty:"hard"});
  const bot=r.players.find(p=>p.bot);
  r.field.fill(1);
  for(let x=2;x<=5;x++)r.field[2*r.size+x]=0;
  Object.assign(bot,{x:2,y:2,nextTurn:now,recentTiles:Array(8).fill(2*r.size+2)});
  simulate(r,now);
  assert.equal(bot.x,3,"A stalled bot must take a legal alternative route.");
}
for(const gameMode of ["team","deathmatch","coins","tiles","hill","survival","ctf"]){
  let clock=0;
  const local=soloTransport(()=>clock);
  const state=local.dispatch({action:"solo",gameMode,botCount:3,arenaSize:"normal"}).state;
  assert.equal(state.players.length,4);
  assert.equal(state.settings.gameMode,gameMode);
  assert.ok(state.objective);
  clock=200;
  const moved=local.dispatch({action:"right"}).state;
  assert.equal(moved.players.find(p=>p.slot===moved.you).x,2);
  local.dispatch({action:"leave"});
  assert.equal(local.tick(),undefined);
}
for(const gameMode of ["deathmatch","coins","tiles","hill","ctf"]){
  const room=create(gameMode,{botCount:0,duration:60});
  const seed=room.seed;
  simulate(room,room.endsAt);
  assert.equal(room.phase,"finished",gameMode);
  assert.equal(room.winner,null,gameMode);
  assert.equal(room.matchComplete,true);
  assert.equal(update(room,{action:"start",token:"a"},room.endsAt+20,undefined,{trackPresence:false}).error,undefined);
  assert.notEqual(room.seed,seed);
  assert.equal(room.roundNumber,1);
  assert.deepEqual(room.scores,{});
  assert.ok(room.players.every(player=>player.alive && player.respawnAt===0));
}
{
  const room=create("team",{botCount:0});
  blast(room,room.players);
  assert.equal(room.winner,null);
  assert.ok(room.players.every(player=>!player.alive && !player.respawnAt));
}
console.log("Passed "+(process.argv[2]??"team")+" rules");

import assert from "node:assert/strict";
import {newRoom,simulate,update} from "../game.js";
import * as modes from "../modes.js";
const t=1000000;
const game=process.argv[2];
const r=newRoom("online",false,{gameMode:game});
for(const id of ["a","b"])update(r,{action:"join",name:id},t,()=>id);
assert.equal(update(r,{action:"start",token:"a"},t).error,undefined);
const [a,b]=r.players;
const target=a.y*r.size+a.x+1;
if(game==="coins"){
  r.objective.coins[target]=30;
  simulate(r,t+200,a,"right");
  assert.equal(r.objective.coins[target],undefined);
  assert.equal(r.winner,"a");
}
if(game==="tiles"){
  simulate(r,t+200,a,"right");
  assert.equal(r.objective.territory[target],a.slot);
  simulate(r,r.endsAt);
  assert.equal(r.winner,"a");
}
if(game==="hill"){
  const cell=r.objective.zone[0];
  a.x=cell%r.size;a.y=Math.floor(cell/r.size);
  simulate(r,t+1000);
  assert.equal(r.objective.points[0],1);
  b.x=a.x;b.y=a.y;
  simulate(r,t+2000);
  assert.equal(r.objective.points[0],1);
}
if(game==="survival"){
  const solo=newRoom("solo",false,{gameMode:game,botCount:3,waves:3});
  update(solo,{action:"join",name:"Pilot"},t,()=>"p");
  for(let wave=1;wave<=3;wave++){
    assert.equal(solo.objective.wave,wave);
    assert.equal(solo.players.length,4);
    solo.players.filter(p=>p.bot).forEach(p=>{p.alive=false;});
    const at=t+wave*6000;
    simulate(solo,at);
    if(wave<3)simulate(solo,solo.objective.intermissionAt);
  }
  assert.equal(solo.winner,"Crew survives");
  update(solo,{action:"start",token:"p"},t+30000);
  solo.players.forEach(p=>{p.alive=false;});
  simulate(solo,t+30001);
  assert.equal(solo.winner,"Crew defeated");
}
if(game==="ctf"){
  const botRoom=newRoom("online",false,{gameMode:"ctf",difficulty:"hard"});
  for(const token of ["host","guest"])update(botRoom,{action:"join",token},t,()=>token);
  assert.equal(update(botRoom,{action:"start",token:"host"},t).error,undefined);
  const [carrier,opponent]=botRoom.players;
  const home=botRoom.objective.flags[carrier.team].base;
  const enemy=botRoom.objective.flags[opponent.team];
  botRoom.field.fill(1);
  for(const tile of [home,home+1,home+2,home+1+botRoom.size,home+3])botRoom.field[tile]=0;
  Object.assign(carrier,{bot:true,x:home%botRoom.size+2,y:Math.floor(home/botRoom.size),nextTurn:t,nextBomb:t});
  Object.assign(opponent,{x:home%botRoom.size+3,y:carrier.y});
  Object.assign(enemy,{state:"carried",carrier:carrier.slot,tile:null});
  simulate(botRoom,t);
  assert.equal(carrier.x,home%botRoom.size+1);
  assert.equal(botRoom.bombs.length,0,"A carrier with a safe route home should return before bombing.");
  simulate(botRoom,carrier.nextTurn);
  assert.equal(botRoom.objective.captures[carrier.team],1);
}
if(game==="ctf"){
  const teamRoom=newRoom("online",false,{gameMode:"ctf",humanSlots:4});
  for(const token of ["0","1","2","3"])update(teamRoom,{action:"join",token},t,()=>token);
  assert.equal(update(teamRoom,{action:"start",token:"0"},t).error,undefined);
  const primary=teamRoom.players[0];
  const support=teamRoom.players.find(p=>p.team===primary.team && p.slot!==primary.slot);
  const threat=teamRoom.players.find(p=>p.team!==primary.team);
  const own=teamRoom.objective.flags[primary.team].base;
  const enemy=teamRoom.objective.flags[threat.team].base;
  support.bot=true;
  for(const rival of teamRoom.players.filter(p=>p.team!==primary.team))
    Object.assign(rival,{x:enemy%teamRoom.size,y:Math.floor(enemy/teamRoom.size)});
  assert.equal(modes.modeTarget(teamRoom,support),own,"Support stays home when its primary teammate is human.");
  primary.bot=true;
  assert.equal(modes.modeTarget(teamRoom,support),enemy,"Bot pairs can push together when the base is safe.");
  Object.assign(threat,{x:own%teamRoom.size+2,y:Math.floor(own/teamRoom.size)});
  assert.equal(modes.modeTarget(teamRoom,support),own,"Support returns when an opponent threatens its home.");
}
if(game==="ctf"){
  const flag=r.objective.flags[1];
  const base=r.objective.flags[0].base;
  a.x=flag.base%r.size-1;a.y=Math.floor(flag.base/r.size);
  r.field[flag.base-1]=0;
  simulate(r,t+200,a,"right");
  assert.equal(flag.state,"carried");
  a.x=base%r.size+1;a.y=Math.floor(base/r.size);
  simulate(r,t+400,a,"left");
  assert.equal(r.objective.captures[0],1);
  assert.equal(flag.state,"base");
}
if(game==="coins"){
  const drop=newRoom("online",false,{gameMode:"coins"});
  for(const id of ["a","b"])update(drop,{action:"join"},t,()=>id);
  update(drop,{action:"start",token:"a"},t);
  const pilot=drop.players[0];
  const cell=pilot.y*drop.size+pilot.x;
  drop.objective.points[0]=9;
  drop.bombs.push({id:1,tile:cell,due:t+20,range:0,owner:1});
  simulate(drop,t+20);
  assert.equal(drop.objective.points[0],7);
  assert.equal(drop.objective.coins[cell],2);
}
if(game==="ctf"){
  const enemy=r.objective.flags[1];
  enemy.state="carried";enemy.tile=null;enemy.carrier=a.slot;
  update(r,{action:"leave",token:"a"},t+600);
  assert.equal(enemy.state,"dropped");
  const restored=JSON.parse(JSON.stringify(r));
  simulate(restored,t+15600);
  assert.equal(restored.objective.flags[1].state,"base");
}
if(game==="hill"){
  const saved=JSON.parse(JSON.stringify(r));
  b.x=1;b.y=1;
  saved.players[1].x=1;saved.players[1].y=1;
  simulate(saved,t+4250);
  assert.equal(saved.objective.points[0],3);
  Object.assign(saved.players[0],{bot:true,nextTurn:t+4500,nextBomb:Infinity,
    recentTiles:Array(8).fill(saved.objective.zone[0])});
  simulate(saved,t+4500);
  assert.equal(saved.players[0].y*saved.size+saved.players[0].x,saved.objective.zone[0]);
  assert.deepEqual(saved.players[0].recentTiles,[]);
}
console.log("Passed "+game+" objective");

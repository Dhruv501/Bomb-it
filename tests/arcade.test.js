import assert from "node:assert/strict";
import {generateArena,newRoom,nextSimulationDeadline,powerUps,simulate,update,validArena} from "../game.js";

const base=1000000;
function fixture(settings={}) {
  const room=newRoom("online",Boolean(settings.sudden),{advanced:true,...settings});
  for(const token of ["host","guest"])update(room,{action:"join",name:token},base,()=>token);
  update(room,{action:"start",token:"host"},base);
  const [host,guest]=room.players;
  const tile=(x,y)=>y*room.size+x;
  room.field=room.field.map((_,i)=>i%room.size===0 || i%room.size===room.size-1 || i<room.size ||
    i>=room.size*(room.size-1) ? 1 : 0);
  Object.assign(host,{x:2,y:2,facing:"right"});
  Object.assign(guest,{x:8,y:8});
  room.hidden={};
  return {room,host,guest,tile,act:(action,offset=0,player=host)=>simulate(room,base+offset,player,action)};
}
{
  const {room,host,guest,tile,act}=fixture();
  assert.ok(update(room,{action:"throw",token:"guest"},base+1).error);
  assert.equal(update(room,{action:"remote",token:"invalid"},base).status,403);
  host.throw=host.remote=host.pierce=true;
  assert.ok(act("bomb"));
  const bomb=room.bombs[0];
  assert.equal(bomb.due,base+8000);
  room.field[tile(4,2)]=2;
  room.field[tile(6,2)]=1;
  assert.ok(act("throw",10));
  assert.equal(bomb.tile,tile(5,2));
  assert.equal(bomb.due,base+8000);
  assert.equal(room.bombs.length,1);
  room.hidden[tile(4,2)]="shield";
  room.bombs.push({id:2,owner:guest.slot,tile:tile(3,2),range:2,due:base+8000,remote:true});
  assert.ok(act("remote",20));
  assert.equal(room.field[tile(4,2)],0);
  assert.equal(room.field[tile(6,2)],1);
  assert.equal(room.boosts[tile(4,2)],"shield");
  assert.equal(room.bombs.length,0);
  assert.ok(room.centers[tile(3,2)]);
}
{
  const {room,host,tile,act}=fixture();
  host.throw=true;
  act("bomb");
  for(let x=3;x<=6;x++)room.field[tile(x,2)]=1;
  assert.equal(act("throw",5),false);
  assert.equal(room.bombs[0].tile,tile(2,2));
  room.field[tile(3,2)]=0;
  room.bombs.push({id:2,tile:tile(3,2),range:2,due:base+1000,slideAt:base+500,dx:1,dy:0,owner:host.slot});
  room.bombs.shift();
  assert.equal(act("throw",6),false);
  assert.equal(room.bombs.length,1);
}
{
  const {room,host,tile,act}=fixture();
  room.boosts[tile(3,2)]="pass";
  act("right",200);
  assert.equal(host.passUntil,base+200+powerUps.pass.duration);
  room.bombs.push({id:1,owner:1,tile:tile(4,2),range:2,due:base+10000});
  act("right",400);
  assert.equal(host.x,4);
  act("right",8300);
  assert.equal(host.x,5);
  assert.equal(act("left",8500),false);
  room.boosts[tile(6,2)]="curse";
  act("right",8500);
  assert.ok(host.curseUntil>base+8500);
  const speed=host.speed;
  assert.equal(act("right",8700),false);
  assert.equal(host.speed,speed);
  host.capacity=5;
  room.boosts[tile(7,2)]="capacity";
  act("right",8800);
  assert.equal(host.capacity,5);
}
{
  const {room,host,guest,tile,act}=fixture();
  room.environment={
    [tile(3,2)]:{kind:"ice"},[tile(5,2)]:{kind:"conveyor",dx:1,dy:0},
    [tile(7,2)]:{kind:"portal",exit:tile(7,6)},[tile(7,6)]:{kind:"portal",exit:tile(7,2)}
  };
  act("right",200);
  assert.equal(nextSimulationDeadline(room,base+200),base+320);
  act(undefined,320);
  assert.equal(host.x,4);
  act("right",600);
  act(undefined,720);
  assert.equal(host.x,6);
  act("right",1000);
  assert.equal(host.y,6);
  act("left",1200);
  act("right",1400);
  assert.equal(host.y,6);
  act("left",1600);
  guest.x=7;guest.y=2;
  act("right",1800);
  assert.equal(host.y,6);
  Object.assign(host,{x:5,y:2});
  act("bomb",2000);
  act(undefined,2120);
  assert.equal(room.bombs[0].tile,tile(6,2));
  assert.equal(room.bombs[0].slideAt,0);
}
for(const size of [11,17]) for(const index of [0,1,2]) for(let seed=0;seed<40;seed++) {
  const options={environment:true,advanced:true};
  const arena=generateArena(index,size,seed,options);
  assert.ok(validArena(arena.field,size));
  assert.deepEqual(arena,generateArena(index,size,seed,options));
  for(const kind of ["ice","portal","conveyor"])assert.ok(Object.values(arena.environment).some(surface=>surface.kind===kind));
  for(const [cell,surface] of Object.entries(arena.environment)) {
    assert.equal(arena.field[cell],0);
    if(surface.kind==="portal")assert.equal(arena.environment[surface.exit].exit,Number(cell));
  }
}
{
  const {room,host,guest,act}=fixture({victory:2,repeatArena:true,duration:60});
  const seed=room.seed;
  assert.equal(room.endsAt,base+60000);
  act("bomb");act("bomb",0,guest);act(undefined,2500);
  assert.equal(room.matchComplete,false);
  assert.deepEqual(room.scores,{});
  update(room,{action:"start",token:"host"},base+3000);
  assert.equal(room.seed,seed);
  act("bomb",3100);act(undefined,5600);
  assert.equal(room.scores[1],1);
  act(undefined,5700);
  assert.equal(room.scores[1],1);
  update(room,{action:"start",token:"host"},base+6000);
  act("bomb",6100);act(undefined,8600);
  assert.equal(room.matchComplete,true);
  assert.equal(room.matchWinner,"guest");
  update(room,{action:"start",token:"host"},base+9000);
  assert.equal(room.roundNumber,1);
  assert.deepEqual(room.scores,{});
  assert.equal(host.throw,false);
}
{
  const {room,host,guest,tile,act}=fixture({sudden:true});
  host.shield=guest.shield=true;
  host.invincibleUntil=guest.invincibleUntil=room.endsAt+10000;
  host.x=guest.x=1;
  act(undefined,180000);
  assert.equal(room.winner,null);
  assert.ok(room.players.every(player=>!player.alive));
  assert.equal(room.field[tile(1,2)],3);
}
{
  const {room,host,guest,tile,act}=fixture({difficulty:"hard"});
  Object.assign(host,{bot:true,remote:true,x:2,y:2,nextTurn:base});
  Object.assign(guest,{x:7,y:2});
  room.bombs.push({id:1,owner:host.slot,tile:tile(6,2),range:2,due:base+8000,remote:true});
  act(undefined);
  assert.equal(room.winnerSlot,host.slot);
}
{
  const {room,host,guest,tile,act}=fixture({difficulty:"medium"});
  Object.assign(host,{bot:true,x:2,y:2,nextTurn:base});
  room.bombs.push({id:1,owner:guest.slot,tile:tile(2,2),range:2,due:base+2500});
  act(undefined);
  act(undefined,550);
  act(undefined,1100);
  act(undefined,2500);
  assert.ok(host.alive,"Bot should plan an escape with time left on the fuse.");
}
{
  const {room,host,tile,act}=fixture({victory:3});
  host.throw=true;
  act("bomb");act("throw",10);
  assert.equal(nextSimulationDeadline(room,base+10),base+130);
  const restored=JSON.parse(JSON.stringify(room));
  simulate(restored,base+130);
  assert.equal(restored.bombs[0].landsAt,0);
  assert.equal(restored.bombs[0].tile,tile(6,2));
  assert.equal(restored.bombs[0].due,base+2500);
}
{
  const room=newRoom("online",false,{victory:3,humanSlots:3});
  for(const token of ["host","guest","third"])update(room,{action:"join",name:token},base,()=>token);
  update(room,{action:"start",token:"host"},base);
  room.players[0].alive=room.players[2].alive=false;
  simulate(room,base+1);
  assert.equal(room.scores[1],1);
  update(room,{action:"leave",token:"host"},base+2);
  assert.equal(room.host,1);
  assert.equal(update(room,{action:"start",token:"guest"},base+3).changed,true);
  assert.equal(room.roundNumber,2);
  assert.equal(room.scores[1],1);
}
console.log("Passed advanced bombs, power-up expiration, environments, 240 seeded boards, scores, rematches, and sudden-death protection rules.");

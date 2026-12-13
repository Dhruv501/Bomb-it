import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";

const {newRoom,simulate,update}=await import(pathToFileURL(resolve(process.env.FUSE_SIM_SOURCE??".","game.js")));
const start=100000;
const duration=Number(process.env.FUSE_CTF_DURATION??180);
assert.ok([180,300].includes(duration));
const directions=[["right",1,0],["down",0,1],["left",-1,0],["up",0,-1]];
const position=(p,size)=>p.y*size+p.x;
const distance=(a,b,size)=>Math.abs(a%size-b%size)+Math.abs(Math.floor(a/size)-Math.floor(b/size));

// The objective tape sees open terrain, visible bombs and flags only.
function objectiveAction(room,p,cycle){
  const size=room.size,origin=position(p,size);
  const [ours,theirs]=[room.objective.flags[p.team],room.objective.flags[1-p.team]];
  const thief=room.players.find(q=>q.slot===ours.carrier);
  const target=theirs.carrier===p.slot?ours.base:ours.state==="dropped"?ours.tile:
    thief && theirs.state==="carried"?position(thief,size):theirs.tile;
  const flames=new Set(Object.keys(room.flames).map(Number));
  const occupied=new Set(room.bombs.map(b=>b.tile));
  for(const b of room.bombs){
    flames.add(b.tile);
    for(const [,dx,dy] of directions)for(let i=1;i<=b.range;i++){
      const tile=b.tile+i*(dx+dy*size);
      if(room.field[tile]===1 || room.field[tile]===3)break;
      flames.add(tile);
      if(room.field[tile]===2 && !b.pierce)break;
    }
  }
  const searching=[{tile:origin,action:null}];
  const seen=new Set([origin]);
  let best=searching[0];
  let block=false;
  for(const node of searching){
    if(node.tile===target)return node.action;
    if(flames.has(origin) && !flames.has(node.tile))return node.action;
    if(target!==null && distance(node.tile,target,size)<distance(best.tile,target,size))best=node;
    for(const [action,dx,dy] of directions){
      const tile=node.tile+dx+dy*size;
      if(node.tile===origin && room.field[tile]===2 && target!==null && distance(tile,target,size)<distance(origin,target,size))block=true;
      if(room.field[tile]!==0 || occupied.has(tile) || seen.has(tile) || (!flames.has(origin) && flames.has(tile)))continue;
      seen.add(tile);
      searching.push({tile,action:node.action??action});
    }
  }
  if(best.action)return best.action;
  if(block && cycle%12===0 && !flames.has(origin))return "bomb";
  return null;
}

const random=Math.random;
try {
  for(const tape of ["combat","bots","objective","mixed"])for(let i=0;i<18;i++){
    let rng=9101+i;
    Math.random=()=>((rng=(Math.imul(rng,1664525)+1013904223)>>>0)/4294967296);
    const difficulty=["easy","medium","hard"][Math.floor(i/3)%3];
    const room=newRoom("online",false,{gameMode:"ctf",humanSlots:4,botCount:0,arena:i%3,arenaSize:i%2?"large":"normal",duration,difficulty});
    const apply=(action,token,at=start)=>update(room,{action,token},at,()=>token,{trackPresence:false});
    for(const token of ["0","1","2","3"])assert.ok(!apply("join",token).error);
    assert.ok(!apply("start","0").error);
    for(const p of room.players)p.bot=tape==="bots" || (tape==="mixed" && p.slot>=2);
    const counts={pickups:0,captures:0,returns:0,drops:0,carryingMs:0,contestedMs:0,approachSteps:0,returnSteps:0,noProgressMs:0,homeBlockedSamples:0};
    const flags=()=>room.objective.flags.map(f=>({...f}));
    function measure(run,elapsed){
      const before=flags(), moves=room.players.map(p=>position(p,room.size));
      const caps=Object.values(room.objective.captures).reduce((x,y)=>x+y,0);
      run();
      const increments=Object.values(room.objective.captures).reduce((x,y)=>x+y,0)-caps;
      counts.captures+=increments;
      let progressed=!!increments;
      for(const [index,f] of flags().entries()){
        const old=before[index], keeper=room.players.find(p=>p.slot===f.carrier);
        if(f.state==="carried" && old.carrier!==f.carrier){counts.pickups++;progressed=true;}
        if(f.state==="dropped" && old.state==="carried"){counts.drops++;progressed=true;}
        if(f.state==="base" && old.state==="dropped"){counts.returns++;progressed=true;}
        if(keeper && position(keeper,room.size)===before[1-index].base && before[1-index].state!=="base")counts.homeBlockedSamples++;
      }
      for(const [index,p] of room.players.entries()){
        const to=position(p,room.size),from=moves[index],enemy=before[1-p.team];
        if(from===to)continue;
        const home=enemy.carrier===p.slot;
        const target=home?before[p.team].base:enemy.tile;
        if(target!==null && distance(to,target,room.size)<distance(from,target,room.size))counts[home?"returnSteps":"approachSteps"]++;
      }
      const carrying=before.filter(f=>f.state==="carried").length;
      counts.carryingMs+=elapsed*carrying;
      if(carrying===2)counts.contestedMs+=elapsed;
      if(!progressed)counts.noProgressMs+=elapsed;
    }
    for(let i=0;room.phase==="playing" && i<=duration*5;i++){
      const at=start+i*200;
      measure(()=>simulate(room,at),i?200:0);
      for(const p of room.players){
        if(!p.alive || p.bot || room.phase!=="playing")continue;
        const action=tape==="combat"?(i%10===0?"bomb":directions[(i+p.slot)%4][0]):objectiveAction(room,p,i);
        if(action)measure(()=>simulate(room,at,p,action),0);
      }
    }
    assert.equal(room.phase,"finished");
    console.log(JSON.stringify({tape,seed:9101+i,arena:room.arenaIndex,size:room.size,difficulty,arenaSeed:room.seed,
      durationMs:room.finishedAt-start,winner:room.winner,...counts}));
  }
} finally {Math.random=random;}

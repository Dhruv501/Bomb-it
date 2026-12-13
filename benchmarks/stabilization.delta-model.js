import {newRoom,simulate,update,publicState} from "../game.js";
let rng=5501;
Math.random=()=>((rng=(Math.imul(rng,1664525)+1013904223)>>>0)/4294967296);
const game=newRoom("online",false,{gameMode:"tiles",arenaSize:"large",arena:0,humanSlots:4});
const t=1000000;
for(let i=0;i<4;i++)update(game,{action:"join",name:"Pilot "+i},t,()=>String(i));
update(game,{action:"start",token:"0"},t);
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
let prior,fullBytes=0,modelBytes=0,frames=0;
for(let i=0;i<270;i++){
  const now=t+i*220;
  simulate(game,now);
  for(const p of game.players.filter(p=>p.alive))
    simulate(game,now,p,i%15===0?"bomb":["right","down","left","up"][(i+p.slot)%4]);
  const {now:time,you,...state}=publicState(game,undefined,now);
  if(prior && same(prior,state))continue;
  frames++;
  fullBytes+=bytes({v:1,type:"snapshot",revision:frames,now,state});
  if(!prior || frames%20===0)modelBytes+=bytes({v:2,type:"snapshot",revision:frames,now,state});
  else {
    const delta={};
    for(const [key,value] of Object.entries(state)){
      if(same(prior[key],value))continue;
      if(key==="field")delta.field=value.flatMap((v,index)=>prior.field[index]===v?[]:[[index,v]]);
      else if(key==="players")delta.players=value.map(p=>Object.fromEntries(Object.entries(p)
        .filter(([name,v])=>name==="slot" || !same(prior.players.find(q=>q.slot===p.slot)?.[name],v))))
        .filter(p=>Object.keys(p).length>1);
      else delta[key]=value;
    }
    modelBytes+=bytes({v:2,type:"delta",revision:frames,base:frames-1,now,delta});
  }
  prior=JSON.parse(JSON.stringify(state));
}
console.log(JSON.stringify({frames,fullBytes,modelBytes,reduction:1-modelBytes/fullBytes,
  scope:"Offline hypothetical field/player patches, full every 20 changes, identical delivery assumed."}));

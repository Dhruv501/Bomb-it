import assert from "node:assert/strict";
import {newRoom,simulate,update,publicState} from "../game.js";
import {decode} from "../protocol.js";
import {ruleIds} from "../modes.js";
import {deltaCodec,reconstruct,stateChanges,stateIdentity} from "../state-sync.js";

const snapshot=room=>{
  const {now,you,...state}=publicState(room,undefined,0);
  state.bombs=state.bombs.map(({id,tile,owner,range,due,placedAt,previous,movedAt,thrown,remote,pierce})=>
    ({id,tile,owner,range,due,placedAt,previous,movedAt,thrown,remote,pierce}));
  return JSON.parse(JSON.stringify(state));
};
const full=(state,revision,now)=>({v:1,type:"snapshot",room:"123ABCD",match:stateIdentity(state),revision,now,state});
const delta=(state,revision,now,base,ops)=>({v:1,type:"delta",room:"123ABCD",match:stateIdentity(state),revision,now,base,ops});
const apply=(frame,base)=>reconstruct(frame,"123ABCD",deltaCodec,base);
const room=newRoom("online",false,{humanSlots:2});
update(room,{action:"join",name:"Pilot"},1000000,()=>"host");
const state=snapshot(room);
const original=apply(full(state,1,1000000));
const deltaFrame=delta(state,2,1000001,1,[[["players",0,"facing"],"right"]]);
assert.equal(apply(deltaFrame,original).state.players[0].facing,"right");
assert.equal(original.state.players[0].facing,"down");
assert.equal(apply(deltaFrame,apply(deltaFrame,original)),null);
assert.equal(stateChanges(state,JSON.parse(JSON.stringify(state))),null);
for(const frame of [
  {...deltaFrame,room:"ABCFFFF"},{...deltaFrame,match:"other"},{...deltaFrame,base:0},
  {...deltaFrame,ops:[[["field",state.field.length],0]]},{...deltaFrame,ops:[[["players",0,"slot"],9]]},
  {...deltaFrame,ops:[[["players",0,"token"],"private"]]},{...deltaFrame,ops:[[["hidden"],{}]]},
  {...deltaFrame,ops:[[["settings","__proto__","polluted"],true]]},{...deltaFrame,ops:[[["players",0,"alive"]]]},
  {...deltaFrame,ops:[[["players",0,"facing"],"up"],[["field",9999],0]]},
  {...deltaFrame,ops:[[["bombs"],[{id:1,tile:10,due:10},{id:1,tile:11,due:10}]]]}
])assert.throws(()=>apply(frame,original));
assert.equal(original.state.players[0].facing,"down");
assert.throws(()=>apply(deltaFrame));
assert.equal(decode('{"v":1,"type":"hello","action":"create","stateCodec":"delta1"}').stateCodec,deltaCodec);
assert.throws(()=>decode('{"v":1,"type":"hello","action":"create","stateCodec":"delta2"}'));
assert.throws(()=>decode('{"v":1,"type":"sync","failed":0}'));

let frames=0,patches=0;
const random=Math.random;
try{
  for(const gameMode of ruleIds){
    for(const seed of [5501,1879,1181]){
      let rng=seed;
      Math.random=()=>((rng=(Math.imul(rng,1664525)+1013904223)>>>0)/4294967296);
      const begin=1000000;
      const online=newRoom("online",true,{gameMode,humanSlots:2,botCount:2,duration:60,advanced:true,environment:true,waves:3});
      update(online,{action:"join",name:"Host"},begin,()=>"host",{trackPresence:false});
      update(online,{action:"join",name:"Guest"},begin,()=>"guest",{trackPresence:false});
      let client=apply(full(snapshot(online),1,begin)),revision=1;
      const actions=["right","down","left","up","bomb","remote","throw"];
      for(let now=begin+200;now<=begin+90000;now+=200){
        if(online.phase!=="playing")update(online,{action:"start",token:"host"},now,undefined,{trackPresence:false});
        for(const p of online.players.filter(p=>!p.bot && p.alive)){
          simulate(online,now,p,actions[Math.floor(Math.random()*actions.length)]);
        }
        simulate(online,now);
        const expected=snapshot(online);
        if(JSON.stringify(expected)===JSON.stringify(client.state))continue;
        revision++;
        // Skip some ordinary deliveries to mimic acknowledged older baselines.
        if(revision%7===0 && client.match===stateIdentity(expected))continue;
        const ops=client.match===stateIdentity(expected)?stateChanges(client.state,expected):null;
        const frame=ops?delta(expected,revision,now,client.revision,ops):full(expected,revision,now);
        const decoded=apply(JSON.parse(JSON.stringify(frame)),client);
        assert.deepEqual(decoded.state,expected,gameMode+" seed "+seed+" revision "+revision);
        frames++;
        if(ops)patches++;
        client=decoded;
      }
    }
  }
}finally{Math.random=random;}
assert.ok(patches>1000,String(patches));
console.log(JSON.stringify({event:"state_differential",modes:ruleIds.length,frames,patches}));

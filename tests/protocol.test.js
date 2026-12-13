import assert from "node:assert/strict";
import {decode} from "../protocol.js";
import {newRoom,nextSimulationDeadline,simulate,update} from "../game.js";

const message=value=>JSON.stringify({v:1,...value});
assert.deepEqual(decode(message({type:"command",action:"bomb",id:1,token:"fake",x:99})),
  {type:"command",action:"bomb",id:1});
assert.throws(()=>decode(message({type:"command",action:"bomb",id:-1})));
assert.throws(()=>decode(message({type:"command",action:"configure",id:1,difficulty:"turbo"})));
assert.throws(()=>decode(message({type:"hello",action:"resume",token:"fake"})));
assert.throws(()=>decode(message({type:"hello",action:"create",name:"X".repeat(19)})));
assert.throws(()=>decode(message({type:"sync",data:"漢".repeat(450)})));
assert.throws(()=>decode(message({v:2,type:"ping"})));
assert.throws(()=>decode(message({type:"command",action:"kill",id:1})));
assert.throws(()=>decode(message({type:"seen",revision:0})));

const room = newRoom("online",true,{humanSlots:2,difficulty:"hard"});
const start=1000000;
update(room,{action:"join"},start,()=>"host");
update(room,{action:"join"},start,()=>"guest");
update(room,{action:"start",token:"host"},start);
assert.equal(nextSimulationDeadline(room,start),room.endsAt-24000);
simulate(room,start,room.players[0],"bomb");
simulate(room,start,room.players[1],"bomb");
assert.equal(nextSimulationDeadline(room,start),start+2500);
simulate(room,start+5000);
assert.equal(room.phase,"finished");
assert.equal(room.winner,null);
assert.ok(room.players.every(player=>player.eliminatedAt===start+2500));
assert.equal(nextSimulationDeadline(room,start+5000),Infinity);
console.log("Passed protocol bounds, field stripping, version checks, and overdue simultaneous detonation.");

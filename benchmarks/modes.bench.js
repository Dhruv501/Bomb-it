import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {soloTransport} from "../transport.js";
let clock=0;
const solo=soloTransport(()=>clock);
const initial=solo.dispatch({action:"solo",gameMode:"survival",botCount:3,arenaSize:"large",difficulty:"hard"}).state;
assert.equal(initial.players.length,4);
let bytes=0,snapshots=0,peak=0,steps=0,simulationMs=0;
for(clock=35;clock<=45000;clock+=35){
  const start=performance.now();
  const result=solo.tick();
  simulationMs+=performance.now()-start;
  steps++;
  if(result){
    const size=Buffer.byteLength(JSON.stringify(result.state));
    snapshots++;
    bytes+=size;
    peak=Math.max(peak,size);
  }
}
console.log(JSON.stringify({mode:"survival",simulatedSeconds:45,steps,simulationAndSerializationMs:simulationMs,
  localSnapshots:snapshots,localSnapshotBytes:bytes,largestSnapshot:peak,networkBytes:0,sqliteWrites:0}));

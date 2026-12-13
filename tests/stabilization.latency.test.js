import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket,{WebSocketServer} from "ws";
import { latencyProbe,percentile } from "../benchmarks/stabilization.latency.js";

const server=new WebSocketServer({host:"127.0.0.1",port:0});
await once(server,"listening");
server.on("connection",socket=>socket.on("message",async raw=>{
  const {id,delay}=JSON.parse(raw);
  await wait(delay);
  if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:"ack",id}));
}));
const socket=new WebSocket("ws://127.0.0.1:"+server.address().port);
await once(socket,"open");
try {
  const traces=[];
  const probe=latencyProbe(trace=>traces.push(trace),600);
  socket.on("message",raw=>{
    const arrival=performance.now();
    probe.received(JSON.parse(raw),arrival);
  });
  const configurations=[[5,0],[75,0],[180,0],[75,100],[750,0]];
  for(const [index,[delay,schedulingDelay]] of configurations.entries()){
    const planned=performance.now();
    if(schedulingDelay)await wait(schedulingDelay);
    probe.sent(index+1,planned,"test",performance.now());
    socket.send(JSON.stringify({id:index+1,delay}));
    await wait(delay+35);
    const trace=traces.find(t=>t.id===index+1);
    assert.ok(trace);
    if(delay===750){assert.equal(trace.result,"timeout");continue;}
    assert.equal(trace.result,"ack");
    assert.ok(trace.elapsed>=delay-3 && trace.elapsed<=delay+100,JSON.stringify(trace));
    if(schedulingDelay)assert.ok(trace.sentAt-trace.plannedAt>=schedulingDelay-3);
  }
  const result=probe.snapshot();
  assert.equal(result.ack.n,4);
  assert.equal(result.timedOut,1);
  assert.equal(result.late,1);
  assert.equal(percentile([1,2,3,500],.99),500);
  console.log(JSON.stringify({event:"controlled_endpoint",configurations,traces,result}));
} finally{
  socket.close();
  await new Promise(resolve=>server.close(resolve));
}

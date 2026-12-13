import { readFileSync } from "node:fs";
import { percentile } from "./stabilization.latency.js";
const groups=new Map();
const poolAll=process.argv.includes("--pool-all");
const files=process.argv.slice(2).filter(arg=>arg!=="--pool-all");
for(const file of files){
  let configuration,terminated=false;
  const windows=[],traces=[],done=[],server=[],host=[];
  const timingByCommand=new Map();
  const commandKey=row=>[row.room,row.index,row.id].join(":");
  for(const line of readFileSync(file,"utf8").split(/\r?\n/)){
    if(!line.startsWith("{"))continue;
    let row;
    try{row=JSON.parse(line);}catch{continue;}
    if(row.event==="probe_configuration")configuration=row;
    if(row.event==="probe_complete")terminated=true;
    if(row.event==="room_window")windows.push(row);
    if(row.event==="room_complete")done.push(row);
    if(row.event==="command_trace")traces.push(row);
    if(row.event==="server_trace"){
      server.push(row.timing);
      timingByCommand.set(commandKey(row),row.timing);
    }
    if(row.event==="host_window")host.push(row);
  }
  if(!configuration)continue;
  const sizes=rows=>({n:rows.length,p50:percentile(rows,.5),p95:percentile(rows,.95),p99:percentile(rows,.99),max:percentile(rows,1)});
  const ack=traces.filter(r=>r.result==="ack").map(r=>r.elapsed);
  const schedule=traces.filter(r=>r.result!=="late").map(r=>r.sentAt-r.plannedAt);
  const correlated=traces.filter(row=>row.result==="ack" && timingByCommand.has(commandKey(row))).map(row=>{
    const timing=timingByCommand.get(commandKey(row));
    return {...row,timing,residual:row.elapsed-timing.beforeAck};
  });
  const totals=windows.flatMap(r=>r.data).reduce((n,r)=>{
    for(const field of ["sent","timedOut","rejected","closed","late"])n[field]=(n[field]??0)+(r.metrics[field]??0);
    return n;
  },{});
  const elapsedSeconds=done.reduce((n,r)=>n+r.elapsed/1000,0);
  const complete=terminated && configuration.count===done.length && done.every(r=>!r.localErrors &&
    (configuration.scenario==="lifecycle"?r.endReason?.code===4004:r.elapsed>=configuration.seconds*1000));
  const roomTypes=new Map(done.map(r=>[r.room,configuration.scenario==="classic" ||
    configuration.scenario==="blend" && (r.index+Number(!!configuration.startWithMixed))%2===0?"classic":"mixed"]));
  const ackByRoomType=Object.fromEntries(["classic","mixed"].map(type=>[
    type,sizes(traces.filter(row=>row.result==="ack" && roomTypes.get(row.room)===type).map(row=>row.elapsed))
  ]));
  console.log(JSON.stringify({event:"g1_run_summary",file,configuration,complete,totals,elapsedSeconds,
    cohorts:done.map(r=>({index:r.index,elapsed:r.elapsed,activeMs:r.activeMs,...r.counts,endReason:r.endReason})),
    ack:sizes(ack),ackByRoomType,schedule:sizes(schedule),host:{
      cpu:sizes(host.map(x=>x.cpuFraction).filter(Number.isFinite)),
      freeMemory:sizes(host.map(x=>x.freeMemory)),
      eventLoopP99:sizes(host.map(x=>x.eventLoopP99)),
      sqliteBytes:sizes(host.map(x=>x.sqliteBytes)),
      clientGcMs:sizes(host.map(x=>x.gcMs))
    },traceServer:Object.fromEntries(
      ["preStep","step","validation","apply","checkpoint","serialization","sqlCall","syncBarrier","beforeAck"]
        .map(key=>[key,sizes(server.map(r=>r[key]).filter(Number.isFinite))])),
    correlatedResidual:sizes(correlated.map(row=>row.residual)),
    correlatedOutliers:correlated.sort((a,b)=>b.elapsed-a.elapsed).slice(0,8),
    outliers:traces.filter(r=>r.result==="ack").sort((a,b)=>b.elapsed-a.elapsed).slice(0,8)}));
  if(complete && ack.length && (poolAll || configuration.count===10)){
    const key=[configuration.scenario,configuration.seconds,configuration.full,configuration.diagnostic].join(":");
    const pool=(name,values)=>{
      if(!groups.has(name))groups.set(name,[]);
      for(const value of values)groups.get(name).push(value);
    };
    if(poolAll){
      const group=[configuration.count,configuration.mixedGame??"classic",key].join(":");
      pool(group+":all",ack);
      for(const type of ["classic","mixed"]){
        const samples=traces.filter(row=>row.result==="ack" && roomTypes.get(row.room)===type).map(row=>row.elapsed);
        if(samples.length)pool(group+":"+type,samples);
      }
    }else pool(key,ack);
  }
}
for(const [key,values] of groups)console.log(JSON.stringify({event:"g1_pooled_ack",key,n:values.length,
  p50:percentile(values,.5),p95:percentile(values,.95),p99:percentile(values,.99),max:percentile(values,1)}));

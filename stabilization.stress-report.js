import {readFileSync} from "node:fs";

const q=(values,p)=>{
  const sorted=[...values].sort((a,b)=>a-b);
  return sorted.length?sorted[Math.min(sorted.length-1,Math.floor(sorted.length*p))]:null;
};
const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
for(const file of process.argv.slice(2)){
  const lines=readFileSync(file,"utf8").split(/\r?\n/);
  const byRoom=new Map(), runs=[];
  let run;
  for(const line of lines){
    if(!line.startsWith("{"))continue;
    const item=JSON.parse(line);
    if(item.event==="audit_run"){run={...item,clients:[],accounting:{calls:0,rowsRead:0,rowsWritten:0}};runs.push(run);}
    if(item.event==="audit_client"){run.clients.push(item);byRoom.set(item.room,item);}
    if(item.event==="resource_accounting" && run){
      run.accounting.calls++;
      run.accounting.rowsRead+=item.reads??0;
      run.accounting.rowsWritten+=item.writes??0;
    }
    if(item.event==="audit_room" && byRoom.has(item.room))byRoom.get(item.room).measured=item;
  }
  const raw=new Map();
  for(const r of runs){
    const row=r.clients.map(client=>{
      const {workload,commands,suppressed,ackSamples,ackMs,ackP50,ackP95,ackP99,ackMax,
        eventLoopP99,eventLoopMax,seconds,activeSeconds,roundsCompleted,parseSamples,parseP95,reconstructMs,
        nodeRss,heap,errors,traffic,measured}=client;
      const key=r.concurrentRooms+":"+workload;
      if(ackMs){
        if(!raw.has(key))raw.set(key,[]);
        for(const sample of ackMs)raw.get(key).push(sample);
      }
      return {workload,commands,suppressed,ackSamples:ackSamples??(errors===0?commands:null),ackP50,ackP95,ackP99,ackMax,
        eventLoopP99,eventLoopMax,seconds,activeSeconds,roundsCompleted,parseSamples,parseP95,reconstructMs,
        nodeRss,heap,errors,clientBytes:Object.values(traffic).reduce((n,x)=>n+x.bytes,0),
        room:measured&&{step:measured.steps,sqlRows:measured.sqliteRowsWritten,readRows:measured.sqliteRowsRead,
          sqlCallMs:measured.sqlCallMs,meanSqlCallMs:measured.sqlCallMs/Math.max(1,measured.checkpointWrites),
          maxSqlCallMs:measured.maxSqlCallMs,serializationMs:measured.serializationMs,deltaMs:measured.deltaMs,
          bytes:measured.bytes,alarmWrites:measured.alarmWrites,alarms:measured.alarms,baselines:measured.baselinePeak,
          outstanding:measured.outstandingPeak,timerActiveMs:measured.timerActiveMs,
          incoming:Object.values(measured.incoming).reduce((n,x)=>n+x,0),
          outgoing:Object.values(measured.outgoing).reduce((n,x)=>n+x.count,0)}};
    });
    console.log(JSON.stringify({event:"stress_run",file,repetition:r.repetition,rooms:r.concurrentRooms,quick:r.quick,
      complete:r.clients.length===r.concurrentRooms,accounting:r.accounting,clients:row}));
  }
  for(const [workload,samples] of raw)console.log(JSON.stringify({event:"stress_pooled",file,workload,n:samples.length,
    p50:q(samples,.5),p95:q(samples,.95),p99:q(samples,.99),max:q(samples,1),mean:mean(samples)}));
}

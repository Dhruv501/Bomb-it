import { performance } from "node:perf_hooks";

export const percentile=(samples,p)=>{
  if(!samples.length)return null;
  const sorted=[...samples].sort((a,b)=>a-b);
  return sorted[Math.min(sorted.length-1,Math.floor(sorted.length*p))];
};

export function latencyProbe(write=()=>{},timeout=8000){
  let pending=null, expiration;
  let sent=0,late=0,timedOut=0,rejected=0,closed=0;
  const expired=new Set();
  let cells={};
  const measure=(key,value)=>{
    (cells[key]??=[]).push(value);
  };
  const finish=(result,frame,at)=>{
    clearTimeout(expiration);
    const trace={...pending,result,elapsed:at-pending.sentAt};
    if(frame?.type==="ack" || frame?.type==="error")measure("response",trace.elapsed);
    if(result==="ack")measure("ack",trace.elapsed);
    if(result==="error")rejected++;
    if(result==="timeout"){
      timedOut++;
      expired.add(pending.id);
      if(expired.size>32)expired.delete(expired.values().next().value);
    }
    if(result==="closed")closed++;
    write(trace);
    pending=null;
    return trace;
  };
  return {
    get pending(){return Boolean(pending);},
    sent(id,plannedAt,action,at=performance.now()){
      if(pending)throw Error("More than one command in flight");
      sent++;
      measure("scheduling",at-plannedAt);
      pending={id,plannedAt,sentAt:at,action};
      expiration=setTimeout(()=>{if(pending?.id===id)finish("timeout",null,performance.now());},timeout);
    },
    received(frame,at=performance.now()){
      if(!["ack","error"].includes(frame.type) || !Number.isInteger(frame.id))return;
      if(pending?.id===frame.id){
        if(at>=pending.sentAt+timeout){
          const trace=finish("timeout",null,pending.sentAt+timeout);
          expired.delete(frame.id);
          late++;
          write({...trace,result:"late",elapsed:at-trace.sentAt});
        }else finish(frame.type,frame,at);
      }else if(expired.delete(frame.id))late++;
    },
    close(at=performance.now()){if(pending)finish("closed",null,at);},
    snapshot(){
      const stats={sent,timedOut,rejected,closed,late};
      for(const [key,values] of Object.entries(cells)){
        stats[key]={n:values.length,p50:percentile(values,.5),p95:percentile(values,.95),p99:percentile(values,.99),max:percentile(values,1)};
      }
      cells={};
      sent=late=timedOut=rejected=closed=0;
      return stats;
    }
  };
}

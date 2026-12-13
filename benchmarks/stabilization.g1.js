import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFile,mkdir,mkdtemp,readdir,readFile,rm,stat,writeFile } from "node:fs/promises";
import { cpus,freemem,tmpdir,totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { monitorEventLoopDelay,PerformanceObserver,performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { group,start,connect,leave,setEndpoint,closeClients } from "../tests/multiplayer.integration.js";
import { movementFilter } from "../transport.js";
import { latencyProbe } from "./stabilization.latency.js";
import { instrument } from "./stabilization.instrument.js";

const log=fields=>console.log(JSON.stringify(fields));
const workerMode=process.argv[2]==="--worker";
if(workerMode){
  process.env.WRANGLER_SEND_METRICS="false";
  const {unstable_dev}=await import("wrangler");
  const [source,storage,vars]=process.argv.slice(3);
  const worker=await unstable_dev(join(source,"multiplayer-worker.js"),{
    config:join(source,"wrangler.toml"),ip:"127.0.0.1",port:0,local:true,inspect:false,persistTo:storage,
    vars:JSON.parse(vars),logLevel:process.env.FUSE_QUIET_WORKER==="1"?"error":"info",experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  process.send({port:worker.port,pid:process.pid});
  let cpu=process.cpuUsage();
  const metrics=setInterval(()=>{
    const usage=process.cpuUsage(cpu);
    cpu=process.cpuUsage();
    log({event:"worker_controller_window",pid:process.pid,cpu:usage,memory:process.memoryUsage()});
  },30000);
  process.once("message",async()=>{clearInterval(metrics);await worker.stop();process.disconnect();});
}else await run();

async function run(){
  const [secondsArg="300",roomsArg="2",scenario="mixed"]=process.argv.slice(2);
  const seconds=Number(secondsArg), count=Number(roomsArg);
  assert.ok(Number.isInteger(seconds)&&seconds>=5 && seconds<=7200);
  assert.ok(Number.isInteger(count)&&count>=1&&count<=16);
  assert.ok(["classic","mixed","blend","lifecycle"].includes(scenario));
  const hard=scenario==="lifecycle";
  const startWithMixed=process.env.FUSE_FIRST_MIXED==="1";
  if(hard)assert.equal(seconds,7200);
  const diagnostic=process.env.FUSE_PHASE_TRACE==="1";
  const sampleEvery=Number(process.env.FUSE_PHASE_SAMPLE_EVERY??16);
  assert.ok(Number.isInteger(sampleEvery)&&sampleEvery>=1);
  const raw=process.env.FUSE_RAW_ACKS==="1";
  const bufferAcks=raw && process.env.FUSE_BUFFER_ACKS==="1";
  // A 300-second cohort has at most 1,364 intention slots per client.
  if(bufferAcks)assert.ok(seconds<=300);
  const buffered=[];
  const writeTrace=row=>{if(bufferAcks)buffered.push(row);else log(row);};
  const full=process.env.FUSE_FULL_SNAPSHOT==="1";
  const root=await mkdtemp(join(tmpdir(),"fuse-g1-"));
  const source=join(root,"source"),storage=join(root,"sqlite");
  const history=new WeakMap();
  let child;
  try{
    await mkdir(source);
    for(const name of ["game.js","modes.js","protocol.js","state-sync.js","multiplayer-worker.js",
      "multiplayer-room.js","resource-budget.js","resource-ledger.js","wrangler.toml"]){
      await copyFile(join(process.env.FUSE_AUDIT_SOURCE??".",name),join(source,name));
    }
    process.env.FUSE_AUDIT_FIXED_ARENAS="1";
    if(!diagnostic)process.env.FUSE_AUDIT_LIGHT="1";
    await instrument(source,5501);
    if(diagnostic)await traceServer(join(source,"multiplayer-room.js"),sampleEvery);
    const vars={METRICS_INTERVAL_SECONDS:"60"};
    if(count>4)vars.ROOMS_PER_IP_PER_MINUTE="30";
    if(seconds>1800)vars.ROOM_ACTIVE_SECONDS=String(seconds+(hard?0:120));
    child=fork(fileURLToPath(import.meta.url),["--worker",source,storage,JSON.stringify(vars)],{
      windowsHide:true,stdio:["ignore","inherit","inherit","ipc"]
    });
    const [{port,pid}]=await once(child,"message",{signal:AbortSignal.timeout(90000)});
    setEndpoint("ws://127.0.0.1:"+port);
    process.env.FUSE_TEST_HANDSHAKE_MS="30000";
    if(!full)process.env.FUSE_CODEC="delta1";
    else delete process.env.FUSE_CODEC;
    log({event:"probe_configuration",utc:new Date().toISOString(),seconds,count,scenario,startWithMixed,mixedGame:process.env.FUSE_G2_MIXED_MODE==="1"?"deathmatch":"classic",full,diagnostic,sampleEvery:diagnostic?sampleEvery:null,bufferAcks,syncProbe:process.env.FUSE_SYNC_PROBE==="1",vars,
      version:process.version,clientPid:process.pid,workerPid:pid,slotsMs:220,seed:5501});
    // Stagger formation to keep cold WebSocket reservation traffic outside the timed workload.
    const rooms=[];
    let upgradeBatch=0;
    for(let i=0;i<count;i++){
      const classic=scenario==="classic" || scenario==="blend" && (i+Number(startWithMixed))%2===0;
      const pilots=classic?4:2;
      // The gateway allows 40 upgrades per address per ten-second window.
      if(upgradeBatch+pilots>36){
        await sleep(10200);
        upgradeBatch=0;
      }
      rooms.push(await group(pilots,classic?0:2,"hard",{duration:60,arena:0,...(!classic && process.env.FUSE_G2_MIXED_MODE==="1"?{gameMode:"deathmatch"}:{})}));
      upgradeBatch+=pilots;
    }
    await Promise.all(rooms.map(({host,clients})=>start(host,clients)));
    const eventLoop=monitorEventLoopDelay({resolution:10});eventLoop.enable();
    let gcCount=0,gcMs=0;
    const gc=new PerformanceObserver(entries=>{
      for(const entry of entries.getEntries()){gcCount++;gcMs+=entry.duration;}
    });gc.observe({entryTypes:["gc"]});
    let previousCpus=cpus(),previousCpu=process.cpuUsage();
    let samplePending;
    const sample=setInterval(()=>{
      if(samplePending)return;
      samplePending=collectWindow().catch(error=>log({event:"host_sample_error",message:error.code??error.message}))
        .finally(()=>{samplePending=null;});
    },30000);
    async function collectWindow(){
      const current=cpus(),nowCpu=process.cpuUsage();
      const totals=(entries,key)=>entries.reduce((n,x)=>n+(key?x.times[key]:Object.values(x.times).reduce((a,b)=>a+b,0)),0);
      const total=totals(current)-totals(previousCpus);
      const idle=totals(current,"idle")-totals(previousCpus,"idle");
      previousCpus=current;
      const cpuUs=(nowCpu.user+nowCpu.system)-(previousCpu.user+previousCpu.system);
      previousCpu=nowCpu;
      const sizes=await sqliteSize(storage);
      log({event:"host_window",utc:new Date().toISOString(),freeMemory:freemem(),totalMemory:totalmem(),cpuFraction:total?1-idle/total:null,
        clientCpuUs:cpuUs,eventLoopP99:eventLoop.percentile(99)/1e6,eventLoopMax:eventLoop.max/1e6,
        gcCount,gcMs,memory:process.memoryUsage(),...sizes});
      eventLoop.reset();gcCount=gcMs=0;
    }
    try{
      try{await Promise.all(rooms.map((room,index)=>tape(room,index)));}
      finally{for(const row of buffered)log(row);}
      log({event:"probe_complete",count,seconds,scenario,...await sqliteSize(storage)});
    }finally{clearInterval(sample);await samplePending;eventLoop.disable();gc.disconnect();}
  }finally{
    closeClients();
    if(child?.connected){
      const exited=once(child,"exit",{signal:AbortSignal.timeout(60000)});
      child.send("stop");
      await exited;
    }
    await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:200});
  }

  function attach(client,room,index){
    const outliers=[];
    let closed=false,planned=null;
    const probe=latencyProbe(trace=>{
      if(raw)writeTrace({event:"command_trace",room,index,...trace});
      if(trace.elapsed>=75 || trace.result!=="ack"){
        if(outliers.length<24)outliers.push(trace);
      }
      if(trace.result==="timeout" && client.socket.readyState===1)client.close();
    });
    const filter=movementFilter();
    client.observeSend=(message,at)=>{
      if(planned!==null && message.type==="command")probe.sent(message.id,planned,message.action,at);
    };
    client.observeFrame=(message,at)=>{
      probe.received(message,at);
      if(message.timing && diagnostic)log({event:"server_trace",room,index,id:message.id,timing:message.timing});
    };
    client.socket.once("close",()=>{closed=true;probe.close();});
    const state={probe,outliers,filter,get closed(){return closed;},dispatch(action,deadline){
      planned=deadline;
      try{client.send({type:"command",action,id:client.ready.nextCommand++});}
      finally{planned=null;}
    }};
    history.set(client,state);
    return state;
  }

  async function tape(room,index){
    const {host,clients,route}=room;
    const code=host.ready.code;
    clients.forEach((client,i)=>attach(client,code,i));
    const endAt=host.snapshot.state.hardExpiresAt;
    const begin=performance.now(), duration=seconds*1000;
    const counts={intended:0,skippedWake:0,skippedBusy:0,filtered:0,inactive:0,rounds:0,reconnects:0,startErrors:0};
    let windowAt=begin,startAt=begin,activeMs=0,lastAt=begin,lastStart=begin;
    let lastResult=null,slot=0,reconnectAt=begin+12000,nextIdle=begin+60000;
    let endReason=null, localErrors=0;
    function sample(){
      const data=clients.map((client,slot)=>{
        const state=history.get(client);
        return {slot,metrics:state.probe.snapshot(),outliers:state.outliers.splice(0),
          maxSnapshot:client.stats.maxSnapshot,reconstructMs:client.stats.reconstructMs??0};
      });
      log({event:"room_window",index,room:code,elapsed:performance.now()-begin,activeMs,
        counts:{...counts},data});
    }
    try{
      while(hard || performance.now()-begin<duration){
        const now=performance.now();
        const wall=Date.now();
        if(hard && wall>endAt+30000)throw Error("Absolute expiry was not observed");
        if(host.closed){
          endReason={...host.closed,at:wall};
          if(hard && host.closed.code===4004 && /time limit/i.test(host.closed.reason) && wall>=endAt)break;
          throw Error("Unexpected host closure: "+JSON.stringify(host.closed));
        }
        if(host.error)throw host.error;
        const scheduled=Math.max(slot,Math.floor((now-begin)/220));
        counts.skippedWake+=(scheduled-slot)*clients.length;
        slot=scheduled;
        const planned=begin+slot*220;
        const {phase,finishedAt}=host.snapshot.state;
        if(phase==="playing")activeMs+=now-lastAt;
        lastAt=now;
        if(phase==="finished"){
          if(lastResult!==finishedAt){lastResult=finishedAt;counts.rounds++;}
          const untilExpiry=endAt-wall;
          // Leave a bounded gap between rounds and schedule the last one inside the hard-expiry window.
          const idleGap=seconds>=300?12000:1200;
          const finalRound=hard && untilExpiry>93000 && untilExpiry<=110000;
          const ordinary=(!hard || untilExpiry>110000) && wall-finishedAt>=idleGap;
          if(lastStart<=startAt && now-lastStart>=350 && (finalRound || ordinary) &&
             clients.every(p=>!history.get(p).probe.pending)){
            lastStart=now;
            const outcome=await host.command("start");
            if(outcome.type==="error"){counts.startErrors++;throw Error(outcome.error);}
            await host.state(s=>s.phase==="playing");
            startAt=performance.now();
          }
        }else if(phase==="playing"){
          const idle=seconds>=300 && now>=nextIdle && now<nextIdle+8000;
          if(now>=nextIdle+8000)nextIdle+=60000;
          for(const client of clients){
            const state=history.get(client);
            const pilot=client.snapshot.state.players.find(p=>p.slot===client.ready.slot);
            if(idle || !pilot?.alive || state.closed){counts.inactive++;continue;}
            counts.intended++;
            if(state.probe.pending){counts.skippedBusy++;continue;}
            const action=slot%15===0?"bomb":["right","down","left","up"][(slot+pilot.slot)%4];
            if(state.filter.suppress(client.snapshot.state,pilot,action,now)){counts.filtered++;continue;}
            state.dispatch(action,planned);
          }
        }
        if(seconds>=300 && now>=reconnectAt && !history.get(clients[1]).probe.pending){
          sample();
          const old=clients[1];
          old.close();
          await once(old.socket,"close",{signal:AbortSignal.timeout(5000)}).catch(()=>{});
          clients[1]=await connect(route,{action:"resume",token:old.ready.token});
          attach(clients[1],code,1);counts.reconnects++;reconnectAt=performance.now()+120000;
        }
        for(const client of clients){
          if(client.messages.length>64)client.messages.splice(0,client.messages.length-64);
          if(client.error)throw client.error;
          if(client.closed && (phase!=="finished" || !hard))throw Error(JSON.stringify(client.closed));
        }
        if(now-windowAt>=30000){sample();windowAt=now;}
        slot++;
        await sleep(Math.max(110,begin+slot*220-performance.now()));
      }
    }catch(error){localErrors++;throw error;}
    finally{
      if(!endReason)await Promise.all(clients.map(async client=>{
        const state=history.get(client);
        const limit=performance.now()+8500;
        while(state.probe.pending && performance.now()<limit)await sleep(50);
      }));
      sample();
      log({event:"room_complete",room:code,index,elapsed:performance.now()-begin,activeMs,counts,localErrors,endAt,endReason});
      if(!endReason && !localErrors)await leave(clients);
    }
  }
}

async function sqliteSize(root){
  const entries=await readdir(root,{recursive:true,withFileTypes:true});
  const paths=entries.filter(e=>e.isFile() && /\.sqlite(?:-wal|-shm)?$/.test(e.name));
  const sizes=await Promise.all(paths.map(e=>stat(join(e.parentPath,e.name)).then(s=>s.size,()=>0)));
  return {sqliteFiles:paths.length,sqliteBytes:sizes.reduce((a,b)=>a+b,0)};
}

async function traceServer(file,sampleEvery){
  let source=(await readFile(file,"utf8")).replaceAll("\r\n","\n");
  function edit(anchor,replacement){
    assert.ok(source.includes(anchor),anchor);
    source=source.replace(anchor,replacement);
  }
  edit("    let now = Date.now();\n    this.metrics.incoming++;",
    "    const entry=performance.now();\n    let timing;\n    let now = Date.now();\n    this.metrics.incoming++;");
  edit("      this.step(now,false,true);","      const preStep=performance.now();\n      this.step(now,false,true);\n      const stepped=performance.now();");
  edit('        const category = motion.has(message.action)',`        if(message.id%${sampleEvery}===0)timing={handlerAt:entry,preStep:preStep-entry,
          step:stepped-preStep,validation:performance.now()-stepped,phase:this.room.phase,
          bots:this.room.players.filter(player=>player.bot).length,bombs:this.room.bombs.length,
          alarms:this.metrics.alarms,grant:this.grant?.epoch,deltas:this.metrics.deltas};
        const category = motion.has(message.action)`);
  edit("        let accepted;","        const applyAt=performance.now();\n        let accepted;");
  source=source.replaceAll("this.commitCommand(socket,message,token,session,category,accepted,now);",
    "this.commitCommand(socket,message,token,session,category,accepted,now,timing,applyAt);");
  const signature="  commitCommand(socket,message,token,session,category,accepted,now) {";
  edit(signature,signature.replace("now)","now,timing,applyAt)")+"\n    if(timing)timing.apply=performance.now()-applyAt;");
  const save="    this.save(now,labels.join(\".\"));";
  edit(save,`    const saveAt=performance.now();
    const cpuBefore=this.audit.serializationMs,sqlBefore=this.audit.sqlCallMs;
${save}
    if(timing)Object.assign(timing,{checkpoint:performance.now()-saveAt,
      serialization:this.audit.serializationMs-cpuBefore,sqlCall:this.audit.sqlCallMs-sqlBefore,
      beforeAck:performance.now()-timing.handlerAt});
`);
  edit('    else this.send(socket,{type:"ack",id:message.id});',
    '    else this.send(socket,{type:"ack",id:message.id,...(timing?{timing}:{})});');
  if(process.env.FUSE_SYNC_PROBE==="1"){
    const call="this.commitCommand(socket,message,token,session,category,accepted,now,timing,applyAt);";
    edit("  commitCommand(socket,","  async commitCommand(socket,");
    edit("            "+call,"            await "+call);
    edit("        "+call,"        if(timing)await this.ctx.blockConcurrencyWhile(()=>"+
      call.slice(0,-1)+");\n        else await "+call);
    edit("    if(timing)Object.assign(timing,{checkpoint:",
      "    const checkpointEnd=performance.now();\n    if(timing)await this.ctx.storage.sync();\n"+
      "    if(timing)Object.assign(timing,{syncBarrier:performance.now()-checkpointEnd,checkpoint:");
    edit("checkpoint:performance.now()-saveAt,","checkpoint:checkpointEnd-saveAt,");
  }
  await writeFile(file,source);
}

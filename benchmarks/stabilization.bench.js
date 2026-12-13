import assert from "node:assert/strict";
import {monitorEventLoopDelay} from "node:perf_hooks";
import WebSocket from "ws";
import {copyFile,mkdir,mkdtemp,readdir,rm,stat} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as sleep} from "node:timers/promises";
import {unstable_dev} from "wrangler";
import {group,start,leave,connect,closeClients,setEndpoint} from "../tests/multiplayer.integration.js";
import {movementFilter} from "../transport.js";
import {instrument} from "./stabilization.instrument.js";

const root=await mkdtemp(join(tmpdir(),"fuse-audit-"));
const source=join(root,"source");
process.env.WRANGLER_SEND_METRICS="false";
if(process.argv.includes("--delta"))process.env.FUSE_CODEC="delta1";
const intent=process.argv.includes("--intent");
const sourceFiles=process.env.FUSE_AUDIT_SOURCE??".";
const quick=process.argv.includes("--quick");
const repetitions=Number(process.env.FUSE_AUDIT_REPS??1);
const mixedDuration=Number(process.env.FUSE_AUDIT_MIXED_DURATION??180);
const focus=process.env.FUSE_AUDIT_WORKLOADS?.split(",");
const diagnostic=process.argv.includes("--diagnostic");
const strictTape=process.argv.includes("--strict-tape");
const soakSeconds=Number(process.env.FUSE_AUDIT_SOAK_SECONDS??0);
const selected=(name,...args)=>!focus || focus.includes(name)?workload(name,...args):undefined;
let worker;
const quantile=(values,p)=>values.length?[...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.floor(values.length*p))]:null;

async function workload(label,humans,bots,seconds,settings={},behavior="play") {
  const {host,clients,route}=await group(humans,bots,"hard",{...settings,arena:0});
  const urls=clients.map(p=>p.ready.code);
  const parse=[],ack=[],seeds=[];
  const inFlight=new Map(), filters=new WeakMap();
  const traceClients=[];
  const traffic={};
  function wire(p) {
    traceClients.push(p);
    if(intent)filters.set(p,movementFilter());
    p.socket.on("message",raw=>{
      const at=performance.now();
      const frame=JSON.parse(raw);
      parse.push(performance.now()-at);
      traffic[frame.type]??={count:0,bytes:0};
      traffic[frame.type].count++;
      traffic[frame.type].bytes+=raw.length;
      if(["snapshot","delta"].includes(frame.type) && p.snapshot.state.seed!==undefined &&
        !seeds.includes(p.snapshot.state.seed))seeds.push(p.snapshot.state.seed);
      const sent=inFlight.get(p);
      if(sent && sent.id===frame.id){ack.push(at-sent.at);inFlight.delete(p);}
    });
  }
  for(const client of clients)wire(client);
  if(behavior!=="idle")await start(host,clients);
  const eventLoop=diagnostic?monitorEventLoopDelay({resolution:10}):null;
  eventLoop?.enable();
  const cpuStarting=process.cpuUsage();
  let sampleAt=performance.now();
  const begin=performance.now();
  let last=begin,activeMs=0,rounds=0,errors=0,sent=0,suppressed=0,finished=null,reconnected=false,skippedSlots=0,maxSlotDelay=0,startErrors=[];
  const duration=(soakSeconds || (quick?Math.min(seconds,12):seconds))*1000;
  for(let cycle=0;performance.now()-begin<duration;cycle++){
    const now=performance.now();
    if(strictTape){
      const slot=Math.max(cycle,Math.floor((now-begin)/220));
      skippedSlots+=slot-cycle;
      cycle=slot;
    }
    maxSlotDelay=Math.max(maxSlotDelay,now-(begin+cycle*220));
    const phase=host.snapshot.state.phase;
    if(phase==="playing" && !host.snapshot.state.objective?.intermissionAt)activeMs+=now-last;
    last=now;
    if(behavior==="idle") {
      if(cycle%50===0)for(const p of clients)p.send({type:"ping"});
    } else if(phase==="finished") {
      const newResult=finished!==host.snapshot.state.finishedAt;
      if(newResult){finished=host.snapshot.state.finishedAt;rounds++;}
      if(newResult || (!strictTape && !soakSeconds)){
        const started=await host.command("start");
        if(started.type==="error" && startErrors.length<32)startErrors.push(started.error);
      }
    } else {
      const ops=clients.map(async p=>{
        const player=p.snapshot.state.players.find(other=>other.slot===p.ready.slot);
        if(!player?.alive || p.socket.readyState!==1)return;
        const moves=["right","down","left","up"];
        const frequency=behavior==="rematch"?5:15;
        const action=cycle%frequency===0?"bomb":moves[(cycle+player.slot)%4];
        if(intent && filters.get(p).suppress(p.snapshot.state,player,action,now)){suppressed++;return;}
        inFlight.set(p,{id:p.ready.nextCommand,at:performance.now()});
        sent++;
        if((await p.command(action)).type==="error")errors++;
      });
      await Promise.all(ops);
    }
    if(behavior==="reconnect" && !reconnected && cycle>=12){
      const old=clients[1];
      old.close();
      clients[1]=await connect(route,{action:"resume",token:old.ready.token});
      wire(clients[1]);
      reconnected=true;
    }
    if(soakSeconds)for(const p of clients)if(p.messages.length>64)p.messages.splice(0,p.messages.length-64);
    if(soakSeconds && now-sampleAt>=60000){
      const memory=process.memoryUsage();
      const cpu=process.cpuUsage(cpuStarting);
      console.log(JSON.stringify({event:"soak_sample",workload:label,seconds:(now-begin)/1000,activeSeconds:activeMs/1000,
        rounds,acks:ack.length,ackP99:quantile(ack,.99),memory,cpu,eventLoopP99:eventLoop?.percentile(99)/1e6}));
      sampleAt=now;
    }
    // The historical tape catches up at 110 ms spacing. The strict tape drops elapsed slots.
    await sleep(Math.max(110,begin+(cycle+1)*220-performance.now()));
  }
  const elapsed=performance.now()-begin;
  eventLoop?.disable();
  const snapshot=traffic.snapshot??{bytes:0,count:0};
  console.log(JSON.stringify({event:"audit_client",workload:label,room:urls[0],humans,bots,seedBase:5501,seeds,seconds:elapsed/1000,
    activeSeconds:activeMs/1000,roundsCompleted:rounds,startErrors,skippedSlots,maxSlotDelay,commands:sent,suppressed,errors,reconnected,traffic,
    ackSamples:ack.length,parseSamples:parse.length,
    ...(diagnostic?{ackMs:ack,eventLoopP99:eventLoop.percentile(99)/1e6,eventLoopMax:eventLoop.max/1e6,
      clientCpu:process.cpuUsage(cpuStarting),heap:process.memoryUsage().heapUsed}:{}),
    snapshotMeanBytes:snapshot.count?snapshot.bytes/snapshot.count:0,ackP50:quantile(ack,.5),ackP95:quantile(ack,.95),ackP99:quantile(ack,.99),ackMax:ack.length?Math.max(...ack):null,
    reconstructMs:traceClients.reduce((n,p)=>n+(p.stats.reconstructMs??0),0),parseP50:quantile(parse,.5),parseP95:quantile(parse,.95),nodeRss:process.memoryUsage().rss}));
  await leave(clients);
}
try {
  await mkdir(source);
  for(const file of ["game.js","modes.js","protocol.js","state-sync.js","multiplayer-worker.js","multiplayer-room.js","resource-budget.js","resource-ledger.js","wrangler.toml"])
    await copyFile(join(sourceFiles,file),join(source,file)).catch(error=>{if(file!=="state-sync.js" || error.code!=="ENOENT")throw error;});
  await instrument(source,5501);
  worker=await unstable_dev(join(source,"multiplayer-worker.js"),{
    config:join(source,"wrangler.toml"),ip:"127.0.0.1",port:0,local:true,inspect:false,
    persistTo:join(root,"storage"),vars:{...(soakSeconds?{}:{ROOMS_PER_IP_PER_MINUTE:"30",MAX_DAILY_ROOMS:"100"}),METRICS_INTERVAL_SECONDS:"60"},
    experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  setEndpoint("ws://127.0.0.1:"+worker.port);
  if(process.argv.includes("--reliability"))await reliability();
  else for(let n=0;n<repetitions;n++){
    console.log(JSON.stringify({event:"audit_run",repetition:n+1,quick,intent,strictTape,fixedArenas:process.env.FUSE_AUDIT_FIXED_ARENAS==="1",concurrentRooms:focus?.length??10,mixedDuration,node:process.version}));
    await Promise.all([
      (async()=>{
        await sleep(8000);
        const entries=await readdir(join(root,"storage"),{recursive:true,withFileTypes:true});
        const sqlite=entries.filter(entry=>entry.isFile() && /\.sqlite(?:-wal|-shm)?$/.test(entry.name));
        const sizes=await Promise.all(sqlite.map(entry=>stat(join(entry.parentPath,entry.name))));
        console.log(JSON.stringify({event:"audit_storage",repetition:n+1,sqliteFiles:sqlite.length,
          bytes:sizes.reduce((sum,file)=>sum+file.size,0)}));
      })(),
      selected("classic4",4,0,180),selected("classicMixed",2,2,300,{duration:mixedDuration}),
      selected("deathmatch",4,0,180,{gameMode:"deathmatch"}),selected("tiles",4,0,60,{gameMode:"tiles"}),
      selected("hill",2,2,60,{gameMode:"hill"}),selected("ctf",4,0,60,{gameMode:"ctf"}),
      ...(focus?.includes("team")?[selected("team",2,2,60,{gameMode:"team"})]:[]),
      selected("survivalCoop",2,2,60,{gameMode:"survival"}),selected("idle",2,0,60,{},"idle"),
      selected("rematches",4,0,60,{},"rematch"),selected("reconnect",2,0,45,{gameMode:"tiles"},"reconnect")
    ]);
  }
} finally {
  closeClients();
  await worker?.stop();
  await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}


async function reliability() {
  const {host,clients}=await group(2,0,"medium");
  const guest=clients[1];
  const failedId=guest.ready.nextCommand;
  const initial=await guest.command("start");
  assert.equal(initial.type,"error");
  assert.equal((await guest.command("right")).type,"ack");
  const replay=await guest.command("start",{},failedId);
  assert.equal(replay.type,"error");
  assert.equal(replay.duplicate,true);
  console.log(JSON.stringify({event:"audit_finding",id:"R01",status:"confirmed",
    evidence:{initial:initial.type,replay:replay.type,duplicate:replay.duplicate,phase:guest.snapshot.state.phase}}));
  await leave(clients);

  const second=await group(1,0,"medium",{humanSlots:2});
  const socket=new WebSocket("ws://127.0.0.1:"+worker.port+second.route,{origin:"http://127.0.0.1:8080"});
  let snapshots=0,closed;
  function send(type,data={}){socket.send(JSON.stringify({v:1,type,...data}));}
  socket.on("open",()=>send("hello",{action:"join",name:"Slow audit client"}));
  socket.on("message",raw=>{if(JSON.parse(raw).type==="snapshot")snapshots++;});
  socket.on("error",error=>{closed={error:error.message};});
  socket.on("close",(code,reason)=>{closed={code,reason:reason.toString()};});
  await second.host.state(state=>state.players.length===2);
  await second.host.command("start");
  await second.host.state(state=>state.phase==="playing");
  assert.equal(snapshots,1);
  for(let i=0;i<3;i++){
    send("sync");
    await sleep(1100);
  }
  assert.equal(snapshots,1);
  const testStarted=Date.now();
  while(!closed && Date.now()-testStarted<16000)await sleep(100);
  assert.equal(closed?.code,4008);
  console.log(JSON.stringify({event:"audit_finding",id:"R02",status:"confirmed",evidence:{
    heldSnapshots:1,replacementsWithoutSeen:0,terminal:closed,waitAfterLastSyncMs:Date.now()-testStarted}}));
  await leave([second.host]);
}

import assert from "node:assert/strict";
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {monitorEventLoopDelay} from "node:perf_hooks";
import {setTimeout as sleep} from "node:timers/promises";
import {unstable_dev} from "wrangler";
import {closeClients,group,leave,setEndpoint,start} from "../tests/multiplayer.integration.js";

process.env.WRANGLER_SEND_METRICS="false";
const root=await mkdtemp(join(tmpdir(),"fuse-paired-"));
const seed=1580521656;
const sourceFiles=process.env.FUSE_AUDIT_SOURCE??".";
const cycles=60;
const interval=220;
const moves=["right","down","left","up"];
const files=["game.js","modes.js","protocol.js","state-sync.js","multiplayer-worker.js","multiplayer-room.js","resource-budget.js","resource-ledger.js","wrangler.toml"];
const replace=(source,from,to)=>{
  assert.ok(source.includes(from),from);
  return source.replace(from,to);
};
const stats=values=>{
  const sorted=[...values].sort((a,b)=>a-b);
  const at=p=>sorted[Math.ceil(sorted.length*p)-1];
  return {n:sorted.length,p50:at(.5),p95:at(.95),p99:at(.99),max:sorted.at(-1)};
};
async function prepare(variant){
  const directory=join(root,variant);
  await mkdir(directory);
  for(const file of files)if(file!=="state-sync.js" || sourceFiles===".")await copyFile(join(sourceFiles,file),join(directory,file));
  const game=join(directory,"game.js");
  await writeFile(game,replace(await readFile(game,"utf8"),"Math.random()*4294967296",seed+""));
  const room=join(directory,"multiplayer-room.js");
  let source=(await readFile(room,"utf8")).replaceAll("\r\n","\n");
  if(variant==="legacy-metadata"){
    // Benchmark-only proxy for the audited pre-fix accepted-command write shape.
    // The tape expects only accepted commands and performs no replay or recovery.
    const a=source.indexOf("        session.outcomes??=[];");
    const b=source.indexOf('        if (!accepted.error && message.action === "leave") this.sessions.delete(token);',a);
    assert.ok(a>=0 && b>a);
    source=source.slice(0,a)+source.slice(b);
  }
  source=replace(source,'const checkpoint = this.sql.exec("INSERT OR REPLACE INTO checkpoint VALUES(1,?)",JSON.stringify({',
    'const beforeEncode=performance.now();\n    const data=JSON.stringify({');
  source=replace(source,'    }));\n    this.metrics.checkpointWrites++;',`    });
    const beforeSql=performance.now();
    const checkpoint=this.sql.exec("INSERT OR REPLACE INTO checkpoint VALUES(1,?)",data);
    const afterSql=performance.now();
    this.profile??={encode:[],sql:[],bytes:[],slots:[],entries:[]};
    this.profile.encode.push(beforeSql-beforeEncode);
    this.profile.sql.push(afterSql-beforeSql);
    this.profile.bytes.push(data.length);
    this.profile.slots.push(this.sessions.size);
    this.profile.entries.push([...this.sessions.values()].reduce((n,s)=>n+(s.outcomes?.length??0),0));
    this.metrics.checkpointWrites++;`);
  source=replace(source,"    this.log(now,\"room_closed\");",`    console.log(JSON.stringify({event:"paired_profile",room:this.code,profile:this.profile}));
    this.log(now,"room_closed");`);
  await writeFile(room,source);
  return directory;
}
async function run(directory,variant,pair){
  const worker=await unstable_dev(join(directory,"multiplayer-worker.js"),{
    config:join(directory,"wrangler.toml"),ip:"127.0.0.1",port:0,local:true,inspect:false,
    persistTo:join(root,variant+"-"+pair),vars:{METRICS_INTERVAL_SECONDS:"60"},
    experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  try{
    setEndpoint("ws://127.0.0.1:"+worker.port);
    const {host,clients}=await group(4,0,"hard",{arena:0});
    const state=await start(host,clients);
    assert.equal(state.seed,seed);
    const rows=[],sent=new Map(),lag=[];
    for(const client of clients)client.socket.on("message",raw=>{
      const now=performance.now();
      const message=JSON.parse(raw);
      const key=client.ready.slot+":"+message.id;
      if(!sent.has(key))return;
      rows.push({key,type:message.type,ms:now-sent.get(key)});
      sent.delete(key);
    });
    const loop=monitorEventLoopDelay({resolution:10});
    loop.enable();
    const begin=performance.now();
    for(let cycle=0;cycle<cycles;cycle++){
      const target=begin+cycle*interval;
      while(performance.now()<target)await sleep(Math.max(1,target-performance.now()));
      lag.push(performance.now()-target);
      await Promise.all(clients.map(client=>{
        const {slot,nextCommand}=client.ready;
        sent.set(slot+":"+nextCommand,performance.now());
        return client.command(moves[(cycle+slot)%4]).then(reply=>assert.equal(reply.type,"ack"));
      }));
    }
    await sleep(Math.max(0,begin+cycles*interval-performance.now()));
    loop.disable();
    assert.equal(rows.length,cycles*clients.length);
    console.log(JSON.stringify({event:"paired_run",pair,variant,room:host.ready.code,seed,cycles,interval,
      elapsed:performance.now()-begin,ack:stats(rows.map(row=>row.ms)),lag:stats(lag),
      eventLoop:{p95:loop.percentile(95)/1e6,max:loop.max/1e6},rows,schedule:lag}));
    await leave(clients);
  } finally{
    closeClients();
    await worker.stop();
  }
}
try{
  const variants=["legacy-metadata","retained-outcomes"];
  const directories=Object.fromEntries(await Promise.all(variants.map(async variant=>[variant,await prepare(variant)])));
  const pairs=process.env.FUSE_AUDIT_PAIR?[Number(process.env.FUSE_AUDIT_PAIR)]:[1,2,3,4,5];
  assert.ok(pairs.every(pair=>Number.isSafeInteger(pair) && pair>0));
  console.log(JSON.stringify({event:"paired_config",node:process.version,pairs,seed,cycles,interval}));
  for(const pair of pairs){
    for(const variant of pair%2?variants:[...variants].reverse())await run(directories[variant],variant,pair);
  }
} finally {await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});}

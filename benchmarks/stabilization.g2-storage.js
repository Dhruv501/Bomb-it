import assert from "node:assert/strict";
import {mkdtemp,readdir,rm,stat} from "node:fs/promises";
import {join,relative} from "node:path";
import {tmpdir} from "node:os";
import {once} from "node:events";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as sleep} from "node:timers/promises";
import {unstable_dev} from "wrangler";
import {group,start,connect,leave,closeClients,setEndpoint} from "../tests/multiplayer.integration.js";

process.env.WRANGLER_SEND_METRICS="false";
process.env.FUSE_CODEC="delta1";
process.env.FUSE_TEST_HANDSHAKE_MS="25000";
const storage=await mkdtemp(join(tmpdir(),"fuse-g2-storage-"));
let worker;
const pageReuse=process.env.FUSE_G2_PAGE_REUSE==="1";
const log=event=>console.log(JSON.stringify(event));
async function boot(lifetime="7200"){
  assert.ok(!worker);
  worker=await unstable_dev("multiplayer-worker.js",{
    config:"wrangler.toml",ip:"127.0.0.1",port:0,local:true,inspect:false,persistTo:storage,
    vars:{ROOMS_PER_IP_PER_MINUTE:"30",ROOM_LIFETIME_SECONDS:lifetime},
    experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  setEndpoint("ws://127.0.0.1:"+worker.port);
}
async function stop(){
  closeClients();
  await worker.stop();
  worker=undefined;
}
async function measure(tag){
  const entries=await readdir(storage,{recursive:true,withFileTypes:true});
  const files=await Promise.all(entries.filter(x=>x.isFile() && /\.sqlite(?:-wal|-shm|-journal)?$/.test(x.name)).map(async x=>{
    const full=join(x.parentPath,x.name);
    return {name:relative(storage,full),full,bytes:await stat(full).then(x=>x.size,()=>0)};
  }));
  const total={databaseBytes:0,walBytes:0,auxiliaryBytes:0,dbFiles:0,
    checkpointRows:0,checkpointBytes:0,sessions:0,expiredSessions:0,retainedOutcomes:0,maxOutcomes:0,
    revisionRows:0,activeLeases:0,releasedLeases:0,expiredLeases:0,holds:0,expiredHolds:0,dayRows:0,freePages:0,pages:0,budgetUsed:[0,0,0,0,0]};
  const details=[];
  for(const {name,full,bytes} of files){
    const kind=name.endsWith(".sqlite")?"databaseBytes":name.endsWith("-wal")?"walBytes":"auxiliaryBytes";
    total[kind]+=bytes;
    const detail={name,bytes,kind};
    details.push(detail);
    if(kind!=="databaseBytes")continue;
    total.dbFiles++;
    if(worker)continue;
    const db=new DatabaseSync(full,{readOnly:true});
    try {
      const schema=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row=>row.name));
      detail.tables=[...schema];
      detail.pageSize=db.prepare("PRAGMA page_size").get().page_size;
      detail.pages=db.prepare("PRAGMA page_count").get().page_count;
      detail.freePages=db.prepare("PRAGMA freelist_count").get().freelist_count;
      total.pages+=detail.pages;
      total.freePages+=detail.freePages;
      if(schema.has("checkpoint")){
        const checkpoints=db.prepare("SELECT length(CAST(data AS BLOB)) AS bytes,data FROM checkpoint").all();
        detail.checkpoints=checkpoints.length;
        total.checkpointRows+=checkpoints.length;
        for(const row of checkpoints){
          total.checkpointBytes+=row.bytes;
          const saved=JSON.parse(row.data);
          const sessions=saved.sessions??[];
          total.sessions+=sessions.length;
          for(const [,session] of sessions){
            if(session.until && session.until<=Date.now())total.expiredSessions++;
            total.retainedOutcomes+=session.outcomeCount??0;
            total.maxOutcomes=Math.max(total.maxOutcomes,session.outcomeCount??0);
          }
        }
      }
      if(schema.has("spans"))detail.spanRows=db.prepare("SELECT count(*) AS n FROM spans").get().n;
      if(schema.has("logs"))detail.logRows=db.prepare("SELECT count(*) AS n FROM logs").get().n;
      if(schema.has("revision"))total.revisionRows+=db.prepare("SELECT count(*) AS n FROM revision").get().n;
      if(schema.has("leases")){
        const counts=db.prepare("SELECT count(CASE WHEN released=0 AND expires>? THEN 1 END) AS active, count(CASE WHEN released<>0 THEN 1 END) AS released,count(CASE WHEN expires<=? THEN 1 END) AS expired FROM leases").get(Date.now(),Date.now());
        total.activeLeases+=counts.active;
        total.releasedLeases+=counts.released;
        total.expiredLeases+=counts.expired;
      }
      if(schema.has("budget_holds")){
        const counts=db.prepare("SELECT count(*) AS n,count(CASE WHEN until<=? THEN 1 END) AS expired FROM budget_holds").get(Date.now());
        total.holds+=counts.n;
        total.expiredHolds+=counts.expired;
      }
      if(schema.has("budget_day")){
        const days=db.prepare("SELECT day,used FROM budget_day").all();
        total.dayRows+=days.length;
        for(const row of days){
          detail.budgetDay=row.day;
          total.budgetUsed=total.budgetUsed.map((n,i)=>n+JSON.parse(row.used)[i]);
        }
      }
    }finally{db.close();}
  }
  log({event:"storage_snapshot",tag,logicalInspected:!worker,total,details});
  return total;
}
async function round(room){
  await start(room.host,room.clients);
  const reply=await room.host.command("bomb");
  assert.equal(reply.type,"ack");
  await room.host.state(s=>s.phase==="finished" && s.matchComplete);
}
async function reconnect(room){
  const old=room.clients[1];
  const exit=once(old.socket,"close",{signal:AbortSignal.timeout(8000)});
  old.close();
  await exit;
  room.clients[1]=await connect(room.route,{action:"resume",token:old.ready.token});
  assert.equal(room.clients[1].ready.slot,old.ready.slot);
}
async function cleanBatch(offset,size){
  for(let index=0;index<size;index++){
    const room=await group(2,0,"medium",{duration:60,arena:0});
    await round(room);
    await reconnect(room);
    await round(room);
    await leave(room.clients);
    await sleep(300);
    log({event:"storage_cycle",number:offset+index+1,rounds:2,resumes:1});
  }
}
try{
  await boot();
  const room=await group(2,0,"medium",{duration:pageReuse?300:60,arena:0});
  await start(room.host,room.clients);
  const commands=pageReuse?1600:40;
  for(let i=0;i<commands;i++){
    assert.equal((await room.host.command(i%2?"left":"right")).type,"ack");
    await sleep(pageReuse?75:120);
    if(pageReuse && (i+1)%400===0)await measure("page-reuse-"+(i+1));
  }
  const ids=room.clients.map(x=>x.ready.token);
  const route=room.route;
  await measure("active-before-stop");
  await stop();
  const before=await measure("active-after-stop");
  assert.equal(before.checkpointRows,1);
  assert.equal(before.sessions,2);
  assert.equal(before.maxOutcomes,32);
  await boot();
  const clients=await Promise.all(ids.map(token=>connect(route,{action:"resume",token})));
  assert.equal(clients[0].snapshot.state.phase,"playing");
  const recovered={host:clients[0],clients,route};
  assert.equal((await recovered.host.command("bomb")).type,"ack");
  await recovered.host.state(s=>s.phase==="finished" && s.matchComplete);
  for(let i=0;i<8;i++)await round(recovered);
  await measure("same-room-rematches-before-stop");
  await stop();
  const reused=await measure("same-room-rematches-after-restart");
  assert.equal(reused.checkpointRows,1);
  assert.equal(reused.sessions,2);
  assert.ok(reused.maxOutcomes<=32);
  await boot();
  await leave(await Promise.all(ids.map(token=>connect(route,{action:"resume",token}))));
  for(let i=0;i<3;i++){
    if(i)await boot();
    await cleanBatch(i*4,4);
    await measure("batch-"+(i+1)+"-live-after-cleanup");
    await stop();
    const clean=await measure("batch-"+(i+1)+"-stopped");
    assert.equal(clean.checkpointRows,0);
    assert.equal(clean.sessions,0);
    assert.equal(clean.holds,0);
    assert.equal(clean.activeLeases,0);
    assert.equal(clean.releasedLeases,1+(i+1)*4);
    assert.equal(clean.dayRows,1);
  }
  await boot("60");
  const lobby=await group(2,0,"medium",{duration:60});
  const [code,reason]=await once(lobby.host.socket,"close",{signal:AbortSignal.timeout(75000)});
  assert.equal(code,4004);
  assert.match(reason.toString(),/time limit/i);
  await sleep(1000);
  await stop();
  const expired=await measure("after-natural-expiry-and-stop");
  assert.equal(expired.checkpointRows,0);
  assert.equal(expired.sessions,0);
  assert.equal(expired.holds,0);
  assert.equal(expired.activeLeases,0);
  log({event:"storage_lifecycle_complete",rematchRounds:9,newRoomCycles:12,newRoomRounds:24,expirySeconds:60});
}finally{
  if(worker)await stop();
  await rm(storage,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}

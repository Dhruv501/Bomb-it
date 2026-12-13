import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {once} from "node:events";
import {setTimeout as sleep} from "node:timers/promises";
import {unstable_dev} from "wrangler";
import {closeClients,group,leave,setEndpoint,start} from "../tests/multiplayer.integration.js";
import {movementFilter} from "../transport.js";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

const rooms=Number(process.argv[2]);
assert.ok(Number.isInteger(rooms) && rooms>=1 && rooms<=12);
process.env.WRANGLER_SEND_METRICS="false";
process.env.FUSE_CODEC="delta1";
const storage=await mkdtemp(join(tmpdir(),"fuse-g2-render-"));
let worker,child;
let running=true;
let tasks=[];
const admitted=[];
let roundChoices=[];
try{
  worker=await unstable_dev("multiplayer-worker.js",{
    config:"wrangler.toml",ip:"127.0.0.1",port:0,local:true,inspect:false,persistTo:storage,
    vars:{APPROVED_ORIGINS:"http://127.0.0.1:8080,http://127.0.0.1:8188",ROOMS_PER_IP_PER_MINUTE:"30"},
    experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  setEndpoint("ws://127.0.0.1:"+worker.port);
  let upgrades=0;
  for(let i=0;i<rooms-1;i++){
    const classic=i%2===0,pilots=classic?4:2;
    if(upgrades+pilots>32){await sleep(10200);upgrades=0;}
    admitted.push(await group(pilots,classic?0:2,"hard",{duration:60,arena:0,gameMode:classic?"classic":"deathmatch"}));
    upgrades+=pilots;
  }
  if(upgrades>30)await sleep(10200);
  await Promise.all(admitted.map(room=>start(room.host,room.clients)));
  let ticks=0;
  const active=setInterval(()=>{
    roundChoices.push(admitted.filter(r=>r.host.snapshot.state.phase==="playing").length);
    if(roundChoices.length>30)roundChoices.shift();
  },250);
  try{
    tasks=admitted.map(async ({host,clients})=>{
      const filters=new Map(clients.map(client=>[client,movementFilter()]));
      let priorEnd;
      for(let cycle=0;running;cycle++){
        if(host.snapshot.state.phase==="finished" && priorEnd!==host.snapshot.state.finishedAt){
          priorEnd=host.snapshot.state.finishedAt;
          const ack=await host.command("start");
          assert.equal(ack.type,"ack",ack.error);
          await host.state(state=>state.phase==="playing");
        }else if(host.snapshot.state.phase==="playing"){
          await Promise.all(clients.map(async client=>{
            const state=client.snapshot.state;
            const pilot=state.players.find(p=>p.slot===client.ready.slot);
            if(!pilot?.alive)return;
            const action=cycle%15===0?"bomb":["right","down","left","up"][(cycle+pilot.slot)%4];
            if(filters.get(client).suppress(state,pilot,action,performance.now()))return;
            const reply=await client.command(action);
            assert.equal(reply.type,"ack",reply.error);
            ticks++;
          }));
        }
        for(const client of clients)if(client.messages.length>64)client.messages.splice(0,client.messages.length-64);
        await sleep(220);
      }
    });
    child=fork("tests/multiplayer.browser.test.js",[],{windowsHide:true,silent:true,env:{...process.env,
      FUSE_TEST_SHARED_WORKER_PORT:String(worker.port),FUSE_STABILIZATION:"1",FUSE_RENDER_SAMPLES:"1"}});
    child.stderr.pipe(process.stderr);
    let pending="",witness;
    child.stdout.on("data",buffer=>{
      process.stdout.write(buffer);
      pending+=buffer.toString();
      let split;
      while((split=pending.indexOf("\n"))>=0){
        const line=pending.slice(0,split);
        pending=pending.slice(split+1);
        if(line.startsWith('{"event":"input_to_canvas"')){
          witness={...JSON.parse(line),event:"render_capacity_witness",configuredRooms:rooms,
            backgroundPlayingMin:Math.min(...roundChoices),backgroundPlayingMax:Math.max(...roundChoices),acceptedBackgroundCommands:ticks};
          console.log(JSON.stringify(witness));
        }
      }
    });
    let backgroundFailure;
    for(const task of tasks)task.catch(error=>{
      backgroundFailure??=error;
      running=false;
    });
    const [code]=await once(child,"exit",{signal:AbortSignal.timeout(90000)});
    if(backgroundFailure)throw backgroundFailure;
    assert.equal(code,0);
    assert.equal(witness?.samples.length,12);
  }finally{
    clearInterval(active);
    running=false;
    await Promise.allSettled(tasks);
  }
  for(const {clients} of admitted)await leave(clients);
}finally{
  if(child && child.exitCode===null && child.signalCode===null)child.kill();
  closeClients();
  await worker?.stop();
  await rm(storage,{recursive:true,force:true,maxRetries:6,retryDelay:200});
}

import assert from "node:assert/strict";
import {execFile,fork} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as sleep} from "node:timers/promises";
import {unstable_dev} from "wrangler";
import {closeClients,connect,group,leave,setEndpoint,start} from "./multiplayer.integration.js";

process.env.WRANGLER_SEND_METRICS="false";
if(process.argv[2]==="--worker"){
  const [source,storage]=process.argv.slice(3);
  const worker=await unstable_dev(join(source,"multiplayer-worker.js"),{
    config:join(source,"wrangler.toml"),ip:"127.0.0.1",port:0,local:true,inspect:false,persistTo:storage,
    experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  process.send({port:worker.port});
  process.once("message",async()=>{await worker.stop();process.disconnect();});
}else{
  const root=await mkdtemp(join(tmpdir(),"fuse-crash-"));
  const files=["game.js","modes.js","protocol.js","state-sync.js","multiplayer-worker.js","multiplayer-room.js","resource-budget.js","resource-ledger.js","wrangler.toml"];
  const series=process.argv.includes("--series");
  const objective=process.argv.includes("--objective");
  const rematch=process.argv.includes("--rematch");
  const terminal=series || process.argv.includes("--terminal");
  const action=terminal?"right":objective?"left":rematch?"start":"bomb";
  const targeted=`message.action==="${action}"${rematch?" && this.grant.epoch===2":""}`;
  let child;
  function replace(source,from,to){
    assert.ok(source.includes(from),from);
    return source.replace(from,to);
  }
  async function boot(source,storage){
    let output="";
    child=fork(fileURLToPath(import.meta.url),["--worker",source,storage],{
      detached:process.platform!=="win32",windowsHide:true,stdio:["ignore","pipe","pipe","ipc"]
    });
    for(const stream of [child.stdout,child.stderr])stream.on("data",data=>{
      output+=data.toString();
      process.stdout.write(data);
    });
    const [ready]=await once(child,"message",{signal:AbortSignal.timeout(Number(process.env.FUSE_TEST_WORKER_START_MS??25000))});
    setEndpoint("ws://127.0.0.1:"+ready.port);
    return () => output;
  }
  async function terminate(abrupt){
    if(!child || child.exitCode!==null || child.signalCode!==null)return;
    const stopped=once(child,"exit",{signal:AbortSignal.timeout(20000)});
    if(!abrupt)child.send("stop");
    else if(process.platform==="win32")await promisify(execFile)("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true});
    else process.kill(-child.pid,"SIGKILL");
    await stopped;
    closeClients();
  }
  async function checkpoint(storage,code){
    for(const file of await readdir(storage,{recursive:true,withFileTypes:true})){
      if(!file.isFile() || !file.name.endsWith(".sqlite"))continue;
      const db=new DatabaseSync(join(file.parentPath,file.name),{readOnly:true});
      try{
        if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='checkpoint'").get())continue;
        const row=db.prepare("SELECT data FROM checkpoint WHERE id=1").get();
        if(!row)continue;
        const checkpoint=JSON.parse(row.data);
        if(checkpoint.code===code)return checkpoint;
      }finally{db.close();}
    }
    assert.fail("Expected a recoverable checkpoint");
  }
  try{
    const normal=join(root,"normal");
    await mkdir(normal);
    for(const file of files)await writeFile(join(normal,file),await readFile(file));
    let original=(await readFile(join(normal,"multiplayer-room.js"),"utf8")).replaceAll("\r\n","\n");
    if(terminal || rematch)original=replace(original,"      this.step(now,false,true);",`      if(JSON.parse(raw).action==="right" && this.room.phase==="playing"){
        this.room.endsAt=now;
        ${series?'this.room.roundNumber=7;this.room.scores={0:1};':''}
      }
      this.step(now,false,true);`);
    if(objective)original=replace(original,"        }else accepted=update(this.room",`        }else if(message.action==="left" && this.room.phase==="playing"){
          const pilot=this.room.players.find(p=>p.token===token);
          const ours=this.room.objective.flags[pilot.team];
          const enemy=this.room.objective.flags[1-pilot.team];
          const size=this.room.size;
          Object.assign(pilot,{x:ours.base%size+1,y:Math.floor(ours.base/size)});
          this.room.field[ours.base+1]=0;
          Object.assign(enemy,{state:"carried",tile:null,carrier:pilot.slot});
          accepted=update(this.room,{...message,token},now,undefined,transportPresence);
        }else accepted=update(this.room`);
    const stages=["before-commit","after-commit","after-ack","write-failure"];
    if(!terminal && !objective && !rematch)stages.push("same-turn");
    for(const stage of stages){
      const source=join(root,stage),storage=join(root,stage+"-sqlite");
      await mkdir(source);
      for(const file of files)await writeFile(join(source,file),await readFile(join(normal,file)));
      if(stage==="after-ack" && (terminal || objective || rematch))await writeFile(join(source,"multiplayer-room.js"),original);
      if(stage!=="after-ack"){
        let injected=original;
        const beforeReply="    this.save(now);\n    if (rejection) this.send";
        if(stage==="same-turn"){
          injected=replace(injected,"      this.step(now,false,true);",`      const fixture=JSON.parse(raw).action==="bomb";
      const previousWrites=this.metrics.checkpointWrites;
      if(fixture){this.dirty=true;this.lastSave=now-1000;}
      this.step(now,false,true);
      if(fixture && this.deferredCheckpoint!==now)throw Error("Expected due checkpoint");`);
          injected=replace(injected,"        this.commitCommand(socket,message,token,session,category,accepted,now);\n      } else",
            `        this.commitCommand(socket,message,token,session,category,accepted,now);
        if(fixture)console.log("SAME_TURN_WRITES="+(this.metrics.checkpointWrites-previousWrites));
      } else`);
        }else if(stage==="write-failure"){
          injected=replace(injected,beforeReply,`    if(${targeted})this.fixtureFail=true;\n`+beforeReply);
          injected=replace(injected,"  writeCheckpoint(now) {","  writeCheckpoint(now) {\n    if(this.fixtureFail)throw Error('injected SQLite failure');");
        }else{
          injected=replace(injected,"  commitCommand(socket,","  async commitCommand(socket,");
          injected=replace(injected,"        this.commitCommand(socket,message,token,session,category,accepted,now);\n      } else",
            "        await this.ctx.blockConcurrencyWhile(()=>this.commitCommand(socket,message,token,session,category,accepted,now));\n      } else");
          if(rematch)injected=replace(injected,"            this.commitCommand(socket,message,token,session,category,accepted,now);",
            "            await this.commitCommand(socket,message,token,session,category,accepted,now);");
          const barrier=`    if(${targeted}){
      ${stage==="after-commit"?"await this.ctx.storage.sync();":""}
      console.log("CRASH_CHECKPOINT_BARRIER");
      await new Promise(resolve=>setTimeout(resolve,20000));
    }\n`;
          injected=replace(injected,beforeReply,stage==="after-commit"?
            "    this.save(now);\n"+barrier+"    if (rejection) this.send":barrier+beforeReply);
        }
        await writeFile(join(source,"multiplayer-room.js"),injected);
      }
      const output=await boot(source,storage);
      const {host,clients,route}=await group(2,0,"medium",{duration:60,...(objective?{gameMode:"ctf"}:{}),...(series?{victory:2}:{})});
      await start(host,clients);
      if(rematch){
        assert.equal((await host.command("right")).type,"ack");
        await host.state(state=>state.phase==="finished" && state.matchComplete);
        await sleep(300);
      }
      const id=host.ready.nextCommand, token=host.ready.token, guest=clients[1].ready.token, code=host.ready.code;
      if(stage==="same-turn"){
        assert.equal((await host.command("bomb")).type,"ack");
        await host.wait(()=>output().includes("SAME_TURN_WRITES=1"));
        await leave(clients);
        console.log(JSON.stringify({event:"persistence_boundary",stage,checkpointRows:1}));
        await terminate(false);
        continue;
      }
      if(stage==="after-ack")assert.equal((await host.command(action)).type,"ack");
      else{
        host.send({type:"command",action,id});
        await host.wait(()=>stage==="write-failure"?!!host.closed:output().includes("CRASH_CHECKPOINT_BARRIER"),8000)
          .catch(error=>{if(stage!=="write-failure" || !host.closed)throw error;});
        assert.equal(host.messages.some(message=>message.type==="ack" && message.id===id),false);
      }
      await terminate(true);
      const survived=stage==="after-commit" || stage==="after-ack";
      const persisted=await checkpoint(storage,code);
      if(terminal){
        assert.equal(persisted.room.phase,survived?"finished":"playing");
        if(survived){
          assert.equal(persisted.room.roundReason,"timeout");
          assert.equal(persisted.room.matchWinner,series?persisted.room.players[0].name:null);
          assert.deepEqual(persisted.room.scores,series?{0:1}:{});
          if(series)assert.equal(persisted.room.matchReason,"round-cap");
        }
      }else if(rematch){
        assert.equal(persisted.room.phase,survived?"playing":"finished");
        assert.equal(persisted.grant.epoch,survived?2:1);
      }else if(objective)assert.equal(persisted.room.objective.captures[0],Number(survived));
      else assert.equal(persisted.room.bombs.length,Number(survived));
      assert.equal(persisted.sessions.find(([key])=>key===token)[1].last,id-Number(!survived));
      assert.ok(persisted.grant.epoch>=1);
      await boot(normal,storage);
      const recovered=await connect(route,{action:"resume",token});
      const other=await connect(route,{action:"resume",token:guest});
      const response=await recovered.command(action,{},id);
      assert.equal(response.type,"ack");
      assert.equal(response.duplicate===true,survived);
      if(rematch)await recovered.state(state=>state.phase==="playing");
      if(objective)assert.equal((await recovered.state(state=>state.objective.captures[0]===Number(survived))).objective.captures[0],Number(survived));
      await leave([recovered,other]);
      console.log(JSON.stringify({event:"persistence_boundary",stage,terminal,series,objective,rematch,commandPersisted:survived,replayedDuplicate:response.duplicate===true}));
      await terminate(false);
    }
  }finally{
    await terminate(true);
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
}

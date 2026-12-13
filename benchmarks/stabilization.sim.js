import {readFileSync,writeFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {resolve,join} from "node:path";
import {pathToFileURL} from "node:url";
import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
const engineDir=resolve(process.env.FUSE_SIM_SOURCE??".");
const profile=process.argv.includes("--bot-profile");
let source=engineDir, samplesCpu=[];
if(profile){
  source=mkdtempSync(join(tmpdir(),"fuse-profile-"));
  writeFileSync(join(source,"package.json"),'{"type":"module"}');
  writeFileSync(join(source,"modes.js"),readFileSync(join(engineDir,"modes.js")));
  const code=readFileSync(join(engineDir,"game.js"),"utf8");
  const anchor="      botTurn(room,bot,now,profile);";
  assert.ok(code.includes(anchor));
  globalThis.fuseBotSample=elapsed=>samplesCpu.push(elapsed);
  writeFileSync(join(source,"game.js"),code.replace(anchor,`      const began=performance.now();
${anchor}
      globalThis.fuseBotSample(performance.now()-began);`));
}
const {newRoom,simulate,update,nextSimulationDeadline,publicState}=await import(pathToFileURL(join(source,"game.js")));
const {modeRules,maximumRounds}=await import(pathToFileURL(join(source,"modes.js")));

const base=1000000;
const engineUpdate=(r,input,at,id)=>update(r,input,at,id,{trackPresence:false});
function fixture(gameMode,options={},humans=2) {
  const room=newRoom("online",Boolean(options.sudden),{gameMode,humanSlots:humans,botCount:0,...options});
  for(let i=0;i<humans;i++)assert.equal(engineUpdate(room,{action:"join",name:"P"+i},base,()=>"p"+i).error,undefined);
  assert.equal(engineUpdate(room,{action:"start",token:"p0"},base).error,undefined);
  return room;
}
function finding(id,status,evidence) {console.log(JSON.stringify({event:"audit_finding",id,status,evidence}));}

if(!process.argv.includes("--matrix-only")){
// Four-seat teams can continue playing a round after a departure, then strand their series.
{
  const room=fixture("team",{victory:3},4);
  engineUpdate(room,{action:"leave",token:"p3"},base+1);
  for(const p of room.players)if(p.team===1)p.alive=false;
  simulate(room,base+2);
  assert.equal(room.matchComplete,true);
  assert.equal(room.seriesStatus,"incomplete");
  const next=engineUpdate(room,{action:"start",token:"p0"},base+3);
  const configure=engineUpdate(room,{action:"configure",token:"p0",botCount:1},base+4);
  assert.match(next.error,/Reopen the lobby/);
  assert.match(configure.error,/between rounds/);
  assert.match(engineUpdate(room,{action:"join"},base+5,()=>"new").error,/already in a match/);
  finding("G01","fixed",{next:next.error,configure:configure.error,scores:room.scores});
}

// A legal attack kick follows the same protection policy as other offensive bomb actions.
{
  const r=fixture("deathmatch");
  const p=r.players[0];
  const start=p.y*r.size+p.x;
  r.field[start+1]=r.field[start+2]=0;
  Object.assign(p,{kick:true,spawnUntil:base+2000});
  r.bombs.push({id:99,tile:start+1,owner:1,range:1,due:base+2500});
  simulate(r,base+200,p,"right");
  assert.equal(r.bombs[0].tile,start+2);
  assert.equal(p.spawnUntil,0);
  finding("G02","fixed",{protectedAfterKick:false});
}

// A stale low command is handled in the transport, rather than replaying engine objectives.
{
  const r=fixture("hill",{duration:60});
  const tile=r.objective.zone[0];
  Object.assign(r.players[0],{x:tile%r.size,y:Math.floor(tile/r.size)});
  simulate(r,base+3330);
  const saved=JSON.parse(JSON.stringify(r));
  simulate(saved,base+7490);
  assert.equal(saved.objective.points[0],7);
  simulate(saved,base+7490);
  assert.equal(saved.objective.points[0],7);
  finding("G03","pass",{points:7,deadline:nextSimulationDeadline(saved,base+7490)});
}

// Completed timed ties keep a best-of series alive. No hidden progress is awarded.
{
  const r=fixture("tiles",{victory:3,duration:60});
  for(let turn=1;turn<=4;turn++){
    const ended=r.endsAt;
    simulate(r,ended);
    assert.equal(r.winner,null);
    assert.equal(r.matchComplete,false);
    assert.deepEqual(r.scores,{});
    assert.equal(engineUpdate(r,{action:"start",token:"p0"},ended+1).error,undefined);
  }
  finding("G04","confirmed behavior",{draws:4,matchComplete:r.matchComplete,scores:r.scores});
}

// A dropped flag keeps its return deadline across serialized state and cannot duplicate.
{
  const r=fixture("ctf");
  const f=r.objective.flags[1];
  Object.assign(f,{state:"carried",carrier:0,tile:null});
  engineUpdate(r,{action:"leave",token:"p0"},base+1);
  assert.equal(f.state,"dropped");
  const saved=JSON.parse(JSON.stringify(r));
  // One player remains, so explicit leave already resolves the current match.
  assert.equal(saved.phase,"finished");
  assert.equal(saved.objective.flags.filter(f=>f.carrier===0).length,0);
  finding("G05","pass",{drop:f.state,state:saved.phase});
}

// A rejected HTTP action can carry a real elapsed change from update().
{
  const r=fixture("deathmatch");
  const p=r.players[0];
  r.bombs.push({id:1,tile:p.y*r.size+p.x,owner:1,range:0,due:base+20});
  const outcome=engineUpdate(r,{action:"throw",token:"p0"},base+25);
  assert.equal(outcome.status,409);
  assert.equal(outcome.changed,true);
  assert.equal(r.objective.kills[1],1);
  finding("G06","engine fixture",{error:outcome.error,elapsedChangeReturnedByEngine:true});
}

}
const extended=process.argv.includes("--extend-unfinished");
const expanded=process.argv.includes("--expanded");
const bounded=expanded || process.argv.includes("--bounded");
const original=extended ? new Map(readFileSync(new URL("../audit-results/simulations.jsonl",import.meta.url),"utf8")
  .trim().split(/\r?\n/).map(line=>JSON.parse(line)).filter(row=>row.event==="audit_sim" && !row.complete)
  .map(row=>[row.seed,row])) : null;
const difficulties=["easy","medium","hard"];
const counts={};
const matrix=[];
let exceptions=0;
for(const [modeIndex,gameMode] of Object.keys(modeRules).entries()){
  for(let scenario=0;scenario<(expanded?128:18);scenario++){
    let random=(expanded?12001+modeIndex*257+scenario:5501+modeIndex*71+scenario)>>>0;
    const initialSeed=random;
    if(extended && !original.has(initialSeed))continue;
    const native=Math.random;
    Math.random=()=>((random=(Math.imul(random,1664525)+1013904223)>>>0)/4294967296);
    const roster=[1,2,3].includes(scenario%4)?scenario%4:1;
    const team=modeRules[gameMode].team;
    const total=team?(expanded && scenario%4===0?2:4):2+scenario%3;
    const humans=expanded?Math.min(1+(Math.floor(scenario/3)%4),modeRules[gameMode].coop?total-1:total):Math.min(roster,total-1);
    const settings={gameMode,botCount:total-humans,humanSlots:humans===1?2:humans,
      arenaSize:scenario%2?"large":"normal",arena:scenario%3,difficulty:difficulties[Math.floor(scenario/2)%3],
      advanced:!!(scenario&2),environment:!!(scenario&4),victory:scenario%4===0?2:1,
      duration:60,waves:3,intermission:3};
    if(expanded){
      settings.victory=[1,2,3,5][Math.floor(scenario/11)%4];
      if(scenario%17===16)settings.duration=[120,180,300][Math.floor(scenario/17)%3];
    }
    const sudden=Boolean(scenario%5===0);
    const maxRounds=bounded && gameMode!=="survival"?maximumRounds(settings.victory):1;
    const budgetMs=gameMode==="survival"?settings.waves*(settings.duration+settings.intermission)*1000:
      maxRounds*(settings.duration*1000+250);
    const horizon=extended?1200000:bounded?budgetMs+250:240000;
    let room;
    const durations=[],progress=[],endgameTiles={};
    let cutoff,lastOffset=0;
    const stalls={},lastPosition={},loops={},samples={};
    const wallStart=performance.now();
    try{
      if(humans===1){
        room=newRoom("solo",scenario%5===0,settings);
        assert.equal(engineUpdate(room,{action:"join"},base,()=>"p0").error,undefined);
      } else room=fixture(gameMode,{...settings,sudden:scenario%5===0},humans);
      for(let offset=0;offset<=horizon;offset+=125) {
        lastOffset=offset;
        const now=base+offset;
        if(extended && offset===240000)cutoff={phase:room.phase,round:room.roundNumber,
          scores:{...room.scores},alive:room.players.filter(p=>p.alive).map(p=>p.slot),remainingMs:room.endsAt-now,
          possibleLoops:Object.values(loops).reduce((a,b)=>a+b,0)};

        if(room.phase==="finished"){
          durations.push(room.finishedAt-room.startedAt);
          if(bounded || extended){
            progress.push({at:room.finishedAt-base,winner:room.winner,arena:room.seed,scores:{...room.scores},
              captures:room.objective?.captures,points:room.objective?.points,kills:room.objective?.kills,
              bombs:room.nextBombId,alive:room.players.filter(p=>p.alive).map(p=>p.slot)});
            if(bounded)assert.ok(room.finishedAt<=room.endsAt,"Round deadline exceeded");
          }

          if(room.matchComplete)break;
          assert.equal(engineUpdate(room,{action:"start",token:"p0"},now).error,undefined);
        }
        const humans=room.players.filter(p=>!p.bot && p.alive);
        for(const p of humans) {
          const directions=["right","down","left","up"];
          const action=offset%1875===0?"bomb":directions[(Math.floor(offset/125)+p.slot)%4];
          simulate(room,now,p,action);
        }
        simulate(room,now);
        if(offset%2500===0 && room.phase==="playing"){
          for(const p of room.players.filter(p=>p.alive && p.bot)){
            const tile=p.y*room.size+p.x;
            if(extended && offset>=240000)(endgameTiles[p.slot]??=new Set()).add(tile);
            const hold=gameMode==="hill" && room.objective.zone.includes(tile) &&
              room.players.filter(q=>q.alive && room.objective.zone.includes(q.y*room.size+q.x)).length===1;
            const inhibited=hold || room.bombs.length>0 || room.objective?.intermissionAt;
            stalls[p.slot]=lastPosition[p.slot]===tile && !inhibited?(stalls[p.slot]??0)+1:0;
            if(stalls[p.slot]===12)counts[gameMode]=(counts[gameMode]??0)+1;
            lastPosition[p.slot]=tile;
            const recent=samples[p.slot]=[...(samples[p.slot]??[]),tile].slice(-8);
            if(!inhibited && recent.length===8 && new Set(recent).size===2)loops[p.slot]=(loops[p.slot]??0)+1;
          }
          for(const p of room.players.filter(p=>p.alive))assert.equal(room.field[p.y*room.size+p.x],0);
          if(room.objective?.flags){
            const carriers=new Set();
            for(const flag of room.objective.flags){
              if(flag.state==="carried"){
                assert.equal(flag.tile,null);
                assert.ok(room.players.some(p=>p.slot===flag.carrier && p.alive));
                assert.ok(!carriers.has(flag.carrier));
                carriers.add(flag.carrier);
              } else assert.equal(flag.carrier,null);
            }
          }
          if(room.objective?.territory)
            assert.equal(Object.values(room.objective.points).reduce((a,b)=>a+b,0),Object.keys(room.objective.territory).length);
          assert.ok(!JSON.stringify(publicState(room,undefined,now)).includes('"hiddenCoins"'));
        }
      }
      if(bounded){
        assert.ok(room.matchComplete,"Series deadline exceeded");
        assert.ok(durations.length<=maxRounds,"Series round limit exceeded");
      }
      matrix.push({gameMode,seed:initialSeed,humans,bots:total-humans,settings,sudden,complete:!!room.matchComplete,rounds:durations,
        ...(bounded?{progress,seriesMs:room.finishedAt-base,winner:room.matchWinner,
          roundCap:room.matchReason==="round-cap",draws:progress.filter(r=>r.winner===null).length}:{}),
        ...(extended?{cutoff,lastOffset,progress,sudden:room.sudden,tailBombsPlaced:room.nextBombId,
          endgameTiles:Object.fromEntries(Object.entries(endgameTiles).map(([slot,tiles])=>[slot,tiles.size])),tailAlive:room.players.filter(p=>p.alive).map(p=>({slot:p.slot,bot:!!p.bot,stalls:stalls[p.slot]??0}))}:{}),
        possibleLoopSamples:Object.values(loops).reduce((a,b)=>a+b,0),elapsedMs:performance.now()-wallStart});
    }catch(e){
      exceptions++;
      matrix.push({gameMode,seed:initialSeed,settings,humans,error:String(e)});
    }finally{Math.random=native;}
  }
}
for(const row of matrix)console.log(JSON.stringify({event:"audit_sim",...row}));
for(const gameMode of Object.keys(modeRules)){
  const rows=matrix.filter(row=>row.gameMode===gameMode);
  const rounds=rows.flatMap(row=>row.rounds??[]);
  console.log(JSON.stringify({event:"audit_sim_summary",gameMode,scenarios:rows.length,completed:rows.filter(r=>r.complete).length,
    medianRoundSeconds:rounds.length?[...rounds].sort((a,b)=>a-b)[Math.floor(rounds.length/2)]/1000:null,
    exceptions:rows.filter(r=>r.error).length,stationaryCandidates:counts[gameMode]??0,
    possibleLoopSamples:rows.reduce((a,r)=>a+(r.possibleLoopSamples??0),0)}));
}
console.log(JSON.stringify({event:"audit_sim_total",cases:matrix.length,exceptions}));

if(profile){
  samplesCpu.sort((a,b)=>a-b);
  const percentile=p=>samplesCpu[Math.max(0,Math.ceil(samplesCpu.length*p)-1)];
  console.log(JSON.stringify({event:"bot_cpu",calls:samplesCpu.length,p50:percentile(.5),p95:percentile(.95),
    max:samplesCpu.at(-1),totalMs:samplesCpu.reduce((a,b)=>a+b,0)}));
  rmSync(source,{recursive:true,force:true});
}
if(exceptions)process.exitCode=1;

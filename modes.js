export const modeRules = {
  classic:{name:"Classic Arcade",icon:"✦",description:"Last pilot standing",players:"2–4 · Free-for-all · No respawns"},
  team:{name:"Team Battle",icon:"⚑",description:"Eliminate the opposing team",players:"2 or 4 · Teams · No respawns"}
};
export const ruleIds=Object.keys(modeRules);
export const respawnDelay=3000;
export const spawnShield=2000;
const tileOf=(room,p)=>p.y*room.size+p.x;
const live=room=>room.players.filter(p=>p.alive);
const pick=(values,allowed)=>allowed.includes(values);
export function modeSettings(input, fallback) {
  const gameMode=pick(input.gameMode,ruleIds)?input.gameMode:"classic";
  const rule=modeRules[gameMode];
  return {gameMode,duration:pick(input.duration,[60,120,180,300])?input.duration:rule.duration??fallback,
    friendlyFire:input.friendlyFire===true,teams:typeof input.teams==="string" && /^[01-]{4}$/.test(input.teams)?input.teams:"----",
    coinDrop:pick(input.coinDrop,[0,.25,.5])?input.coinDrop:.25, flagReturn:pick(input.flagReturn,[10,15,25])?input.flagReturn:15,
    waves:pick(input.waves,[3,5,7])?input.waves:5,intermission:pick(input.intermission,[3,5,8])?input.intermission:5};
}
export function rulesFor(room) {return modeRules[room.settings?.gameMode] ?? modeRules.classic;}
export function modeRosterError(room,players,preserveTeams=!!(room.roundNumber && !room.matchComplete)) {
  const rule=rulesFor(room);
  if (rule.team && players.length%2) return "Teams need two or four participants.";
  if (rule.coop && (players.length<2 || !players.some(p=>p.bot))) return "Survival needs at least one hostile bot.";
  if (rule.team && !balancedTeams(room,players,preserveTeams)) return "Team assignments must leave equal team slots.";
  return null;
}
function balancedTeams(room,players,preserveTeams=false) {
  const limits=[players.length/2,players.length/2];
  const result={};
  const unsorted=[];
  for(const p of players) {
    const assignment=preserveTeams && p.team!==undefined ? String(p.team) :
      p.bot ? undefined : room.settings.teams?.[p.slot];
    if(assignment==="0" || assignment==="1") {
      const team=Number(assignment);
      if(--limits[team]<0)return null;
      result[p.slot]=Number(team);
    } else unsorted.push(p);
  }
  unsorted.sort((a,b)=>Number(a.bot)-Number(b.bot));
  for(const p of unsorted) {
    const team=limits[0]>=limits[1]?0:1;
    result[p.slot]=team;
    limits[team]--;
  }
  return result;
}
export function modeInitialize(room, at, spawns) {
  const rule=rulesFor(room);
  if(room.settings?.gameMode==="classic" || !room.settings?.gameMode)return;
  const wave=room.waveRequested ?? 1;
  room.waveRequested=undefined;
  room.objective={points:{},kills:{},deaths:{},...rule.initialize?.(room,at,spawns,wave)};
  const teams=rule.team?balancedTeams(room,room.players,room.roundNumber>1):null;
  for(const p of room.players) {
    p.team=rule.coop?Number(p.bot):teams?.[p.slot];
    p.respawnAt=0;
    p.spawnUntil=0;
    room.objective.points[p.slot]=0;
    if(rule.coop && p.bot && wave>=4)p.range=3;
    if(rule.coop && p.bot && wave>=6)p.kick=true;
  }
}
export function allies(room, a, b) {
  return a!==b && a?.team!==undefined && a.team===b?.team;
}
export function damageAllowed(room, player, owner, ownerTeam) {
  return owner===undefined || owner===player.slot || room.settings.friendlyFire ||
    ownerTeam===undefined || player.team!==ownerTeam;
}
export function modeMove(room,player,tiles,at) {
  rulesFor(room).move?.(room,player,tiles,at);
}
export function modeBreak(room,tile) {rulesFor(room).breakBlock?.(room,tile);}
export function modeLeave(room,player,at) {rulesFor(room).leave?.(room,player,at);}
export function modeEliminate(room,player,at,owner) {
  const rule=rulesFor(room);
  if (!room.objective)return;
  if (rule.respawn) {
    const {deaths,kills}=room.objective;
    deaths[player.slot]=(deaths[player.slot]??0)+1;
    const rival=room.players.find(p=>p.slot===owner);
    if(rival && rival!==player && !allies(room,rival,player)) kills[owner]=(kills[owner]??0)+1;
    player.respawnAt=at+respawnDelay;
  }
  rule.eliminate?.(room,player,at,owner);
}
export function maximumRounds(target){
  return target===1?1:2*target+3;
}

export function finishRound(room,at,id,label,player=null) {
  room.phase="finished";
  room.winner=label;
  room.winnerSlot=player;
  room.finishedAt=at;
  room.scores??={};
  if (id!==null) room.scores[id]=(room.scores[id]??0)+1;
  const target=room.settings.victory??1;
  room.matchComplete=target===1 || (id!==null && room.scores[id]>=target);
  if(room.matchComplete)room.matchWinner=label;
  else if(!rulesFor(room).coop && room.roundNumber>=maximumRounds(target)){
    const teams=rulesFor(room).team;
    const eligible=teams?[["team0","Team 1"],["team1","Team 2"]]:room.players.map(p=>[p.slot,p.name]);
    const leaders=eligible.map(([key,name])=>({name,score:room.scores[key]??0})).sort((a,b)=>b.score-a.score);
    room.matchWinner=leaders[0]?.score>0 && leaders[0].score!==leaders[1]?.score ? leaders[0].name : null;
    room.matchComplete=true;
    room.matchReason="round-cap";
  }
  return true;
}
function teamResult(room,at,team) {
  return finishRound(room,at,team===null?null:"team"+team,team===null?null:"Team "+(team+1));
}
function ranking(room,at,entries,team=false) {
  const sorted=[...entries].sort((a,b)=>b[1]-a[1]);
  const winner=sorted.length && sorted[0][1]!==sorted[1]?.[1]?sorted[0][0]:null;
  if(team)return teamResult(room,at,winner);
  const player=room.players.find(p=>p.slot===winner);
  return finishRound(room,at,winner,player?.name??null,player?.slot??null);
}
export function modeResult(room,at) {
  return rulesFor(room).result?.(room,at);
}
export function modeDeadline(room) {
  const rule=rulesFor(room);
  if (!room.objective)return Infinity;
  return Math.min(rule.deadline?.(room)??Infinity,
    rule.timed?room.endsAt:Infinity,
    ...room.players.filter(p=>!p.alive && p.respawnAt).map(p=>p.respawnAt));
}
export function modeBefore(room,at) {return rulesFor(room).before?.(room,at)??false;}
export function modeTick(room,at,respawn,start) {
  const rule=rulesFor(room);
  let changed=false;
  for(const p of room.players) {
    if(p.alive || !p.respawnAt || p.respawnAt>at)continue;
    if (!respawn(p,at)) p.respawnAt=at+250;
    changed=true;
  }
  return (rule.tick?.(room,at,start) ?? false) || changed;
}
export function modeHold(room,bot,tile,rivals) {return rulesFor(room).hold?.(room,bot,tile,rivals)??false;}
export function modeTarget(room,bot) {return rulesFor(room).targetTile?.(room,bot)??null;}
export function modeGoal(room,bot,tile,target) {return rulesFor(room).goal?.(room,bot,tile,target)??0;}
export function modePublic(room) {
  if (!room.objective)return undefined;
  const {hiddenCoins,hillClock,coinCycle,coinAt,...visible}=room.objective;
  if (visible.zone) {
    visible.controller=hillOwner(room);
    visible.contested=live(room).filter(p=>visible.zone.includes(tileOf(room,p))).length>1;
  }
  return visible;
}
Object.assign(modeRules.team,{
  team:true,
  result(room,at){
    const teams=new Set(live(room).map(p=>p.team));
    if(teams.size<=1)return teamResult(room,at,teams.size?[...teams][0]:null);
    if(at<room.endsAt)return false;
    room.roundReason="timeout";
    return teamResult(room,at,null);
  }
});
function pointResult(room,at,points,target,team=false) {
  const entries=team ? Object.entries(points).map(([id,score])=>[Number(id),score]) :
    room.players.map(p=>[p.slot,points[p.slot]??0]);
  if(at<room.endsAt && !entries.some(([,score])=>score>=target))return false;
  return ranking(room,at,entries,team);
}

modeRules.deathmatch={
  name:"Deathmatch",icon:"✹",description:"Ten eliminations wins, or lead at time",players:"2–4 · Free-for-all · Respawns",
  timed:true,respawn:true,target:10,
  result(room,at){return pointResult(room,at,room.objective.kills,this.target);}
};
ruleIds.push("deathmatch");
function floorTiles(room) {
  return room.field.flatMap((value,tile)=>value===0?[tile]:[]);
}
function seededOrder(room,tiles,salt=0) {
  const weight=tile=>(Math.imul(tile^room.seed^salt,0x9e3779b1)>>>0);
  return [...tiles].sort((a,b)=>weight(a)-weight(b)||a-b);
}
function putCoins(o,tile,count) {o.coins[tile]=(o.coins[tile]??0)+count;}
modeRules.coins={
  name:"Coin Collector",icon:"◉",description:"Collect thirty coins or lead at time",players:"2–4 · Free-for-all · Respawns",
  timed:true,respawn:true,target:30,
  initialize(room,at,spawns){
    const coins={};
    for(const tile of seededOrder(room,floorTiles(room).filter(t=>!spawns.includes(t))).slice(0,Math.min(12,room.size)))coins[tile]=1;
    const hiddenCoins={};
    for(const tile of seededOrder(room,room.field.flatMap((v,t)=>v===2?[t]:[])).slice(0,32))hiddenCoins[tile]=1;
    return {coins,hiddenCoins,coinAt:at+8000,coinCycle:0};
  },
  move(room,p,tiles){
    const o=room.objective;
    for(const tile of tiles) {
      if(!o.coins[tile])continue;
      o.points[p.slot]+=o.coins[tile];
      delete o.coins[tile];
    }
  },
  breakBlock(room,tile){
    const o=room.objective;
    if(!o.hiddenCoins[tile])return;
    putCoins(o,tile,o.hiddenCoins[tile]);
    delete o.hiddenCoins[tile];
  },
  eliminate(room,p){
    const o=room.objective;
    const count=Math.floor(o.points[p.slot]*(room.settings.coinDrop??.25));
    if(count && room.field[tileOf(room,p)]===0){
      o.points[p.slot]-=count;
      putCoins(o,tileOf(room,p),count);
    }
  },
  deadline:room=>room.objective.coinAt,
  tick(room,at){
    const o=room.objective;
    if(o.coinAt>at)return false;
    o.coinAt+=8000;
    const free=12-Object.keys(o.coins).length;
    if(free<=0)return false;
    const spots=seededOrder(room,floorTiles(room).filter(tile=>!o.coins[tile] && !room.flames[tile] &&
      !room.players.some(p=>p.alive && tileOf(room,p)===tile) && !room.bombs.some(b=>b.tile===tile)),++o.coinCycle);
    for(const tile of spots.slice(0,Math.min(3,free)))putCoins(o,tile,1);
    return true;
  },
  goal(room,bot,tile){return room.objective.coins[tile]?12:0;},
  result(room,at){return pointResult(room,at,room.objective.points,this.target);}
};
ruleIds.push("coins");
modeRules.tiles={
  name:"Tile Conquest",icon:"▦",description:"Claim the most tiles before time expires",players:"2–4 · Free-for-all · Respawns",
  duration:120,timed:true,respawn:true,
  initialize(){return {territory:{}};},
  move(room,p,tiles){
    const o=room.objective;
    for(const tile of tiles){
      if(room.field[tile]!==0 || o.territory[tile]===p.slot)continue;
      const previous=o.territory[tile];
      if(previous!==undefined)o.points[previous]--;
      o.territory[tile]=p.slot;
      o.points[p.slot]++;
    }
  },
  goal(room,bot,tile){return room.objective.territory[tile]===bot.slot?0:8;},
  result(room,at){return pointResult(room,at,room.objective.points,Infinity);}
};
ruleIds.push("tiles");
function hillOwner(room) {
  const occupants=live(room).filter(p=>room.objective.zone.includes(tileOf(room,p)));
  return occupants.length===1?occupants[0].slot:null;
}
modeRules.hill={
  name:"King of the Hill",icon:"▲",description:"Hold the uncontested zone for sixty seconds",players:"2–4 · Free-for-all · Respawns",
  timed:true,respawn:true,target:60,
  initialize(room,at){
    const center=(room.size-1)/2;
    const zone=[];
    for(let y=center-1;y<=center+1;y++)for(let x=center-1;x<=center+1;x++){
      const tile=y*room.size+x;
      if(room.field[tile]===1)continue;
      room.field[tile]=0;
      delete room.hidden[tile];
      zone.push(tile);
    }
    return {zone,hillClock:{at,remainders:{}}};
  },
  deadline(room){
    const slot=hillOwner(room);
    const clock=room.objective.hillClock;
    return slot===null?Infinity:clock.at+1000-(clock.remainders[slot]??0);
  },
  before(room,at){
    if(!room.objective)return false;
    const slot=hillOwner(room);
    const {hillClock,points}=room.objective;
    if(at<=hillClock.at)return false;
    const elapsed=at-hillClock.at;
    hillClock.at=at;
    if(slot===null)return false;
    const total=(hillClock.remainders[slot]??0)+elapsed;
    const whole=Math.floor(total/1000);
    hillClock.remainders[slot]=total%1000;
    points[slot]+=whole;
    return whole>0;
  },
  hold(room,bot,tile,rivals){return room.objective.zone.includes(tile) &&
    !rivals.some(other=>room.objective.zone.includes(other));},
  goal(room,bot,tile){return room.objective.zone.includes(tile)?20:0;},
  result(room,at){return pointResult(room,at,room.objective.points,this.target);}
};
ruleIds.push("hill");
function survivalEnd(room,at,won) {
  finishRound(room,at,null,won?"Crew survives":"Crew defeated");
  room.matchComplete=true;
  room.matchWinner=room.winner;
  return true;
}
modeRules.survival={
  name:"Survival",icon:"◇",description:"Keep the crew alive through every wave",players:"1–3 humans · Co-op · Return between waves",
  timed:true,coop:true,
  initialize(room,at,spawns,wave){return {wave,intermissionAt:0};},
  deadline:room=>room.objective.intermissionAt || Infinity,
  tick(room,at,start){
    const o=room.objective;
    if(!o.intermissionAt || o.intermissionAt>at)return false;
    room.waveRequested=o.wave+1;
    if(start(at))return survivalEnd(room,at,false);
    return true;
  },
  result(room,at){
    const o=room.objective;
    if(!live(room).some(p=>!p.bot))return survivalEnd(room,at,false);
    if(o.intermissionAt)return false;
    if(!live(room).some(p=>p.bot)) {
      if(o.wave>=room.settings.waves)return survivalEnd(room,at,true);
      o.intermissionAt=at+room.settings.intermission*1000;
      room.endsAt=o.intermissionAt;
      room.bombs=[];
      room.flames={};
      room.centers={};
      for(const p of room.players)p.forcedAt=0;
      return false;
    }
    return at>=room.endsAt?survivalEnd(room,at,false):false;
  }
};
ruleIds.push("survival");
function returnFlag(flag) {Object.assign(flag,{state:"base",tile:flag.base,carrier:null,returnAt:0});}
function dropFlag(room,p,at) {
  const flag=room.objective?.flags?.find(f=>f.carrier===p.slot);
  if(!flag)return;
  const tile=tileOf(room,p);
  if(room.field[tile]!==0){returnFlag(flag);return;}
  Object.assign(flag,{state:"dropped",tile,carrier:null,returnAt:at+(room.settings.flagReturn??15)*1000});
}
function captureFlag(room,p,tile){
  const {flags,captures}=room.objective;
  const friendly=flags[p.team],enemy=flags[1-p.team];
  if(enemy.carrier!==p.slot || friendly.state!=="base" || friendly.base!==tile)return false;
  captures[p.team]++;
  returnFlag(enemy);
  return true;
}
function captureWaiting(room){
  let captured=false;
  for(const pilot of live(room))captured=captureFlag(room,pilot,tileOf(room,pilot)) || captured;
  return captured;
}
modeRules.ctf={
  name:"Capture the Flag",icon:"⚐",description:"Bring the enemy flag home three times",players:"2 or 4 · Teams · Respawns",
  team:true,timed:true,respawn:true,target:3,duration:300,
  initialize(room,at,spawns){
    const flags=spawns.slice(0,2).map(base=>({base}));
    flags.forEach(returnFlag);
    return {flags,captures:{0:0,1:0}};
  },
  move(room,p,tiles){
    const {flags}=room.objective;
    const friendly=flags[p.team], enemy=flags[1-p.team];
    for(const tile of tiles){
      if(friendly.state==="dropped" && friendly.tile===tile){
        returnFlag(friendly);
        captureWaiting(room);
      }
      if(enemy.state!=="carried" && enemy.tile===tile)
        Object.assign(enemy,{state:"carried",tile:null,carrier:p.slot,returnAt:0});
      captureFlag(room,p,tile);
    }
  },
  eliminate:dropFlag,leave:dropFlag,
  deadline:room=>Math.min(...room.objective.flags.filter(f=>f.returnAt).map(f=>f.returnAt)),
  tick(room,at){
    const due=room.objective.flags.filter(f=>f.returnAt && f.returnAt<=at);
    due.forEach(returnFlag);
    if(due.length)captureWaiting(room);
    return Boolean(due.length);
  },
  targetTile(room,bot){
    const {flags}=room.objective;
    const ours=flags[bot.team], theirs=flags[1-bot.team];
    const holder=room.players.find(p=>p.slot===ours.carrier);
    const carrier=room.players.find(p=>p.slot===theirs.carrier);
    const primary=room.players.find(p=>p.alive && p.team===bot.team && p.slot<bot.slot);
    const defendHome=primary && (!primary.bot || room.players.some(p=>p.alive && p.team!==bot.team &&
      Math.abs(p.x-ours.base%room.size)+Math.abs(p.y-Math.floor(ours.base/room.size))<=4));
    // Bot pairs can share the push when home is safe. Keep the support role beside a human teammate.
    return theirs.carrier===bot.slot?ours.base:ours.state==="dropped"?ours.tile:
      holder?tileOf(room,holder):carrier?tileOf(room,carrier):defendHome?ours.base:theirs.tile;
  },
  goal(room,bot,tile,target=this.targetTile(room,bot)){
    if(target===null)return 0;
    const distance=Math.abs(tile%room.size-target%room.size)+Math.abs(Math.floor(tile/room.size)-Math.floor(target/room.size));
    return 16/(1+distance);
  },
  result(room,at){return pointResult(room,at,room.objective.captures,this.target,true);}
};
ruleIds.push("ctf");

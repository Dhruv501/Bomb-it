import {allies,damageAllowed,finishRound,maximumRounds,modeBefore,modeBreak,modeDeadline,modeEliminate,modeGoal,modeHold,modeInitialize,modeLeave,modeMove,modePublic,modeResult,modeRosterError,modeSettings,modeTick,modeTarget,rulesFor,spawnShield} from "./modes.js";
export const SIZE = 11;
const largeSize = 17;
const maximumPlayers = 4;
const botProfiles = {
  easy:{turn:670,cooldown:6600,opening:5100,detour:.38,search:4},
  medium:{turn:430,cooldown:4700,opening:3500,detour:0,search:9},
  hard:{turn:235,cooldown:3100,opening:2300,detour:0,search:14}
};
const obstacleDensity = .5;
const largeObstacleDensity = .64;
const botNames = ["Dash","Rivet","Fizz"];
const corners = size => [[1,1],[size-2,size-2],[size-2,1],[1,size-2]];
const vectors = {up:[0,-1],down:[0,1],left:[-1,0],right:[1,0]};
const steps = Object.values(vectors);
const key = (x,y,size) => y * size + x;
const column = (tile,size) => tile % size;
const row = (tile,size) => Math.floor(tile / size);
const fail = (error, status = 400) => ({error,status});
const pacing = {fuse:2500,flame:400,step:175,speedBonus:20,slide:120,round:180000,warning:10000,suddenLead:24000,closure:12000,invincible:5000,shieldGrace:450};
const ability = {throwDistance:4, throwTime:120, remoteFuse:8000, passDuration:8000, curseDuration:6000, curseDelay:45};
export const powerUps = {
  capacity:{weight:30,max:5}, range:{weight:30,max:6}, speed:{weight:20,max:3},
  kick:{weight:10,flag:true}, shield:{weight:7,flag:true}, invincible:{weight:3,until:"invincibleUntil",duration:pacing.invincible},
  throw:{weight:5,flag:true,advanced:true}, remote:{weight:5,flag:true,advanced:true},
  pierce:{weight:4,flag:true,advanced:true}, pass:{weight:5,until:"passUntil",duration:ability.passDuration,advanced:true},
  curse:{weight:3,until:"curseUntil",duration:ability.curseDuration,advanced:true}
};
const dropChance = .25;
const layouts = [
  {name:"Orbital Canteen",largePillars:[[5,5]]},
  {name:"Cargo Junction",open:[[4,4]],pillars:[[3,3]],largePillars:[[5,7]]},
  {name:"Neon Courtyard",open:[[4,4],[4,2]],pillars:[[5,2]],largePillars:[[7,5]]}
];

function orbit(x,y,size) {
  const tiles = new Set();
  for (let turn=0;turn<4;turn++) {
    tiles.add(key(x,y,size));
    [x,y] = [size-1-y,x];
  }
  return [...tiles];
}

function walls(index,size) {
  const field = Array.from({length:size ** 2}, (_, tile) => {
    const x = column(tile,size), y = row(tile,size);
    return !x || !y || x === size-1 || y === size-1 || (!(x % 2) && !(y % 2)) ? 1 : 0;
  });
  const config = layouts[index];
  for (const [x,y] of config.open ?? []) for (const tile of orbit(x,y,size)) field[tile] = 0;
  for (const [x,y] of config.pillars ?? []) for (const tile of orbit(x,y,size)) field[tile] = 1;
  if (size === largeSize) for (const [x,y] of config.largePillars) for (const tile of orbit(x,y,size)) field[tile] = 1;
  return field;
}

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state+0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ state>>>15,state|1);
    value ^= value+Math.imul(value ^ value>>>7,value|61);
    return ((value ^ value>>>14)>>>0)/4294967296;
  };
}
export function validArena(field,size) {
  if (field.length !== size**2 || field.some(tile=>tile!==0 && tile!==1 && tile!==2)) return false;
  const spawns = corners(size).map(([x,y])=>key(x,y,size));
  for (const tile of spawns) {
    if (field[tile] !== 0 || steps.filter(([dx,dy])=>field[nextTile(tile,dx,dy,size)]===0).length < 2) return false;
  }
  for (const start of spawns) {
    const danger = new Set(blastTiles({size,field},{tile:start,range:2}));
    const reachable = new Map([[start,0]]);
    let escaped = false;
    for (const [tile,distance] of reachable) {
      if (!danger.has(tile)) { escaped=true; break; }
      if ((distance+1)*pacing.step>=pacing.fuse) continue;
      for(const [dx,dy] of steps){
        const next=nextTile(tile,dx,dy,size);
        if(field[next]===0 && !reachable.has(next))reachable.set(next,distance+1);
      }
    }
    if(!escaped)return false;
  }
  const accessible = new Set([spawns[0]]);
  for (const tile of accessible) {
    for (const [dx,dy] of steps) {
      const next = nextTile(tile,dx,dy,size);
      if (field[next] === 0 || field[next] === 2) accessible.add(next);
    }
  }
  return accessible.size === field.filter(tile=>tile !== 1).length;
}

function environmentFor(field,size,protectedTiles) {
  const tiles={};
  const center=(size-1)/2;
  const reserved=new Set(protectedTiles);
  const open = tile=>field[tile]===0;
  const central=field.map((_,tile)=>tile).filter(tile=>open(tile) && !reserved.has(tile) &&
    Math.abs(column(tile,size)-center)+Math.abs(row(tile,size)-center)<=center);
  const opposite=tile=>size*size-1-tile;
  const portal=central.find(tile=>tile!==opposite(tile) && open(opposite(tile)));
  if (portal!==undefined) {
    tiles[portal]={kind:"portal",exit:opposite(portal)};
    tiles[opposite(portal)]={kind:"portal",exit:portal};
  }
  for (const kind of ["ice","conveyor"]) {
    const tile=central.find(tile=>!reserved.has(tile) && !reserved.has(opposite(tile)) && !tiles[tile] && !tiles[opposite(tile)] && tile!==opposite(tile) &&
      open(opposite(tile)) && steps.filter(([dx,dy])=>open(nextTile(tile,dx,dy,size))).length>=2 &&
      steps.some(([dx,dy])=>open(nextTile(tile,dx,dy,size)) && !tiles[nextTile(tile,dx,dy,size)] &&
        !tiles[opposite(nextTile(tile,dx,dy,size))]));
    if (tile===undefined) continue;
    const [dx,dy]=steps.find(([dx,dy])=>open(nextTile(tile,dx,dy,size)) &&
      !tiles[nextTile(tile,dx,dy,size)] && !tiles[opposite(nextTile(tile,dx,dy,size))]);
    const exit=nextTile(tile,dx,dy,size);
    reserved.add(exit);
    reserved.add(opposite(exit));
    tiles[tile]={kind,dx,dy};
    tiles[opposite(tile)]={kind,dx:-dx,dy:-dy};
  }
  return tiles;
}

export function generateArena(index,size,seed,options={}) {
  const field = walls(index,size);
  const random = generator(seed);
  const safe = new Set();
  for (const [x,y] of corners(size)) {
    safe.add(key(x,y,size));
    safe.add(key(x+(x===1?1:-1),y,size));
    safe.add(key(x,y+(y===1?1:-1),size));
  }
  // Leave a three-step escape from a starting bomb in each rotated corner.
  const horizontal=random()<.5;
  for(const distance of [3,4]){
    for(const tile of orbit(horizontal?distance:1,horizontal?1:distance,size))safe.add(tile);
  }
  const environment=options.environment ? environmentFor(field,size,safe) : undefined;
  for (const [tile,surface] of Object.entries(environment ?? {})) {
    for (const cell of orbit(column(Number(tile),size),row(Number(tile),size),size)) safe.add(cell);
    if (surface.kind==="portal") continue;
    const exit=nextTile(Number(tile),surface.dx,surface.dy,size);
    for (const cell of orbit(column(exit,size),row(exit,size),size)) safe.add(cell);
  }
  const groups = [];
  const seen = new Set(safe);
  for (const [tile,value] of field.entries()) {
    if (value !== 0 || seen.has(tile)) continue;
    const group = orbit(column(tile,size),row(tile,size),size);
    for (const cell of group) seen.add(cell);
    if (group.every(cell=>field[cell]===0 && !safe.has(cell))) groups.push(group);
  }
  for (let i=groups.length-1;i>0;i--) {
    const j = Math.floor(random()*(i+1));
    [groups[i],groups[j]] = [groups[j],groups[i]];
  }
  const density = size === largeSize ? largeObstacleDensity : obstacleDensity;
  const goal = Math.round(groups.flat().length*density);
  const rewards=Object.entries(powerUps).filter(([,power])=>!power.advanced || options.advanced);
  const totalWeight=rewards.reduce((sum,[,power])=>sum+power.weight,0);
  let placed = 0;
  const hidden = {};
  for (const group of groups) {
    if (placed >= goal) break;
    const hasLoot = random() < (options.dropRate ?? dropChance);
    for (const tile of group) {
      field[tile] = 2;
      if (hasLoot) {
        let roll = random()*totalWeight;
        hidden[tile] = rewards.find(([,power]) => (roll -= power.weight) < 0)[0];
      }
    }
    placed += group.length;
  }
  if (!validArena(field,size)) return null;
  return {field,hidden,environment};
}

function choice(value,options,fallback) {
  return options.includes(value) ? value : fallback;
}

function settingsFor(mode,input={}) {
  const humanSlots = mode === "solo" ? 1 : choice(input.humanSlots,[2,3,4],2);
  const botCount = mode === "solo" ? choice(input.botCount,[1,2,3],3) :
    Number.isInteger(input.botCount) ? Math.max(0,Math.min(maximumPlayers-humanSlots,input.botCount)) :
      ["team","ctf"].includes(input.gameMode)?maximumPlayers-humanSlots:0;
  const difficulty = choice(input.difficulty,["easy","medium","hard"],"medium");
  return {humanSlots:mode==="online" && input.gameMode==="survival"?Math.min(3,humanSlots):humanSlots,botCount,difficulty,advanced:input.advanced===true,environment:input.environment===true,
    victory:choice(input.victory,[1,2,3,5],1),
    ...modeSettings(input,180),
    dropRate:choice(input.dropRate,[0,.15,.25,.4],.25),
    arena:choice(input.arena,[-1,0,1,2],-1),
    repeatArena:input.repeatArena===true,arenaSize:choice(input.arenaSize,["auto","normal","large"],"auto")};
}

export function newRoom(mode = "online", sudden = false, input = {}) {
  const settings=settingsFor(mode,input);
  return {mode,sudden:sudden && !rulesFor({settings}).timed,settings,size:SIZE,arenaIndex:-1,phase:"lobby",players:[],field:walls(0,SIZE),bombs:[],flames:{},blastOwners:{},centers:{},boosts:{},revealed:{},recovering:[],winner:null,winnerSlot:null};
}

function freeSlot(players) {
  return [0,1,2,3].find(slot=>!players.some(p=>p.slot===slot));
}

function resetPlayer(player, now, [x,y]) {
  delete player.loopRoute;
  Object.assign(player,{x,y,alive:true,range:2,capacity:1,speed:0,kick:false,throw:false,remote:false,pierce:false,passUntil:0,curseUntil:0,shield:false,shieldUntil:0,invincibleUntil:0,facing:"down",lastMove:0,previousTile:null,forcedAt:0,portalUntil:0,eliminatedAt:null,pickup:null,nextTurn:now+800+player.slot*110,recentTiles:[],nextBomb:now+3500+player.slot*210});
}

// Permanent departures can invalidate a competitive roster. Let the current
// round resolve, then preserve the score and require a fresh lobby.
function reconcileSeries(room, reason) {
  if (room.phase!=="finished" || !rulesFor(room).team || (room.settings.victory??1)===1 ||
      room.seriesStatus || (!reason && !modeRosterError(room,room.players,true))) return false;
  room.seriesStatus="incomplete";
  room.seriesReason=reason ?? "A pilot left and the team roster cannot continue. The host can reopen the lobby for a fresh match.";
  room.matchComplete=true;
  room.matchWinner=null;
  delete room.matchReason;
  return true;
}

function startRound(room, now) {
  const continuing=room.roundNumber && !room.matchComplete;
  const players = room.players.filter(p=>!p.bot);
  const {arenaSize} = room.settings;
  const requestedBots=room.settings.gameMode==="survival"?Math.max(1,Math.min(4-players.length,room.settings.botCount)):room.settings.botCount;
  const botCount=room.roundNumber && !room.matchComplete ? room.players.filter(p=>p.bot).length : requestedBots;
  for (let i=0;i<botCount;i++) {
    const slot = room.roundNumber && !room.matchComplete ? room.players.filter(p=>p.bot)[i].slot : freeSlot(players);
    players.push(room.players.find(p=>p.bot && p.slot===slot) ?? {id:"bot-"+slot,slot,name:botNames[i],bot:true});
  }
  const rosterError=modeRosterError(room,players);
  if(rosterError)return rosterError;
  const size = arenaSize==="large" || (arenaSize==="auto" && players.length===maximumPlayers) ? largeSize : SIZE;
  let generated, seed, arenaIndex;
  for (let attempt=0;attempt<12;attempt++) {
    const repeat=room.settings.repeatArena && room.seed!==undefined &&
      room.size===size && !room.matchComplete;
    arenaIndex = repeat ? room.arenaIndex : (room.settings.arena ?? -1)>=0 ? room.settings.arena :
      ((room.arenaIndex ?? -1)+1+attempt)%layouts.length;
    seed = repeat ? room.seed : Math.floor(Math.random()*4294967296);
    generated = generateArena(arenaIndex,size,seed,room.settings);
    if (generated && (repeat || (seed !== room.seed && generated.field.join("") !== room.initialMap))) break;
    generated = null;
  }
  if (!generated) return "Could not generate an arena. Try again.";
  const {field,hidden,environment} = generated;
  if (!room.roundNumber || room.matchComplete) {
    room.roundNumber=0;
    room.scores={};
  }
  if(!room.waveRequested)room.roundNumber++;
  room.matchComplete=false;
  room.matchWinner=null;
  delete room.seriesStatus;
  delete room.seriesReason;
  delete room.roundReason;
  delete room.matchReason;
  Object.assign(room,{players,size,seed,initialMap:field.join(""),arenaIndex,field,hidden,environment,phase:"playing",bombs:[],nextBombId:0,flames:{},blastOwners:{},centers:{},boosts:{},revealed:{},recovering:[],closedLayer:0,winner:null,winnerSlot:null,startedAt:now,finishedAt:null,endsAt:now+(room.settings.duration ?? 180)*1000});
  const spawns = corners(size);
  const profile = botProfiles[room.settings.difficulty] ?? botProfiles.medium;
  players.forEach((p,i)=>{
    resetPlayer(p,now,spawns[room.roundNumber>1?p.slot:i]);
    if(p.bot) p.nextBomb = now+profile.opening+p.slot*210;
  });
  for (const player of room.players) {
    if (!continuing) delete player.team;
    delete player.respawnAt;
    delete player.spawnUntil;
  }
  room.objective=undefined;
  modeInitialize(room,now,spawns.map(([x,y])=>key(x,y,size)));
  return null;
}
export function update(room, input, now, randomId, {trackPresence = true} = {}) {
  room.size ??= SIZE;
  room.settings ??= settingsFor(room.mode);
  if (input.action === "join") {
    if (room.phase !== "lobby" || room.players.filter(p=>!p.bot).length >= room.settings.humanSlots) return fail("This room is full or already in a match.",409);
    const slot = freeSlot(room.players);
    const token = randomId();
    const name = (typeof input.name === "string" ? input.name.trim().slice(0,18) : "") || "Pilot";
    const player = {token,slot,name,lastSeen:now};
    resetPlayer(player,now,corners(room.size)[slot]);
    room.players.push(player);
    room.players.sort((a,b) => a.slot-b.slot);
    room.host ??= slot;
    if (room.mode === "solo") {
      const error=startRound(room,now);
      if (error) return fail(error,409);
    }
    return {changed:true, token};
  }
  const player = typeof input.token === "string" && room.players.find(p => p.token === input.token);
  if (!player) return fail("Your room session has ended.",403);
  if (input.action === "leave") {
    if (room.phase==="playing")advance(room,now);
    const completedMatch = room.phase==="finished" && room.matchComplete;
    modeLeave(room,player,now);
    room.players = room.players.filter(p => p !== player);
    if (room.host === player.slot) room.host = room.players.find(p => !p.bot)?.slot ?? null;
    if (room.phase === "playing") advance(room,now);
    if (room.phase==="finished" && !room.matchComplete) reconcileSeries(room);
    if (room.roundNumber && room.players.length===1 && !rulesFor(room).coop && !room.seriesStatus && !completedMatch) {
      room.phase="finished";
      room.finishedAt=now;
      if (!reconcileSeries(room)) {
        room.winner=room.players[0].name;
        room.winnerSlot=room.players[0].slot;
        room.matchComplete=true;
        room.matchWinner=room.players[0].name;
      }
    }
    return {changed:true};
  }
  let changed = false;
  if (trackPresence && now - player.lastSeen >= 4500) {
    player.lastSeen = now;
    changed = true;
  }
  const inactive = trackPresence ? room.players.filter(p => !p.bot && now - p.lastSeen > 30000) : [];
  if (inactive.length) {
    if(room.phase==="playing")changed=advance(room,now) || changed;
    for(const p of inactive)modeLeave(room,p,now);
    room.players = room.players.filter(p => !inactive.includes(p));
    if (inactive.some(p => p.slot === room.host)) room.host = room.players.find(p => !p.bot)?.slot ?? null;
    reconcileSeries(room);
    changed = true;
  }
  if (room.phase === "playing" && (input.action === "configure" || input.action === "start")) {
    changed = advance(room, now) || changed;
    return {...fail("The round was active when this request arrived.",409),changed};
  }
  if(input.action==="ready"){
    if(!room.lobbyMvp || room.phase!=="lobby")return fail("Ready is available in the lobby.",409);
    player.ready=!player.ready;
    return {changed:true};
  }
  if (input.action==="reopen" || input.action==="lobby") {
    if (room.mode!=="online" || player.slot!==room.host ||
        room.phase!=="finished" || (input.action==="reopen" ? room.seriesStatus!=="incomplete" : !room.lobbyMvp || !room.matchComplete))
      return fail("Only the host can return a finished match to the lobby.",409);
    room.phase="lobby";
    room.players=room.players.filter(p=>!p.bot);
    for(const pilot of room.players)delete pilot.ready;
    room.objective=undefined;
    room.bombs=[];
    room.flames={};
    room.centers={};
    room.boosts={};
    room.recovering=[];
    return {changed:true};
  }
  if (input.action === "configure") {
    if (room.mode!=="online" || player.slot!==room.host || room.phase==="playing" || (room.seriesStatus==="incomplete" && room.phase==="finished") || (room.roundNumber && !room.matchComplete)) return fail("Only the host can configure the room between rounds.",409);
    const settings = settingsFor(room.mode,{...room.settings,...input});
    if (settings.humanSlots < room.players.filter(p=>!p.bot).length) return fail("There are more humans in the room than that limit allows.",409);
    if(settings.gameMode!==room.settings.gameMode)room.objective=undefined;
    if(room.lobbyMvp)for(const pilot of room.players)delete pilot.ready;
    room.settings = settings;
    if (typeof input.sudden==="boolean") room.sudden=input.sudden;
    if(rulesFor(room).timed)room.sudden=false;
    return {changed:true};
  }
  if (input.action === "start") {
    if(room.lobbyMvp && room.phase==="lobby" && room.players.some(p=>!p.bot && p.slot!==room.host && !p.ready))
      return fail("Wait for all guests to be ready.",409);
    if(player.slot===room.host && !room.matchComplete && reconcileSeries(room))return {changed:true};
    if(room.seriesStatus==="incomplete" && room.phase==="finished")
      return fail("Reopen the lobby before starting a fresh match.",409);
    if (player.slot !== room.host || room.phase === "playing" || room.players.filter(p=>!p.bot).length < (room.mode==="solo" || room.settings.gameMode==="survival" || (room.lobbyMvp && room.settings.botCount>0) || (room.roundNumber && !room.matchComplete && room.players.length>=2)?1:2)) return fail("The host can start with at least two players.",409);
    if (room.hardExpiresAt) {
      const duration=(room.settings.duration??180)*1000;
      const target=room.settings.victory??1;
      const rule=rulesFor(room);
      const finished=room.phase==="finished" && !room.matchComplete ? room.roundNumber : 0;
      const rounds=rule.coop ? room.settings.waves : Math.max(1,maximumRounds(target)-finished);
      const roundBudget=duration;
      if (room.hardExpiresAt-now < rounds*roundBudget+(rounds-1)*(rule.coop?8000:15000)+30000) {
        if (room.roundNumber && !room.matchComplete && reconcileSeries(room,
          "The remaining series exceeds the room time budget. The host can reopen the lobby for a shorter match.")) return {changed:true};
        return fail("This series no longer fits the room time budget. Choose shorter settings or open a fresh room.",409);
      }
    }
    const error=startRound(room,now);
    if (error) return fail(error,409);
    return {changed:true};
  }
  const outcome={};
  changed=simulate(room,now,player,input.action,outcome) || changed;
  return outcome.error ? {...fail(outcome.error,409),changed} : {changed};
}

// The transport supplies time and an optional already-authorized participant.
export function simulate(room, now, player, action, outcome={}) {
  const advanced=action==="throw" || action==="remote";
  if (advanced) outcome.error="Ability unavailable or no eligible bomb.";
  if (room.phase !== "playing") return false;
  let changed = advance(room, now);
  if (room.phase === "playing" && !room.objective?.intermissionAt) {
    if (player?.alive) {
      if (action === "bomb") changed = dropBomb(room,player,now) || changed;
      else if (advanced && (action==="throw" ? throwBomb(room,player,now) : triggerRemote(room,player,now))) {
        delete outcome.error;
        changed=true;
      }
      else if (Object.hasOwn(vectors,action)) changed = movePlayer(room,player,vectors[action],now) || changed;
    }
    for (const bot of room.players) {
      if (!bot.bot || !bot.alive || now < bot.nextTurn) continue;
      const wave=room.objective?.wave;
      const profile = wave>=4?botProfiles.hard:wave>=2 && room.settings.difficulty==="easy"?botProfiles.medium:
        botProfiles[room.settings.difficulty] ?? botProfiles.medium;
      bot.nextTurn = now + profile.turn + Math.floor(Math.random()*70);
      botTurn(room,bot,now,profile);
      changed = true;
    }
    changed = advance(room,now) || changed;
  }
  return changed;
}

function passable(room, tile) {
  return room.field[tile] === 0 && !room.bombs.some(b => b.tile === tile);
}

function nextTile(tile, dx, dy, size) {
  const x = column(tile,size)+dx, y = row(tile,size)+dy;
  return x < 0 || y < 0 || x >= size || y >= size ? -1 : key(x,y,size);
}

function slideTarget(room, tile, dx, dy) {
  const target = nextTile(tile,dx,dy,room.size);
  return passable(room,target) && !room.players.some(p => p.alive && key(p.x,p.y,room.size) === target) ? target : -1;
}

function pushBomb(room, bomb, dx, dy, at) {
  const target = slideTarget(room,bomb.tile,dx,dy);
  if (target < 0) return false;
  Object.assign(bomb,{previous:bomb.tile,tile:target,movedAt:at,thrown:false,dx,dy,slideAt:at+pacing.slide});
  const conveyor=room.environment?.[target];
  if (bomb.conveyed && conveyor?.kind!=="conveyor") bomb.slideAt=0;
  else if (bomb.conveyed) {bomb.dx=conveyor.dx; bomb.dy=conveyor.dy;}
  return true;
}

function movePlayer(room, player, [dx,dy], now, forced=false) {
  if ((!forced && player.forcedAt) || (!forced && now - player.lastMove < pacing.step - player.speed*pacing.speedBonus + (player.curseUntil > now ? ability.curseDelay : 0))) return false;
  let x = player.x+dx, y = player.y+dy, tile = key(x,y,room.size);
  if (room.field[tile] !== 0) return false;
  const bomb = room.bombs.find(b => b.tile === tile);
  if(bomb && !(player.passUntil>now)){
    if(!player.kick || bomb.slideAt || bomb.landsAt || !pushBomb(room,bomb,dx,dy,now))return false;
    player.spawnUntil=0;
  }
  const entry=tile;
  const feature=room.environment?.[tile];
  if (feature?.kind==="portal" && !(player.portalUntil>now) && passable(room,feature.exit) &&
      !room.players.some(other=>other.alive && key(other.x,other.y,room.size)===feature.exit)) {
    tile=feature.exit;
    x=column(tile,room.size);
    y=row(tile,room.size);
    player.portalUntil=now+500;
  }
  const surface=room.environment?.[tile];
  player.forcedAt=surface?.kind==="ice" || surface?.kind==="conveyor" ? now+pacing.slide : 0;
  if (player.forcedAt) {
    player.forcedX=surface.kind==="ice"?dx:surface.dx;
    player.forcedY=surface.kind==="ice"?dy:surface.dy;
  }
  const facing = dx < 0 ? "left" : dx > 0 ? "right" : dy < 0 ? "up" : "down";
  Object.assign(player,{x,y,facing,lastMove:now,previousTile:key(player.x,player.y,room.size)});
  const boost = room.boosts[tile];
  if (boost && !(room.flames[tile] > now)) {
    const power=powerUps[boost];
    if (power?.until) player[power.until] = now+power.duration;
    else if (power?.flag) player[boost] = true;
    else if (power?.max) player[boost] = Math.min(player[boost]+1,power.max);
    player.pickup = {kind:boost,at:now};
    delete room.boosts[tile];
    delete room.revealed[tile];
  }
  if (!burning(room,tile,now) || player.spawnUntil>now) modeMove(room,player,entry===tile?[tile]:[entry,tile],now);
  return true;
}

function throwCandidate(room, player) {
  if (!player.throw) return false;
  const origin = key(player.x,player.y,room.size);
  const [dx,dy] = vectors[player.facing] ?? vectors.down;
  const adjacent = nextTile(origin,dx,dy,room.size);
  const bomb = [origin,adjacent].map(tile=>room.bombs.find(b=>b.tile===tile && b.owner===player.slot && !b.slideAt && !b.landsAt)).find(Boolean);
  if (!bomb) return false;
  for (let distance=ability.throwDistance; distance>0; distance--) {
    const tile=nextTile(bomb.tile,dx*distance,dy*distance,room.size);
    if (!passable(room,tile) || room.players.some(p=>p.alive && key(p.x,p.y,room.size)===tile)) continue;
    return {bomb,tile};
  }
  return false;
}

function throwBomb(room, player, now) {
  const candidate=throwCandidate(room,player);
  if (!candidate) return false;
  const {bomb,tile}=candidate;
  player.spawnUntil=0;
  Object.assign(bomb,{previous:bomb.tile,tile,movedAt:now,thrown:true,landsAt:now+ability.throwTime});
  return true;
}

function triggerRemote(room, player, now) {
  if (!player.remote) return false;
  const bomb=room.bombs.filter(b=>b.remote && b.owner===player.slot)
    .sort((a,b)=>a.id-b.id)[0];
  if (!bomb) return false;
  player.spawnUntil=0;
  bomb.due=now;
  return true;
}

function dropBomb(room, player, now) {
  const tile = key(player.x,player.y,room.size);
  const used = room.bombs.filter(b => b.owner === player.slot).length +
    (room.recovering ?? []).filter(b => b.owner === player.slot && b.until > now).length;
  if (!passable(room,tile) || used >= player.capacity) return false;
  player.spawnUntil=0;
  room.nextBombId = (room.nextBombId ?? 0)+1;
  room.bombs.push({id:room.nextBombId,tile,owner:player.slot,team:player.team,range:player.range,placedAt:now,due:now+(player.remote?ability.remoteFuse:pacing.fuse),remote:!!player.remote,pierce:!!player.pierce});
  startConveyor(room,room.bombs.at(-1),now);
  return true;
}
function startConveyor(room,bomb,at) {
  const surface=room.environment?.[bomb.tile];
  if (surface?.kind==="conveyor") Object.assign(bomb,
    {conveyed:true,dx:surface.dx,dy:surface.dy,slideAt:at+pacing.slide});
}
function blastTiles(room, bomb) {
  const {field,size} = room;
  const tiles = [bomb.tile];
  for (const [dx,dy] of steps) {
    for (let distance = 1; distance <= bomb.range; distance++) {
      const tile = nextTile(bomb.tile,dx*distance,dy*distance,size);
      if (tile < 0 || field[tile] === 1 || field[tile] === 3) break;
      tiles.push(tile);
      if (field[tile] === 2 && !bomb.pierce) break;
    }
  }
  return tiles;
}

function predictedBlast(room,bomb,now) {
  const tiles = new Set(blastTiles(room,bomb));
  if (!bomb.slideAt) return tiles;
  let tile = bomb.tile;
  for (let at=bomb.slideAt;at<bomb.due;at+=pacing.slide) {
    const target = slideTarget(room,tile,bomb.dx,bomb.dy);
    if (target < 0) break;
    tile = target;
    for (const hit of blastTiles(room,{...bomb,tile})) tiles.add(hit);
    if (burning(room,tile,Math.max(now,at))) break;
  }
  return tiles;
}

function forecastBombs(room,now,chainAware) {
  const bombs=room.bombs.map(bomb=>({tile:bomb.tile,
    due:burning(room,bomb.tile,now)?now:bomb.due, tiles:predictedBlast(room,bomb,now)}));
  if (chainAware) {
    for (let pass=0;pass<bombs.length;pass++) {
      let updated=false;
      for (const source of bombs) for (const target of bombs) {
        if (source.due>=target.due || !source.tiles.has(target.tile)) continue;
        target.due=source.due;
        updated=true;
      }
      if (!updated) break;
    }
  }
  return bombs;
}

function botTurn(room, bot, now, profile) {
  const origin = key(bot.x,bot.y,room.size);
  const opponents=room.players.filter(p=>p.alive && p!==bot && !allies(room,bot,p));
  const rivals=opponents.map(p=>key(p.x,p.y,room.size));
  const anticipated=profile===botProfiles.hard ? opponents.flatMap((p,index)=>{
    if (!p.previousTile || now-p.lastMove>450) return [];
    const next=nextTile(rivals[index],...(vectors[p.facing] ?? vectors.down),room.size);
    return passable(room,next)?[next]:[];
  }) : [];
  const hazards = new Set(Object.keys(room.flames).map(Number));
  // Consider any live bomb eligible for a chain reaction, including positions along a slide.
  const forecasts=forecastBombs(room,now,profile===botProfiles.hard);
  const dangerAt=new Map();
  for (const forecast of forecasts) for (const tile of forecast.tiles) {
    hazards.add(tile);
    dangerAt.set(tile,Math.min(dangerAt.get(tile) ?? Infinity,forecast.due));
  }

  if (profile!==botProfiles.easy) {
    const armed=room.bombs.filter(b=>b.owner===bot.slot && b.remote).sort((a,b)=>a.id-b.id)[0];
    if (armed && !hazards.has(origin) && rivals.some(tile=>blastTiles(room,armed).includes(tile)) &&
        triggerRemote(room,bot,now)) return;
    if (bot.throw && hazards.has(origin)) {
      const thrown=throwCandidate(room,bot);
      if (thrown && !blastTiles(room,{...thrown.bomb,tile:thrown.tile}).includes(origin) &&
          !room.bombs.some(b=>b!==thrown.bomb && predictedBlast(room,b,now).has(origin)) &&
          throwBomb(room,bot,now)) return;
    }
  }
  if (bot.kick) {
    for (const [dx,dy] of steps) {
      const adjacent = nextTile(origin,dx,dy,room.size);
      const bomb = room.bombs.find(b => b.tile === adjacent && !b.slideAt && !b.landsAt);
      if (!bomb) continue;
      const target = slideTarget(room,adjacent,dx,dy);
      if (target < 0) continue;
      const path = predictedBlast(room,{...bomb,dx,dy,tile:target,slideAt:now+pacing.slide},now);
      if (!path.has(adjacent) && (hazards.has(origin) || rivals.some(tile => path.has(tile)))) {
        if (movePlayer(room,bot,[dx,dy],now)) return;
      }
    }
  }

  const retreat = hazards.has(origin);
  const candidates = [{tile:origin,first:null,distance:0}];
  const visited = new Set([origin]);
  for (const node of candidates) {
    if (node.distance >= Math.min(room.size-3,profile.search)) continue;
    for (const [dx,dy] of steps) {
      let tile = nextTile(node.tile,dx,dy,room.size);
      if (profile!==botProfiles.easy && room.environment && passable(room,tile)) {
        const surface=room.environment[tile];
        if (surface?.kind==="portal" && !(bot.portalUntil>now) && passable(room,surface.exit) &&
            !rivals.includes(surface.exit)) tile=surface.exit;
        else if (surface?.kind==="ice" || surface?.kind==="conveyor") {
          const next=nextTile(tile,surface.kind==="ice"?dx:surface.dx,surface.kind==="ice"?dy:surface.dy,room.size);
          if (passable(room,next) && !hazards.has(next)) tile=next;
          else if (passable(room,next)) continue;
        }
      }
      const arrival=now+node.distance*profile.turn;
      const blastAt=dangerAt.get(tile);
      if (profile!==botProfiles.easy && blastAt!==undefined && arrival>=blastAt && arrival<blastAt+pacing.flame) continue;
      if (!(passable(room,tile) || (bot.passUntil>now && room.field[tile]===0)) || visited.has(tile) || burning(room,tile,now) || (!retreat && hazards.has(tile))) continue;
      visited.add(tile);
      candidates.push({tile,first:node.first ?? [dx,dy],distance:node.distance+1});
    }
  }
  if (retreat) {
    const escape = candidates.find(n => n.first && !hazards.has(n.tile));
    if (escape) movePlayer(room,bot,escape.first,now);
    return;
  }
  const flags=room.objective?.flags;
  const targetTile=flags?modeTarget(room,bot):null;
  const direct=targetTile===null?null:candidates.find(node=>node.tile===targetTile);
  const carryingFlag=flags?.some(flag=>flag.carrier===bot.slot);
  // A carrier with a safe route home should use it before starting avoidable combat.
  if(carryingFlag && direct?.first && movePlayer(room,bot,direct.first,now))return;
  const score = tiles => tiles.reduce((sum,tile) => sum+(rivals.includes(tile)?7:anticipated.includes(tile)?3:room.field[tile]===2?1:0),0);
  const blast = blastTiles(room,{tile:origin,range:bot.range,pierce:bot.pierce});
  const canEscape = candidates.some(n => n.first && n.distance <= 4 && (n.distance-1)*profile.turn < (bot.remote?ability.remoteFuse:pacing.fuse) && !blast.includes(n.tile) && !hazards.has(n.tile));
  if (now >= bot.nextBomb && score(blast) && canEscape && dropBomb(room,bot,now)) {
    bot.nextBomb = now+profile.cooldown;
    return;
  }
  if(modeHold(room,bot,origin,rivals)) {
    bot.recentTiles=[];
    delete bot.loopRoute;
    return;
  }
  const moves = candidates.slice(1);
  bot.recentTiles=[...(bot.recentTiles??[]),origin].slice(-8);
  const stagnant=bot.recentTiles.length===8 && new Set(bot.recentTiles).size<=2;
  if(stagnant && !bot.loopRoute){
    const recent=new Set(bot.recentTiles);
    const alternatives=moves.filter(node=>!recent.has(node.tile));
    const escape=alternatives.reduce((best,node)=>{
      const value=modeGoal(room,bot,node.tile,targetTile)+(recent.has(nextTile(origin,...node.first,room.size))?0:2);
      return !best || value>best.value || value===best.value && node.distance>best.node.distance ? {node,value}:best;
    },null)?.node;
    if(escape)bot.loopRoute={tile:escape.tile,turns:6};
  }
  if(bot.loopRoute){
    const route=moves.find(n=>n.tile===bot.loopRoute.tile);
    if(!route || bot.loopRoute.turns--<=0)delete bot.loopRoute;
    else if(movePlayer(room,bot,route.first,now))return;
  }
  const objective=(direct?.first ? direct : null) ?? moves.reduce((best,node)=>{
    const score=modeGoal(room,bot,node.tile,targetTile)/(1+node.distance*.2);
    return score>(best?.score??0)?{node,score}:best;
  },null)?.node;
  if (objective && (profile!==botProfiles.easy || !profile.detour || Math.random()>.4) &&
      movePlayer(room,bot,objective.first,now)) return;
  const forward = moves.filter(n=>nextTile(origin,...n.first,room.size)!==bot.previousTile);
  const explore = forward.length ? forward : moves;
  const loot = moves.find(n => room.boosts[n.tile]);
  const approach = rivals.length ? [...moves].sort((a,b) => {
    const distance = t => Math.min(...rivals.map(r => Math.abs(column(t,room.size)-column(r,room.size))+Math.abs(row(t,room.size)-row(r,room.size))));
    return distance(a.tile)-distance(b.tile) || a.distance-b.distance;
  })[0] : null;
  const attack = moves.find(n => score(blastTiles(room,{tile:n.tile,range:bot.range,pierce:bot.pierce})) >= 7);
  const detour = profile.detour && Math.random()<profile.detour ? explore[Math.floor(Math.random()*explore.length)] : null;
  const target = detour ?? (profile===botProfiles.hard ? attack ?? loot : loot ?? attack)
    ?? explore.find(n => score(blastTiles(room,{tile:n.tile,range:bot.range,pierce:bot.pierce})))
    ?? approach ?? explore[Math.floor(Math.random()*explore.length)];
  if (target) movePlayer(room,bot,target.first,now);
}
function respawn(room,p,at) {
  const preferred=corners(room.size)[p.slot];
  const occupied=new Set(room.players.filter(other=>other.alive).map(other=>key(other.x,other.y,room.size)));
  const danger=new Set(room.bombs.flatMap(b=>[...predictedBlast(room,b,at)]));
  const candidates=room.field.map((_,tile)=>tile).filter(tile=>passable(room,tile) &&
    !occupied.has(tile) && !burning(room,tile,at) && !danger.has(tile));
  const distance=tile=>Math.abs(column(tile,room.size)-preferred[0])+Math.abs(row(tile,room.size)-preferred[1]);
  candidates.sort((a,b)=>distance(a)-distance(b) || a-b);
  const tile=candidates[0];
  if(tile===undefined)return false;
  resetPlayer(p,at,[column(tile,room.size),row(tile,room.size)]);
  p.respawnAt=0;
  p.spawnUntil=at+spawnShield;
  return true;
}

function burning(room,tile,at) {
  const until = room.flames[tile];
  return until > at && until-pacing.flame <= at;
}

function knockOut(room,player,at,owner) {
  player.alive = false;
  player.eliminatedAt = at;
  modeEliminate(room,player,at,owner);
}

function damage(room, at) {
  let changed = false;
  for (const p of room.players) {
    if (!p.alive || !burning(room,key(p.x,p.y,room.size),at) || p.invincibleUntil > at || p.shieldUntil > at || p.spawnUntil>at) continue;
    const cell=key(p.x,p.y,room.size);
    const hits=room.blastOwners?.[cell]?.filter(hit=>hit.until>at && hit.at<=at) ?? [];
    const legal=hits.filter(hit=>damageAllowed(room,p,hit.owner,hit.team));
    if (hits.length && !legal.length) continue;
    const owner=(legal.find(hit=>hit.owner!==p.slot) ?? legal[0])?.owner;
    if (p.shield) {
      p.shield = false;
      p.shieldUntil = at+pacing.shieldGrace;
    } else knockOut(room,p,at,owner);
    changed = true;
  }
  return changed;
}

function decideWinner(room, at) {
  const result=modeResult(room,at);
  if(result!==undefined){
    if(result)reconcileSeries(room);
    return result;
  }
  const alive = room.players.filter(p => p.alive);
  if (alive.length > 1 && at<room.endsAt) return false;
  if (alive.length > 1) room.roundReason="timeout";
  const winner=alive.length===1?alive[0]:null;
  return finishRound(room,at,winner?.slot??null,winner?.name??null,winner?.slot??null);
}

function closeLayer(room, at) {
  const layer = ++room.closedLayer;
  const closing = new Set();
  for (let tile=0;tile<room.field.length;tile++) {
    const x = column(tile,room.size), y = row(tile,room.size);
    if (Math.min(x,y,room.size-1-x,room.size-1-y) !== layer) continue;
    room.field[tile] = 3;
    closing.add(tile);
    delete room.hidden[tile];
    delete room.boosts[tile];
    delete room.revealed[tile];
    delete room.flames[tile];
    delete room.blastOwners?.[tile];
    delete room.centers[tile];
  }
  room.bombs = room.bombs.filter(b => !closing.has(b.tile));
  for (const p of room.players) {
    if (p.alive && closing.has(key(p.x,p.y,room.size))) knockOut(room,p,at);
  }
}

function detonate(room, wave, at) {
  const queued = new Set(wave);
  const scorched = new Set();
  room.blastOwners??={};
  for (const bomb of wave) {
    room.centers[bomb.tile] = {at,until:at+pacing.flame};
    for (const tile of blastTiles(room,bomb)) {
      scorched.add(tile);
      if(room.objective) {
        room.blastOwners[tile]=(room.blastOwners[tile]??[]).filter(hit=>hit.until>at);
        room.blastOwners[tile].push({owner:bomb.owner,team:bomb.team,at,until:at+pacing.flame});
      }
      const linked = room.bombs.find(b => b.tile === tile);
      if (!linked || queued.has(linked)) continue;
      queued.add(linked);
      wave.push(linked);
    }
  }
  room.bombs = room.bombs.filter(b => !queued.has(b));
  room.recovering.push(...wave.map(b => ({owner:b.owner,until:at+pacing.flame})));
  for (const tile of scorched) {
    room.flames[tile] = at+pacing.flame;
    if (room.field[tile] !== 2) continue;
    room.field[tile] = 0;
    modeBreak(room,tile);
    if (room.hidden[tile]) {
      room.boosts[tile] = room.hidden[tile];
      room.revealed[tile] = at+pacing.flame;
    }
  }
}

function closureDeadline(room) {
  return room.sudden && !rulesFor(room).timed && room.closedLayer < (room.size-1)/2
    ? room.endsAt-pacing.suddenLead+room.closedLayer*pacing.closure : Infinity;
}

function advance(room, now) {
  let changed = false;
  room.recovering ??= [];
  room.centers ??= {};
  room.revealed ??= {};
  room.hidden ??= {};
  room.closedLayer ??= 0;
  let cursor = -Infinity;
  for (;;) {
    const closingAt=closureDeadline(room);
    const bombAt = Math.min(...room.bombs.map(b => Math.min(b.due,b.slideAt || Infinity,b.landsAt || Infinity,burning(room,b.tile,now) ? now : Infinity)));
    const protectionAt = Math.min(...room.players.filter(p => p.alive).flatMap(p =>
      [p.shieldUntil,p.invincibleUntil,p.spawnUntil].filter(at => at > cursor && at > 0 && burning(room,key(p.x,p.y,room.size),at))));
    const forcedAt=Math.min(...room.players.filter(p=>p.alive && p.forcedAt).map(p=>p.forcedAt));
    const at = Math.min(closingAt,bombAt,protectionAt,forcedAt,room.endsAt??Infinity,modeDeadline(room));
    if (at > now) break;
    cursor = at;
    changed=modeBefore(room,at) || changed;
    if (at === closingAt) closeLayer(room,at);
    for (const b of room.bombs) {
      if (b.due <= at || burning(room,b.tile,at)) continue;
      if (b.landsAt===at) {
        b.landsAt=0;
        startConveyor(room,b,at);
      }
      if (b.slideAt !== at) continue;
      if (!pushBomb(room,b,b.dx,b.dy,at)) {
        b.slideAt = 0;
        if (!b.conveyed) startConveyor(room,b,at);
      }
    }
    const wave = room.bombs.filter(b => b.due <= at || burning(room,b.tile,at));
    if (wave.length) detonate(room,wave,at);
    for (const player of room.players) {
      if (!player.alive || player.forcedAt!==at) continue;
      player.forcedAt=0;
      if (!burning(room,key(player.x,player.y,room.size),at)) {
        movePlayer(room,player,[player.forcedX,player.forcedY],at,true);
      }
    }
    damage(room,at);
    changed=modeTick(room,at,(p,time)=>respawn(room,p,time),time=>startRound(room,time)) || changed;
    changed = true;
    if (decideWinner(room,at)) return true;
  }
  const length = room.recovering.length;
  room.recovering = room.recovering.filter(b => b.until > now);
  changed = changed || length !== room.recovering.length;
  for (const tile of Object.keys(room.flames)) {
    if (room.flames[tile] > now) continue;
    delete room.flames[tile];
    delete room.blastOwners?.[tile];
    delete room.centers[tile];
    changed = true;
  }
  for (const [tile,center] of Object.entries(room.centers)) {
    if (center.until > now) continue;
    delete room.centers[tile];
    changed = true;
  }
  changed=modeBefore(room,now) || changed;
  changed = damage(room,now) || changed;
  return decideWinner(room,now) || changed;
}

// Gameplay deadlines use the same timestamps as the authoritative engine.
export function nextSimulationDeadline(room, now) {
  if (room.phase !== "playing") return Infinity;
  let deadline = Math.min(room.endsAt,modeDeadline(room),closureDeadline(room));
  for (const bomb of room.bombs) deadline = Math.min(deadline, bomb.due, bomb.slideAt || Infinity, bomb.landsAt || Infinity);
  for (const player of room.players) {
    if (!player.alive) continue;
    if (player.forcedAt) deadline=Math.min(deadline,player.forcedAt);
    if (player.bot && !room.objective?.intermissionAt) deadline = Math.min(deadline, player.nextTurn);
    for (const expiry of [player.shieldUntil, player.invincibleUntil, player.passUntil, player.curseUntil, player.spawnUntil]) {
      if (expiry > now) deadline = Math.min(deadline, expiry);
    }
  }
  for (const expiry of Object.values(room.flames)) deadline = Math.min(deadline, expiry);
  for (const expiry of room.recovering) deadline = Math.min(deadline, expiry.until);
  return deadline;
}

export function publicState(room, token, now) {
  const {mode,settings,size,seed,sudden,phase,field,environment,bombs,flames,centers,boosts,revealed,winner,winnerSlot,startedAt,endsAt,finishedAt,closedLayer,host,roundNumber,scores,matchComplete,matchWinner} = room;
  return {mode,settings,size,seed,sudden,phase,field,environment,bombs,flames,centers,boosts,revealed,winner,winnerSlot,startedAt,endsAt,finishedAt,closedLayer,host,roundNumber,scores,matchComplete,matchWinner,roundReason:room.roundReason,matchReason:room.matchReason,seriesStatus:room.seriesStatus,seriesReason:room.seriesReason,resourceNotice:room.resourceNotice,resourceWarning:room.resourceWarning,hardExpiresAt:room.hardExpiresAt,objective:modePublic(room),now,pacing,arenaName:layouts[Math.max(0,room.arenaIndex ?? 0)].name,
    you:room.players.find(p => p.token === token)?.slot,
    players:room.players.map(({team,respawnAt,spawnUntil,id,slot,name,x,y,alive,range,capacity,speed,bot,facing,eliminatedAt,pickup,kick,throw:canThrow,remote,pierce,passUntil,curseUntil,shield,shieldUntil,invincibleUntil}) => ({team,respawnAt,spawnUntil,id,slot,name,x,y,alive,range,capacity,speed,bot,facing,eliminatedAt,pickup,kick,throw:canThrow,remote,pierce,passUntil,curseUntil,shield,shieldUntil,invincibleUntil}))};
}

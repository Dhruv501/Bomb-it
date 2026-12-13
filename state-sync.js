export const deltaCodec="delta1";
const maxOperations=384;
const maxDepth=8;
const publicKeys=new Set("mode settings size seed sudden phase field environment bombs flames centers boosts revealed winner winnerSlot startedAt endsAt finishedAt closedLayer host roundNumber scores matchComplete matchWinner roundReason matchReason seriesStatus seriesReason resourceNotice resourceWarning hardExpiresAt objective pacing arenaName players lobbyMvp visibility".split(" "));
const unsafe=new Set(["__proto__","prototype","constructor"]);
const object=value=>value!==null && typeof value==="object";
const record=value=>object(value) && !Array.isArray(value);
const integer=(value,min=0)=>Number.isSafeInteger(value) && value>=min;

export function stateIdentity(state){
  return [state.startedAt??0,state.roundNumber??0,state.seed??0,state.objective?.wave??0].join(":");
}

// Compare immutable JSON values. Collection size changes replace the collection,
// while equal-length collections can use indexed edits against the exact base.
export function stateChanges(before,after){
  const ops=[],path=[];
  function visit(a,b){
    if(a===b || ops.length>maxOperations)return;
    if(path.length<maxDepth && Array.isArray(a) && Array.isArray(b) && a.length===b.length){
      for(let i=0;i<b.length;i++){
        if(a[i]===b[i])continue;
        path.push(i);
        visit(a[i],b[i]);
        path.pop();
      }
    }else if(path.length<maxDepth && record(a) && record(b)){
      for(const key of Object.keys(a)){
        if(!Object.hasOwn(b,key))ops.push([[...path,key]]);
      }
      for(const key of Object.keys(b)){
        if(a[key]===b[key] && Object.hasOwn(a,key))continue;
        path.push(key);
        if(Object.hasOwn(a,key))visit(a[key],b[key]);
        else ops.push([path.slice(),b[key]]);
        path.pop();
      }
    }else ops.push([path.slice(),b]);
  }
  visit(before,after);
  return ops.length && ops.length<=maxOperations ? ops : null;
}

function applyChanges(base,ops){
  if(!Array.isArray(ops) || !ops.length || ops.length>maxOperations)throw Error("Invalid delta operations.");
  // Copy on write preserves atomicity and shares unchanged board/metadata.
  const copied=new WeakSet();
  const clone=node=>{
    const copy=Array.isArray(node)?node.slice():{...node};
    copied.add(copy);
    return copy;
  };
  const state=clone(base);
  for(const op of ops){
    const path=op?.[0];
    if(!Array.isArray(op) || (op.length!==1 && op.length!==2) ||
      !Array.isArray(path) || !path.length || path.length>maxDepth)throw Error("Invalid delta path.");
    let parent=state;
    for(let i=0;i<path.length;i++){
      const key=path[i];
      if(i===0 && !publicKeys.has(key))throw Error("Invalid public field.");
      if(Array.isArray(parent)?!integer(key) || key>=parent.length:
        typeof key!=="string" || unsafe.has(key))throw Error("Invalid delta key.");
      if(i===path.length-1){
        if(op.length===2)parent[key]=op[1];
        else if(Array.isArray(parent) || !Object.hasOwn(parent,key))throw Error("Invalid delta removal.");
        else delete parent[key];
      }else{
        if(!Object.hasOwn(parent,key) || !object(parent[key]))throw Error("Invalid delta parent.");
        if(!copied.has(parent[key]))parent[key]=clone(parent[key]);
        parent=parent[key];
      }
    }
  }
  return state;
}

function validState(state){
  if(!record(state) || !["lobby","playing","finished"].includes(state.phase) ||
    !integer(state.size,1) || state.size>31 ||
    !Array.isArray(state.field) || state.field.length!==state.size**2 || state.field.some(tile=>!integer(tile) || tile>3) ||
    !record(state.settings) || !record(state.pacing) || !record(state.flames) || !record(state.centers) ||
    !record(state.boosts) || !record(state.revealed) || Object.keys(state).some(key=>!publicKeys.has(key)) ||
    !Array.isArray(state.players) || state.players.length>4 ||
    !Array.isArray(state.bombs) || state.bombs.length>64)return false;
  const slots=new Set(),bombs=new Set();
  for(const p of state.players){
    if(!record(p) || !integer(p.slot) || p.slot>3 || slots.has(p.slot) ||
      !integer(p.x) || !integer(p.y) || p.x>=state.size || p.y>=state.size ||
      typeof p.alive!=="boolean" || typeof p.name!=="string" || Object.hasOwn(p,"token"))return false;
    slots.add(p.slot);
  }
  for(const b of state.bombs){
    if(!record(b) || !integer(b.id,1) || bombs.has(b.id) || !integer(b.tile) ||
      b.tile>=state.field.length || !Number.isFinite(b.due))return false;
    bombs.add(b.id);
  }
  return !Object.hasOwn(state,"hidden") && !Object.hasOwn(state,"sessions");
}

// A thrown error leaves the caller's acknowledged baseline intact.
export function reconstruct(frame,room,codec,current){
  if(frame.v!==1 || !integer(frame.revision,1) || !Number.isFinite(frame.now))throw Error("Invalid state revision.");
  if(current && frame.revision<=current.revision)return null;
  if(codec && (frame.room!==room || typeof frame.match!=="string"))throw Error("State identity mismatch.");
  let state;
  if(frame.type==="snapshot")state=frame.state;
  else if(frame.type==="delta" && codec===deltaCodec && current &&
    frame.base===current.revision && frame.match===current.match){
    state=applyChanges(current.state,frame.ops);
  }else throw Error("State baseline unavailable.");
  if(!validState(state) || (codec && stateIdentity(state)!==frame.match))throw Error("Invalid authoritative state.");
  const cues=frame.cues??[];
  if(!Array.isArray(cues) || cues.length>128 || cues.some(c=>
    !Array.isArray(c) || !["blast","pickup","elimination"].includes(c[0]) ||
    !Number.isFinite(c[1]) || !integer(c[2]) || c[2]>=(c[0]==="blast"?state.field.length:4)))throw Error("Invalid state cues.");
  return {revision:frame.revision,match:frame.match,state,cues};
}

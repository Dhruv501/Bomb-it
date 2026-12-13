import {deltaCodec} from "./state-sync.js";
import {ruleIds} from "./modes.js";
export const VERSION = 1;
export const codePattern = /^[A-F0-9]{7}$/;
export const sessionPattern = /^[a-f0-9-]{36}$/;
export const commands = new Set(["configure","start","reopen","up","down","left","right","bomb","throw","remote","leave","ready","lobby"]);
export const motion = new Set(["up","down","left","right"]);

export function settings(input) {
  const result = {};
  for (const [key, values] of Object.entries({
    gameMode:ruleIds, friendlyFire:[true,false], waves:[3,5,7], intermission:[3,5,8], coinDrop:[0,.25,.5], flagReturn:[10,15,25],
    arenaSize:["auto","normal","large"], difficulty:["easy","medium","hard"],
    humanSlots:[2,3,4], botCount:[0,1,2], victory:[1,2,3,5], duration:[60,120,180,300],
    arena:[-1,0,1,2], dropRate:[0,.15,.25,.4], advanced:[true,false], environment:[true,false],
    repeatArena:[true,false], sudden:[true,false]
  })) {
    if (input[key] === undefined) continue;
    if (!values.includes(input[key])) throw new Error("Invalid lobby settings.");
    result[key] = input[key];
  }
  if(input.teams!==undefined){
    if(typeof input.teams!=="string" || !/^[01-]{4}$/.test(input.teams))throw new Error("Invalid team slots.");
    result.teams=input.teams;
  }
  return result;
}

export function decode(raw) {
  if (typeof raw !== "string" || raw.length > 1024 || new TextEncoder().encode(raw).length > 1024) {
    throw new Error("Message exceeds the 1 KiB text limit.");
  }
  const message = JSON.parse(raw);
  if (message?.v !== VERSION) throw new Error("Unsupported protocol version.");
  if (message.type === "hello") {
    if (!["create","join","resume","quick"].includes(message.action) ||
        message.name !== undefined && (typeof message.name !== "string" || message.name.length > 18) ||
        message.sudden !== undefined && typeof message.sudden !== "boolean" ||
        message.action === "resume" && (typeof message.token !== "string" || !sessionPattern.test(message.token))) {
      throw new Error("Invalid session initialization.");
    }
    if(message.visibility!==undefined && !["public","private"].includes(message.visibility) ||
       message.lobbyMvp!==undefined && typeof message.lobbyMvp!=="boolean")throw new Error("Invalid lobby visibility.");
    if(message.stateCodec!==undefined && message.stateCodec!==deltaCodec)throw new Error("Unsupported state codec.");
    return {...settings(message), type:message.type, action:message.action, name:message.name,stateCodec:message.stateCodec,
      sudden:message.sudden, token:message.token, visibility:message.visibility,lobbyMvp:message.lobbyMvp};
  }
  if (message.type === "command") {
    if (!commands.has(message.action) || !Number.isSafeInteger(message.id) || message.id < 1) {
      throw new Error("Invalid command.");
    }
    return {...(message.action === "configure" ? settings(message) : {}),
      type:message.type, action:message.action, id:message.id};
  }
  if (message.type === "seen" && Number.isSafeInteger(message.revision) && message.revision > 0) {
    return {type:message.type, revision:message.revision};
  }
  if(message.type==="sync"){
    if(message.failed!==undefined && (!Number.isSafeInteger(message.failed) || message.failed<1))
      throw new Error("Invalid recovery revision.");
    return {type:"sync",failed:message.failed};
  }
  if(message.type==="ping")return {type:"ping"};
  throw new Error("Unknown message type.");
}

import {DurableObject} from "cloudflare:workers";
import {ResourceLedger} from "./resource-ledger.js";
import {limits,vector} from "./resource-budget.js";
import {ruleIds} from "./modes.js";
import {codePattern,VERSION} from "./protocol.js";
export {MultiplayerRoom} from "./multiplayer-room.js";

export function limit(value, fallback, min, max) {
  return Math.max(min, Math.min(max, Number.isInteger(Number(value)) && value !== "" ? Number(value) : fallback));
}
// Best-effort per-isolate upgrade protection. Room leases enforce the shared limits.
const upgrades = new Map();
let directoryCache;
function allowUpgrade(address, now, maximum=40) {
  if (upgrades.size >= 1024) {
    for (const [client, window] of upgrades) if (now-window.start >= 10000) upgrades.delete(client);
    if (upgrades.size >= 1024 && !upgrades.has(address)) return false;
  }
  const old = upgrades.get(address);
  const window = old && now-old.start < 10000 ? old : {start:now,count:0};
  upgrades.set(address,window);
  return ++window.count <= maximum;
}

function error(message, status) {
  return new Response(message, {status, headers:{"cache-control":"no-store"}});
}
function unavailable(message,status) {
  // Native browser WebSockets cannot read an HTTP upgrade rejection body.
  const [client,server]=Object.values(new WebSocketPair());
  server.accept();
  server.send(JSON.stringify({v:VERSION,type:"error",status,error:message}));
  server.close(4004,message);
  return new Response(null,{status:101,webSocket:client});
}

export class RoomAdmission extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ledger=new ResourceLedger(ctx.storage,limits(env));
    this.sql.exec("CREATE TABLE IF NOT EXISTS leases (code TEXT PRIMARY KEY, client TEXT, created INTEGER, expires INTEGER, released INTEGER DEFAULT 0)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS lease_age ON leases(created)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS directory (code TEXT PRIMARY KEY, revision INTEGER, data TEXT)");
    this.sql.exec("DELETE FROM directory WHERE code NOT IN (SELECT code FROM leases WHERE released=0 AND expires>?)",Date.now());
    if(!this.sql.exec("PRAGMA table_info(leases)").toArray().some(column=>column.name==="pending_until"))
      this.sql.exec("ALTER TABLE leases ADD COLUMN pending_until INTEGER NOT NULL DEFAULT 0");
  }

  advertise(code,revision,data) {
    this.sql.exec(`INSERT INTO directory SELECT code,?,? FROM leases WHERE code=? AND released=0 AND expires>?
      ON CONFLICT(code) DO UPDATE SET revision=excluded.revision,data=excluded.data
      WHERE excluded.revision>directory.revision`,revision,JSON.stringify(data),code,Date.now());
  }

  directory(mode) {
    const rows=this.sql.exec(`SELECT directory.code,directory.data FROM directory JOIN leases USING(code)
      WHERE leases.released=0 AND leases.pending_until=0 AND leases.expires>?
      ORDER BY leases.created,directory.code LIMIT 64`,Date.now()).toArray();
    const rooms=rows.map(({code,data})=>({code,...JSON.parse(data)}));
    return mode ? rooms.filter(room=>room.gameMode===mode && room.status==="lobby" && room.slots>0).slice(0,4) : rooms.slice(0,16);
  }

  reserve(client) {
    const now = Date.now();
    const day = now - now % 86400000;
    this.prunePending(now);
    this.sql.exec("DELETE FROM leases WHERE created < ? AND expires <= ?", day, now);
    const usage = this.sql.exec(`SELECT
      COUNT(CASE WHEN created >= ? THEN 1 END) AS daily,
      COUNT(CASE WHEN expires > ? AND released = 0 THEN 1 END) AS active,
      COUNT(CASE WHEN client = ? AND created > ? THEN 1 END) AS recent FROM leases`,
      day, now, client, now - 60000).one();
    const cap = limit(this.env.MAX_ACTIVE_ROOMS,16,1,64);
    if (usage.active >= cap || usage.daily >= limit(this.env.MAX_DAILY_ROOMS,20,1,1000)) return {status:503};
    if (usage.recent >= limit(this.env.ROOMS_PER_IP_PER_MINUTE,4,1,30)) return {status:429};
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = crypto.randomUUID().slice(0,7).toUpperCase();
      const expires = now + limit(this.env.ROOM_LIFETIME_SECONDS,7200,60,7200)*1000;
      const lease = this.sql.exec("INSERT OR IGNORE INTO leases(code,client,created,expires,pending_until) VALUES(?,?,?,?,?) RETURNING code",
        code, client, now, expires, now+10000).toArray();
      if (lease.length) {
        let grant;
        try { grant=this.ledger.create(code,expires); }
        catch(error){ this.release(code); throw error; }
        if(!grant.ok){
          this.release(code);
          return {status:503,message:"Daily estimated multiplayer capacity reached. Solo is available."};
        }
        console.log(JSON.stringify({event:"room_admitted", daily:usage.daily+1, active:usage.active+1}));
        return {code, expires, grant};
      }
    }
    return {status:503};
  }

  prunePending(now) {
    const stalled=this.sql.exec("SELECT code FROM leases WHERE released=0 AND pending_until>0 AND pending_until<=?",now).toArray();
    for(const row of stalled)this.release(row.code,0,vector(1,4,1000,12,12));
  }

  activate(code) {
    if(!codePattern.test(code))return false;
    return this.sql.exec("UPDATE leases SET pending_until=0 WHERE code=? AND released=0 AND pending_until>? RETURNING code",
      code,Date.now()).toArray().length===1;
  }

  active(code) {
    return this.sql.exec("SELECT 1 FROM leases WHERE code=? AND expires>? AND released=0 AND pending_until=0",code,Date.now()).toArray().length>0;
  }

  reserveRound(code,epoch,until,cap,used) {
    if(!codePattern.test(code))return {ok:false};
    const now=Date.now();
    this.prunePending(now);
    const [row]=this.sql.exec("SELECT expires FROM leases WHERE code=? AND expires>? AND released=0 AND pending_until=0",
      code,now).toArray();
    if(!row)return {ok:false};
    return this.ledger.advance(code,epoch,Math.min(until,row.expires),cap,used);
  }

  release(code,epoch=0,used=vector()) {
    if(!codePattern.test(code))return;
    this.ledger.release(code,epoch,used);
    this.sql.exec("UPDATE leases SET released=1 WHERE code=? AND released=0",code);
    this.sql.exec("DELETE FROM directory WHERE code=?",code);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let create = url.pathname === "/v1/create";
    const quick = url.pathname === "/v1/quick";
    const listing = url.pathname === "/v1/directory";
    const match = /^\/v1\/rooms\/([^/]+)$/.exec(url.pathname);
    if (!create && !quick && !listing && (!match || !codePattern.test(match[1]))) return error("Room route not found.",404);
    if (request.method !== "GET" || (!listing && request.headers.get("Upgrade")?.toLowerCase() !== "websocket")) {
      return error("WebSocket upgrade required.",426);
    }
    const origin = request.headers.get("Origin");
    if (!origin || !env.APPROVED_ORIGINS?.split(",").some(value => value.trim() === origin)) {
      return error("Connection origin is not approved.",403);
    }
    if (url.protocol !== "https:" && !["localhost","127.0.0.1","[::1]"].includes(url.hostname)) {
      return error("Secure WebSocket required.",403);
    }
    const address = request.headers.get("CF-Connecting-IP") || "local";
    const now=Date.now();
    if (!allowUpgrade(address,now) || ((listing || quick) && !allowUpgrade((listing?"directory:":"quick:")+address,now,12)))
      return error("Too many connection attempts.",429);
    try {
      const admission=env.ADMISSION.getByName("global");
      if(listing){
        if(!directoryCache || directoryCache.until<=Date.now()){
          const pending={until:Date.now()+3000,rooms:admission.directory()};
          directoryCache=pending;
          pending.rooms.catch(()=>{if(directoryCache===pending)directoryCache=undefined;});
        }
        return Response.json(await directoryCache.rooms,{headers:{"access-control-allow-origin":origin,"vary":"Origin","cache-control":"no-store"}});
      }
      const roomRequest=(code,expires,grant,mode)=>{
        const headers=new Headers(request.headers);
        headers.set("X-Fuse-Room",code);
        for(const key of ["X-Fuse-Expiry","X-Fuse-Grant","X-Fuse-Quick","X-Fuse-Quick-Mode"])headers.delete(key);
        if(quick)headers.set("X-Fuse-Quick","1");
        if(mode)headers.set("X-Fuse-Quick-Mode",mode);
        if(expires){
          headers.set("X-Fuse-Expiry",String(expires));
          headers.set("X-Fuse-Grant",JSON.stringify(grant));
        }
        return env.ROOMS.getByName(code).fetch(new Request(request,{headers}));
      };
      const mode=quick?url.searchParams.get("mode"):null;
      if(quick){
        if(!ruleIds.includes(mode))return error("Invalid matchmaking mode.",400);
        for(const candidate of await admission.directory(mode)){
          const response=await roomRequest(candidate.code,undefined,undefined,mode);
          if(response.status===101)return response;
        }
        create=true;
      }
      let code = match?.[1], expires, grant;
      if (create) {
        const hash = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(address));
        const lease = await admission.reserve(Array.from(new Uint8Array(hash)).join("."));
        if (!lease.code) return unavailable(lease.message ?? (lease.status === 429 ? "Too many room creation attempts." : "Room creation limit reached. Solo is available."),lease.status);
        ({code, expires, grant} = lease);
      }
      if (!create && !await env.ADMISSION.getByName("global").active(code)) return error("Room not found or expired.",404);
      let upgraded=false;
      try{
        const response=await roomRequest(code,expires,grant,mode);
        if(create && response.status===101 && !await env.ADMISSION.getByName("global").activate(code))
          return unavailable("Room creation expired. Try again or play Solo.",503);
        upgraded=response.status===101;
        return response;
      }finally{
        if(create && !upgraded)await env.ADMISSION.getByName("global").release(code,0,vector(0,3,1000,10,10));
      }
    } catch {
      console.warn(JSON.stringify({event:"gateway_unavailable"}));
      return listing ? error("Room directory unavailable.",503) : unavailable("Multiplayer is unavailable. Solo is available.",503);
    }
  }
};

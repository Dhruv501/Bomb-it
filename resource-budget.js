export const dimensions=["worker","requests","compute","reads","writes"];
export const vector=(worker=0,requests=0,compute=0,reads=0,writes=0)=>[worker,requests,compute,reads,writes];
export const add=(a,b)=>a.map((n,i)=>n+b[i]);
export const utcDay=now=>Math.floor(now/86400000);
export const validVector=value=>Array.isArray(value) && value.length===5 &&
  value.every(n=>Number.isSafeInteger(n) && n>=0 && n<=1e9);
const integer=(env,key,fallback)=> {
  const n=Number(env[key]);
  return Number.isSafeInteger(n) && n>0 && n<=1e9?n:fallback;
};
export function limits(env){
  const stop=Math.min(90,Math.max(2,integer(env,"BUDGET_STOP_PERCENT",80)));
  return {
    daily:dimensions.map((key,i)=>integer(env,"BUDGET_"+key.toUpperCase(),[100000,100000,13000000,5000000,100000][i])),
    warning:Math.min(stop-1,integer(env,"BUDGET_WARNING_PERCENT",70)),
    stop,
    roomSeconds:integer(env,"ROOM_ACTIVE_SECONDS",1800),
    roomWrites:integer(env,"ROOM_ESTIMATED_WRITES",30000),
    roomRequests:integer(env,"ROOM_ESTIMATED_REQUESTS",12000),
    grantSeconds:Math.min(7200,integer(env,"ROOM_GRANT_SECONDS",1800))
  };
}
export const lobbyHold=vector(32,180,12000,700,525);
export const coordinatorCost=vector(0,1,128,6,2);
export function admits(limit,used,hold){
  const restricted=used.some((n,i)=>n*100>=limit.daily[i]*limit.warning);
  return used.every((n,i)=>n*100<limit.daily[i]*limit.stop &&
    (n+hold[i])*100<=limit.daily[i]*limit.stop &&
    (!restricted || hold[i]*100<=5*limit.daily[i]));
}
export function roundHold(settings,humans,bots,coop,policy){
  const seconds=(settings.duration)*(coop?settings.waves:1)+
    (coop?(settings.waves-1)*settings.intermission:0)+5;
  if(seconds>policy.grantSeconds)return null;
  const writeRate=9+4*humans+bots;
  return {seconds,hold:vector(40,100+seconds*(2+humans),15000+seconds*128,
    300+seconds*(writeRate+2),160+seconds*writeRate)};
}
export function newMeter(now){
  return {since:now,active:0,pinned:0,messages:0,upgrades:0,alarms:0,alarmWrites:0,saves:0,recoveries:0,accepted:0,rejected:0,steps:0};
}
export function measuredCost(m){
  return vector(m.upgrades,2*m.upgrades+m.alarms+Math.ceil(m.messages/20)+m.recoveries,
    Math.ceil(.128*(m.active+(m.pinned??0)+50*(m.alarms+m.recoveries+m.upgrades)+m.messages)),
    2*m.saves+4*m.recoveries, m.saves+m.alarmWrites+4*m.recoveries);
}

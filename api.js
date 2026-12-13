import {newRoom,update,publicState} from "./game.js";
const lifetime = 3600000;
const actions = new Set(["create","solo","join","leave","state","start","reopen","configure","up","down","left","right","bomb","throw","remote"]);
const headers = {"cache-control":"no-store"};

export function application(store, page, id, now = Date.now, assets = {}) {
  const json = (data,status=200) => ({body:JSON.stringify(data),status,headers:{...headers,"content-type":"application/json"}});
  return async request => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && Object.hasOwn(assets,path)) {
      return {body:assets[path],status:200,headers:{"content-type":path.endsWith(".js") ? "text/javascript; charset=utf-8" : "image/jpeg","cache-control":path.endsWith(".js") ? "no-store" : "public, max-age=3600"}};
    }
    if (path === "/" && request.method === "GET") return {body:page,status:200,headers:{...headers,"content-type":"text/html; charset=utf-8"}};
    if (path !== "/room" || request.method !== "POST") return json({error:"Not found."},404);
    const origin = request.headers.get("origin");
    if (origin) {
      try {
        if (new URL(origin).host !== new URL(request.url).host) return json({error:"Origin not allowed."},403);
      } catch { return json({error:"Origin not allowed."},403); }
    }
    let input;
    try {
      const body = await request.text();
      if (body.length > 1024) return json({error:"Request too large."},413);
      input = JSON.parse(body);
    } catch { return json({error:"Invalid request."},400); }
    if (!actions.has(input?.action)) return json({error:"Unknown action."},400);
    if (input.action === "create" || input.action === "solo") {
      await store.cleanup(now());
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = id().replaceAll("-","").slice(0,7).toUpperCase();
        const room = newRoom(input.action === "solo" ? "solo" : "online", input.sudden === true,input);
        const time = now();
        const result = update(room,{...input,action:"join"},time,id);
        if (result.error) return json({error:result.error},result.status);
        const {token} = result;
        if (await store.insert(code, room, time+lifetime)) return json({code,token,state:publicState(room,token,time)});
      }
    } else {
      const code = input.code;
      if (typeof code !== "string" || !/^[A-F0-9]{7}$/.test(code)) return json({error:"Enter a valid room code."},400);
      for (let attempt = 0; attempt < 6; attempt++) {
        const time = now();
        const entry = await store.read(code);
        if (!entry || entry.expires <= time) return json({error:"Room not found or expired."},404);
        const {state,revision} = entry;
        const room = JSON.parse(state);
        const result = update(room,input,time,id);
        if (result.changed && !await store.write(code, revision, room, time+lifetime)) continue;
        if (result.error) return json({error:result.error},result.status);
        const token = result.token ?? input.token;
        return json({code, ...(result.token ? {token} : {}), state:publicState(room,token,time)});
      }
    }
    return json({error:"The room is busy. Try again."},503);
  };
}

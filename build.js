import {mkdirSync,readFileSync,writeFileSync,copyFileSync} from "node:fs";
const read = name => readFileSync(new URL(name,import.meta.url),"utf8").replace(/^\uFEFF/,"");
const source = ["modes.js","game.js","api.js","database.js"].map(read).join("\n").replace(/^import .*;\r?\n/gm,"");
mkdirSync("dist/server",{recursive:true});
const assets = Object.fromEntries(["powers","obstacles","pilots"].map(name =>
  ["/assets/"+name+".jpg",readFileSync(new URL("./assets/"+name+".jpg",import.meta.url)).toString("base64")]));
for (const name of ["modes.js","game.js","transport.js","state-sync.js","invite.js"]) {
  assets["/"+name]=readFileSync(new URL(name,import.meta.url)).toString("base64");
}
const files=["modes.js","game.js","transport.js","state-sync.js","invite.js","assets/powers.jpg","assets/obstacles.jpg","assets/pilots.jpg"];
const backend=process.env.FUSE_MULTIPLAYER_URL;
const hostedStandalone=process.env.FUSE_HOSTED==="1";
if(hostedStandalone && !backend)throw new Error("FUSE_HOSTED requires a verified production endpoint.");
let endpoint;
if(backend){
  const url=new URL(backend);
  const secure=["https:","wss:"].includes(url.protocol);
  const loopback=["localhost","127.0.0.1","[::1]"].includes(url.hostname);
  const safe=secure || loopback && ["http:","ws:"].includes(url.protocol);
  const pilotEndpoint=secure && /^fuse-circuit(?:-multiplayer)?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.workers\.dev$/.test(url.hostname) &&
    !url.port && url.pathname==="/";
  if(!safe || url.username || url.password || url.search || url.hash || /["<>&]/.test(url.href) ||
    hostedStandalone && !pilotEndpoint)throw new Error("Invalid FUSE_MULTIPLAYER_URL.");
  endpoint=url.href;
}
function staticBuild(target){
  mkdirSync(target+"/assets",{recursive:true});
  for(const name of files)copyFileSync(name,target+"/"+name);
  const tags=[];
  if(endpoint)tags.push('<meta name="fuse-multiplayer" content="'+endpoint+'">');
  if(hostedStandalone)tags.push('<meta name="fuse-hosted" content="1">');
  writeFileSync(target+"/index.html",read("index.html").replace("<title>",()=>[...tags,"<title>"].join("\n")));
}
staticBuild("dist/static");
const assetSource = "const assets = Object.fromEntries(Object.entries("+JSON.stringify(assets)+").map(([path,data])=>[path,Uint8Array.from(atob(data),c=>c.charCodeAt(0))]));\n";
writeFileSync("dist/server/index.js",assetSource+source + "\nconst page = " + JSON.stringify(read("index.html")) + ";\n" +
  "export default {async fetch(request,env) { const {body,...options}=await application(database(env.DB),page,()=>crypto.randomUUID(),Date.now,assets)(request); return new Response(body,options); }};\n");

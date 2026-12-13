import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import http from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";

const firefox=process.env.FIREFOX_BIN??"C:/Program Files/Mozilla Firefox/firefox.exe";
const fixture=await mkdtemp(join(tmpdir(),"fuse-firefox-"));
const assets={"":"index.html","game.js":"game.js","modes.js":"modes.js","transport.js":"transport.js",
  "state-sync.js":"state-sync.js","assets/powers.jpg":"assets/powers.jpg","assets/obstacles.jpg":"assets/obstacles.jpg","assets/pilots.jpg":"assets/pilots.jpg"};
const result=Promise.withResolvers();
const traffic={room:0,websockets:0};
const page=`<!doctype html><iframe style="border:0" allow="fullscreen"></iframe><script>
const frame=document.querySelector("iframe");
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const report=data=>fetch("/result",{method:"POST",body:JSON.stringify(data)});
frame.onload=async()=>{
  try{
    const win=frame.contentWindow,doc=frame.contentDocument;
    doc.querySelector("#showSolo").click();
    doc.querySelector("#soloPlayers").value="2";
    const mode=doc.querySelector("#entryMode");
    mode.value="tiles";
    mode.dispatchEvent(new Event("change"));
    doc.querySelector("#solo").click();
    const layouts=[];
    for(const [width,height] of [[360,740],[390,844],[412,915],[768,1024],[1024,768],[1280,720],[1920,1080]]){
      Object.assign(frame.style,{width:width+"px",height:height+"px"});
      await wait(110);
      const board=doc.querySelector(".board").getBoundingClientRect();
      layouts.push({width,height,board:board.bottom,canvas:Boolean(doc.querySelector("canvas").getContext("2d"))});
    }
    for(const key of ["ArrowRight","ArrowDown"]){
      win.dispatchEvent(new win.KeyboardEvent("keydown",{key}));
      await wait(180);
      win.dispatchEvent(new win.KeyboardEvent("keyup",{key}));
    }
    await report({agent:navigator.userAgent,layouts,clock:doc.querySelector("#clock").textContent,
      objective:doc.querySelector("#mobileHud").textContent});
  }catch(error){await report({error:error.message});}
};
frame.src="/arcade/";
</script>`;
const server=http.createServer(async(req,res)=>{
  if(req.url==="/"){res.setHeader("Content-Type","text/html");return res.end(page);}
  if(req.url==="/result" && req.method==="POST"){
    let data="";
    for await(const chunk of req)data+=chunk;
    result.resolve(JSON.parse(data));
    return res.end();
  }
  if(req.url.includes("/room"))traffic.room++;
  const path=req.url.startsWith("/arcade/")?assets[req.url.slice(8)]:null;
  if(!path)return res.writeHead(404).end();
  res.setHeader("Content-Type",path.endsWith(".js")?"text/javascript":path.endsWith(".jpg")?"image/jpeg":"text/html");
  res.end(await readFile(join("dist","static",path)));
});
server.on("upgrade",(_,socket)=>{traffic.websockets++;socket.destroy();});
server.listen(0,"127.0.0.1");
await once(server,"listening");
const browser=spawn(firefox,["--headless","--no-remote","--new-instance","--profile",fixture,
  "http://127.0.0.1:"+server.address().port],{windowsHide:true,stdio:"ignore"});
browser.once("error",result.reject);
const timeout=setTimeout(()=>result.reject(Error("Firefox did not report static results")),30000);
try{
  const report=await result.promise;
  assert.equal(report.error,undefined);
  assert.match(report.clock,/alive/);
  assert.ok(report.layouts.every(row=>row.canvas && row.board<=row.height));
  assert.match(report.objective,/Pilot [1-9]/);
  assert.deepEqual(traffic,{room:0,websockets:0});
  console.log(JSON.stringify({event:"firefox_static",...report,traffic}));
}finally{
  clearTimeout(timeout);
  if(browser.exitCode===null && browser.pid){
    const exit=once(browser,"exit");
    browser.kill();
    await exit;
  }
  await new Promise(resolve=>server.close(resolve));
  await rm(fixture,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}

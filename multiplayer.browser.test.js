import assert from "node:assert/strict";
import http from "node:http";
import {once} from "node:events";
import {execFile,spawn} from "node:child_process";
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename,dirname,join,resolve} from "node:path";
import {promisify} from "node:util";
import {setTimeout as sleep} from "node:timers/promises";
import {unstable_dev} from "wrangler";
import WebSocket from "ws";

const assetTypes = {"/":"text/html","/transport.js":"text/javascript","/state-sync.js":"text/javascript","/game.js":"text/javascript","/modes.js":"text/javascript","/invite.js":"text/javascript",
  "/assets/powers.jpg":"image/jpeg","/assets/obstacles.jpg":"image/jpeg","/assets/pilots.jpg":"image/jpeg"};
const requests=[];
const staticDirectory=process.env.FUSE_STATIC_DIR??"dist/static";
const server=http.createServer(async (req,res)=>{
  const pathname=new URL(req.url,"http://localhost").pathname;
  if(pathname==="/embed")return res.writeHead(200,{"Content-Type":"text/html"}).end(
    '<iframe src="/arcade/?metrics=1&amp;transport=ws" style="position:fixed;inset:0;width:100%;height:100%;border:0" allow="fullscreen"></iframe>');
  const path=pathname.startsWith("/arcade/")?pathname.slice("/arcade".length):pathname;
  requests.push({method:req.method,path});
  if (req.method!=="GET" || !Object.hasOwn(assetTypes,path)) return res.writeHead(404).end();
  let body=await readFile(staticDirectory+(path==="/"?"/index.html":path));
  if(path==="/" && process.env.FUSE_RENDER_SAMPLES==="1"){
    const source=body.toString("utf8"),drawCall="    pilot(p,dt,now,snap,time);";
    assert.ok(source.includes(drawCall),"Canvas test marker anchor");
    body=source.replace(drawCall,drawCall+"\n    window.fusePaintedPilot?.(p,tracks.get(p.slot),state.phase);");
  }
  res.writeHead(200,{"Content-Type":assetTypes[path]}).end(body);
});
const chrome = process.env.CHROME_BIN ?? (process.platform==="win32"
  ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/google-chrome");
await access(chrome);
process.env.WRANGLER_SEND_METRICS="false";
const profile=await mkdtemp(join(tmpdir(),"fuse-browser-"));
let worker, browser, debugPort;
const tabs=[];
async function wait(check, label, timeout=10000) {
  const end=Date.now()+timeout;
  while(Date.now()<end) {
    const result=await check();
    if(result)return result;
    await sleep(40);
  }
  throw new Error("Timed out waiting for "+label);
}
// A Windows browser launcher may exit after handing off to another process.
async function stopOwnedWindowsProfile() {
  if(process.platform!=="win32")return 0;
  assert.equal(dirname(resolve(profile)),resolve(tmpdir()));
  assert.match(basename(profile),/^fuse-browser-[a-zA-Z0-9]+$/);
  const script=String.raw`
    $pattern = '(?i)--user-data-dir="?'+[regex]::Escape($env:FUSE_TEST_OWNED_PROFILE)+'(?:"|\s|$)'
    $owned = @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe' OR Name = 'chromium.exe'" |
      Where-Object { $_.CommandLine -match $pattern })
    $stopped = 0
    foreach($entry in $owned){
      $current = Get-CimInstance Win32_Process -Filter ("ProcessId = "+$entry.ProcessId)
      if($current -and $current.CreationDate -eq $entry.CreationDate -and $current.CommandLine -match $pattern){
        Stop-Process -Id $entry.ProcessId -ErrorAction Stop
        $stopped++
      }
    }
    $stopped
  `;
  const {stdout}=await promisify(execFile)("powershell.exe",["-NoProfile","-NonInteractive","-Command",script],{
    windowsHide:true,timeout:15000,env:{...process.env,FUSE_TEST_OWNED_PROFILE:resolve(profile)}
  });
  return Number(stdout.trim())||0;
}

async function closeBrowser(){
  if(!browser)return;
  const running=browser.exitCode===null && browser.signalCode===null;
  const exited=running?once(browser,"exit"):Promise.resolve();
  if(debugPort)try{
    const response=await fetch("http://127.0.0.1:"+debugPort+"/json/version",{signal:AbortSignal.timeout(2000)});
    const {webSocketDebuggerUrl}=await response.json();
    const control=new WebSocket(webSocketDebuggerUrl);
    control.on("error",()=>{});
    await once(control,"open",{signal:AbortSignal.timeout(2000)});
    control.send(JSON.stringify({id:1,method:"Browser.close"}));
    await Promise.race([once(control,"close"),sleep(3500)]);
    control.close();
  }catch{}
  if(browser.exitCode===null && browser.signalCode===null)browser.kill();
  await exited;
  const killed=await stopOwnedWindowsProfile();
  console.log(JSON.stringify({event:"browser_cleanup",launcherWasRunning:running,profileProcessesStopped:killed}));
}

async function attach(debuggerPort, url, ready="Boolean(window.fuseMultiplayerMetrics)") {
  const target=await fetch("http://127.0.0.1:"+debuggerPort+"/json/new?about:blank",{method:"PUT"}).then(r=>r.json());
  const socket=new WebSocket(target.webSocketDebuggerUrl);
  tabs.push(socket);
  await once(socket,"open");
  const pending=new Map();
  const network=[];
  let number=0;
  socket.on("message",raw=>{
    const data=JSON.parse(raw);
    if(data.id) {
      const callback=pending.get(data.id);
      pending.delete(data.id);
      if(data.error)callback?.reject(new Error(data.error.message));
      else callback?.resolve(data.result);
    } else if(data.method?.startsWith("Network."))network.push(data);
  });
  function send(method,params={}) {
    return new Promise((resolve,reject)=>{
      const id=++number;
      pending.set(id,{resolve,reject});
      socket.send(JSON.stringify({id,method,params}));
    });
  }
  async function evaluate(expression) {
    const response=await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    if(response.exceptionDetails)throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  }
  await send("Page.enable");
  await send("Network.enable");
  await send("Page.addScriptToEvaluateOnNewDocument",{source:`
    window.testSockets=[];
    window.WebSocket=class extends WebSocket {
      constructor(...args){super(...args);window.testSockets.push(this);}
    };
  `});
  await send("Page.navigate",{url});
  await wait(()=>evaluate(ready),"loaded frontend");
  return {send,evaluate,network,foreground:()=>send("Page.bringToFront"),
    phone:(width=390,height=844)=>send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:true}),wait:(expression,label)=>wait(()=>evaluate(expression),label)};
}

const productionPages=process.env.FUSE_PRODUCTION_PAGES;
if(productionPages && productionPages!=="https://fuse-circuit-bpx.pages.dev"){
  throw new Error("Use the approved Fuse Circuit Pages origin for production verification.");
}
const productionBackend="fuse-circuit.kritecon283.workers.dev";
const sharedWorkerPort=Number(process.env.FUSE_TEST_SHARED_WORKER_PORT??0);
try {
  server.listen(sharedWorkerPort?8188:0,"127.0.0.1");
  await once(server,"listening");
  const frontend="http://127.0.0.1:"+server.address().port;
  if(!sharedWorkerPort && !productionPages)worker=await unstable_dev("multiplayer-worker.js",{
    config:"wrangler.toml",ip:"127.0.0.1",port:0,inspect:false,local:true,
    persistTo:join(profile,"worker-storage"),vars:{APPROVED_ORIGINS:frontend},experimental:{disableExperimentalWarning:true,disableDevRegistry:true,watch:false}
  });
  browser=spawn(chrome,["--headless","--disable-gpu","--no-first-run","--disable-background-networking",
    "--remote-debugging-port=0","--user-data-dir="+profile],{stdio:"ignore",windowsHide:true});
  const port=debugPort=await wait(async()=>{try{return (await readFile(join(profile,"DevToolsActivePort"),"utf8")).split(/\r?\n/)[0];}catch{}},
    "Chrome debug port");
  const url=productionPages ? productionPages+"/?metrics=1" : frontend+"/?transport=ws&metrics=1&ws="+encodeURIComponent("ws://127.0.0.1:"+(sharedWorkerPort || worker.port));
  const [host,guest]=await Promise.all([attach(port,url),attach(port,url)]);
  const presentation=process.env.FUSE_PRESENTATION;
  const capture=async name=>{
    if(!presentation)return;
    const image=await host.send("Page.captureScreenshot",{format:"png",captureBeyondViewport:false});
    await mkdir(presentation,{recursive:true});
    await writeFile(join(presentation,name+".png"),Buffer.from(image.data,"base64"));
  };
  const frontendProbe=async name=>{
    if(!presentation)return;
    const data=await host.evaluate(`(async()=>{
      const entries=performance.getEntriesByType("resource");
      const frames=[];
      let prior=await new Promise(requestAnimationFrame);
      for(let i=0;i<90;i++){
        const at=await new Promise(requestAnimationFrame);
        frames.push(at-prior);prior=at;
      }
      frames.sort((a,b)=>a-b);
      const nav=performance.getEntriesByType("navigation")[0];
      return {frames:frames.length,frameP50:frames[45],frameP95:frames[85],loadMs:nav.loadEventEnd,
        assetsMs:Math.max(0,...entries.map(e=>e.responseEnd)),transferBytes:entries.reduce((n,e)=>n+e.transferSize,nav.transferSize),
        heapBytes:performance.memory?.usedJSHeapSize};
    })()`);
    console.log(JSON.stringify({event:"presentation_probe",name,...data}));
    await capture(name);
  };
  await host.foreground();
  if(presentation)await host.send("Emulation.setDeviceMetricsOverride",{width:1280,height:800,deviceScaleFactor:1,mobile:false});
  await frontendProbe("menu");
  if(process.env.FUSE_PRESENTATION_CHECKS==="1"){
    await host.evaluate('document.querySelector("#help").click()');
    assert.equal(await host.evaluate('document.querySelector("#helpPanel").open && document.querySelectorAll("#helpPanel dt").length'),8);
    await capture("how-to-play");
    await host.evaluate('document.querySelector("#helpPanel").close();document.querySelector("#settings").click()');
    await host.evaluate(`(()=>{const slider=document.querySelector("#effectsVolume");
      slider.value="42";slider.dispatchEvent(new Event("input"));document.querySelector("#sound").click();})()`);
    assert.deepEqual(await host.evaluate('JSON.parse(localStorage.getItem("fuse-audio"))'),
      {effectsVolume:42,musicVolume:0,muted:true});
    await capture("settings");
    await host.evaluate('document.querySelector("#settingsPanel").close()');
  }
  await host.evaluate('document.querySelector("#showOnline").click(); document.querySelector("#name").value="Host"; document.querySelector("#entryOptions [name=victory]").value="2"; document.querySelector("#entryOptions [name=environment]").checked=true; document.querySelector("#entryOptions [name=advanced]").checked=true; document.querySelector("#create").click()');
  const code=await host.wait('document.querySelector("#roomCode").textContent',"host room code");
  if(process.env.FUSE_LIVE_BOT_FILL==="1"){
    const settings=await host.evaluate(`(()=>{
      const slots=document.querySelector("#humanSlots");
      slots.value="2";
      slots.dispatchEvent(new Event("change"));
      const bots=document.querySelector("#roomBots");
      bots.value="1";
      document.querySelector("#applySettings").click();
      return {humans:slots.value,bots:bots.value};
    })()`);
    assert.deepEqual(settings,{humans:"2",bots:"1"});
    try{
      await host.wait('document.querySelector("#lobbySlots").textContent.includes("Bot 1")',"bot in lobby");
      await sleep(300);
      await host.evaluate('document.querySelector("#start").click()');
      await host.wait('document.querySelector("#clock").textContent.includes("2 alive") && document.querySelector("#roster").textContent.includes("(bot)")',"bot spawned in match");
      console.log(JSON.stringify({event:"browser_live_bot_fill",lobbyBot:true,matchBot:true}));
    }finally{
      console.log(JSON.stringify({event:"browser_live_bot_status",status:await host.evaluate('document.querySelector("#status").textContent'),clock:await host.evaluate('document.querySelector("#clock").textContent')}));
      await host.evaluate('document.querySelector("#leave").click()');
    }
  }else{
  await guest.evaluate('document.querySelector("#showOnline").click(); document.querySelector("#name").value="Guest"; document.querySelector("#code").value='+JSON.stringify(code)+'; document.querySelector("#join").click()');
  const readyGuests=async (...guests)=>{
    await Promise.all(guests.map(async tab=>{
      await tab.wait('!document.querySelector("#room").hidden && document.querySelector("#clock").textContent==="Lobby"',"guest lobby");
      return tab.evaluate('(()=>{const ready=document.querySelector("#ready"); if(ready && !ready.hidden && ready.getAttribute("aria-pressed")!=="true")ready.click()})()');
    }));
    await host.wait('!document.querySelector("#start").disabled',"lobby ready");
  };
  await host.wait('document.querySelectorAll("#roster li").length===2',"two humans");
  await readyGuests(guest);
  await host.evaluate('document.querySelector("#start").click()');
  await guest.wait('document.querySelector("#clock").textContent.includes("2 alive")',"playing round");
  await frontendProbe("match");
  await guest.evaluate('window.testSockets.at(-1).close(4000,"Simulated network interruption")');
  await guest.wait('document.querySelector("#status").textContent.includes("Reconnecting")',"disconnect feedback");
  await guest.wait('window.testSockets.length===2 && window.testSockets.at(-1).readyState===1 && !document.querySelector("#status").textContent',"automatic resume");
  await host.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:" "})); window.dispatchEvent(new KeyboardEvent("keyup",{key:" "}))');
  await guest.wait('document.querySelector("#headline").textContent==="Guest wins"',"authoritative timed winner");
  await host.wait('document.querySelector("#start").textContent==="Next round"',"host round transition");
  await guest.wait('document.querySelector("#scoreboard").textContent.includes("Guest 1")',"first point");
  await host.evaluate('document.querySelector("#start").click()');
  await guest.wait('document.querySelector("#clock").textContent.includes("2 alive")',"second round");
  await host.wait('document.querySelector("#clock").textContent.includes("2 alive") && document.querySelector("#scoreboard").textContent.includes("Round 2")',"host second round");
  await host.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:" "})); window.dispatchEvent(new KeyboardEvent("keyup",{key:" "}))');
  await guest.wait('document.querySelector("#subline").textContent==="Guest wins the match."',"match result");
  await host.wait('["Rematch","Play Again"].includes(document.querySelector("#start").textContent)',"rematch control");
  if(presentation)await host.wait('!document.querySelector("#veil").hidden',"result veil");
  await capture("results");
  await host.evaluate('document.querySelector("#start").click()');
  await guest.wait('document.querySelector("#scoreboard").textContent.includes("Guest 0")',"cleared rematch score");
  await host.foreground();
  const metrics=await host.wait("window.fuseMultiplayerMetrics().commandAcks>=2 && window.fuseMultiplayerMetrics()","render timing samples");
  assert.ok(metrics.commandAcks>=2);
  assert.equal(host.network.filter(entry=>entry.method==="Network.webSocketCreated").length,1);
  assert.equal(guest.network.filter(entry=>entry.method==="Network.webSocketCreated").length,2);
  assert.equal(requests.filter(request=>request.path==="/room").length,0);
  await host.evaluate('document.querySelector("#leave").click()');
  await guest.evaluate('document.querySelector("#leave").click()');
  if(process.env.FUSE_ONLINE_MVP==="1"){
    await host.foreground();
    await host.evaluate(`document.querySelector("#visibility").value="public";
      document.querySelector("#entryOptions [name=victory]").value="1";
      document.querySelector("#create").click();`);
    const publicCode=await host.wait('!document.querySelector("#room").hidden && document.querySelector("#roomCode").textContent',"public lobby");
    await host.evaluate(`Object.defineProperty(navigator,"clipboard",{configurable:true,value:{
      writeText(value){window.copiedInvite=value;return Promise.resolve();}
    }});document.querySelector("#invite").click();`);
    const invite=await host.wait("window.copiedInvite","copied invite");
    assert.equal(new URL(invite).searchParams.get("room"),publicCode);
    assert.equal(new URL(invite).searchParams.has("token"),false);
    const invited=await attach(port,invite,'document.querySelector("#code")?.value.length===7');
    assert.equal(await invited.evaluate('document.querySelector("#code").value'),publicCode);
    await guest.evaluate('document.querySelector("#browse").click()');
    await guest.wait('Array.from(document.querySelectorAll("#publicRooms button")).some(button=>button.getAttribute("aria-label").includes('+JSON.stringify(publicCode)+'))',"public room discovered");
    await guest.evaluate('document.querySelector("#quick").click()');
    await guest.wait('document.querySelector("#roomCode").textContent==='+JSON.stringify(publicCode),"Quick Play joined existing room");
    assert.equal(await host.evaluate('document.querySelector("#start").disabled'),true);
    await readyGuests(guest);
    await host.foreground();
    await host.evaluate('document.querySelector("#start").click()');
    await host.wait('document.querySelector("#clock").textContent.includes("2 alive")',"public match");
  await frontendProbe("match");
    await host.evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:" "}));window.dispatchEvent(new KeyboardEvent("keyup",{key:" "}))');
    await host.wait('!document.querySelector("#returnLobby").hidden',"finished online match");
    await host.evaluate('document.querySelector("#returnLobby").click()');
    await guest.wait('document.querySelector("#clock").textContent==="Lobby"',"host returned both pilots to lobby");
    await host.evaluate('document.querySelector("#leave").click()');
    await guest.wait('document.querySelector("#roster li small")?.textContent==="Host"',"lobby host transfer");
    await guest.evaluate('document.querySelector("#leave").click()');
    console.log(JSON.stringify({event:"browser_online_mvp",discovery:true,quickPlay:true,invite:true,
      ready:true,returnLobby:true,hostTransfer:true}));
  }
  if(process.env.FUSE_PERSISTENCE==="1"){
    await host.foreground();
    await host.evaluate(`const select=document.querySelector("#entryMode");
      select.value="tiles";select.dispatchEvent(new Event("change"));document.querySelector("#create").click();`);
    const traceCode=await host.wait('!document.querySelector("#room").hidden && document.querySelector("#roomCode").textContent',"persistence benchmark room");
    await guest.evaluate('document.querySelector("#code").value='+JSON.stringify(traceCode)+';document.querySelector("#join").click()');
    await host.wait('document.querySelectorAll("#roster li").length===2',"persistence benchmark roster");
    await readyGuests(guest);
    await host.evaluate('document.querySelector("#start").click()');
    await host.wait('document.querySelector("#clock").textContent.includes("2 alive")',"persistence benchmark round");
    const trace=await host.evaluate(`(async()=>{
      const ws=window.testSockets.at(-1), send=ws.send.bind(ws);
      let blocked=0;
      ws.send=data=>{const frame=JSON.parse(data);if(frame.type==="command" && frame.action==="left")blocked++;return send(data);};
      const key=(type,key)=>window.dispatchEvent(new KeyboardEvent(type,{key}));
      key("keydown","ArrowLeft");
      await new Promise(resolve=>setTimeout(resolve,3200));
      key("keyup","ArrowLeft");
      const hud=document.querySelector("#objectiveHud");
      const inputToFrameMs=await new Promise((resolve,reject)=>{
        const started=performance.now();
        const observer=new MutationObserver(()=>{
          if(!hud.textContent.includes("Host 1"))return;
          observer.disconnect();clearTimeout(timeout);
          requestAnimationFrame(()=>resolve(performance.now()-started));
        });
        const timeout=setTimeout(()=>{observer.disconnect();reject(new Error("Turn did not reach authoritative HUD"));},5000);
        observer.observe(hud,{childList:true,subtree:true,characterData:true});
        key("keydown","ArrowRight");
        setTimeout(()=>key("keyup","ArrowRight"),45);
      });
      ws.send=send;
      return {blocked,inputToFrameMs,heldMs:3200};
    })()`);
    if(process.env.FUSE_STATIC_DIR)assert.ok(trace.blocked>=10);
    else assert.ok(trace.blocked<=5);
    console.log(JSON.stringify({event:"browser_persistence",baseline:Boolean(process.env.FUSE_STATIC_DIR),...trace}));
    await host.evaluate('document.querySelector("#leave").click()');
    await guest.evaluate('document.querySelector("#leave").click()');
  }
  if(process.env.FUSE_STABILIZATION==="1"){
    await host.evaluate('document.querySelector("#entryMode").value="tiles"; document.querySelector("#create").click()');
    const objectiveCode=await host.wait('!document.querySelector("#room").hidden && document.querySelector("#roomCode").textContent',"objective room code");
    await guest.evaluate('document.querySelector("#code").value='+JSON.stringify(objectiveCode)+'; document.querySelector("#join").click()');
    await host.wait('document.querySelectorAll("#roster li").length===2',"objective roster");
    await readyGuests(guest);
    await host.evaluate('document.querySelector("#start").click()');
    await guest.wait('document.querySelector("#objectiveHud").textContent.includes("Host 0")',"objective initial score");
    await host.foreground();
    if(process.env.FUSE_DELTA_FAULT==="1"){
      await host.evaluate(`const ws=window.testSockets.at(-1), handle=ws.onmessage;
        window.badDelta=false;
        ws.onmessage=event=>{
          const message=JSON.parse(event.data);
          if(!window.badDelta && message.type==="delta"){
            window.badDelta=true;
            handle(new MessageEvent("message",{data:JSON.stringify({...message,base:message.base+1})}));
          }else handle(event);
        };`);
    }
    const inputToHudFrame=await host.evaluate(`new Promise((resolve,reject)=>{
      const start=performance.now();
      const hud=document.querySelector("#objectiveHud");
      const observer=new MutationObserver(()=>{
        if(!hud.textContent.includes("Host 1"))return;
        observer.disconnect();
        requestAnimationFrame(()=>resolve(performance.now()-start));
      });
      observer.observe(hud,{subtree:true,childList:true,characterData:true});
      window.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight"}));
      setTimeout(()=>window.dispatchEvent(new KeyboardEvent("keyup",{key:"ArrowRight"})),45);
      setTimeout(()=>{observer.disconnect();reject(new Error("HUD frame missing"));},5000);
    })`);
    const renderSamples=[];
    if(process.env.FUSE_RENDER_SAMPLES==="1"){
      await host.evaluate(`window.fusePaintedPilot=(pilot,track,phase)=>{
        if(pilot.name!=="Host" || !track || phase!=="playing")return;
        window.lastPilotDraw={x:pilot.x,drawnX:track.x};
        window.measurePilotDraw?.(window.lastPilotDraw);
      }`);
      await host.wait("Boolean(window.lastPilotDraw)","canvas pilot marker");
      for(let i=0;i<12;i++){
        await sleep(250);
        const key=i%2?"ArrowRight":"ArrowLeft";
        renderSamples.push(await host.evaluate(`new Promise((resolve,reject)=>{
          const previous=window.lastPilotDraw;
          const began=performance.now();
          const timeout=setTimeout(()=>{
            delete window.measurePilotDraw;
            reject(Error("No authoritative pilot movement was drawn"));
          },5000);
          window.measurePilotDraw=current=>{
            if(current.x!==previous.x && Math.abs(current.drawnX-previous.drawnX)>=.5){
              clearTimeout(timeout);
              delete window.measurePilotDraw;
              resolve(performance.now()-began);
            }
          };
          window.dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(key)}}));
          window.dispatchEvent(new KeyboardEvent("keyup",{key:${JSON.stringify(key)}}));
        })`));
      }
      console.log(JSON.stringify({event:"input_to_canvas",samples:renderSamples}));
    }
    const ackFrameSamples=[];
    if(process.env.FUSE_FRAME_SAMPLES==="1")for(let i=0;i<12;i++){
      const key=i%2?"ArrowRight":"ArrowLeft";
      const prior=await host.evaluate("window.fuseMultiplayerMetrics()");
      await host.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(key)}}));
        window.dispatchEvent(new KeyboardEvent("keyup",{key:${JSON.stringify(key)}}))`);
      const next=await host.wait(`window.fuseMultiplayerMetrics().commandAcks===${prior.commandAcks+1} &&
        window.fuseMultiplayerMetrics()`,"single movement ACK frame");
      ackFrameSamples.push(next.inputToFrameMs-prior.inputToFrameMs);
      await sleep(180);
    }
    let touchClaim=false;
    if(process.env.FUSE_DELTA_TOUCH==="1"){
      await host.phone(390,844);
      await host.send("Emulation.setTouchEmulationEnabled",{enabled:true});
      const touch=await host.wait(`(()=>{const b=document.querySelector('[data-action="left"]').getBoundingClientRect();
        return b.width>0 && {x:b.left+b.width/2,y:b.top+b.height/2};})()`,"online touch target");
      await sleep(220);
      await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[touch]});
      await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await host.wait('document.querySelector("#objectiveHud").textContent.includes("Host 2")',"online touch claim");
      touchClaim=true;
    }
    const codecMetrics=await host.evaluate("window.fuseMultiplayerMetrics()");
    if(process.env.FUSE_DELTA_FAULT==="1")assert.ok(await host.evaluate("window.badDelta") && codecMetrics.resyncs>=1);
    console.log(JSON.stringify({event:"audit_browser_objective",inputToHudFrame,touchClaim,ackFrameSamples,codecMetrics}));
    await host.evaluate('document.querySelector("#leave").click()');
    await guest.evaluate('document.querySelector("#leave").click()');
  }
  if(process.env.FUSE_CORRECTNESS==="1"){
    const extra=[await attach(port,url),await attach(port,url)];
    await host.foreground();
    await host.evaluate(`const pick=document.querySelector("#entryMode");
      pick.value="team"; pick.dispatchEvent(new Event("change"));
      document.querySelector("#entryOptions [name=victory]").value="5";
      document.querySelector("#create").click();`);
    const teamCode=await host.wait('!document.querySelector("#room").hidden && document.querySelector("#roomCode").textContent',"team room");
    await host.evaluate(`const slots=document.querySelector("#humanSlots");
      slots.value="4"; slots.dispatchEvent(new Event("change"));
      document.querySelector("#applySettings").click();`);
    await host.wait('document.querySelector("#configuration").textContent.includes("/4 humans")',"four-seat settings");
    for(const [index,pilot] of [guest,...extra].entries()){
      await pilot.evaluate('document.querySelector("#showOnline").click();document.querySelector("#code").value='+
        JSON.stringify(teamCode)+';document.querySelector("#join").click()');
      await host.wait('document.querySelectorAll("#roster li").length==='+(index+2),"team roster");
    }

    await guest.foreground();
    const replay=await guest.evaluate(`(async()=>{
      const ws=window.testSockets.at(-1), original=ws.send.bind(ws);
      let resync=0;
      ws.send=data=>{if(JSON.parse(data).type==="sync")resync++;return original(data);};
      const command=(action,id)=>new Promise((resolve,reject)=>{
        const listen=event=>{const reply=JSON.parse(event.data);if(reply.id!==id)return;
          clearTimeout(timer);ws.removeEventListener("message",listen);resolve(reply);};
        const timer=setTimeout(()=>{ws.removeEventListener("message",listen);reject(new Error("Command response missing"));},4000);
        ws.addEventListener("message",listen);
        original(JSON.stringify({v:1,type:"command",action,id}));
      });
      const first=await command("start",1);
      await command("right",2);
      const duplicate=await command("start",1);
      for(let id=3;id<=34;id++){
        await new Promise(resolve=>setTimeout(resolve,75));
        await command("right",id);
      }
      const stale=await command("start",1);
      return {first:first.type,duplicate:duplicate.type,replayed:duplicate.duplicate,stale:stale.code,resync};
    })()`);
    assert.deepEqual(replay,{first:"error",duplicate:"error",replayed:true,stale:"STALE_COMMAND",resync:1});
    await guest.evaluate('window.auditSockets=window.testSockets.length;window.testSockets.at(-1).close(4000,"Refresh command cursor")');
    await guest.wait('window.testSockets.length>window.auditSockets && window.testSockets.at(-1).readyState===1 && !document.querySelector("#status").textContent',"cursor recovery");

    await readyGuests(guest,...extra);
    await guest.evaluate(`(()=>{
      const ws=window.testSockets.at(-1), original=ws.send.bind(ws);
      window.auditSlow={closed:null,snapshots:0};
      ws.send=data=>{if(JSON.parse(data).type!=="seen")return original(data);};
      ws.addEventListener("message",event=>{if(["snapshot","delta"].includes(JSON.parse(event.data).type))window.auditSlow.snapshots++;});
      const timer=setInterval(()=>{if(ws.readyState===1)original(JSON.stringify({v:1,type:"sync"}));},1100);
      ws.addEventListener("close",event=>{clearInterval(timer);window.auditSlow.closed=event.code;});
    })()`);
    await host.foreground();
    await host.evaluate('document.querySelector("#start").click()');
    await host.wait('document.querySelector("#clock").textContent.includes("4 alive")',"team round starts");
    await wait(()=>guest.evaluate("window.auditSlow.closed===4008"),"withheld ACK timeout",22000);
    assert.equal(await guest.evaluate("window.auditSlow.snapshots"),1);
    assert.ok(await host.evaluate('document.querySelector("#clock").textContent.includes("4 alive")'));
    await guest.wait('window.testSockets.length>window.auditSockets+1 && window.testSockets.at(-1).readyState===1 && !document.querySelector("#status").textContent',"timeout reconnect");

    await guest.evaluate('document.querySelector("#leave").click()');
    await host.wait('document.querySelectorAll("#roster li").length===3',"permanent departure");
    await extra[1].foreground();
    await extra[1].evaluate('window.dispatchEvent(new KeyboardEvent("keydown",{key:" "})); window.dispatchEvent(new KeyboardEvent("keyup",{key:" "}))');
    await host.wait('document.querySelector("#headline").textContent==="Series incomplete"',"incomplete series result");
    assert.match(await host.evaluate('document.querySelector("#scoreboard").textContent'),/Team 1 1/);
    await host.evaluate('document.querySelector("#start").click()');
    await host.wait('document.querySelector("#clock").textContent==="Lobby"',"host reopens lobby");
    await guest.evaluate('document.querySelector("#join").click()');
    await host.wait('document.querySelectorAll("#roster li").length===4',"fresh lobby roster");
    await readyGuests(guest,...extra);
    await sleep(260);
    await host.evaluate('document.querySelector("#start").click()');
    await host.wait('document.querySelector("#clock").textContent.includes("4 alive")',"fresh valid team match");
    assert.match(await host.evaluate('document.querySelector("#scoreboard").textContent'),/Team 1 0 \/ Team 2 0/);
    for(const pilot of [host,guest,...extra])await pilot.evaluate('document.querySelector("#leave").click()');
    console.log("Passed Chrome replay, stale resync, snapshot timeout, reconnect, explicit team departure, lobby reopening, and fresh match.");
  }
  if(productionPages){
    const handshakeMs=[], ackMs=[];
    for(const pilot of [host,guest]){
      const handshakes=new Map(), commands=new Map();
      for(const {method,params} of pilot.network){
        if(method==="Network.webSocketWillSendHandshakeRequest")handshakes.set(params.requestId,params.timestamp);
        if(method==="Network.webSocketHandshakeResponseReceived" && handshakes.has(params.requestId)){
          handshakeMs.push(1000*(params.timestamp-handshakes.get(params.requestId)));
        }
        if(method!=="Network.webSocketFrameSent" && method!=="Network.webSocketFrameReceived")continue;
        const message=JSON.parse(params.response.payloadData);
        const key=params.requestId+":"+message.id;
        if(method==="Network.webSocketFrameSent" && message.type==="command")commands.set(key,params.timestamp);
        if(method==="Network.webSocketFrameReceived" && message.type==="ack" && commands.has(key)){
          ackMs.push(1000*(params.timestamp-commands.get(key)));
          commands.delete(key);
        }
      }
    }
    console.log(JSON.stringify({productionHandshakeMs:handshakeMs,productionAckMs:ackMs}));
  }
  if(sharedWorkerPort){
    assert.equal(requests.filter(request=>request.path==="/room").length,0);
  }else{
    await host.foreground();
    if(productionPages){
      await host.send("Network.emulateNetworkConditions",{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
      await host.send("Network.setBlockedURLs",{urls:[`https://${productionBackend}/*`,`wss://${productionBackend}/*`]});
    }else{
      await worker.stop();
      worker=undefined;
    }
    await host.evaluate('document.querySelector("#create").click()');
    await host.wait('document.querySelector("#status").textContent.includes("unavailable")',"backend-down feedback");
    const beforeSolo=host.network.length;
    const socketsBeforeSolo=await host.evaluate("window.testSockets.length");
    await host.evaluate('document.querySelector("#showSolo").click(); document.querySelector("#soloPlayers").value="2"; const picker=document.querySelector("#entryMode"); picker.value="tiles"; picker.dispatchEvent(new Event("change")); document.querySelector("#solo").click()');
    await host.wait('document.querySelector("#clock").textContent.includes("2 alive")',"Solo without backend");
    await host.phone();
    await host.wait('getComputedStyle(document.querySelector("#mobileHud")).display!=="none"',"mobile stats");
    assert.ok(await host.evaluate('document.querySelector(".board").getBoundingClientRect().bottom <= innerHeight'));
    await host.phone(360,740);
    await host.wait('innerWidth===360 && document.querySelector(".board").getBoundingClientRect().bottom <= innerHeight',"small mobile fit");
    let firstClaim=false;
    for(const key of ["ArrowRight","ArrowDown"]){
      await host.evaluate(`window.dispatchEvent(new KeyboardEvent("keydown",{key:${JSON.stringify(key)}}))`);
      await sleep(180);
      await host.evaluate(`window.dispatchEvent(new KeyboardEvent("keyup",{key:${JSON.stringify(key)}}))`);
      firstClaim=await host.evaluate('/Host [1-9]/.test(document.querySelector("#mobileHud").textContent)');
      if(firstClaim)break;
    }
    assert.ok(firstClaim,"offline territory claim");
    if(process.env.FUSE_STABILIZATION==="1"){
      await host.evaluate('window.dispatchEvent(new KeyboardEvent("keyup",{key:"ArrowRight"}))');
      await host.phone(740,360);
      await host.send("Emulation.setTouchEmulationEnabled",{enabled:true});
      const landscape=await host.wait(`innerWidth===740 && (()=>{const board=document.querySelector(".board").getBoundingClientRect();
        const button=document.querySelector('[data-action="left"]').getBoundingClientRect();
        return {boardBottom:board.bottom,touchBottom:button.bottom,touchWidth:button.width,viewport:innerHeight,
          boardFits:board.bottom<=innerHeight,touchFits:button.bottom<=innerHeight && button.width>0};
      })()`,"landscape metrics");
      const touch=await host.evaluate(`(()=>{const b=document.querySelector('[data-action="left"]').getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};})()`);
      if(landscape.touchFits){
        await sleep(200);
        await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[touch]});
        await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        await host.wait('document.querySelector("#mobileHud").textContent.includes("Host 2")',"touch territory claim");
      }
      const clockBefore=await host.evaluate('Object.defineProperty(document,"hidden",{configurable:true,value:true}); document.dispatchEvent(new Event("visibilitychange")); document.querySelector("#clock").textContent');
      await sleep(1250);
      const clockAfter=await host.evaluate('document.querySelector("#clock").textContent');
      await host.evaluate('delete document.hidden; document.dispatchEvent(new Event("visibilitychange"))');
      assert.equal(clockAfter,clockBefore);
      console.log(JSON.stringify({event:"audit_browser_layout",portrait:[360,740],landscape,visibilityPaused:clockAfter===clockBefore,gameplayRequests:0}));
    }
    if(process.env.FUSE_PRESENTATION_CHECKS==="1"){
      await host.phone(390,844);
      await host.send("Emulation.setTouchEmulationEnabled",{enabled:true});
      await host.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
      assert.equal(await host.evaluate('matchMedia("(prefers-reduced-motion: reduce)").matches'),true);
      await host.wait('document.querySelector("#touch").getBoundingClientRect().bottom<=innerHeight',"portrait controls fit");
      await capture("mobile-portrait");
      const points=await host.evaluate(`["right","bomb"].map((action,id)=>{
        const r=document.querySelector('[data-action="'+action+'"]').getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2,id};
      })`);
      await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[points[0]]});
      await host.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:points});
      await host.wait('document.querySelector("#mobileHud").textContent.includes("Bombs 0/")',"bomb placed with movement held");
      await host.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await host.phone(844,390);
      await host.wait('document.querySelector("#touch").getBoundingClientRect().bottom<=innerHeight',"landscape controls fit");
      await capture("mobile-landscape");
      await host.send("Emulation.setEmulatedMedia",{features:[]});
      console.log(JSON.stringify({event:"presentation_accessibility",motion:true,multiTouch:true,mute:true}));
    }
    if(process.env.FUSE_VIEWPORT_MATRIX==="1"){
      const layouts=[];
      for(const [width,height,mobile] of [
        [360,740,true],[390,844,true],[412,915,true],[768,1024,true],[1024,768,true],
        [1280,720,false],[1920,1080,false]
      ]){
        await host.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile});
        await host.send("Emulation.setTouchEmulationEnabled",{enabled:mobile});
        const bounds=await host.wait(`innerWidth===${width} && innerHeight===${height} && new Promise(resolve=>requestAnimationFrame(()=>{
          const board=document.querySelector(".board").getBoundingClientRect();
          const touch=document.querySelector('[data-action="left"]').getBoundingClientRect();
          resolve({board:board.bottom,touch:touch.width?touch.bottom:null,hud:document.querySelector("#clock").textContent});
        }))`,"viewport matrix");
        assert.ok(bounds.board<=height,`Board exceeds ${width} x ${height}`);
        if(mobile)assert.ok(bounds.touch!==null && bounds.touch<=height);
        layouts.push({width,height,mobile,...bounds});
      }
      const embed=await attach(port,`http://127.0.0.1:${server.address().port}/embed`,
        'Boolean(document.querySelector("iframe")?.contentWindow?.fuseMultiplayerMetrics)');
      await embed.foreground();
      const startSolo='const doc=document.querySelector("iframe").contentDocument; doc.querySelector("#showSolo").click(); doc.querySelector("#soloPlayers").value="2"; doc.querySelector("#solo").click()';
      await embed.evaluate(startSolo);
      await embed.wait(`document.querySelector("iframe").contentDocument.querySelector("#clock").textContent.includes("alive")`,"iframe Solo");
      assert.equal(await embed.evaluate('document.querySelector("iframe").contentWindow.testSockets.length'),0);
      console.log(JSON.stringify({event:"browser_viewports",agent:await host.evaluate("navigator.userAgent"),layouts,
        iframeSolo:true,subdirectory:true}));
    }
    assert.equal(requests.filter(request=>request.path==="/room").length,0);
    if(process.env.FUSE_PRESENTATION_CHECKS==="1"){
      await host.foreground();
      await host.send("Emulation.setDeviceMetricsOverride",{width:1280,height:800,deviceScaleFactor:1,mobile:false});
      await host.evaluate('document.querySelector("#leave").click()');
      await host.wait('!document.querySelector("#entry").hidden',"solo menu");
      await host.evaluate('document.querySelector("#arenaChoice").value="large"; document.querySelector("#solo").click()');
      await host.wait('document.querySelector("main").classList.contains("large-arena") && document.querySelector("#board").width>600 && document.querySelector("#clock").textContent.includes("alive")',"large solo arena");
      await capture("large-arena");
    }
    assert.equal(await host.evaluate("window.testSockets.length"),socketsBeforeSolo);
    if(productionPages)assert.equal(host.network.slice(beforeSolo).filter(e=>e.method==="Network.requestWillBeSent" && new URL(e.params.request.url).hostname===productionBackend).length,0);
    console.log("Passed browser multiplayer, reconnect, rematch and offline Solo.");
  }
  }
} finally {
  try{await closeBrowser();}
  finally{
    for(const tab of tabs)tab.close();
    await worker?.stop();
    await new Promise(resolve=>server.close(resolve));
    await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
  }
}

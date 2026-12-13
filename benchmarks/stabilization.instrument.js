import {readFile,writeFile} from "node:fs/promises";
import {join} from "node:path";

// Only the disposable Wrangler source directory is instrumented.
export async function instrument(source,seed=5501) {
  async function edit(name, transform) {
    const file=join(source,name);
    const text=await readFile(file,"utf8");
    await writeFile(file,transform(text.replaceAll("\r\n","\n")));
  }
  function replace(text,from,to) {
    if(!text.includes(from))throw new Error("Audit anchor changed: "+from.slice(0,100));
    return text.replace(from,to);
  }
  await edit("game.js",text=>{
    text+=`
function auditRandom(room) {
  room.auditRng=(Math.imul(room.auditRng??${seed},1664525)+1013904223)>>>0;
  return room.auditRng/4294967296;
}
`;
    if(process.env.FUSE_AUDIT_FIXED_ARENAS==="1"){
      text=replace(text,"Math.floor(Math.random()*4294967296)","auditArenaSeed(room)");
      text+=`
function auditArenaSeed(room) {
  room.auditArenaRng=(Math.imul(room.auditArenaRng??${seed},1664525)+1013904223)>>>0;
  return room.auditArenaRng;
}
`;
    }
    return text.replaceAll("Math.random()","auditRandom(room)");
  });
  if(process.env.FUSE_AUDIT_LIGHT==="1")return;
  await edit("multiplayer-room.js",text=>{
    text=replace(text,"    this.delivery = new Map();",`    this.audit={writes:{},incoming:{},outgoing:{},serializationMs:0,sqlCallMs:0,maxSqlCallMs:0,steps:[],visibleCalls:0,visibleMs:0,envelopeMs:0,commandWriteFanout:{}};
    this.delivery = new Map();`);
    const meter=text.includes("    this.meter.saves++;")?"    this.meter.saves++;\n":"";
    const writer=text.includes("  writeCheckpoint(now) {")?"writeCheckpoint":"save";
    if(writer==="writeCheckpoint"){
      text=replace(text,"  save(now) {","  save(now, reason) {");
      text=replace(text,"      this.writeCheckpoint(now);","      this.writeCheckpoint(now,reason);");
      text=replace(text,"this.save(this.deferredCheckpoint);","this.save(this.deferredCheckpoint,this.audit.deferredReason);");
    }
    text=replace(text,"  "+writer+"(now) {\n"+meter+"    const checkpoint = this.sql.exec(\"INSERT OR REPLACE INTO checkpoint VALUES(1,?)\",JSON.stringify({",`  ${writer}(now, reason="session") {
${meter}    const serializeAt=performance.now();
    const serialized=JSON.stringify({`);
    text=replace(text,"    }));\n    this.metrics.checkpointWrites++;",`    });
    this.audit.serializationMs+=performance.now()-serializeAt;
    const sqlAt=performance.now();
    const checkpoint = this.sql.exec("INSERT OR REPLACE INTO checkpoint VALUES(1,?)",serialized);
    const sqlMs=performance.now()-sqlAt;
    this.audit.sqlCallMs+=sqlMs;
    this.audit.maxSqlCallMs=Math.max(this.audit.maxSqlCallMs,sqlMs);
    const stat=this.audit.writes[reason]??={statements:0,rows:0,bytes:0,maxBytes:0};
    const bytes=encoder.encode(serialized).length;
    stat.statements++;
    stat.rows+=checkpoint.rowsWritten;
    stat.bytes+=bytes;
    stat.maxBytes=Math.max(stat.maxBytes,bytes);
    this.metrics.checkpointWrites++;`);
    text=replace(text,"      this.save(now);\n    }\n    const [client, server]", "      this.save(now,\"create\");\n    }\n    const [client, server]");
    text=replace(text,"    this.save(now);\n    this.send(socket,{type:\"ready\"", "    this.save(now,message.action);\n    this.send(socket,{type:\"ready\"");
    text=replace(text,"      this.metrics.outgoing++;",`      const type=typeof message==="string"?(typeof frameType==="undefined"?"snapshot":frameType):message.type;
      const bin=this.audit.outgoing[type]??={count:0,bytes:0};
      bin.count++;
      bin.bytes+=encoder.encode(data).length;
      this.metrics.outgoing++;`);
    text=replace(text,"    const visible = this.visible(now);",`    const encodeAt=performance.now();
    const visible = this.visible(now);
    this.audit.visibleCalls++;
    this.audit.visibleMs+=performance.now()-encodeAt;`);
    text=replace(text,"    this.snapshot = JSON.stringify({v:VERSION,type:",`    const envelopeAt=performance.now();
    this.snapshot = JSON.stringify({v:VERSION,type:`);
    text=replace(text,"    for (const socket of this.connected()) this.deliver(socket, now);",`    this.audit.envelopeMs+=performance.now()-envelopeAt;
    for (const socket of this.connected()) this.deliver(socket, now);`);
    text=replace(text,"    let message;\n    try {",`    let message;
    const writesBefore=this.metrics.checkpointWrites;
    try {`);
    const flush=writer==="writeCheckpoint"?"      this.flushCheckpoint();\n":"";
    text=replace(text,"    } finally {\n"+flush+"      if (this.room",`    } finally {
${flush}
      if(message?.type==="command"){
        const count=this.metrics.checkpointWrites-writesBefore;
        this.audit.commandWriteFanout[count]=(this.audit.commandWriteFanout[count]??0)+1;
      }
      if (this.room`);
    text=replace(text,"      message = decode(raw);",`      message = decode(raw);
      this.audit.incomingBytes=(this.audit.incomingBytes??0)+encoder.encode(raw).length;
      const kind=message.type==="command"?message.action:message.type;
      this.audit.incoming[kind]=(this.audit.incoming[kind]??0)+1;`);
    if(text.includes("  commitCommand(socket,message")){
      text=replace(text,"        let accepted;",`        const auditActor=this.room.players.find(p=>p.token===token);
        this.audit.before={move:auditActor?.lastMove,bomb:this.room.nextBombId,pickup:auditActor?.pickup?.at,
          objective:JSON.stringify(this.room.objective?.points ?? null)};
        let accepted;`);
      text=replace(text,"    this.save(now);\n    if (rejection) this.send",`
    const actor=this.room.players.find(p=>p.token===token);
    const before=this.audit.before;
    const action=message.action;
    const outcome=accepted.error?"error":motion.has(action)?(actor?.lastMove!==before.move?"moved":"noop"):
      action==="bomb"?(this.room.nextBombId!==before.bomb?"placed":"noop"):"accepted";
    const labels=[action,outcome];
    if(actor?.pickup?.at!==before.pickup)labels.push("pickup");
    if(before.objective!==JSON.stringify(this.room.objective?.points ?? null))labels.push("objective");
    this.save(now,labels.join("."));
    if (rejection) this.send`);
    }else{
      const acceptedAnchor=text.includes("        const accepted = waiting")?"        const accepted = waiting":"        const accepted = update(this.room";
      text=replace(text,acceptedAnchor,`        const actor=this.room.players.find(p=>p.token===token);
          const beforeMove=actor?.lastMove, beforeBomb=this.room.nextBombId;
          const beforePickup=actor?.pickup?.at;
          const beforeObjective=JSON.stringify(this.room.objective?.points ?? null);
  ${acceptedAnchor}`);
      const responseAnchor=text.includes("        if (rejection) this.send")?"        if (rejection)":"        if (accepted.error)";
      text=replace(text,"        this.save(now);\n"+responseAnchor,`        const action=message.action;
          const outcome=accepted.error?"error":motion.has(action)?(actor?.lastMove!==beforeMove?"moved":"noop"):
            action==="bomb"?(this.room.nextBombId!==beforeBomb?"placed":"noop"):"accepted";
          const labels=[action,outcome];
          if(actor?.pickup?.at!==beforePickup)labels.push("pickup");
          if(beforeObjective!==JSON.stringify(this.room.objective?.points ?? null))labels.push("objective");
          this.save(now,labels.join("."));
  ${responseAnchor}`);
    }
    if(writer==="writeCheckpoint"){
      text=replace(text,"      criticalChange=this.critical() !== before;",`      criticalChange=this.critical() !== before;
      if(this.audit.steps.length<20000)this.audit.steps.push(performance.now()-started);`);
      text=replace(text,"      if(deferCheckpoint)this.deferredCheckpoint=now;\n      else this.save(now);",`
      const reason=criticalChange?"autonomous.critical":"autonomous.periodic";
      if(deferCheckpoint){this.deferredCheckpoint=now;this.audit.deferredReason=reason;}
      else this.save(now,reason);`);
    }else{
      text=replace(text,"      this.metrics.simulationMs += performance.now()-started;\n      if (this.critical() !== before) this.save(now);",`      this.metrics.simulationMs += performance.now()-started;
        if(this.audit.steps.length<20000)this.audit.steps.push(performance.now()-started);
        if (this.critical() !== before) {
          const previous=JSON.parse(before), current=JSON.parse(this.critical());
          const tags=[];
          if(previous[0]!==current[0])tags.push("result");
          if(previous[2]!==current[2] || previous[3]!==current[3])tags.push("wave");
          if(JSON.stringify(previous.slice(4,8))!==JSON.stringify(current.slice(4,8)))tags.push("objective");
          if(previous[8]!==current[8])tags.push("placement");
          if(previous[10]>current[10])tags.push("blast-or-removal");
          if(JSON.stringify(previous[12])!==JSON.stringify(current[12]))tags.push("player");
          this.save(now,"autonomous."+tags.join("+"));
        }`);
      text=replace(text,"if (this.dirty && now-this.lastSave >= checkpointInterval) this.save(now);","if (this.dirty && now-this.lastSave >= checkpointInterval) this.save(now,\"autonomous.periodic\");");
    }
    text=replace(text,"    this.lastLog = now;\n  }",`    if(event==="room_closed"){
      const sorted=this.audit.steps.sort((a,b)=>a-b);
      console.log(JSON.stringify({event:"audit_room",room:this.code,gameMode:this.room?.settings?.gameMode??this.audit.gameMode,
        ...this.metrics,...this.audit,steps:{n:sorted.length,p50:sorted[Math.floor(sorted.length*.5)]??0,
        p95:sorted[Math.floor(sorted.length*.95)]??0,max:sorted.at(-1)??0}}));
    }
    this.lastLog = now;
  }`);
    return replace(text,"      this.room = room;\n      this.room.hardExpiresAt","      this.room = room;\n      this.audit.gameMode=room.settings.gameMode;\n      this.room.hardExpiresAt");
  });
  await edit("multiplayer-worker.js",text=>{
    text=replace(text,"    const usage = this.sql.exec(`SELECT","    const scan = this.sql.exec(`SELECT");
    text=replace(text,"day, now, client, now - 60000).one();","day, now, client, now - 60000);\n    const usage=scan.one();");
    text=replace(text,"      const lease = this.sql.exec(","      const insert = this.sql.exec(");
    const params=text.includes("code, client, now, expires, now+10000).toArray();")?
      "code, client, now, expires, now+10000":"code, client, now, expires";
    text=replace(text,params+").toArray();",params+");\n      const lease=insert.toArray();");
    text=replace(text,'event:"room_admitted", daily:', 'event:"room_admitted", auditRead:scan.rowsRead+insert.rowsRead,auditWritten:insert.rowsWritten,daily:');
    return text;
  });
}

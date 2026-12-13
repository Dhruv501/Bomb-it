import {readFile} from "node:fs/promises";
const name=process.argv[2]??"audit-results/baseline.log";
const payload=(await readFile(name,"utf8")).replace(/^\uFEFF/,"");
const clients=new Map();
const rooms=new Map();
for(const line of payload.split(/\r?\n/)){
  if(!line.startsWith("{"))continue;
  let event;
  try {event=JSON.parse(line);} catch {continue;}
  if(event.event==="audit_client")clients.set(event.room,event);
  if(event.event==="audit_room")rooms.set(event.room,event);
}
for(const [id,c] of clients){
  const r=rooms.get(id);
  if(!r)continue;
  const records=Object.entries(r.writes);
  const count=regex=>records.filter(([key])=>regex.test(key)).reduce((sum,[,value])=>sum+value.rows,0);
  const writtenBytes=records.reduce((sum,[,stat])=>sum+stat.bytes,0);
  const maxWrite=Math.max(...records.map(([,stat])=>stat.maxBytes));
  const outgoingCount=Object.values(r.outgoing).reduce((sum,stat)=>sum+stat.count,0);
  const incomingCount=Object.values(r.incoming).reduce((sum,value)=>sum+value,0);
  const measuredDuration=r.timerActiveMs*.128/1000;
  const upgrades=c.humans+Number(c.reconnected);
  const doRequestModel=2*upgrades+1+r.alarms+incomingCount/20;
  const meteredWriteModel=r.sqliteRowsWritten+r.alarmWrites;
  const ratio=c.seconds;
  const snapshotCount=r.outgoing.snapshot?.count??0;
  console.log(JSON.stringify({workload:c.workload,seconds:c.seconds,active:c.activeSeconds,rounds:c.roundsCompleted,errors:c.errors,suppressed:c.suppressed,
    incoming:incomingCount,outgoing:outgoingCount,writeRows:r.sqliteRowsWritten,readRows:r.sqliteRowsRead,
    movement:count(/^(right|left|up|down)\./),blockedMotion:count(/^(right|left|up|down)\.noop/),
    bomb:count(/^bomb\./),bombNoop:count(/^bomb\.noop/),abilities:count(/^(throw|remote)\./),
    seqOnlyOrRejected:count(/\.noop$|\.error$/),pickupTagged:count(/\.pickup/),
    objectiveTagged:count(/(\.objective|autonomous.*objective)/),roundStarts:count(/^start\.accepted/),
    autonomous:count(/^autonomous/),periodic:count(/^autonomous\.periodic$/),blasts:count(/^autonomous\..*blast/),
    result:count(/^autonomous\..*result/),playerChanges:count(/^autonomous\..*player/),
    lifecycle:count(/^(create|join|resume|leave|session)/),checkpoints:r.checkpointWrites,
    sqlBytes:writtenBytes,avgWriteBytes:writtenBytes/r.checkpointWrites,maxWrite,
    alarmFired:r.alarms,alarmWrites:r.alarmWrites,worker:upgrades,lastObjectUpgrades:r.upgrades,
    inPerSecond:incomingCount/ratio,outPerSecond:outgoingCount/ratio,bytes:r.bytes,bytesPerSecond:r.bytes/ratio,
    incomingBytes:r.incomingBytes,fullFrames:r.fullFrames??snapshotCount,deltas:r.deltas??0,
    deltaMean:r.deltas?r.deltaBytes/r.deltas:0,deltaMax:r.maxDeltaBytes,deltaFallbacks:r.deltaFallbacks,
    deltaMs:r.deltaMs,resyncs:r.resyncs,reconstructMs:c.reconstructMs,baselinePeak:r.baselinePeak,outstandingPeak:r.outstandingPeak,
    heartbeats:r.incoming.ping??0,stateAcks:r.incoming.seen??0,commandAcks:r.outgoing.ack?.count??0,
    snapshotCount,snapshotsPerSecond:snapshotCount/ratio,
    snapshotMean:snapshotCount?r.outgoing.snapshot.bytes/snapshotCount:0,largest:r.maxSnapshotBytes,
    ackP50:c.ackP50,ackP95:c.ackP95,ackP99:c.ackP99,ackMax:c.ackMax,parseP50:c.parseP50,parseP95:c.parseP95,serializationMs:r.serializationMs,
    step:r.steps,nodeRss:c.nodeRss,estimatedDoRequests:doRequestModel,encodedRowsAndAlarms:meteredWriteModel,
    timerGBSecondsProxy:measuredDuration,fullWallGBSeconds:ratio*.128}));
}

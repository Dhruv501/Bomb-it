import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {ResourceLedger} from "../resource-ledger.js";
import {admits,limits,roundHold,utcDay,vector} from "../resource-budget.js";

const db=new DatabaseSync(":memory:");
const storage={
  sql:{exec(sql,...values){
    const stmt=db.prepare(sql);
    const reads=stmt.columns().length>0;
    const rows=reads?stmt.all(...values):[];
    const changes=reads?0:stmt.run(...values).changes;
    return {toArray:()=>rows,rowsRead:rows.length,rowsWritten:Number(changes)};
  }},
  transactionSync(fn){
    db.exec("BEGIN IMMEDIATE");
    try{const result=fn();db.exec("COMMIT");return result;}
    catch(error){db.exec("ROLLBACK");throw error;}
  }
};
const policy=limits({BUDGET_WRITES:"10000"});
const zero=vector();
assert.ok(admits(policy,zero,vector(0,0,0,0,7900)));
assert.ok(admits(policy,vector(0,0,0,0,7000),vector(0,0,0,0,500)));
assert.equal(admits(policy,vector(0,0,0,0,7000),vector(0,0,0,0,501)),false);
assert.equal(admits(policy,vector(0,0,0,0,8000),zero),false);
const midnight=Date.UTC(2026,10,26);
let now=midnight-1000;
let ledger=new ResourceLedger(storage,policy,()=>now);
const a="1234567",b="1234568",c="1234569";
const until=now+120000;
assert.ok(ledger.create(a,until).ok);
assert.ok(ledger.create(b,until).ok);
assert.ok(ledger.advance(a,1,until,vector(0,10,0,0,6000),vector(0,0,0,0,30)).ok);
assert.equal(ledger.advance(b,1,until,vector(0,10,0,0,2500),zero).ok,false);
assert.equal(ledger.advance(a,1,until,vector(0,10,0,0,9000),zero).cap[4],6000);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM budget_holds").get().n,2);
now+=2000;
ledger=new ResourceLedger(storage,policy,()=>now);
assert.equal(utcDay(now),utcDay(midnight));
assert.equal(ledger.advance(b,1,until,vector(0,10,0,0,2500),zero).ok,false);
assert.ok(ledger.release(a,1,vector(0,0,0,0,1200)).ok);
assert.equal(ledger.release(a,1,vector(0,0,0,0,1200)).ok,false);
assert.ok(ledger.advance(b,1,until,vector(0,10,0,0,2500),zero).ok);
assert.equal(db.prepare("SELECT day FROM budget_day").get().day,utcDay(now));
now=midnight-100;
assert.equal(ledger.advance(b,1,until,vector(0,10,0,0,9000),zero).cap[4],2500);
assert.equal(db.prepare("SELECT day FROM budget_day").get().day,utcDay(midnight));
now=until+1;
assert.ok(ledger.create(c,now+2000).ok);
const settled=JSON.parse(db.prepare("SELECT used FROM budget_day").get().used);
assert.ok(settled[4]>=3700 && settled[4]<4000);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM budget_holds").get().n,1);
assert.throws(()=>ledger.release(c,0,vector(0,0,-1,0,0)));
assert.equal(roundHold({duration:300,waves:7,intermission:8},3,1,true,policy),null);
db.close();
console.log("Passed SQLite ledger thresholds, idempotency, atomic grants, UTC rollover, restart and forfeiture.");

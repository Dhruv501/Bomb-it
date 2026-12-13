import {add,admits,coordinatorCost,lobbyHold,utcDay,validVector,vector} from "./resource-budget.js";

const parse=JSON.parse;
const encode=JSON.stringify;
export class ResourceLedger {
  constructor(storage,policy,clock=Date.now){
    this.storage=storage;
    this.sql=storage.sql;
    this.policy=policy;
    this.clock=clock;
    this.sql.exec("CREATE TABLE IF NOT EXISTS budget_day (id INTEGER PRIMARY KEY, day INTEGER, used TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS budget_holds (code TEXT PRIMARY KEY, epoch INTEGER, until INTEGER, cap TEXT)");
  }

  change(code,epoch,until,cap,reported,operation){
    if(!/^[A-F0-9]{7}$/.test(code) || !Number.isSafeInteger(epoch) || epoch<0 ||
      !Number.isSafeInteger(until) || !validVector(cap) || !validVector(reported))throw Error("Invalid resource ledger operation.");
    const now=this.clock();
    if(operation!=="release" && (until<=now || until>now+7200000))return {ok:false};
    return this.storage.transactionSync(()=>{
      let overhead=coordinatorCost;
      const query=(statement,...args)=>{
        const cursor=this.sql.exec(statement,...args);
        const rows=cursor.toArray();
        overhead=add(overhead,vector(0,0,0,cursor.rowsRead,cursor.rowsWritten));
        return rows;
      };
      const saved=query("SELECT day,used FROM budget_day WHERE id=1")[0];
      const day=Math.max(utcDay(now),saved?.day??0);
      let used=saved?.day===day?parse(saved.used):vector();
      const live=query("SELECT code,epoch,until,cap FROM budget_holds");
      let outstanding=vector();
      let prior;
      for(const row of live){
        row.cap=parse(row.cap);
        if(row.until<=now){
          used=add(used,row.cap);
          query("DELETE FROM budget_holds WHERE code=?",row.code);
        }else{
          outstanding=add(outstanding,row.cap);
          if(row.code===code)prior=row;
        }
      }
      const finish=result=>{
        used=add(add(used,overhead),vector(0,0,0,0,1));
        this.sql.exec("INSERT OR REPLACE INTO budget_day VALUES(1,?,?)",day,encode(used));
        console.log(encode({event:"resource_accounting",operation,ok:result.ok,reads:overhead[3],writes:overhead[4]+1}));
        return result;
      };
      if(operation==="release"){
        if(!prior || prior.epoch!==epoch)return finish({ok:false});
        used=add(used,reported);
        query("DELETE FROM budget_holds WHERE code=?",code);
        return finish({ok:true});
      }
      if(prior?.epoch===epoch)return finish({ok:true,epoch,until:prior.until,cap:prior.cap});
      if(operation==="create" ? prior || epoch!==0 : !prior || prior.epoch+1!==epoch)return finish({ok:false});
      const other=prior?outstanding.map((n,i)=>n-prior.cap[i]):outstanding;
      const settled=prior?add(used,reported):add(used,vector(1,0,0,0,0));
      if(!admits(this.policy,add(add(add(settled,other),overhead),vector(0,0,0,1,4)),cap))return finish({ok:false});
      used=settled;
      query("INSERT OR REPLACE INTO budget_holds VALUES(?,?,?,?)",code,epoch,until,encode(cap));
      return finish({ok:true,epoch,until,cap});
    });
  }
  create(code,until){return this.change(code,0,until,lobbyHold,vector(),"create");}
  advance(code,epoch,until,cap,used){return this.change(code,epoch,until,cap,used,"advance");}
  release(code,epoch,used){return this.change(code,epoch,0,vector(),used,"release");}
}

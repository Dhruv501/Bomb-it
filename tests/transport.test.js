import assert from "node:assert/strict";
import {httpTransport, soloTransport} from "../transport.js";

let requests=0;
const http=httpTransport(async (url, options)=>{
  requests++;
  assert.equal(url,"/room");
  assert.deepEqual(JSON.parse(options.body),{action:"state",code:"1234567",token:"test"});
  return {ok:true,json:async()=>({state:{mode:"online"}})};
});

for (const [index,difficulty] of ["easy","medium","hard"].entries()) {
  for (const arenaSize of ["normal","large"]) {
    let clock=1000;
    const solo=soloTransport(()=>clock);
    const initial=solo.dispatch({action:"solo",difficulty,arenaSize,botCount:index+1,name:"Pilot"}).state;
    assert.equal(initial.settings.difficulty,difficulty);
    assert.equal(initial.size,arenaSize==="normal"?11:17);
    assert.equal(initial.players.filter(player=>player.bot).length,index+1);
    const bomb=solo.dispatch({action:"bomb"}).state;
    assert.equal(bomb.bombs.length,1);
    clock+=1000;
    solo.setHidden(true);
    clock+=60000;
    assert.equal(solo.tick(),undefined);
    assert.equal(solo.time(),bomb.now+1000);
    solo.setHidden(false);
    clock+=1499;
    assert.ok(solo.tick().state.bombs.length);
    clock++;
    const result=solo.tick().state;
    assert.equal(result.players.find(player=>player.slot===result.you).alive,false);
    assert.ok(Object.keys(result.centers).length);
    assert.deepEqual(bomb.centers,{});
    assert.equal(bomb.bombs.length,1);
    if (index===0) {
      assert.equal(result.phase,"finished");
      clock+=1000;
      const rematch=solo.dispatch({action:"start"}).state;
      assert.equal(rematch.phase,"playing");
      assert.ok(rematch.players.every(player=>player.alive));
      assert.equal(rematch.bombs.length,0);
    }
    solo.dispatch({action:"leave"});
    clock+=10000;
    assert.equal(solo.tick(),undefined);
    const next=solo.dispatch({action:"solo",arenaSize,difficulty,botCount:index+1,sudden:true}).state;
    clock+=1100;
    const idle=solo.tick().state;
    assert.ok(idle.players.some((player,i)=>player.bot && (player.x!==next.players[i].x || player.y!==next.players[i].y)));
    clock+=180000;
    assert.ok(solo.tick().state.closedLayer>=1);
    solo.dispatch({action:"leave"});
  }
}
assert.equal(requests,0);
assert.equal((await http.dispatch({action:"state",code:"1234567",token:"test"})).state.mode,"online");
assert.equal(requests,1);
console.log("Passed Solo settings, idle bots and fuses, hidden-tab timing, sudden death, rematch, cleanup and HTTP transport isolation.");

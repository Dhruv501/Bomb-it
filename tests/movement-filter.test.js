import assert from "node:assert/strict";
import {movementFilter} from "../transport.js";

const filter=movementFilter();
const state={phase:"playing",startedAt:1,size:5,field:Array(25).fill(0),environment:{}};
const pilot={x:1,y:1,slot:0,alive:true};
const check=(move,time,expected,repeat=true)=>assert.equal(filter.suppress(state,pilot,move,time,repeat),expected,move);
state.field[5]=1;
check("left",0,false,false); // a rapid discrete turn bypasses stale position prediction
check("left",0,true);
check("left",350,true);
check("left",900,false); // bounded retry
check("down",910,false); // responsive direction change
pilot.x=0;
check("left",920,true); // no row wrap
pilot.x=1;
state.field[7]=2;
check("right",1000,false,false); // a fresh tap at a destructible tile is transmitted
check("right",1100,true);
check("right",1450,true);
check("right",1500,false);
state.field[7]=0;
check("right",1501,false); // immediately eligible when the obstacle disappears
state.bombs=[{tile:7}];
check("right",1510,false); // the server decides kick, pass and moving-bomb rules
state.bombs=[];
pilot.curseUntil=1999;
check("right",1520,false);
check("right",2000,false);
state.field[5]=1;
state.environment[6]={kind:"ice"};
check("left",2010,false); // forced movement may change the source before the command
state.environment[6]={kind:"conveyor"};
check("left",2020,false);
state.environment[6]={kind:"portal",exit:7};
check("left",2030,false);
delete state.environment[6];
pilot.alive=false;
check("left",2040,false);
pilot.alive=true;
check("left",2050,true);
check("right",2060,false);
filter.reset(); // reconnect invalidates previous retry records
check("left",2070,true);
state.startedAt=2;
check("left",2080,true);
assert.equal(filter.suppress(state,pilot,"remote",2090),false);
console.log("Passed movement suppression, invalidation, bounded retry and dynamic exclusions.");

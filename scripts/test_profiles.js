"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const schedule = require("./desktop");
const profiles = {T01:{model:"fast",effort:"medium"},T02:{model:"strong",effort:"high"}};

function setup() {
  const tasks=[
    {code:"T01",name:"T01-巡检",prompt:"检查文件完整性",times:["09:00"]},
    {code:"T02",name:"T02-分析",prompt:"分析异常原因",times:["17:00"]}
  ];
  const plan={root:"/project",zone:"Asia/Shanghai",total:2,tasks,offsetOK:true};
  const db=new Map(), writes=[];
  const now=Date.parse("2026-12-18T00:00:00Z");
  const io={
    plan:async()=>plan,projects:async()=>[{id:"p",path:plan.root}],ids:async()=>[...db.keys()],
    now:()=>now,next:schedule.nextSlot,
    automation:async req=>{
      if (req.mode==="view") return {...db.get(req.id)};
      const id=req.id||"id"+(db.size+1);
      const t=tasks.find(t=>t.name===req.name);
      writes.push(req);
      db.set(id,{...req,id,nextRunAt:schedule.nextSlot(t,now,plan.zone)});
      return {id};
    }
  };
  const run=(action,opts={})=>schedule({action,confirmed:true,zoneVerified:true,profiles,...opts},io);
  return {run,io,db,writes};
}

test("profiles register two paused tasks in one call and reuse them",async()=>{
  const {run,writes}=setup();
  const r=await run("register");
  assert.equal(r.ok,true,r.error);
  assert.deepEqual(writes.map(v=>[v.model,v.reasoningEffort,v.status]),
    [["fast","medium","PAUSED"],["strong","high","PAUSED"]]);
  assert.deepEqual(r.tasks.map(v=>[v.actualModel,v.actualReasoningEffort]),
    [["fast","medium"],["strong","high"]]);
  assert.equal((await run("register")).ok,true);
  assert.equal(writes.length,2);
});
test("profiles validate all requested tasks before any write",async()=>{
  const {run,writes}=setup();
  for (const invalid of [null,[],{T01:profiles.T01},{...profiles,T03:profiles.T02},
    {...profiles,T02:{model:"strong",effort:"fast"}},{...profiles,T02:{model:"",effort:"high"}}]) {
    assert.equal((await run("register",{profiles:invalid})).ok,false);
  }
  assert.equal((await run("register",{model:"fallback"})).ok,false);
  assert.equal(writes.length,0);
});
test("profiles detect drift and block register, resume and sync before writing",async()=>{
  const {run,db,writes}=setup();
  assert.equal((await run("register")).ok,true);
  db.get("id2").model="fast";
  db.get("id2").reasoningEffort="medium";
  for(const action of ["check","diff","register","resume","sync"]) {
    const r=await run(action,{codes:["T01","T02"]});
    assert.equal(r.ok,false);
    assert.deepEqual(r.tasks[1].diffs,["model","reasoningEffort"]);
    assert.equal(r.tasks[1].actualModel,"fast");
    assert.equal(r.tasks[1].expectedModel,"strong");
    assert.equal(r.tasks[1].actualReasoningEffort,"medium");
    assert.equal(r.tasks[1].expectedReasoningEffort,"high");
  }
  assert.equal(writes.length,2);
  db.get("id2").status="ACTIVE";
  assert.equal((await run("pause",{codes:["T02"]})).ok,true);
  assert.equal(db.get("id2").status,"PAUSED");
  assert.equal(db.get("id2").model,"fast");
  assert.equal(db.get("id2").reasoningEffort,"medium");
});
test("profiles stop the batch on unexpected model readback and return actual values",async()=>{
  const {run,io,db,writes}=setup();
  const invoke=io.automation;
  io.automation=async req=>{
    const reply=await invoke(req);
    if (req.mode==="create") db.get(reply.id).reasoningEffort="low";
    return reply;
  };
  const r=await run("register");
  assert.equal(r.ok,false);
  assert.equal(r.pending,"T01");
  assert.equal(r.needsRecheck,true);
  assert.equal(r.tasks[0].actualReasoningEffort,"low");
  assert.equal(writes.length,1);
});
test("profiles preserve legacy defaults and selective sync never changes the model",async()=>{
  const {run,db}=setup();
  assert.equal((await run("register",{profiles:undefined,model:"fast",codes:["T01"]})).ok,true);
  assert.equal(db.get("id1").reasoningEffort,"medium");
  db.get("id1").prompt="old";
  const r=await run("sync",{codes:["T01"]});
  assert.equal(r.ok,true,r.error);
  assert.equal(db.get("id1").model,"fast");
  assert.equal(db.get("id1").reasoningEffort,"medium");
  assert.equal(db.get("id1").prompt,"检查文件完整性");
});

test("Codex multi-part creation receipt and view card need a matching local configuration",async()=>{
  const {run,io,db,writes}=setup();
  const native=io.automation;
  io.automation=async req=>{
    if(req.mode==="view")return {content:[{type:"text",text:"Rendered automation card in the app."}]};
    const {id}=await native(req);
    return {content:[{type:"text",text:"Created a device-only automation."},
      {type:"text",text:JSON.stringify({automationId:id,status:req.status,mode:req.mode})}]};
  };
  io.snapshot=async id=>({...db.get(id),nextRunAt:undefined});
  const r=await run("register");
  assert.equal(r.ok,true,r.error);
  assert.deepEqual(r.tasks.map(t=>[t.source,t.next,t.status]),
    [["localConfig",null,"PAUSED"],["localConfig",null,"PAUSED"]]);
  assert.equal((await run("register")).changes.length,0);
  assert.equal((await run("resume")).ok,false);
  assert.equal(writes.length,2);
  io.snapshot=async id=>({...db.get(id),id:"unrelated"});
  assert.equal((await run("check")).ok,false);
  io.automation=async()=>({isError:true,content:[{type:"text",text:"Rendered automation card in the app."}]});
  io.snapshot=async id=>db.get(id);
  assert.equal((await run("check")).ok,false);
});

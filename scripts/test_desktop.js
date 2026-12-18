"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const schedule = require("./desktop");
const {nextSlot,manage} = schedule;
const clock=Date.parse("2026-12-14T13:45:00Z");
const tasks=[
  {code:"DOC1",name:"DOC1-巡检",prompt:"检查文件",times:["09:00"]},
  {code:"DOC2",name:"DOC2-监控",prompt:"检查状态",times:Array.from({length:24},(_,h)=>String(h).padStart(2,"0")+":15")},
  {code:"DOC3",name:"DOC3-汇总",prompt:"汇总变化",times:["17:00"]}
];
function setup() {
  const plan={root:"/project",zone:"Asia/Shanghai",total:26,tasks,offsetOK:true};
  const registry=new Map(), ops=[];
  const io={
    projects:async()=>({structuredContent:{projects:[{id:"p",path:"/project"}]}}),
    plan:async()=>plan,ids:async()=>[...registry.keys()],
    now:()=>clock,next:nextSlot,
    automation:async req=>{
      if (req.mode==="view") return {...registry.get(req.id)};
      assert(["create","update"].includes(req.mode));
      const id=req.id||"id"+(registry.size+1);
      ops.push([id,req.status]);
      const t=tasks.find(t=>t.name===req.name);
      registry.set(id,{...req,id,nextRunAt:nextSlot(t,clock,plan.zone)});
      return {automation:{id}};
    }
  };
  const run=(action,opts={})=>schedule({action,model:"test",confirmed:true,zoneVerified:true,...opts},io);
  return {io,registry,ops,run,plan};
}
async function registered(){
  const ctx=setup();
  const r=await ctx.run("register");
  assert.equal(r.ok,true,r.error);
  assert.equal(ctx.ops.length,tasks.length);
  assert(ctx.ops.every(([,s])=>s==="PAUSED"));
  ctx.ops.length=0;
  return ctx;
}
test("check and status remain read only",async()=>{
  const {ops,run}=setup();
  for(const action of ["check","status","diff"]) assert.equal((await run(action)).tasks[0].state,"missing");
  assert.equal(ops.length,0);
});
test("no authorization, no matching zone or no project never writes",async()=>{
  const {io,run,ops}=setup();
  assert(!(await run("register",{confirmed:false})).ok);
  assert(!(await run("register",{zoneVerified:false})).ok);
  io.projects=async()=>[{path:"/other",id:"p"}];
  assert(!(await run("register")).ok);
  io.projects=async()=>[{path:"/project",id:"p"},{path:"/project",id:"q"}];
  assert(!(await run("register")).ok);
  io.projects=async()=>({isError:true,content:[{text:"Mcp -32000"}]});
  assert.match((await run("register")).error,/-32000/);
  assert.equal(ops.length,0);
});
test("repeat register is idempotent and recognizes equivalent hourly rules",async()=>{
  const {run,ops,registry}=await registered();
  assert((await run("register")).ok);
  assert.equal(ops.length,0);
  const v=registry.get("id2");
  v.rrule="RRULE:FREQ=HOURLY;INTERVAL=1;BYMINUTE=15";
  assert((await run("check")).ok);
  v.rrule="FREQ=HOURLY;BYMINUTE=45";
  assert.equal((await run("diff")).tasks[1].state,"diff");
  assert(!(await run("resume")).ok);
});
test("cross-project, worktree, ambiguous and duplicate entries stop writes",async()=>{
  const {registry,run,ops}=await registered();
  const v=registry.get("id1");
  v.projectId="other";
  assert.equal((await run("resume")).tasks[0].state,"conflict");
  v.projectId="p";v.executionEnvironment="worktree";
  assert(!(await run("sync",{codes:["DOC1"]})).ok);
  v.executionEnvironment="local";registry.set("copy",{...v,id:"copy"});
  assert.equal((await run("register")).tasks[0].state,"duplicate");
  assert.equal(ops.length,0);
});
test("sync is selective, only paused items and preserves settings",async()=>{
  const {registry,run,ops}=await registered();
  const v=registry.get("id3");
  v.model="other";v.prompt="changed";v.notificationPolicy=null;
  assert(!(await run("sync")).ok);
  assert(!(await run("register")).ok);
  v.status="ACTIVE";
  assert(!(await run("sync",{codes:["DOC3"]})).ok);
  v.status="PAUSED";
  assert((await run("sync",{codes:["DOC3"]})).ok);
  const w=registry.get("id3");
  assert.equal(w.model,"other");assert.equal(w.prompt,tasks[2].prompt);assert.equal(w.notificationPolicy,null);
  assert.deepEqual(ops,[["id3","PAUSED"]]);
});
test("incorrect next run blocks resume, missing next run on active tasks blocks it too",async()=>{
  const {registry,run,ops}=await registered();
  const v=registry.get("id3");
  for (const stamp of [clock-1,clock+60000,"2026-12-14 22:40"]) {
    v.nextRunAt=stamp;
    assert(!(await run("resume")).ok);
  }
  v.status="ACTIVE";v.nextRunAt=null;
  assert(!(await run("resume")).ok);
  assert.equal(ops.length,0);
});
test("failed activation after commit rechecks and rolls back, even on lost reply",async()=>{
  const {run,io,registry}=await registered();
  const invoke=io.automation;
  io.automation=async req=>{
    const r=await invoke(req);
    if(req.status==="ACTIVE" && req.id==="id3") throw Error("lost");
    return r;
  };
  const result=await run("resume");
  assert(!result.ok);
  assert.equal(result.rollback.length,3);
  assert([...registry.values()].every(v=>v.status==="PAUSED"));
});
test("partial pause and resume do not touch unrelated tasks",async()=>{
  const {run,ops}=await registered();
  assert((await run("resume")).ok);assert.equal(ops.length,tasks.length);
  assert((await run("pause",{codes:["DOC2"]})).ok);
  assert((await run("resume")).ok);
  assert.deepEqual(ops.slice(tasks.length),[["id2","PAUSED"],["id2","ACTIVE"]]);
});
test("failed resume preserves tasks active before request",async()=>{
  const {run,io,registry}=await registered();
  registry.get("id1").status="ACTIVE";
  const call=io.automation;
  io.automation=async req=>req.status==="ACTIVE" && req.id==="id3"?{isError:true}:call(req);
  const r=await run("resume");
  assert(!r.ok);assert.equal(registry.get("id1").status,"ACTIVE");
  assert.equal(registry.get("id2").status,"PAUSED");
});
test("create reply loss never retries; next registration reuses item",async()=>{
  const {run,ops,io}=setup();
  const call=io.automation;
  io.automation=async req=>{const r=await call(req); if(req.mode==="create") throw Error("lost");return r};
  assert.equal((await run("register")).pending,"DOC1");assert.equal(ops.length,1);
  io.automation=call;assert((await run("register")).ok);assert.equal(ops.length,tasks.length);
});
test("host adapter returns error without writes if project API is down",async()=>{
  const {plan}=setup();
  const calls=[];
  const r=await manage({root:"/project",skill:"/example",action:"check"},{
    exec_command:async q=>{calls.push(q.cmd);return {exit_code:0,output:JSON.stringify(plan)}},
    mcp__codex_app__list_projects:async()=>({isError:true,content:[{text:"-32000"}]})
  });
  assert.match(r.error,/-32000/);assert.equal(calls.length,1);assert.match(calls[0],/ plan --zone /);
});
test("host adapter requires history for a read-only audit",async()=>{
  const options={root:"/project",skill:"/example",action:"audit"};
  const calls=[];
  const host={exec_command:async q=>{calls.push(q.cmd);return {exit_code:0,output:'{"total":1}'}}};
  await assert.rejects(manage(options,host),/运行记录/);
  assert.equal(calls.length,0);
  const history={day:"2026-12-14",runs:[]};
  assert.deepEqual(await manage({...options,history},host),{total:1});
  assert.equal(calls.length,1);
  assert(calls[0].includes(JSON.stringify(history)));
  assert.match(calls[0],/ audit --zone /);
});
test("adapter + Python inventory, registration and journal use only a temporary project",async()=>{
  const fs=require("node:fs"), path=require("node:path"), os=require("node:os");
  const {spawnSync}=require("node:child_process");
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"jk-test-")));
  try {
    const skill=path.dirname(__dirname), projectId="fake-project";
    const home=path.join(root,"fake-home"), inv=path.join(home,"automations");
    fs.mkdirSync(inv,{recursive:true});fs.mkdirSync(path.join(root,"自动化"));
    const cfg={T01:{name:"示例",prompt:"本地复核 'sample'",times:["08:30","18:30"]}};
    fs.writeFileSync(path.join(root,"自动化","任务.json"),JSON.stringify(cfg));
    const db=new Map();
    const host={
      exec_command:async({cmd,workdir})=>{
        assert.equal(workdir,root);
        const p=spawnSync("/bin/bash",["-c",cmd],{cwd:root,env:{...process.env,CODEX_HOME:home,TZ:"Asia/Shanghai"},encoding:"utf8"});
        return {exit_code:p.status,output:p.stdout};
      },
      mcp__codex_app__list_projects:async()=>({projects:[{path:root,id:projectId}]}),
      mcp__codex_app__automation_update:async req=>{
        if(req.mode==="view")return {content:[{type:"text",text:JSON.stringify(db.get(req.id))}]};
        const id="only";
        if(req.mode==="create"){
          fs.mkdirSync(path.join(inv,id));
          fs.writeFileSync(path.join(inv,id,"automation.toml"),'version = 1\nid = "only"\nkind = "cron"\n');
        }
        db.set(id,{...req,id,nextRunAt:nextSlot(cfg.T01,Date.now(),"Asia/Shanghai")});
        return {id};
      }
    };
    const run=action=>manage({root,skill,action,model:"fake",confirmed:true,zoneVerified:true},host);
    const first=await run("register");
    assert(first.ok && first.recorded, JSON.stringify(first));
    assert.equal((await run("register")).changes.length,0);
    assert.equal((await run("resume")).tasks[0].status,"ACTIVE");
    assert.equal((await run("pause")).tasks[0].status,"PAUSED");
    assert(!fs.readFileSync(path.join(root,"运行","注册记录.md"),"utf8").includes("sample"));
  } finally {fs.rmSync(root,{force:true,recursive:true})}
});

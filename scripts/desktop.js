// The only effects are injected by the Codex host. This file also runs under Node in tests.
async function schedule(options, io) {
  "use strict";
  const {action, codes, model, effort = "medium", confirmed = false, zoneVerified = false} = options;
  const write = ["register", "sync", "pause", "resume"].includes(action);
  const report = {action, ok:false, changes:[], rollback:[], tasks:[]};
  const stop = reason => {throw new Error(reason)};
  const assert = (cond, msg) => {if (!cond) stop(msg)};
  const changed = [];
  const profiles = new Map();
  let plan, projectId, requested;
  const result = async (fn, label, viewId) => {
    let r;
    try {r = await fn()} catch {stop(label + "不可用，结果未确认")}
    if (!r || r.isError) {
      const code = /-32000/.test(JSON.stringify(r)) ? " (-32000)" : "";
      stop(label + "失败" + code + "，请先重新核对桌面状态");
    }
    if (r.structuredContent) return r.structuredContent;
    if (Array.isArray(r.content)) {
      const parts = r.content.filter(x=>x.type==="text");
      const data = [];
      for (const t of parts) {
        try { data.push(JSON.parse(t.text)) } catch {
          if (typeof t.text!=="string" || /^[\s]*[\[{]/.test(t.text))
            stop(label+"回执格式错误");
        }
      }
      if (data.length===1 && data[0] && typeof data[0]==="object") return data[0];
      if (!data.length && viewId && io.snapshot && parts.length===1 &&
          parts[0].text==="Rendered automation card in the app.") {
        const saved = await io.snapshot(viewId);
        return {...saved,fromSnapshot:true};
      }
      stop(label+"未返回可验证的结构化数据");
    }
    return r;
  };
  const native = p => result(()=>io.automation(p), "桌面任务 "+p.mode, p.mode==="view"?p.id:null);
  const view = async id => {
    const data = await native({mode:"view", id});
    const v = data.automation ?? data;
    assert(v.id===id && v.kind==="cron" && typeof v.name==="string", "任务回读不完整");
    return v;
  };
  const list = async () => {
    const ids = await io.ids();
    assert(Array.isArray(ids) && ids.every(id=>typeof id==="string" && id.length>0) &&
      new Set(ids).size===ids.length, "本机任务 ID 清单不可靠");
    const all = [];
    for (const id of ids) all.push(await view(id));
    return all;
  };
  const sameProject = v => {
    const paths = v.cwds ?? (v.cwd ? [v.cwd] : undefined);
    return (v.projectId!=null || paths!=null) &&
      (v.projectId==null || v.projectId===projectId) &&
      (!v.projectIds || (v.projectIds.length===1 && v.projectIds[0]===projectId)) &&
      (!paths || (Array.isArray(paths) && paths.length===1 && paths[0]===plan.root)) &&
      (!v.destination || v.destination==="local") && v.executionEnvironment==="local";
  };
  const csv = values => Array.from(new Set(values)).sort((a,b)=>a-b).join(",");
  function rule(task) {
    const hours = task.times.map(s=>Number(s.slice(0,2)));
    const minutes = task.times.map(s=>Number(s.slice(3)));
    return "FREQ=DAILY;BYHOUR="+csv(hours)+";BYMINUTE="+csv(minutes);
  }
  function canonical(s) {
    if (typeof s!=="string") return null;
    const fields = s.toUpperCase().replace(/^RRULE:/,"").split(";");
    const props = new Map();
    for (const field of fields) {
      const [k,v,...extra] = field.split("=");
      if (!v || extra.length || props.has(k)) return null;
      props.set(k,v);
    }
    if (props.get("INTERVAL")==="1") props.delete("INTERVAL");
    if (props.get("BYSECOND")==="0") props.delete("BYSECOND");
    if (props.get("FREQ")==="HOURLY" && !props.has("BYHOUR")) {
      props.set("FREQ","DAILY");
      props.set("BYHOUR",Array.from({length:24},(_,i)=>i).join(","));
    }
    if (props.size!==3 || props.get("FREQ")!=="DAILY") return null;
    for (const [k,max] of [["BYHOUR",23],["BYMINUTE",59]]) {
      const raw = props.get(k);
      if (!raw || !/^\d{1,2}(,\d{1,2})*$/.test(raw)) return null;
      const vals = raw.split(",").map(Number);
      if (vals.some(v=>v>max) || new Set(vals).size!==vals.length) return null;
      props.set(k,csv(vals));
    }
    return "FREQ=DAILY;BYHOUR="+props.get("BYHOUR")+";BYMINUTE="+props.get("BYMINUTE");
  }
  function tick(v,task) {
    const next = v.nextRunAt ?? v.nextRun ?? v.next_run_at;
    if (next == null) return null;
    if (typeof next==="string" && !/(?:Z|[+-]\d\d:\d\d)$/i.test(next)) return false;
    const dt = new Date(typeof next==="number" && next<1e11 ? next*1000 : next);
    const stamp = dt.getTime(), now = io.now();
    if (!Number.isFinite(stamp) || stamp<=now || dt.getUTCSeconds()!==0) return false;
    // The host provides the first expected local slot in UTC, from zoneinfo.
    const expected = io.next(task,now,plan.zone);
    return stamp===expected ? dt.toISOString() : false;
  }
  function row(t,all) {
    const pattern = new RegExp("(^|[^A-Za-z0-9_])"+t.code+"($|[^A-Za-z0-9_])");
    const hits = all.filter(v=>v.name===t.name || pattern.test(v.name) ||
      (typeof v.prompt==="string" && v.prompt===t.prompt));
    const base = {code:t.code,name:t.name,times:t.times};
    const expected = profiles.get(t.code);
    if (expected) {
      base.expectedModel=expected.model;
      base.expectedReasoningEffort=expected.effort;
    }
    if (!hits.length) return {...base,state:"missing"};
    if (hits.length>1) return {...base,state:"duplicate",count:hits.length};
    const v = hits[0];
    if (!sameProject(v) || (v.timezone && v.timezone!==plan.zone))
      return {...base,state:"conflict",id:v.id};
    base.actualModel=v.model ?? null;
    base.actualReasoningEffort=v.reasoningEffort ?? null;
    if (v.fromSnapshot) base.source="localConfig";
    const diffs = [];
    if (expected && v.model!==expected.model) diffs.push("model");
    if (expected && v.reasoningEffort!==expected.effort) diffs.push("reasoningEffort");
    if (v.name!==t.name) diffs.push("name");
    if (v.prompt!==t.prompt) diffs.push("prompt");
    if (canonical(v.rrule)!==rule(t)) diffs.push("times");
    if (diffs.includes("times")) {
      const c = canonical(v.rrule);
      if (c) {
        const [,hours,minutes]=c.split(";").map(x=>x.split("=")[1]);
        base.actualTimes=hours.split(",").flatMap(h=>minutes.split(",").map(m=>
          h.padStart(2,"0")+":"+m.padStart(2,"0")));
      } else base.actualTimes=null;
    }
    const next = tick(v,t);
    const incomplete = !["ACTIVE","PAUSED"].includes(v.status) || typeof v.prompt!=="string" ||
      !v.rrule || !v.model || !v.reasoningEffort || v.notificationPolicy===undefined;
    const state = incomplete?"unverified":diffs.length?"diff":
      next===false || (!next && v.status==="ACTIVE")?"noNext":"match";
    return {...base,id:v.id,status:v.status,state,diffs,next};
  }
  const canPause = r => ["match","noNext"].includes(r.state) ||
    (r.state==="diff" && r.diffs.every(k=>k==="model" || k==="reasoningEffort"));
  function sameVersion(v,w) {
    return ["id","name","prompt","rrule","model","reasoningEffort","notificationPolicy","status",
      "updatedAt","updated_at","timezone"].every(k=>v[k]===w[k]) && sameProject(w);
  }
  function payload(v,status) {
    return {mode:"update",id:v.id, kind:"cron",destination:"local",executionEnvironment:"local",
      projectId, name:v.name, prompt:v.prompt,rrule:v.rrule,model:v.model,reasoningEffort:v.reasoningEffort,
      notificationPolicy:v.notificationPolicy,status};
  }
  const taskFields = t=>({name:t.name,prompt:t.prompt,rrule:rule(t)});
  async function update(t, v, status, sync=false) {
    const old = await view(v.id);
    assert(sameVersion(v,old), t.code+" 在执行中有变化");
    assert(status!=="ACTIVE" || !old.fromSnapshot, "启用前缺少原生时间回读");
    const args = {...payload(v,status),...(sync?taskFields(t):{})};
    if (status==="ACTIVE") changed.push({t,v});
    report.pending = t.code;
    await native(args);
    const after = await view(v.id);
    const checked = row(t,[after]);
    assert(after.status===status && sameProject(after) && ["name","prompt","rrule","model",
      "reasoningEffort","notificationPolicy"].every(k=>k==="rrule" ?
       (args[k]===after[k] || (canonical(args[k]) && canonical(args[k])===canonical(after[k]))) :
       args[k]===after[k]) && (status==="PAUSED" || checked.state==="match"), t.code+" 写入后回读不符");
    report.changes.push({code:t.code,id:v.id,status});
    delete report.pending;
    return after;
  }
  try {
    assert(write || ["check","status","diff"].includes(action),"未知操作");
    assert(!write || confirmed===true,"未授权桌面写入");
    plan = await io.plan();
    assert(plan.tasks.length && plan.tasks.every(t=>/^[A-Za-z][A-Za-z0-9_]*$/.test(t.code)),
      "无效清单");
    report.root=plan.root; report.zone=plan.zone; report.total=plan.total;
    const data = await result(io.projects,"读取桌面项目");
    const projects = data.projects ?? data;
    assert(Array.isArray(projects) && !data.nextCursor && !data.hasMore,"项目列表不完整");
    const hit = projects.filter(p=>(p.path??p.cwd??p.rootPath??p.projectPath)===plan.root &&
      (!p.hostId || p.hostId==="local") && !p.isRemote);
    assert(hit.length===1 && (hit[0].id || hit[0].projectId) && !(hit[0].id && hit[0].projectId && hit[0].id!==hit[0].projectId), "未能唯一绑定本地目录");
    projectId = hit[0].id || hit[0].projectId;
    report.projectId=projectId;
    requested = codes===undefined ? plan.tasks : plan.tasks.filter(t=>codes.includes(t.code));
    assert(requested.length && (codes===undefined || (Array.isArray(codes) &&
      requested.length===codes.length)), "任务编号重复、为空或不在清单内");
    if (options.profiles!==undefined) {
      assert(model===undefined && options.effort===undefined, "分项配置不可与全局模型或强度混用");
      assert(options.profiles && typeof options.profiles==="object" && !Array.isArray(options.profiles),
        "profiles 必须按任务编号提供模型与推理强度");
      const efforts = ["none","minimal","low","medium","high","xhigh","max","ultra"];
      for (const [code,p] of Object.entries(options.profiles)) {
        assert(plan.tasks.some(t=>t.code===code), "模型配置含清单外编号");
        assert(p && typeof p.model==="string" && /^\S+$/.test(p.model) && efforts.includes(p.effort) &&
          Object.keys(p).every(k=>k==="model" || k==="effort"), code+" 模型或推理强度无效");
        profiles.set(code,{model:p.model,effort:p.effort});
      }
      for (const t of requested) assert(profiles.has(t.code), t.code+" 缺少模型配置");
    }
    let all = await list();
    report.tasks = requested.map(t=>row(t,all));
    const rows = report.tasks;
    assert(new Set(rows.filter(r=>r.id).map(r=>r.id)).size===rows.filter(r=>r.id).length,
      "一个桌面任务匹配多项");
    if (!write) {
      report.ok = plan.offsetOK && rows.every(r=>r.state==="match");
      if (!plan.offsetOK) report.error="本机时区不匹配";
      return report;
    }
    if (action!=="pause") assert(plan.offsetOK && zoneVerified===true,"请先核实电脑时区");
    if (action==="register") {
      assert(rows.every(r=>r.state==="match" || r.state==="missing"), "存在冲突或未核验项，保留原状");
      for (const [i,t] of requested.entries()) {
        if (row(t,all).state!=="missing") continue;
        const profile = profiles.get(t.code) ?? {model,effort};
        assert(typeof profile.model==="string" && profile.model.trim(), "需要桌面可用模型");
        all = await list();
        assert(row(t,all).state==="missing",t.code+" 已被并发创建，先重新检查");
        report.pending = t.code;
        const reply = await native({mode:"create",kind:"cron",destination:"local",executionEnvironment:"local",
          projectId,model:profile.model,reasoningEffort:profile.effort,
          notificationPolicy:"failed_runs_only",status:"PAUSED",...taskFields(t)});
        const created = reply.automation??reply;
        const id = created.id ?? created.automationId;
        assert(typeof id==="string" && id && !all.some(v=>v.id===id) &&
          (created.automationId===undefined || created.automationId===id) &&
          (created.status===undefined || created.status==="PAUSED") &&
          (created.mode===undefined || created.mode==="create"),"创建回执不符，请先查重");
        const item = await view(id);
        const checked = row(t,[item]);
        rows[i]=checked;
        assert(item.status==="PAUSED" && item.notificationPolicy==="failed_runs_only" &&
          item.model===profile.model && item.reasoningEffort===profile.effort && ["match","noNext"].includes(checked.state),
          t.code+" 新建后回读不符");
        report.changes.push({code:t.code,id,status:item.status});
        delete report.pending;
        all.push(item);
      }
    } else {
      if (action==="sync") {
        assert(codes && rows.every(r=>["diff","match"].includes(r.state) && r.status==="PAUSED" &&
          r.diffs.every(k=>k==="prompt" || k==="times")), "同步只接受明确编号且仅周期或提示词有差异的暂停项");
      } else if (action==="pause") {
        assert(rows.every(canPause), "暂停前需核对同名、同路径和周期");
      } else {
        assert(rows.every(r=>r.state==="match"),"启用前须全部核验");
        assert(rows.every(r=>r.source!=="localConfig" || r.next),
          "本机配置未提供下次时间，请在 Scheduled 核对并启用");
      }
      for (const [i,t] of requested.entries()) {
        const r=rows[i], v=all.find(x=>x.id===r.id);
        const status=["sync","pause"].includes(action)?"PAUSED":"ACTIVE";
        if (action==="sync" ? r.state==="diff" : r.status!==status)
          await update(t,v,status,action==="sync");
      }
    }
    const final = await list();
    report.tasks = requested.map(t=>row(t,final));
    assert(report.tasks.every((r,i)=>r.id===(rows[i].id??report.changes.find(c=>c.code===r.code)?.id) &&
      (r.state==="match" || (action==="pause" && canPause(r))) &&
      r.status===(action==="register" ? rows[i].status??"PAUSED" :
        ["pause","sync"].includes(action)?"PAUSED":"ACTIVE")), "最终回读未通过，重新查重核对");
    report.ok = true;
  } catch(e) {
    report.error=e.message;
    for (const {t,v} of changed.reverse()) {
      try {
        let cur=await view(v.id);
        if (cur.status==="ACTIVE") {
          assert(sameVersion({...v,status:"ACTIVE",updatedAt:cur.updatedAt,updated_at:cur.updated_at},cur),
            "内容已有变化");
          await native(payload(cur,"PAUSED"));
          cur=await view(v.id);
        }
        assert(cur.status==="PAUSED" && sameProject(cur),"回退未确认");
        report.rollback.push({code:t.code,status:"PAUSED"});
      } catch {report.rollback.push({code:t.code,status:"UNKNOWN"})}
    }
    if (write && (report.pending || report.changes.length)) report.needsRecheck=true;
  }
  return report;
}
if (typeof module !== "undefined") module.exports = schedule;

// Codex host adapter. Give it an absolute trusted skill folder and a separately selected project.
function nextSlot(task, now, zone) {
  const fmt = new Intl.DateTimeFormat("en-GB",{timeZone:zone,hourCycle:"h23",hour:"2-digit",minute:"2-digit"});
  const slots = new Set(task.times);
  for (let t=now-now%60000+60000; t<=now+27*3600000; t+=60000)
    if (slots.has(fmt.format(new Date(t)))) return t;
  return NaN;
}
async function manage(o,host) {
  const {skill,root,zone="Asia/Shanghai"}=o;
  if (![skill,root].every(x=>typeof x==="string" && x.startsWith("/") && !/[\r\n\0]/.test(x)))
    throw Error("需要绝对路径");
  const quote=s=>"'"+String(s).replace(/'/g,"'\\''")+"'";
  const run=async cmd=>{
    const response=await host.exec_command({cmd,workdir:root,max_output_tokens:60000});
    if (response.exit_code!==0 || response.session_id) throw Error("本地命令未正常结束，请单独核对清单或状态");
    try {return JSON.parse(response.output)} catch {throw Error("输出不完整，核对本地环境")}
  };
  const py="python3 -B "+quote(skill+"/scripts/schedule.py")+" ";
  if (o.action==="audit") {
    if (!o.history || !Array.isArray(o.history.runs)) throw Error("请先核实桌面运行记录");
    return run("printf '%s' "+quote(JSON.stringify(o.history))+" | "+py+"audit --zone "+quote(zone));
  }
  const io={
    plan:async()=>{
      const plan=await run(py+"plan --zone "+quote(zone));
      if(plan.root!==root) throw Error("请用项目真实路径");
      return plan;
    },
    ids:()=>run(py+"inventory"),
    snapshot:async id=>{
      if (!/^[\w-][\w.-]{0,254}$/.test(id)) throw Error("本机任务 ID 无效");
      const code="for py in python3 python3.14 python3.13 python3.12 python3.11; do "+
        "if \"$py\" -I -B -c 'import tomllib' 2>/dev/null; then exec \"$py\" -I -B "+
        quote(skill+"/scripts/schedule.py")+" snapshot --id "+quote(id)+"; fi; done; exit 2";
      try {return await run(code)} catch {throw Error("本机配置无法核验，请检查 Python 3.11+ 与任务归属")}
    },
    projects:()=>host.mcp__codex_app__list_projects({}),
    automation:p=>host.mcp__codex_app__automation_update(p),
    now:()=>Date.now(),next:nextSlot
  };
  const report=await schedule(o,io);
  if (o.confirmed===true && report.projectId && (report.changes.length || report.pending ||
      report.ok && ["register","pause","resume","sync"].includes(o.action))) {
    try {
      const receipt = {...report};
      delete receipt.error;
      await run("printf '%s' "+quote(JSON.stringify(receipt))+" | "+py+"record");
      report.recorded=true;
    } catch {report.recorded=false;report.receiptError="本地记录失败，核对桌面后单独补记，不要重复注册"}
  }
  return report;
}
if (typeof module !== "undefined") Object.assign(module.exports,{manage,nextSlot});

#!/usr/bin/env python3
"""Read-only helpers for local Codex schedules. No native task writes or remote calls."""
import argparse
from collections import Counter
from contextlib import ExitStack
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
from zoneinfo import ZoneInfo


def require(ok, message):
    if not ok:
        raise ValueError(message)


def unique(pairs):
    data = dict(pairs)
    require(len(data) == len(pairs), "JSON 有重复字段或编号")
    return data


def read_json(path):
    require(path.is_file() and not path.is_symlink() and path.stat().st_size < 1048576,
            "清单文件缺失、超限或使用符号链接")
    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)


def minute(t):
    require(isinstance(t, str) and re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", t),
            "时间应为 24 小时制 HH:MM")
    return int(t[:2])*60 + int(t[3:])


def times(row):
    if "times" in row:
        values = row["times"]
        require("first" not in row and "minutes" not in row and
                isinstance(values, list) and values, "请只提供一组非空时刻或周期")
        slots = [minute(t) for t in values]
        require(len(set(slots)) == len(slots), "任务内时刻重复")
    else:
        first, step = minute(row["first"]), row["minutes"]
        require(type(step) is int and 0 < step <= 1440 and 1440 % step == 0,
                "每日固定周期必须为整分钟且整除 1440")
        slots = [(first+i) % 1440 for i in range(0, 1440, step)]
    hours, mins = sorted({v//60 for v in slots}), sorted({v%60 for v in slots})
    require(len(hours)*len(mins) == len(slots), "单条周期会多跑，请拆成独立编号后再注册")
    return [f"{v//60:02}:{v%60:02}" for v in sorted(slots)]


def guard_prompt(prompt):
    require(isinstance(prompt, str) and 0 < len(prompt.strip()) <= 16000 and
            not re.search(r"(?i)(?:https?://\S*(?:/hook/|[?&](?:key|token|signature)=)|"
                          r"\b(?:bearer\s+|sk-[\w-]{12}|(?:api[_-]?key|password|secret|access[_-]?token)\s*[:=]))", prompt),
            "提示词缺失、过长或可能含凭据，已停止")


def make_plan(root, zone):
    require(not (root / "自动化").is_symlink(), "拒绝外部清单链接")
    data = read_json(root / "自动化/任务.json")
    require(isinstance(data, dict) and data and len(data) <= 200, "需要非空的编号到任务映射，至多 200 项")
    tz = ZoneInfo(zone)
    now = datetime.now(tz)
    local = now.astimezone()
    tasks = []
    names = set()
    allowed = {"first", "minutes", "name", "prompt", "times"}
    for code, row in data.items():
        require(re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}", code) and isinstance(row, dict),
                "编号须为字母开头的英文、数字或下划线")
        require(set(row) <= allowed, f"{code} 包含不支持的字段")
        name, slots = row["name"], times(row)
        require(isinstance(name, str) and name.strip() == name and 0 < len(name) <= 128
                and name.isprintable(), f"{code} 名称无效")
        prompt = row["prompt"]
        name = f"{code}-{name}"
        guard_prompt(prompt)
        require(name not in names, "全名重复")
        names.add(name)
        tasks.append(dict(code=code, name=name, times=slots, prompt=prompt))
    # Check winter and summer offsets too. Native tasks use the computer's timezone.
    offset_ok = all((now+timedelta(days=d)).astimezone().utcoffset() ==
                    (now+timedelta(days=d)).utcoffset() for d in (0, 91, 182, 273))
    return dict(root=str(root), zone=zone, tasks=tasks,
                total=sum(len(t["times"]) for t in tasks), offsetOK=offset_ok,
                localTime=local.isoformat(timespec="minutes"))


def inventory(home):
    """Read only header fields. Do not parse or return unrelated prompts."""
    base = home / "automations"
    require(base.is_dir() and not base.is_symlink(), "无法确认桌面任务清单，请在 Scheduled 核对")
    ids = []
    for sub in sorted(base.iterdir()):
        if sub.name.startswith(".") or (not sub.is_dir() and not sub.is_symlink()):
            continue
        p = sub / "automation.toml"
        require(not sub.is_symlink() and p.is_file() and not p.is_symlink(),
                "存在无法核对的任务目录")
        fields = {}
        with p.open("r", encoding="utf-8") as f:
            for _ in range(12):
                line = f.readline(1024).strip()
                if not line or line.startswith("#"):
                    continue
                m = re.fullmatch(r"""(kind|id|version)\s*=\s*(?:(["'])([\w.-]+)\2|[0-9]+)""", line)
                if not m:
                    break
                require(m[1] not in fields, "重复的任务头字段")
                fields[m[1]] = m[3]
                if "id" in fields and "kind" in fields:
                    break
        require(fields.get("id") == sub.name and fields.get("kind") in ("cron","heartbeat"),
                "无法可靠识别本地任务头，请用桌面端核对清单")
        if fields["kind"] == "cron":
            ids.append(sub.name)
    return ids


def snapshot(home, root, task_id):
    """Read one local Codex task when the native view only returns a card."""
    require(sys.version_info >= (3, 11), "snapshot 需要 Python 3.11+ 的 tomllib，已停止只读核对")
    import tomllib
    require(isinstance(task_id, str) and re.fullmatch(r"[\w-][\w.-]{0,254}", task_id),
            "snapshot 需要有效的任务 ID")
    require(home.is_absolute() and ".." not in home.parts and root.is_dir(), "无效的本机目录")
    require(os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY"),
            "当前系统无法安全读取本机任务")
    # Open each directory without following links, even if another process swaps a path.
    with ExitStack() as stack:
        parent = None
        for part in (*home.parts, "automations", task_id):
            parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, parent)
        fd = os.open("automation.toml", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size < 1048576,
                "任务文件缺失、超限或不是独立普通文件")
        with os.fdopen(fd, "rb", closefd=False) as f:
            raw = f.read(1048576)
        require(len(raw) == info.st_size and os.fstat(fd).st_mtime_ns == info.st_mtime_ns,
                "读取时任务有变化，请重新核对")
    data = tomllib.loads(raw.decode("utf-8"))
    require(type(data.get("version")) is int and data["version"] == 1 and
            data.get("id") == task_id and data.get("kind") == "cron" and
            isinstance(data.get("name"), str) and data["name"].strip(), "本机任务头不匹配")
    result = {key: data[key] for key in ("id", "kind", "name")}
    target = data.get("target")
    paths = data.get("cwds")
    require(isinstance(paths, list) and paths and all(isinstance(p, str) and Path(p).is_absolute()
            for p in paths), "本机任务的目录归属不明")
    current = root.resolve(strict=True)
    if all(Path(p).resolve() != current for p in paths):
        return result
    require(paths == [str(current)] and isinstance(target, dict) and target.get("type") == "project" and
            isinstance(target.get("project_id"), str) and target["project_id"].strip() and
            data.get("execution_environment") == "local" and data.get("destination", "local") == "local",
            "同目录任务的执行位置或项目归属不明")
    result.update(projectId=target["project_id"], cwds=data["cwds"])
    fields = {"prompt": "prompt", "status": "status", "rrule": "rrule", "model": "model",
              "reasoning_effort": "reasoningEffort", "notification_policy": "notificationPolicy",
              "execution_environment": "executionEnvironment", "timezone": "timezone",
              "destination": "destination", "updated_at": "updatedAt"}
    for key, field in fields.items():
        if key in data:
            require(type(data[key]) is (int if key == "updated_at" else str), "本机任务字段类型无效")
            result[field] = data[key]
    if "prompt" in result:
        guard_prompt(result["prompt"])
    return result


def audit_history(plan, history, now=None):
    """Compare one complete local day to sanitized desktop start records."""
    require(isinstance(history, dict) and set(history)=={"day","runs"} and
            isinstance(history["runs"],list), "需提供日期与逐次桌面运行记录")
    start = datetime.strptime(history["day"],"%Y-%m-%d").replace(tzinfo=ZoneInfo(plan["zone"]))
    end = start + timedelta(days=1)
    require(end.timestamp()-start.timestamp()==86400, "夏令时切换日请按桌面记录单独核实")
    expected = {(r["code"],slot) for r in plan["tasks"] for slot in r["times"]}
    counts, failed, late = Counter(), set(), set()
    for run in history["runs"]:
        require(isinstance(run,dict) and set(run)=={"code","slot","started","status"} and
                run["status"] in ("ok","failed","cancelled","running") and
                isinstance(run["code"],str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}",run["code"]),
                "历史记录缺字段、含多余字段或结果类型未知")
        key = (run["code"],run["slot"])
        due = start+timedelta(minutes=minute(key[1]))
        launched = datetime.fromisoformat(run["started"].replace("Z","+00:00"))
        require(launched.tzinfo is not None, "启动时间必须含 UTC 偏移")
        counts[key] += 1
        if run["status"]!="ok":
            failed.add(key)
        if not 0 <= launched.timestamp()-due.timestamp() <= 1200:
            late.add(key)
    complete = (time.time() if now is None else now) >= end.timestamp()+1200
    return dict(day=history["day"],zone=plan["zone"],windowComplete=complete,
                recorded=sum(counts.values()),expected=len(expected),
                missing=sorted(expected-counts.keys()), extra=sorted(counts.keys()-expected),
                duplicates=sorted(k for k,n in counts.items() if n>1),
                abnormal=sorted(failed),late=sorted(late),
                slotsOK=complete and counts==Counter(expected) and not failed and not late)


def record(root, report):
    require(report["root"] == str(root) and report["action"] in
            ("register","pause","resume","sync"), "只接受本项目管理记录")
    run = root / "运行"
    require(not run.is_symlink(), "拒绝写入链接")
    run.mkdir(mode=0o700,exist_ok=True)
    path = run / "注册记录.md"
    require(not path.is_symlink() and (not path.exists() or
            (path.is_file() and path.stat().st_nlink == 1)), "注册记录不是普通独立文件")
    def safe(item):
        return str(item).replace("|","｜").replace("\n"," ").replace("\r"," ").replace("`","'")[:240]
    now = datetime.now(ZoneInfo(report["zone"])).isoformat(timespec="seconds")
    verified = report.get("ok") is True
    rows = ["",f"## {now} · {report['action']} · "+("回读通过" if verified else "未完成，请重新核对"),
            "",safe(root)+" · "+safe(report["zone"]),"",
            "编号 | 任务 | 桌面 ID | 每日时刻 | 状态 | 下次执行（UTC） | 保存的模型 | 推理强度",
            "--- | --- | --- | --- | --- | --- | --- | ---"]
    ids = {v["code"]:v.get("id") for v in report["changes"]}
    for t in report["tasks"]:
        rows.append(" | ".join(map(safe,[t["code"], t["name"],t.get("id") or ids.get(t["code"]) or "未确认",
              ", ".join(t["times"]),t.get("status","未知") if verified else "待查",
              (t.get("next") or "未返回") if verified else "待查",
              (t.get("actualModel") or "未返回") if verified else "待查",
              (t.get("actualReasoningEffort") or "未返回") if verified else "待查"])))
    if not verified:
        rows.append("")
        if report.get("pending"):
            rows.append("结果待核对 "+safe(report["pending"]))
        for item in report["rollback"]:
            rows.append("回退 "+safe(item["code"])+" "+safe(item["status"]))
    fd = os.open(path, os.O_WRONLY|os.O_CREAT|os.O_APPEND|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd, "a", encoding="utf8") as f:
        f.write("\n".join(rows)+"\n")
    return {"recorded":True}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action",choices=("plan","inventory","snapshot","audit","record"))
    p.add_argument("--id",help="snapshot 只读核对的本机任务 ID")
    p.add_argument("--root",type=Path,default=Path.cwd())
    p.add_argument("--zone",default="Asia/Shanghai")
    args = p.parse_args()
    if args.action=="record":
        data = record(args.root.resolve(strict=True),json.load(sys.stdin,object_pairs_hook=unique))
    elif args.action in ("inventory", "snapshot"):
        home = Path(os.getenv("CODEX_HOME") or Path.home()/".codex")
        require(home.is_absolute(), "CODEX_HOME 必须为绝对路径")
        data = inventory(home) if args.action=="inventory" else snapshot(home, args.root, args.id)
    else:
        root = args.root.resolve(strict=True)
        plan = make_plan(root,args.zone)
        if args.action == "plan":
            data = plan
        else:
            data = audit_history(plan,json.load(sys.stdin,object_pairs_hook=unique))
    print(json.dumps(data,ensure_ascii=False,separators=(",",":")))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        message = str(e) if type(e) is ValueError else "读取失败，请检查路径、时区、JSON 与权限"
        print(message,file=sys.stderr)
        sys.exit(2)

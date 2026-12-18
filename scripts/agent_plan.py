#!/usr/bin/env python3
"""Translate reviewed tasks into native settings. No writes or model calls."""
import argparse
from datetime import datetime, timedelta
import json
import re
import sys
from zoneinfo import ZoneInfo

from schedule import guard_prompt, minute, require, times, unique


# The host model rates each task. These are starting choices, not equivalences.
LEVELS = {
    "simple": ("medium", "快速", "Flash", "low"),
    "standard": ("medium", "均衡", "Flash", "high"),
    "complex": ("high", "极致", "Pro", "high"),
}


def timing(row, now):
    if "at" in row:
        require(not {"times", "first", "minutes"} & row.keys(), "单次和周期不能混用")
        start = datetime.strptime(row["at"], "%Y-%m-%d %H:%M").replace(tzinfo=now.tzinfo)
        require(start > now, "单次时间必须在未来")
        slots = [start.strftime("%H:%M")]
    else:
        slots = times(row)
        candidates = [now.replace(hour=minute(s)//60, minute=minute(s)%60,
                                  second=0, microsecond=0) for s in slots]
        start = min(d if d > now else d+timedelta(days=1) for d in candidates)
    require(start.replace(fold=0).utcoffset() == start.replace(fold=1).utcoffset(),
            "起始时间受夏令时切换影响，请人工复核")
    return start, slots


def harness_rule(start, slots, once):
    rule = "FREQ=DAILY"
    if once:
        rule += ";COUNT=1"
    elif len(slots) > 1:
        # times() has already checked that the cross product adds no extra runs.
        hours = sorted({minute(s)//60 for s in slots})
        mins = sorted({minute(s)%60 for s in slots})
        rule += ";BYHOUR="+",".join(map(str, hours))+";BYMINUTE="+",".join(map(str, mins))
    return f"DTSTART;TZID={start.tzinfo.key}:{start:%Y%m%dT%H%M%S}\nRRULE:{rule}"


def prepare(agent, tasks, now, choices=(), free_model=None):
    require(agent in ("codex", "workbuddy", "harness"), "未知客户端")
    require(isinstance(tasks, dict) and 0 < len(tasks) <= 200, "需提供 1 至 200 项任务")
    require(all(isinstance(v, str) and v.strip() and v == v.strip() and v.isprintable()
                for v in choices), "无效的可选模型")
    require(free_model is None or (agent == "workbuddy" and free_model in choices),
            "限免候选必须来自 WorkBuddy 当前任务选择器")
    result = {"agent":agent, "zone":now.tzinfo.key, "tasks":[], "draft":True}
    if agent == "codex":
        result.update(manifest={}, profiles={})
    seen = set()
    for code, row in tasks.items():
        require(re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}", code) and isinstance(row, dict),
                "编号或任务格式错误")
        require(row.keys() <= {"name","prompt","difficulty","at","times","first","minutes","model","effort"},
                f"{code} 有未识别字段，不可忽略")
        name, prompt, level = row["name"], row["prompt"], row["difficulty"]
        require(isinstance(name, str) and name.isprintable() and name.strip()==name and
                0 < len(name) <= (120 if agent=="harness" else 128), f"{code} 名称无效")
        guard_prompt(prompt)
        require(name not in seen and level in LEVELS, f"{code} 重名或难度无效")
        seen.add(name)
        effort, mode, family, thinking = LEVELS[level]
        start, slots = timing(row, now)
        once = "at" in row
        task = dict(code=code, difficulty=level, start=start.strftime("%Y-%m-%d %H:%M"),
                    times=slots, repeat="单次" if once else "每天")
        if agent == "codex":
            require(not once, "Codex 当前脚本仅支持每日任务")
            model = row.get("model", choices[0] if choices else None)
            effort = row.get("effort", effort)
            require(model in choices and not re.search(r"\s", model), f"{code} 需核实 Codex 模型")
            require(effort in ("none","minimal","low","medium","high","xhigh","max","ultra"),
                    f"{code} 推理强度无效")
            result["profiles"][code] = dict(model=model, effort=effort)
            result["manifest"][code] = dict(name=name, prompt=prompt, times=slots)
        elif agent == "workbuddy":
            require("effort" not in row, f"{code} 需在任务界面单独确认思考强度")
            model = row.get("model", free_model if level=="simple" and free_model else mode)
            require(model in choices, f"{code} 候选未出现在 WorkBuddy 任务选择器")
            require(len(slots)==1, f"{code} WorkBuddy 多时刻请先在原生界面核对，不自动拆分")
            task["form"] = dict(name=name, prompt=prompt, model=model, permission="默认权限")
        else:
            require("model" not in row and "effort" not in row,
                    f"{code} Harness 定时工具无法保证逐任务选模")
            task["suggestion"] = dict(family=family, effort=thinking, persisted=False)
            task["schedule_create"] = dict(title=name, prompt=prompt, target="new",
                                           rrule=harness_rule(start, slots, once))
        result["tasks"].append(task)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", choices=("codex","workbuddy","harness"))
    parser.add_argument("--zone", default="Asia/Shanghai")
    parser.add_argument("--choice", action="append", default=[], help="已核实的可选模型或模式，可重复")
    parser.add_argument("--free-model", help="优先用于简单任务的已核实限免模型")
    args = parser.parse_args()
    try:
        data = json.load(sys.stdin, object_pairs_hook=unique)
        print(json.dumps(prepare(args.agent, data, datetime.now(ZoneInfo(args.zone)),
                                 args.choice, args.free_model), ensure_ascii=False))
    except (ValueError, TypeError, KeyError, OverflowError) as e:
        print(str(e) if type(e) is ValueError else "检查输入 JSON、必填字段和时区", file=sys.stderr)
        sys.exit(2)

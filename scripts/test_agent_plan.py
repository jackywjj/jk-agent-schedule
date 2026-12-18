"""Offline adapter checks. No desktop state, files or network needed."""
from datetime import datetime
import unittest
from zoneinfo import ZoneInfo

from agent_plan import prepare


class AgentPlanTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 18, 9, 15, tzinfo=ZoneInfo("Asia/Shanghai"))
        self.a = dict(name="日报巡检", prompt="只读检查日报是否齐全", times=["09:00"], difficulty="simple")
        self.b = dict(name="异常归因", prompt="对照七日报告，标出反例", times=["17:00"], difficulty="complex")
        self.tasks = {"T01":self.a, "T02":self.b}

    def test_codex_batch(self):
        self.b["model"] = "strong"
        r = prepare("codex", self.tasks, self.now, ["fast","strong"])
        self.assertEqual(r["profiles"], {"T01":dict(model="fast",effort="medium"),
                                         "T02":dict(model="strong",effort="high")})
        self.assertEqual(set(r["manifest"]["T01"]), {"name","prompt","times"})
        self.assertEqual(r["tasks"][0]["start"], "2026-12-19 09:00")
        self.assertEqual(r["tasks"][1]["start"], "2026-12-18 17:00")
        with self.assertRaises(ValueError):
            prepare("codex", self.tasks, self.now, ["fast"])

    def test_workbuddy(self):
        labels = ["快速","均衡","极致","限免候选"]
        r = prepare("workbuddy", self.tasks, self.now, labels, "限免候选")
        self.assertEqual([t["form"]["model"] for t in r["tasks"]], ["限免候选","极致"])
        self.assertTrue(all(t["form"]["permission"]=="默认权限" for t in r["tasks"]))
        self.a["model"] = "快速"
        self.assertEqual(prepare("workbuddy", self.tasks, self.now, labels,
                                 "限免候选")["tasks"][0]["form"]["model"], "快速")
        with self.assertRaises(ValueError):
            prepare("workbuddy", self.tasks, self.now, ["快速"])

    def test_harness_timing_and_no_fake_model_settings(self):
        self.a.pop("times")
        self.a["at"] = "2026-12-28 10:05"
        self.b["times"] = ["09:05","09:35","17:05","17:35"]
        a,b = prepare("harness", self.tasks, self.now)["tasks"]
        self.assertFalse(a["suggestion"]["persisted"])
        self.assertEqual(set(a["schedule_create"]), {"title","prompt","target","rrule"})
        self.assertEqual(a["schedule_create"]["target"], "new")
        self.assertEqual(a["schedule_create"]["rrule"],
                         "DTSTART;TZID=Asia/Shanghai:20261228T100500\nRRULE:FREQ=DAILY;COUNT=1")
        self.assertTrue(b["schedule_create"]["rrule"].endswith("BYHOUR=9,17;BYMINUTE=5,35"))
        self.b["effort"] = "high"
        with self.assertRaises(ValueError):
            prepare("harness", self.tasks, self.now)

    def test_invalid_inputs(self):
        for change in [dict(at="2026-12-19 09:00"),dict(times=["09:00","18:30"]),
                       dict(prompt="api_key=example"),dict(difficulty="unknown"),dict(active=True)]:
            with self.assertRaises(ValueError):
                prepare("harness", {"T01":dict(self.a, **change)}, self.now)
        self.a.pop("times")
        self.a["at"] = "2026-12-18 09:00"
        with self.assertRaises(ValueError):
            prepare("harness", self.tasks, self.now)


if __name__ == "__main__":
    unittest.main()

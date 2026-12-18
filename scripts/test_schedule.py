"""Isolated tests. Only a temporary project and simulated histories are used."""
import json
from pathlib import Path
import tempfile
import unittest

from schedule import audit_history, make_plan, times, guard_prompt, inventory, record, unique


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.config = self.root/"自动化/任务.json"
        self.config.parent.mkdir()
        self.zone = "Asia/Shanghai"

    def test_generic(self):
        self.config.write_text(json.dumps({"D01":dict(name="早报",prompt="本地检查",times=["17:00","09:00"])}))
        p=make_plan(self.root,self.zone)
        self.assertEqual(p["tasks"][0]["times"],["09:00","17:00"])
        self.assertEqual(p["tasks"][0]["name"],"D01-早报")
        self.assertEqual(p["total"],2)

    def test_generic_history(self):
        self.config.write_text(json.dumps({"D01":dict(name="检查",prompt="本地检查",times=["09:00","15:00"])}))
        p=make_plan(self.root,self.zone)
        records={"day":"2024-02-29","runs":[dict(code="D01",slot=t,started="2024-02-29T"+t+":12+08:00",status="ok")
                                         for t in ["09:00","15:00"]]}
        self.assertTrue(audit_history(p,records,now=1900000000)["slotsOK"])
        records["runs"][1]=records["runs"][0].copy()
        records["runs"][1]["status"]="failed"
        a=audit_history(p,records,now=1900000000)
        self.assertFalse(a["slotsOK"])
        self.assertEqual(a["missing"],[("D01","15:00")])
        self.assertEqual(a["duplicates"],a["abnormal"])
        self.assertEqual(a["recorded"],2)

    def test_bad_periods(self):
        for t in [dict(first="24:00",minutes=60),dict(first="00:00",minutes=True),
                  dict(first="12:00",minutes=7),dict(times=["00:05","00:05"]),
                  dict(times=["09:00","13:30"]),dict(times=["09:00"],minutes=10)]:
            with self.assertRaises(ValueError):
                times(t)
        self.assertEqual(times(dict(first="23:15",minutes=720)),["11:15","23:15"])

    def test_untrusted_inputs(self):
        with self.assertRaises(ValueError):
            json.loads('{"A":1,"A":2}',object_pairs_hook=unique)
        for s in ["","API_KEY=example","https://example.org/hook/demo","secret: demo"]:
            with self.assertRaises(ValueError):
                guard_prompt(s)

    def test_inventory(self):
        for name,kind in [("a","heartbeat"),("b","cron")]:
            entry=self.root/"automations"/name
            entry.mkdir(parents=True)
            (entry/"automation.toml").write_text(f'version = 1\nid = "{name}"\nkind = "{kind}"\nprompt = "demo"')
        self.assertEqual(inventory(self.root),["b"])
        (self.root/"automations/b/automation.toml").write_text("version = 1\n")
        with self.assertRaises(ValueError):
            inventory(self.root)

    def test_record_is_append_only(self):
        report=dict(root=str(self.root),action="register",zone=self.zone,ok=True,
                    changes=[],tasks=[dict(code="D01",name="早报",times=["10:30"],prompt="omit")])
        record(self.root,report)
        path=self.root/"运行/注册记录.md"
        a=path.read_text()
        self.assertNotIn("omit",a)
        record(self.root,report)
        self.assertTrue(path.read_text().startswith(a))
        self.assertEqual(path.read_text().count("D01"),2)
        path.rename(path.with_suffix(".bak"))
        path.symlink_to(path.with_suffix(".bak"))
        with self.assertRaises(ValueError):
            record(self.root,report)


if __name__ == "__main__":
    unittest.main()

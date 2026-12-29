import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
spec = importlib.util.spec_from_file_location("telegram_update", SCRIPTS / "telegram-update.py")
tg = importlib.util.module_from_spec(spec)
with patch.object(sys, "path", [str(SCRIPTS), *sys.path]):
    spec.loader.exec_module(tg)


class TelegramUpdateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root / "deploy"
        self.state.mkdir(mode=0o700)
        self.old = self.root / "old"
        self.old.mkdir()
        (self.old / "package.json").write_text('{"version":"0.4.0"}')
        (self.state / "current").symlink_to(self.old)
        self.sha = "a"*40
        self.op = {"revision":self.sha, "previousRevision":"b"*40, "guarded":True,
                   "repo":str(self.old), "reference":"v0.4.1", "previousPath":str(self.old),
                   "service":{"wasActive":True,"runtimeCwd":str(self.old),"properties":{"MainPID":"44"}}}
        for mod, key, val in [(tg,"ROOT",self.root),(tg,"STATE",self.state),(tg,"SOURCE",self.old),
                              (tg,"STATUS",self.state / "telegram-update.json"),
                              (tg,"stable",Mock(return_value=("v0.4.1","release"))),
                              (tg.upgrade,"select_saved_operation", Mock(return_value=None)),
                              (tg.upgrade,"canonical_origin",Mock(return_value=True)),
                              (tg.upgrade,"build_plan",Mock(return_value=self.op))]:
            p = patch.object(mod, key, val)
            p.start()
            self.addCleanup(p.stop)

    def test_requires_newer_stable_and_trusted_origin(self):
        self.assertTrue(tg.plan(Mock())[1]["available"])
        tg.stable.return_value = ("v0.3.9", "older")
        self.assertFalse(tg.plan(Mock())[1]["available"])
        tg.upgrade.canonical_origin.return_value = False
        with self.assertRaises(ValueError):
            tg.plan(Mock())

    def test_never_resumes_interrupted_upgrade(self):
        tg.upgrade.select_saved_operation.return_value = {"phase":"activating"}
        with self.assertRaises(ValueError):
            tg.plan(Mock())
        tg.upgrade.build_plan.assert_not_called()

    def test_withdrawn_confirmation_cannot_install_other_commit(self):
        with patch.object(tg.upgrade, "prepare_candidate") as prepare, self.assertRaises(ValueError):
            tg.install(Mock(), "c"*40)
        prepare.assert_not_called()

    def test_ignores_stale_ack_and_cleans_up(self):
        ack = self.state / "update-ready.json"
        request = self.state / "update-request.json"
        ack.write_text('{"pid":44,"nonce":"older"}')
        with patch.object(tg.time, "sleep", side_effect=TimeoutError), self.assertRaises(TimeoutError):
            with tg.drain(44):
                self.fail("stale ack")
        self.assertFalse(request.exists())
        self.assertFalse(ack.exists())

    def test_validate_drain_and_rollback(self):
        candidate = self.root / "candidate"
        candidate.mkdir()
        (candidate/"package.json").write_text('{"version":"0.4.1"}')
        def respond(_):
            request = json.loads((self.state / "update-request.json").read_text())
            self.assertEqual(request["pid"], 1234)
            tg.upgrade.write_json(self.state / "update-ready.json", {"nonce":request["nonce"],"pid":1234})
        with patch.object(tg.upgrade,"prepare_candidate",return_value=candidate), \
             patch.object(tg.upgrade,"prepared",return_value=True), \
             patch.object(tg.upgrade,"runtime_process_pid",return_value=1234), \
             patch.object(tg.time, "sleep", side_effect=respond), \
             patch.object(tg.upgrade,"apply_operation",return_value={"phase":"rolled_back"}) as apply:
            ok, text = tg.install(Mock(), self.sha)
            self.assertFalse(ok)
            self.assertIn("restored",text)
            apply.assert_called_once()
            self.assertFalse((self.state/"update-request.json").exists())

    def test_old_marker_alone_cannot_bypass_build(self):
        (self.old / ".blackdog-release-tested").write_text(self.sha)
        with patch.object(tg.upgrade, "git_revision", return_value=self.sha), patch.object(tg.upgrade, "run",return_value=Mock(stdout="")):
            self.assertFalse(tg.upgrade.prepared(self.old,self.sha))
            (self.old / ".blackdog-build-tested").write_text("v2:"+self.sha)
            self.assertFalse(tg.upgrade.prepared(self.old,self.sha))
            (self.old / "dist").mkdir()
            (self.old / "dist/index.js").touch()
            self.assertTrue(tg.upgrade.prepared(self.old,self.sha))

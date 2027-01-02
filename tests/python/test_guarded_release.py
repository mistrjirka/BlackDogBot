import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

MODULE_PATH = Path(__file__).resolve().parents[2] / "scripts" / "guarded-release.py"
spec = importlib.util.spec_from_file_location("blackdog_guard", MODULE_PATH)
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class JournalReadinessTests(unittest.TestCase):
    unit = "blackdogbot.service"
    invocation = "a" * 32
    other_invocation = "b" * 32
    ready = guard.DAEMON_READY_PROTOCOL + "\n" + guard.TELEGRAM_READY_PROTOCOL[0]

    def journal(self, entries, user_log="", unreadable=False):
        def read(argv, *, timeout):
            self.assertEqual(timeout, 10)
            self.assertEqual(argv[0], "journalctl")
            if argv[1] == "--user":
                return subprocess.CompletedProcess(argv, 0, user_log)
            self.assertEqual(argv[1], "--system")
            if unreadable:
                raise subprocess.CalledProcessError(1, argv)
            matches = dict(arg.split("=", 1) for arg in argv if arg.startswith("_"))
            since = int(argv[argv.index("--since") + 1][1:])
            allowed = {arg.split("=", 1)[1] for arg in argv if arg.startswith("MESSAGE=")}
            self.assertIn(guard.DAEMON_READY_PROTOCOL, allowed)
            self.assertIn(guard.TELEGRAM_READY_PROTOCOL[0], allowed)
            msgs = [line for entry in entries if entry["timestamp"] >= since
                    and all(entry.get(k) == v for k, v in matches.items())
                    for line in entry["MESSAGE"].splitlines() if line in allowed]
            return subprocess.CompletedProcess(argv, 0, "\n".join(msgs))
        return read

    def entry(self, **overrides):
        entry = {"_SYSTEMD_USER_UNIT": self.unit, "_UID": str(os.getuid()),
                 "_SYSTEMD_INVOCATION_ID": self.invocation, "timestamp": 110,
                 "MESSAGE": self.ready}
        entry.update(overrides)
        return entry

    def test_failure_report_uses_scoped_markers_when_user_journal_empty(self):
        marker = json.dumps(self.entry(MESSAGE=guard.DAEMON_READY_PROTOCOL))
        for first in (subprocess.CompletedProcess([], 0, ""), PermissionError()):
            with self.subTest(first=first), tempfile.TemporaryDirectory() as state, patch.object(
                    guard, "run", side_effect=[first, subprocess.CompletedProcess([], 0, marker)]) as run:
                log = guard.save_journal(self.unit, Path(state), "failed", 100.5)
                self.assertEqual(log.read_text(), marker)
                args = run.call_args.args[0]
                self.assertIn("_SYSTEMD_USER_UNIT=" + self.unit, args)
                self.assertIn("_UID=" + str(os.getuid()), args)
                self.assertIn("MESSAGE=" + guard.DAEMON_READY_PROTOCOL, args)
                self.assertIn("@100", args)
                self.assertIn("--output-fields=MESSAGE,_SYSTEMD_INVOCATION_ID", args)

    def test_user_journal_does_not_need_fallback(self):
        with patch.object(guard, "run", side_effect=self.journal([], user_log=self.ready)) as run:
            self.assertTrue(guard.has_readiness(self.unit, self.invocation, 100))
        self.assertEqual(run.call_count, 1)

    def test_volatile_system_journal_can_supply_both_markers(self):
        with patch.object(guard, "run", side_effect=self.journal([self.entry()])):
            self.assertTrue(guard.has_readiness(self.unit, self.invocation, 100))

    def test_fallback_rejects_unrelated_or_older_logs(self):
        cases = [
            self.entry(_SYSTEMD_USER_UNIT="other.service"),
            self.entry(_UID=str(os.getuid() + 1)),
            self.entry(_SYSTEMD_INVOCATION_ID=self.other_invocation),
            self.entry(timestamp=99),
            {k: v for k, v in self.entry().items() if k != "_UID"},
        ]
        for entry in cases:
            with self.subTest(entry=entry), patch.object(guard, "run", side_effect=self.journal([entry])):
                self.assertFalse(guard.has_readiness(self.unit, self.invocation, 100))

    def test_unreadable_or_partial_fallback_is_not_ready(self):
        with patch.object(guard, "run", side_effect=self.journal([self.entry()], unreadable=True)):
            self.assertFalse(guard.has_readiness(self.unit, self.invocation, 100))
        telegram = self.entry(MESSAGE=guard.TELEGRAM_READY_PROTOCOL[0])
        with patch.object(guard, "run", side_effect=self.journal([telegram], user_log=guard.DAEMON_READY_PROTOCOL)):
            self.assertFalse(guard.has_readiness(self.unit, self.invocation, 100))


class GuardedReleaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name)
        self.data = self.state / "data"
        self.data.mkdir()
        # Activation looks for the real Docker updater in the user's home,
        # even when the release state and bot data are temporary.
        containers = patch.object(guard, "update_docker_services", return_value={"status": "simulated"})
        self.container_updates = containers.start()
        self.addCleanup(containers.stop)
        data_check = patch.object(guard, "validate_service_data_directory")
        data_check.start()
        self.addCleanup(data_check.stop)
        current_service = patch.object(guard, "service_state", return_value=("active", 44))
        current_service.start()
        self.addCleanup(current_service.stop)
        cwd_check = patch.object(guard, "service_runtime_cwd", return_value=None)
        cwd_check.start()
        self.addCleanup(cwd_check.stop)
        def staged_start(unit, old_pid, data_dir, approval, *, timeout=75, restart=True):
            # This fixture simulates the process boundary. Dedicated protocol
            # tests exercise durable commit/release and invocation checks.
            result = guard.restart_and_probe(unit, old_pid, timeout=timeout)
            if result[0]:
                accepted = {**approval, "status": "committed", "runtimePid": 123,
                            "invocationId": "c" * 32}
                guard.write_atomic(guard.activation_file(data_dir), json.dumps(accepted))
                guard.write_atomic(data_dir / "deploy/activation-release.json", json.dumps(accepted))
            return result
        staged = patch.object(guard, "guarded_start_and_probe", side_effect=staged_start)
        staged.start()
        self.addCleanup(staged.stop)
        (self.state / "releases").mkdir()
        (self.state / "reports").mkdir()
        self.old_sha = "1" * 40
        self.new_sha = "2" * 40
        self.old = self.state / "releases" / self.old_sha
        self.new = self.state / "releases" / self.new_sha
        for directory, revision in ((self.old, self.old_sha), (self.new, self.new_sha)):
            directory.mkdir()
            (directory / ".blackdog-release-tested").write_text(revision)
        (self.state / "current").symlink_to(self.old)
        cli = self.new / "src/migrations/cli.ts"
        cli.parent.mkdir(parents=True)
        cli.write_text("// test candidate")
        migrations = patch.object(guard, "migration_command", return_value={
            "protocolVersion": 1, "backupProtocolVersion": 1, "activationProtocolVersion": 1, "backupReady": True, "needsMigration": False,
            "status": "unchanged", "transactionId": None,
        })
        migrations.start()
        self.addCleanup(migrations.stop)
        stopped = patch.object(guard, "stop_and_verify")
        stopped.start()
        self.addCleanup(stopped.stop)
        backups = patch.object(guard, "create_verified_backup", side_effect=lambda release, data, destination: {
            "protocolVersion": 1, "status": "verified", "backupPath": str(destination),
            "manifestSha256": "a" * 64, "fileCount": 0, "totalBytes": 0,
        })
        backups.start()
        self.addCleanup(backups.stop)

    def test_restore_clears_the_failed_candidates_start_limit(self):
        with patch.object(guard, "run") as command, patch.object(guard, "health", return_value=True):
            self.assertTrue(guard.restart_and_probe("test.service", 42)[0])
        self.assertEqual([call.args[0] for call in command.call_args_list], [
            ["systemctl", "--user", "reset-failed", "test.service"],
            ["systemctl", "--user", "restart", "test.service"],
        ])

    def test_atomic_switch_and_previous_release_remains(self):
        guard.point_to(self.state / "current", self.new)
        self.assertEqual((self.state / "current").resolve(), self.new)
        self.assertTrue(self.old.exists())
        self.assertTrue(self.new.exists())

    def test_activation_recovers_original_release_and_preserves_candidate(self):
        attempts = []
        def restart(_unit, _pid, timeout=75):
            attempts.append(True)
            return (False, 111.0) if len(attempts) == 1 else (True, 112.0)

        with patch.object(guard, "service_state", return_value=("active", 444)), \
             patch.object(guard, "restart_and_probe", side_effect=restart), \
             patch.object(guard, "notify"), \
             patch.object(guard, "save_journal", return_value=self.state / "reports" / "failed.log"):
            healthy = guard.activate(self.state, "blackdogbot.service", self.new_sha, None, timeout=3, data_dir=self.data)
        self.assertFalse(healthy)
        self.assertEqual(len(attempts), 2)
        self.assertEqual((self.state / "current").resolve(), self.old)
        self.assertTrue(self.new.exists())
        last = json.loads((self.state / "reports" / "latest.json").read_text())
        self.assertEqual(last["status"], "rolled_back")
        self.assertEqual(last["failed_revision"], self.new_sha)
        self.assertEqual(last["restored_revision"], self.old_sha)

    def test_success_changes_live_pointer_once(self):
        with patch.object(guard, "service_state", return_value=("active", 444)), \
             patch.object(guard, "restart_and_probe", return_value=(True, 111.0)) as restart, \
             patch.object(guard, "notify"):
            healthy = guard.activate(self.state, "blackdogbot.service", self.new_sha, None, timeout=3, data_dir=self.data)
        self.assertTrue(healthy)
        restart.assert_called_once()
        self.container_updates.assert_called_once_with(self.state, None)
        self.assertEqual((self.state / "current").resolve(), self.new)
        self.assertTrue(self.old.exists())
        self.assertEqual(json.loads((self.state / "reports" / "latest.json").read_text())["status"], "healthy")

    def test_docker_update_results_are_reported_after_healthy_app(self):
        with patch.object(guard,"service_state",return_value=("active",444)), \
             patch.object(guard,"restart_and_probe",return_value=(True,111.0)), \
             patch.object(guard,"update_docker_services",return_value={"searxng":"CONTAINER_DEPLOY_STATUS searxng healthy","scrapling":"failed:CalledProcessError"}) as updates, \
             patch.object(guard,"notify"):
            result=guard.activate(self.state,"blackdogbot.service",self.new_sha,None,timeout=3,data_dir=self.data)
        self.assertTrue(result)
        updates.assert_called_once()
        report=json.loads((self.state/"reports/latest.json").read_text())
        self.assertEqual(report["status"],"healthy")
        self.assertEqual(report["container_updates"]["scrapling"],"failed:CalledProcessError")

    def test_skip_container_updates_keeps_app_healthy(self):
        with patch.object(guard,"service_state",return_value=("active",444)), \
             patch.object(guard,"restart_and_probe",return_value=(True,111.0)), \
             patch.object(guard,"update_docker_services") as updates, \
             patch.object(guard,"notify"):
            result=guard.activate(self.state,"blackdogbot.service",self.new_sha,None,timeout=3,update_containers=False,data_dir=self.data)
        self.assertTrue(result)
        updates.assert_not_called()

    def test_refuses_activation_without_pretested_candidate(self):
        (self.new / ".blackdog-release-tested").unlink()
        with self.assertRaisesRegex(RuntimeError, "passing tests"):
            guard.activate(self.state, "blackdogbot.service", self.new_sha, None, data_dir=self.data)
        self.assertEqual((self.state / "current").resolve(), self.old)

    def test_atomic_report_and_recovery_metadata(self):
        dest = guard.report(self.state, {"status": "bootstrap_reverted", "unit": "blackdogbot.service"})
        self.assertTrue(dest.is_file())
        self.assertEqual(dest.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads((self.state / "reports" / "latest.json").read_text())["status"], "bootstrap_reverted")

if __name__ == "__main__":
    unittest.main()

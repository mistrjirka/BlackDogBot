import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

class WebInstall(unittest.TestCase):
    def test_existing_install_opt_in_is_additive(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            originals = ["config.yaml","mcp-servers.json","sessions/old.json","web/password"]
            for name in originals:
                p = root/name
                p.parent.mkdir(parents=True,exist_ok=True)
                p.write_text("unchanged")
            cmd = ["python3",str(ROOT/"scripts/web-chat.py"),"--data-dir",temp]
            for _ in range(2):
                subprocess.run(cmd,check=True,capture_output=True)
            self.assertEqual((root/"web-chat.json").stat().st_mode & 0o777,0o600)
            for opts in (["--host","0.0.0.0"],["--port","7012"]):
                self.assertNotEqual(subprocess.run(cmd+opts,capture_output=True).returncode,0)
            for name in originals:
                self.assertEqual((root/name).read_text(),"unchanged")

    def test_legacy_install_is_not_fresh(self):
        with tempfile.TemporaryDirectory() as temp:
            legacy = Path(temp)/".betterclaw/config.yaml"
            legacy.parent.mkdir()
            legacy.write_text("unchanged")
            script = (ROOT/"install.sh").read_text().split('main "$@"')[0]
            p = subprocess.run(["bash","-c",script+"\npreflight_fresh_install"],env={**os.environ,"HOME":temp},capture_output=True)
            self.assertNotEqual(p.returncode,0)
            self.assertEqual(legacy.read_text(),"unchanged")

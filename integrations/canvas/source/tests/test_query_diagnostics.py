"""在临时日志目录运行只读查询命令，不启动应用或连接模型平台。"""
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "tools" / "query_diagnostics.py"


class DiagnosticsQueryTests(unittest.TestCase):
    def setUp(self):
        self.base_time = datetime.now(timezone.utc) - timedelta(minutes=5)

    def when(self, minutes):
        return (self.base_time + timedelta(minutes=minutes)).isoformat()

    def run_cli(self, *arguments, env=None):
        return subprocess.run(
            [sys.executable, str(SCRIPT), *arguments],
            capture_output=True, text=True, cwd=tempfile.gettempdir(),
            env={**os.environ, **(env or {})}, timeout=10,
        )

    def write_events(self, folder):
        records = [
            {"timestamp": self.when(0), "level": "INFO",
             "event": "request.completed", "request_id": "req-old",
             "canvas_id": "canvas-A", "status": 200},
            {"timestamp": self.when(2), "level": "ERROR",
             "event": "request.failed", "request_id": "req-failed",
             "canvas_id": "canvas-A", "status": 500, "duration_ms": 25},
            {"timestamp": self.when(3), "level": "ERROR",
             "event": "request.failed", "request_id": "req-other",
             "canvas_id": "canvas-B", "status": 500},
        ]
        (Path(folder) / "events.jsonl.1").write_text(
            json.dumps(records[0]) + "\n", encoding="utf-8")
        (Path(folder) / "events.jsonl").write_text(
            "\n".join(json.dumps(item) for item in records[1:]) + "\n",
            encoding="utf-8")

    def test_command_is_usable_outside_project_working_directory(self):
        result = self.run_cli("--help")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--request-id", result.stdout)
        self.assertIn("--json", result.stdout)

    def test_json_output_applies_filters_and_keeps_logs_unchanged(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_events(folder)
            before = {p.name: p.read_bytes() for p in Path(folder).iterdir()}
            result = self.run_cli("--log-dir", folder, "--canvas-id", "canvas-A",
                                  "--since", self.when(1), "--level", "error",
                                  "--status", "500", "--json")
            self.assertEqual(result.returncode, 0, result.stderr)
            records = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual([item["request_id"] for item in records], ["req-failed"])
            self.assertEqual({p.name: p.read_bytes() for p in Path(folder).iterdir()}, before)

    def test_environment_directory_and_limit_include_rotated_events(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_events(folder)
            result = self.run_cli("--limit", "2", "--json", env={"JUBAO_LOG_DIR": folder})
            self.assertEqual(result.returncode, 0, result.stderr)
            records = [json.loads(line) for line in result.stdout.splitlines()]
            self.assertEqual([item["request_id"] for item in records], ["req-other", "req-failed"])
            result = self.run_cli("--log-dir", folder, "--request-id", "req-old", "--json")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)["request_id"], "req-old")

    def test_human_output_contains_correlation_fields_on_one_line(self):
        with tempfile.TemporaryDirectory() as folder:
            self.write_events(folder)
            result = self.run_cli("--log-dir", folder, "--request-id", "req-failed")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(len(result.stdout.splitlines()), 1)
            for value in ("ERROR", "request.failed", "req-failed", "canvas-A", "500", "25"):
                self.assertIn(value, result.stdout)

    def test_missing_directory_returns_error_without_creating_it(self):
        with tempfile.TemporaryDirectory() as folder:
            absent = Path(folder) / "尚未启用"
            result = self.run_cli("--log-dir", str(absent), "--json")
            self.assertEqual(result.returncode, 1)
            self.assertFalse(absent.exists())
            self.assertEqual(result.stdout, "")
            self.assertIn("日志目录", result.stderr)
            self.assertNotIn("Traceback", result.stderr)

    def test_query_does_not_create_bytecode_or_other_project_files(self):
        with tempfile.TemporaryDirectory() as folder:
            project = Path(folder)
            (project / "tools").mkdir()
            log_dir = project / "diagnostic-logs"
            log_dir.mkdir()
            self.write_events(log_dir)
            shutil.copyfile(SCRIPT, project / "tools" / "query_diagnostics.py")
            shutil.copyfile(ROOT / "diagnostics.py", project / "diagnostics.py")
            before = {str(p.relative_to(project)): p.read_bytes() for p in project.rglob("*") if p.is_file()}
            env = dict(os.environ)
            env.pop("PYTHONDONTWRITEBYTECODE", None)
            result = subprocess.run([sys.executable, str(project / "tools" / "query_diagnostics.py"),
                                     "--log-dir", str(log_dir), "--json"],
                                    env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            after = {str(p.relative_to(project)): p.read_bytes() for p in project.rglob("*") if p.is_file()}
            self.assertEqual(set(after), set(before))
            self.assertEqual(after, before)

    def test_empty_query_keeps_json_output_empty(self):
        with tempfile.TemporaryDirectory() as folder:
            result = self.run_cli("--log-dir", folder, "--json")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, "")
            self.assertIn("没有", result.stderr)

    def test_invalid_limit_and_time_return_usage_error(self):
        with tempfile.TemporaryDirectory() as folder:
            for arguments in (("--limit", "0"), ("--limit", "501"),
                              ("--since", "昨天"),
                              ("--since", "2026-09-10T00:00:00Z", "--until", "2026-09-09T00:00:00Z")):
                with self.subTest(arguments=arguments):
                    result = self.run_cli("--log-dir", folder, *arguments)
                    self.assertEqual(result.returncode, 2)
                    self.assertIn("参数", result.stderr)
                    self.assertNotIn("Traceback", result.stderr)


if __name__ == "__main__":
    unittest.main()

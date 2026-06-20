import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
import main  # noqa: E402


SID = "019ed113-7bd6-7a81-b2ff-04984c987eed"


class ResumeTargetTests(unittest.TestCase):
    def test_codex_resume_target_uses_raw_cwd_and_resume_command(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            codex_dir = root / ".codex"
            session_dir = codex_dir / "sessions" / "2026" / "06" / "18"
            session_dir.mkdir(parents=True)
            project = root / "project"
            project.mkdir()
            (session_dir / f"rollout-2026-06-18T00-00-00-{SID}.jsonl").write_text(
                '{"type":"session_meta","payload":{"cwd":"' + str(project) + '"}}\n',
                encoding="utf-8",
            )
            old = main.CODEX_DIR
            try:
                main.CODEX_DIR = codex_dir
                target = main._build_resume_target(SID, "codex", [
                    {"id": SID, "agent": "codex", "project": "alias-name"}
                ])
            finally:
                main.CODEX_DIR = old

        self.assertTrue(target["supported"])
        self.assertEqual(target["kind"], "terminal")
        self.assertEqual(target["cwd"], str(project))
        self.assertEqual(target["command"], ["codex", "resume", SID])
        self.assertIn("open_terminal", target["capabilities"])

    def test_claude_resume_target_uses_resume_flag(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            claude_dir = root / ".claude"
            project = root / "claude-project"
            project.mkdir()
            session_file = claude_dir / "projects" / "-tmp-claude-project" / f"{SID}.jsonl"
            session_file.parent.mkdir(parents=True)
            session_file.write_text(
                '{"type":"user","cwd":"' + str(project) + '","message":{"role":"user","content":"hi"}}\n',
                encoding="utf-8",
            )
            old = main.CLAUDE_DIR
            try:
                main.CLAUDE_DIR = claude_dir
                target = main._build_resume_target(SID, "claude", [
                    {"id": SID, "agent": "claude", "project": str(project)}
                ])
            finally:
                main.CLAUDE_DIR = old

        self.assertTrue(target["supported"])
        self.assertEqual(target["cwd"], str(project))
        self.assertEqual(target["command"], ["claude", "--resume", SID])

    def test_resume_target_rejects_unknown_agent(self):
        target = main._build_resume_target("s1", "gemini", [
            {"id": "s1", "agent": "gemini", "project": "/tmp/project"}
        ])

        self.assertFalse(target["supported"])
        self.assertEqual(target["reason_code"], "agent_not_supported")
        self.assertEqual(target["capabilities"], [])

    def test_open_resume_terminal_writes_fixed_command_file(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            calls = []
            old_data_dir = main.data_dir
            old_platform = main.sys.platform
            old_run = main._subprocess.run
            try:
                main.data_dir = lambda: root
                main.sys.platform = "darwin"
                main._subprocess.run = lambda args, check=False: calls.append((args, check))
                target = {
                    "supported": True,
                    "kind": "terminal",
                    "cwd": str(root),
                    "command": ["codex", "resume", SID],
                    "capabilities": ["copy_command", "open_terminal"],
                }
                result = main._open_resume_terminal(target)
            finally:
                main.data_dir = old_data_dir
                main.sys.platform = old_platform
                main._subprocess.run = old_run

            self.assertTrue(result["ok"])
            self.assertTrue(calls)
            self.assertEqual(calls[0][0][:3], ["open", "-a", "Terminal"])
            script = Path(calls[0][0][3])
            self.assertTrue(script.exists())
            body = script.read_text(encoding="utf-8")
            self.assertIn(f"cd {root}", body)
            self.assertIn(f"exec codex resume {SID}", body)

    def test_open_resume_endpoint_is_loopback_only(self):
        class Client:
            host = "192.168.1.2"

        class Request:
            client = Client()

        async def fake_sessions(fresh=False):
            return []

        old = main.get_sessions_cached
        try:
            main.get_sessions_cached = fake_sessions
            with self.assertRaises(Exception) as ctx:
                asyncio.run(main.open_session_resume_terminal(SID, "codex", Request()))
        finally:
            main.get_sessions_cached = old

        self.assertEqual(getattr(ctx.exception, "status_code", None), 403)


if __name__ == "__main__":
    unittest.main()

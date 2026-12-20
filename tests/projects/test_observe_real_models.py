"""Parser/false-positive regression tests. Synthetic data is NOT real E2E proof.

The separate baseline-1160-receipt.json is the actual installed-app observation.
"""
import argparse
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import sys
import contextlib
import io

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "testing"))
import observe_real_models as observer


class ObserverRegressionTests(unittest.TestCase):
    def test_begin_requires_explicit_workspace_marker_and_report_directory(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            observer.parser().parse_args(["begin"])
        args = observer.parser().parse_args(["begin", "--workspace", "fixture-workspace", "--marker", "UNIQUE", "--output", "reports"])
        self.assertEqual(args.workspace, "fixture-workspace")
        self.assertEqual(args.marker, "UNIQUE")
        self.assertEqual(args.output, Path("reports"))

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.profile = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)

    def event(self, kind, payload):
        return {"kind": kind, "payload": payload, "runId": "run_fixture", "seq": 1}

    def semantic(self, event_type, raw):
        return self.event("evidence.added", {"kind": "stream_json", "content": json.dumps({"schema": "codevalanche.harness_semantic_event.v1", "harnessId": "codex", "eventType": event_type, "raw": raw})})

    def summarize(self, events, contexts=None):
        with patch.object(observer, "cli_turn_contexts", return_value=contexts or []):
            return observer.run_summary("run_fixture", events, "codex:gpt-6-luna", ":danger-full-access", self.profile, "FIXTURE")

    def test_queued_message_cannot_count_as_real_model_or_answer(self):
        result = self.summarize([self.event("inbox.delivered", {"answer": "done"})])
        for key in ("nativeRunStarted", "externalModelRequest", "providerEntered", "completedNativeFinalAnswer", "completedNativeCommandWithOutputAndAnswer", "runFinished"):
            self.assertFalse(result["checks"][key], key)

    def test_async_question_card_does_not_count_as_answer(self):
        item = {"type": "agentMessage", "id": "q1", "phase": "final_answer", "text": "Approve this?", "delivery": "async", "questions": [{"title": "Approval"}]}
        result = self.summarize([self.semantic("turn/completed", {"threadId": "th", "turn": {"id": "t", "status": "completed", "error": None, "items": [item]}})])
        self.assertTrue(result["checks"]["nativeTurnCompleted"])
        self.assertFalse(result["checks"]["completedNativeFinalAnswer"])

    def test_command_requires_success_output_and_same_completed_answer_turn(self):
        def command(turn, code=0, output="proof"):
            return self.semantic("item/completed", {"threadId": "th", "turnId": turn, "item": {"id": "cmd", "type": "commandExecution", "command": "read file", "status": "completed", "exitCode": code, "aggregatedOutput": output}})
        finish = self.semantic("turn/completed", {"threadId": "th", "turn": {"id": "t", "status": "completed", "error": None, "items": [{"id": "a", "type": "agentMessage", "phase": "final_answer", "text": "Answer"}]}})
        self.assertTrue(self.summarize([command("t"), finish])["checks"]["completedNativeCommandWithOutputAndAnswer"])
        for cmd in (command("other-turn"), command("t", 1), command("t", 0, "")):
            self.assertFalse(self.summarize([cmd, finish])["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_preprepare_permission_does_not_override_effective_cli_context(self):
        req = self.event("tool.requested", {"capabilityId": "external_agent.run", "input": {"nativePermission": {"value": "codevalanche:harness-default"}}})
        full = [{"context": {"sandbox_policy": {"type": "danger-full-access"}, "approval_policy": "never", "model": "gpt-6-luna"}}]
        readonly = [{"context": {"sandbox_policy": {"type": "read-only"}, "approval_policy": "on-request", "model": "gpt-6-luna"}}]
        self.assertTrue(self.summarize([req], full)["checks"]["effectiveCliPermissionMatches"])
        self.assertFalse(self.summarize([req], readonly)["checks"]["effectiveCliPermissionMatches"])
        self.assertFalse(self.summarize([req])["checks"]["effectiveCliPermissionMatches"])

    def test_tail_ignores_partial_line_until_completed_and_detects_truncation(self):
        path = self.profile / "events.jsonl"
        path.write_bytes(b'{"kind":"before"}\n')
        tail = observer.Tail(path, path.stat().st_size)
        with path.open("ab") as f:
            f.write(b'{"kind":"after"')
        tail.read()
        self.assertEqual(tail.events, [])
        with path.open("ab") as f:
            f.write(b'}\n')
        tail.read()
        self.assertEqual(len(tail.events), 1)
        self.assertEqual(tail.events[0]["kind"], "after")
        path.write_bytes(b'')
        with self.assertRaisesRegex(ValueError, "truncated"):
            tail.read()

    def test_profile_cannot_be_selected_as_report_output(self):
        with self.assertRaisesRegex(ValueError, "outside the live profile"):
            observer.assert_report_output(self.profile / "reports", self.profile)

    def test_redaction_and_user_history_projection(self):
        value = observer.clean({"apiKey": "unsafe", "message": "Bearer abcdef sk-abcdefghijklmnop1234", "input_tokens": 100})
        self.assertEqual(value["apiKey"], "[REDACTED]")
        self.assertNotIn("abcdefghijklmnop1234", value["message"])
        self.assertEqual(value["input_tokens"], 100)
        e = self.semantic("item/completed", {"item": {"type": "userMessage", "content": [{"text": "earlier private history"}]}})
        self.assertNotIn("earlier private history", json.dumps(observer.source_projection(e)))


if __name__ == "__main__":
    unittest.main()

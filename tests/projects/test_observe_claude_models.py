"""Synthetic parser regressions only; never evidence of live model success."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "testing"))
import observe_real_models as observer


class ClaudeEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.profile = Path(self.temp.name)
        self.model = "claude:claude-haiku-5-5"
        self.choice = {"driverId": "anthropic-cli", "harnessId": "claude-code", "modelId": "claude-haiku-5-5", "connectionId": "fixture-account"}
        self.events = []
        self.add("run.started", {"engine": {"selectedModelId": self.model, "modelChoice": self.choice}})
        self.add("tool.requested", {"capabilityId": "external_agent.run", "input": {"selectedModelId": self.model, "modelChoice": self.choice, "nativePermission": {"value": "bypassPermissions"}, "prompt": "FIXTURE"}})
        self.add("tool.provider_entered", {"capabilityId": "external_agent.run"})
        self.frame({"type": "system", "subtype": "init", "session_id": "session-fixture", "model": "haiku", "permissionMode": "bypassPermissions"})
        self.frame({"type": "assistant", "session_id": "session-fixture", "parent_tool_use_id": None, "message": {"id": "message-one", "model": "claude-haiku-5-5", "content": [{"type": "tool_use", "id": "tool-one", "name": "Bash", "input": {"command": "read fixture"}}]}})
        self.frame({"type": "user", "session_id": "session-fixture", "parent_tool_use_id": None, "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tool-one", "is_error": False, "content": "actual fixture output"}]}})
        self.frame({"type": "result", "subtype": "success", "session_id": "session-fixture", "is_error": False, "num_turns": 2, "result": "Final fixture answer", "modelUsage": {"claude-haiku-5-5": {"inputTokens": 10, "outputTokens": 20}}})
        self.add("run.finished", {})

    def add(self, kind, payload):
        self.events.append({"runId": "run_fixture", "seq": len(self.events) + 1, "kind": kind, "payload": copy.deepcopy(payload)})

    def frame(self, frame):
        self.add("evidence.added", {"kind": "stream_json", "content": json.dumps(frame)})

    def change_frame(self, index, change):
        frame = json.loads(self.events[index]["payload"]["content"])
        change(frame)
        self.events[index]["payload"]["content"] = json.dumps(frame)

    def summary(self):
        return observer.run_summary("run_fixture", self.events, self.model, "bypassPermissions", self.profile, "FIXTURE")

    def test_actual_init_resolved_model_joined_tool_and_root_result_required(self):
        result = self.summary()
        self.assertTrue(all(result["checks"].values()), result["checks"])
        self.assertEqual(result["finalAnswers"][0]["text"], "Final fixture answer")
        self.assertNotIn("exitCode", result["commands"][0], "Claude tool_result has no numeric process exit code; do not invent one")

    def test_preprepare_full_access_is_not_effective_permission_proof(self):
        self.change_frame(3, lambda j: j.update(permissionMode="default"))
        self.assertFalse(self.summary()["checks"]["effectiveCliPermissionMatches"])

    def test_missing_init_cannot_claim_permission_or_harness(self):
        self.events.pop(3)
        result = self.summary()
        self.assertFalse(result["checks"]["effectiveCliPermissionMatches"])
        self.assertFalse(result["checks"]["nativeHarnessMatches"])

    def test_alias_without_resolved_provider_model_is_insufficient(self):
        self.change_frame(4, lambda j: j["message"].update(model="haiku"))
        self.change_frame(6, lambda j: j.update(modelUsage={"haiku": {"inputTokens": 10}}))
        self.assertFalse(self.summary()["checks"]["effectiveCliModelMatches"])

    def test_wrong_resolved_model_or_account_fails(self):
        self.change_frame(4, lambda j: j["message"].update(model="claude-sonnet-5-5"))
        self.assertFalse(self.summary()["checks"]["effectiveCliModelMatches"])
        self.events[1]["payload"]["input"]["modelChoice"]["connectionId"] = "different-account"
        self.assertFalse(self.summary()["checks"]["inputModelMatches"])

    def test_orphan_failed_empty_and_cross_session_tool_results_do_not_count(self):
        original = copy.deepcopy(self.events)
        for patch in ({"tool_use_id": "orphan"}, {"is_error": True}, {"content": ""}):
            with self.subTest(patch=patch):
                self.events = copy.deepcopy(original)
                self.change_frame(5, lambda j: j["message"]["content"][0].update(patch))
                self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])
        self.events = original
        self.change_frame(5, lambda j: j.update(session_id="other-session"))
        self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_progress_text_and_nested_subagent_result_are_not_root_answers(self):
        self.change_frame(6, lambda j: j.update(parent_tool_use_id="nested-agent"))
        self.frame({"type": "assistant", "message": {"model": "claude-haiku-5-5", "content": [{"type": "text", "text": "I am working"}]}})
        self.assertFalse(self.summary()["checks"]["completedNativeFinalAnswer"])

    def test_later_error_result_revokes_earlier_success(self):
        self.frame({"type": "result", "subtype": "error_during_execution", "session_id": "session-fixture", "is_error": True, "result": "failed"})
        self.assertFalse(self.summary()["checks"]["completedNativeFinalAnswer"])

    def test_empty_housekeeping_result_does_not_replace_real_answer(self):
        self.frame({"type": "result", "subtype": "success", "session_id": "session-fixture", "is_error": False, "num_turns": 0, "result": "", "modelUsage": {}})
        self.assertEqual(self.summary()["finalAnswers"][0]["text"], "Final fixture answer")

    def test_duplicate_raw_frames_do_not_inflate_tool_proof(self):
        self.events.extend(copy.deepcopy(self.events[4:6]))
        self.assertEqual(len(self.summary()["commands"]), 1)

    def test_native_failure_or_cancellation_prevents_clean_run_claim(self):
        self.add("run.cancel.requested", {})
        self.assertFalse(self.summary()["checks"]["noRunFailureOrCancellation"])

    def test_raw_user_history_is_hashed_in_export(self):
        e = {"kind": "evidence.added", "payload": {"kind": "stream_json", "content": json.dumps({"type": "user", "message": {"content": "earlier private history"}})}}
        self.assertNotIn("earlier private history", json.dumps(observer.source_projection(e)))

    def test_local_models_are_explicitly_unsupported_by_this_observer(self):
        self.model = "local:fixture-model"
        result = self.summary()
        self.assertEqual(result.get("evidenceSupport"), "UNSUPPORTED_EVIDENCE")
        self.assertFalse(result["checks"]["effectiveCliModelMatches"])

    def test_mixed_role_cli_expectations_are_explicit(self):
        args = observer.parser().parse_args(["verify", "--bookmark", "bookmark.json", "--output", "reports", "--coordinator-model", "codex:gpt-6.1-terra", "--worker-models", self.model, self.model, "--worker-permissions", "bypassPermissions", "bypassPermissions"])
        self.assertEqual(args.coordinator_model, "codex:gpt-6.1-terra")
        self.assertEqual(args.worker_models, [self.model, self.model])

    def test_nested_init_cannot_supply_root_permission_or_session_authority(self):
        self.change_frame(3, lambda j: j.update(parent_tool_use_id="nested-worker"))
        self.assertFalse(self.summary()["checks"]["effectiveCliPermissionMatches"])

    def test_init_must_precede_the_tool_and_result_it_authenticates(self):
        init = self.events.pop(3)
        init["seq"] = len(self.events) + 1
        self.events.append(init)
        self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_nested_and_foreign_session_errors_do_not_revoke_root_success(self):
        for extra in ({"session_id":"foreign"}, {"session_id":"session-fixture","parent_tool_use_id":"nested"}):
            with self.subTest(extra=extra):
                self.frame({"type":"result","subtype":"error_during_execution","is_error":True,**extra})
                self.assertTrue(self.summary()["checks"]["completedNativeFinalAnswer"])

    def test_wrapped_claude_user_history_is_hashed_in_export(self):
        frame = {"schema":"codevalanche.harness_semantic_event.v1","harnessId":"claude-code","eventType":"user","raw":{"type":"user","message":{"content":"earlier private wrapped history"}}}
        event = {"kind":"evidence.added","payload":{"kind":"stream_json","content":json.dumps(frame)}}
        self.assertNotIn("earlier private wrapped history", json.dumps(observer.source_projection(event)))


class PowerShellEvidenceTests(unittest.TestCase):
    add = ClaudeEvidenceTests.add
    frame = ClaudeEvidenceTests.frame
    change_frame = ClaudeEvidenceTests.change_frame
    summary = ClaudeEvidenceTests.summary

    def setUp(self):
        ClaudeEvidenceTests.setUp(self)
        self.model = "claude:claude-sonnet-5-5"
        native = "claude-sonnet-5-5"
        choice = {"driverId": "anthropic-cli", "harnessId": "claude-code", "modelId": native, "connectionId": "fixture-account"}
        self.events[0]["payload"]["engine"] = {"selectedModelId": self.model, "modelChoice": choice}
        self.events[1]["payload"]["input"].update(selectedModelId=self.model, modelChoice=choice)
        self.change_frame(3, lambda j: j.update(model=native, tools=["Bash", "PowerShell", "Read"]))
        self.change_frame(4, lambda j: j["message"].update(model=native, content=[{"type": "tool_use", "id": "tool-one", "name": "PowerShell", "input": {"command": "Get-Content -Raw -LiteralPath 'C:/fixture/package.json'", "description": "Read the fixture manifest"}}]))
        self.change_frame(5, lambda j: j.update(tool_use_result={"stdout": "actual fixture output", "stderr": "", "interrupted": False, "isImage": False}))
        self.change_frame(6, lambda j: j.update(modelUsage={native: {"inputTokens": 10, "outputTokens": 20}}))

    def test_advertised_native_powershell_joins_actual_output_and_root_success_without_inventing_exit_zero(self):
        result = self.summary()
        self.assertTrue(all(result["checks"].values()), result["checks"])
        self.assertEqual(len(result["successfulCommandsWithCompletedAnswers"]), 1)
        self.assertEqual(result["commands"][0]["toolName"], "PowerShell")
        self.assertNotIn("exitCode", result["commands"][0], "a successful tool_result is not numeric process exit evidence")

    def test_wrong_tool_id_cannot_supply_powershell_output(self):
        self.change_frame(5, lambda j: j["message"]["content"][0].update(tool_use_id="another-tool"))
        self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_reported_nonzero_exit_or_interruption_cannot_pass(self):
        original = copy.deepcopy(self.events)
        for failure in ({"exitCode": 1}, {"exit_code": 7}, {"interrupted": True}):
            with self.subTest(failure=failure):
                self.events = copy.deepcopy(original)
                self.change_frame(5, lambda j: j["tool_use_result"].update(failure))
                self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_explicit_tool_error_cannot_pass_with_nonempty_output(self):
        self.change_frame(5, lambda j: j["message"]["content"][0].update(is_error=True))
        self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_foreign_session_or_nested_output_cannot_join_root_tool(self):
        original = copy.deepcopy(self.events)
        for change in ({"session_id": "foreign"}, {"parent_tool_use_id": "nested-agent"}):
            with self.subTest(change=change):
                self.events = copy.deepcopy(original)
                self.change_frame(5, lambda j: j.update(change))
                self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_init_must_advertise_exact_native_powershell_before_its_request(self):
        original = copy.deepcopy(self.events)
        for tools in (None, ["Bash"], ["powershell"], ["mcp__PowerShell"]):
            with self.subTest(tools=tools):
                self.events = copy.deepcopy(original)
                self.change_frame(3, lambda j: j.update(tools=tools))
                self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])
        self.events = copy.deepcopy(original)
        self.change_frame(3, lambda j: j.update(tools=["Bash"]))
        self.frame({"type": "system", "subtype": "init", "session_id": "session-fixture", "model": "claude-sonnet-5-5", "permissionMode": "bypassPermissions", "tools": ["PowerShell"]})
        self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"], "a later init cannot authenticate an earlier request")

    def test_missing_output_or_native_metadata_is_not_command_success(self):
        original = copy.deepcopy(self.events)
        for change in ("content", "stdout", "metadata", "explicit_success"):
            with self.subTest(change=change):
                self.events = copy.deepcopy(original)
                def mutate(j):
                    if change == "content": j["message"]["content"][0]["content"] = "   "
                    elif change == "stdout": j["tool_use_result"]["stdout"] = ""
                    elif change == "metadata": j.pop("tool_use_result")
                    else: j["message"]["content"][0].pop("is_error")
                self.change_frame(5, mutate)
                self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_missing_root_success_cannot_complete_the_powershell_command_gate(self):
        original = copy.deepcopy(self.events)
        for change in ({"is_error": True}, {"subtype": "error_during_execution"}, {"parent_tool_use_id": "nested-agent"}, {"session_id": "foreign"}, {"result": ""}):
            with self.subTest(change=change):
                self.events = copy.deepcopy(original)
                self.change_frame(6, lambda j: j.update(change))
                self.assertFalse(self.summary()["checks"]["completedNativeCommandWithOutputAndAnswer"])

    def test_powershell_evidence_export_keeps_status_without_duplicate_stdout_or_user_history(self):
        self.change_frame(5, lambda j: j["tool_use_result"].update(exitCode=3))
        exported = observer.source_projection(self.events[5])["claude"]
        self.assertEqual(exported["tool_use_result"], {"interrupted": False, "exitCode": 3, "isImage": False})
        self.assertNotIn("stdout", exported["tool_use_result"])


class MixedEvaluationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.profile = Path(self.temp.name)
        self.args = observer.parser().parse_args(["verify","--bookmark","fixture.json","--output","reports","--coordinator-model","codex:gpt-6.1-terra","--worker-models","claude:claude-haiku-5-5","codex:gpt-6-luna","--worker-permissions","bypassPermissions",":read-only","--titles","Worker A","Worker B"])
        self.args.profile = self.profile
        self.bookmark = {"workspaceId":"w","coordinatorConversationId":"coordinator","marker":"FIXTURE","startedAtUtc":"2026-11-12T00:00:00Z","initialAgentIds":[]}
        self.events = []
        self.seq = {}
        self.models = {"coordinator":"codex:gpt-6.1-terra","worker-a":"claude:claude-haiku-5-5","worker-b":"codex:gpt-6-luna"}
        self.snapshot = {"missions_agents":[{"agent_id":"a","workspace_id":"w","conversation_id":"worker-a","run_id":"run_worker-a","title":"Worker A","instructions":"FIXTURE read","created_at_ms":1794441601000,"state":"idle","last_answer":"Answer worker-a","waiting_reason":None},{"agent_id":"b","workspace_id":"w","conversation_id":"worker-b","run_id":"run_worker-b","title":"Worker B","instructions":"FIXTURE read","created_at_ms":1794441601000,"state":"idle","last_answer":"Answer worker-b","waiting_reason":None}],"missions_usage":[],"missions_inbox":[],"missions_posts":[],"missions_projects":[]}
        for conversation, model in self.models.items():
            native = model.split(":",1)[1]
            claude = model.startswith("claude:")
            choice = {"connectionId":"account-"+conversation,"driverId":"anthropic-cli" if claude else "codex","modelId":native,"harnessId":"claude-code" if claude else "codex"}
            self.add(conversation,"run.started",{"workspace":{"id":"w","conversationId":conversation},"nativeRunBinding":{"workspaceId":"w"},"engine":{"selectedModelId":model,"modelChoice":choice}})
            self.add(conversation,"tool.requested",{"capabilityId":"external_agent.run","input":{"prompt":"FIXTURE read","selectedModelId":model,"modelChoice":choice}})
            self.add(conversation,"tool.provider_entered",{"capabilityId":"external_agent.run"})
            if claude:
                self.frame(conversation,{"type":"system","subtype":"init","session_id":conversation,"model":"haiku","permissionMode":"bypassPermissions"})
                self.frame(conversation,{"type":"assistant","session_id":conversation,"message":{"model":native,"content":[{"type":"tool_use","id":"command","name":"Bash","input":{"command":"read"}}]}})
                self.frame(conversation,{"type":"user","session_id":conversation,"message":{"content":[{"type":"tool_result","tool_use_id":"command","is_error":False,"content":"output"}]}})
                self.frame(conversation,{"type":"result","subtype":"success","session_id":conversation,"is_error":False,"num_turns":1,"result":"Answer "+conversation,"modelUsage":{native:{"inputTokens":50,"outputTokens":50}}})
            else:
                self.semantic(conversation,"item/completed",{"threadId":conversation,"turnId":conversation,"item":{"id":"command","type":"commandExecution","status":"completed","exitCode":0,"aggregatedOutput":"output"}})
                if conversation == "coordinator":
                    agents = [{"title":"Worker A","instructions":"FIXTURE read","model":self.models["worker-a"]},{"title":"Worker B","instructions":"FIXTURE read","model":self.models["worker-b"]}]
                    self.semantic(conversation,"item/completed",{"threadId":conversation,"turnId":conversation,"item":{"id":"spawn","type":"dynamicToolCall","tool":"missions_start_agents","success":True,"arguments":{"agents":agents},"contentItems":[{"type":"text","text":json.dumps({"ok":True,"agents":[{"id":"a"},{"id":"b"}]})}]}})
                self.semantic(conversation,"turn/completed",{"threadId":conversation,"turn":{"id":conversation,"status":"completed","items":[{"id":"answer","type":"agentMessage","phase":"final_answer","text":"Answer "+conversation}]}})
            self.add(conversation,"run.finished",{})
            self.snapshot["missions_usage"].append({"run_id":"run_"+conversation,"workspace_id":"w","conversation_id":conversation,"model_id":model,"total_tokens":100})

    def add(self, conversation, kind, payload):
        self.seq[conversation] = self.seq.get(conversation,0) + 1
        self.events.append({"runId":"run_"+conversation,"seq":self.seq[conversation],"kind":kind,"payload":copy.deepcopy(payload)})

    def frame(self, conversation, frame):
        self.add(conversation,"evidence.added",{"kind":"stream_json","content":json.dumps(frame)})

    def semantic(self, conversation, event_type, raw):
        self.frame(conversation,{"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":event_type,"raw":raw})

    def evaluate(self):
        def contexts(_profile, turn_ids, _threads, _paths):
            return [{"context":{"turn_id":turn,"model":self.models[turn].split(":",1)[1],"sandbox_policy":{"type":"read-only" if turn == "worker-b" else "danger-full-access"},"approval_policy":"on-request" if turn == "worker-b" else "never"}} for turn in turn_ids]
        with patch.object(observer,"cli_turn_contexts",side_effect=contexts):
            return observer.evaluate(self.bookmark,self.events,self.snapshot,self.args)[0]

    def test_actual_evaluate_joins_three_distinct_role_models_permissions_and_usage(self):
        result = self.evaluate()
        self.assertEqual(result["status"],"PASS",result["failedChecks"])
        self.assertEqual(result["expectations"]["workerModels"],self.args.worker_models)
        self.assertNotIn("mounted UI",result["checks"])

    def test_role_specific_wrong_model_permission_or_usage_does_not_pass(self):
        original = copy.deepcopy(self.args)
        self.args.worker_models.reverse()
        self.assertFalse(self.evaluate()["checks"]["agents.selectedModelMatches"]["pass"])
        self.args = copy.deepcopy(original)
        self.args.worker_permissions[0] = "default"
        self.assertFalse(self.evaluate()["checks"]["agents.effectiveCliPermissionMatches"]["pass"])
        self.args = original
        self.snapshot["missions_usage"][-1]["model_id"] = self.models["coordinator"]
        self.assertFalse(self.evaluate()["checks"]["threeRunsHaveSQLiteUsage"]["pass"])

    def test_usage_must_belong_to_the_same_native_conversation(self):
        self.snapshot["missions_usage"][-1]["conversation_id"] = "foreign-worker"
        self.assertFalse(self.evaluate()["checks"]["threeRunsHaveSQLiteUsage"]["pass"])

    def test_sqlite_answer_must_preserve_the_native_final_not_just_a_matching_word(self):
        self.snapshot["missions_agents"][0]["last_answer"] = "Answer"
        self.assertFalse(self.evaluate()["checks"]["agentAnswersMatchNativeTurns"]["pass"])

    def test_local_unsupported_evidence_can_never_pass_even_if_incidental_checks_match(self):
        original = observer.run_summary
        def unsupported(*args, **kwargs):
            result = original(*args, **kwargs)
            if args[0] == "run_worker-b": result["evidenceSupport"] = "UNSUPPORTED_EVIDENCE"
            return result
        with patch.object(observer,"run_summary",side_effect=unsupported):
            result = self.evaluate()
        self.assertNotEqual(result["status"],"PASS")


if __name__ == "__main__":
    unittest.main()

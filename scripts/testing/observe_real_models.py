#!/usr/bin/env python3
"""Read-only evidence observer for the installed Creator app, not a model runner.

No network, native API, process control, UI automation, profile writes or product
source edits. SQLite opens mode=ro with query_only. Only the report directory is
written. Evidence must be newer than a pre-prompt byte bookmark.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time

DEFAULT_PROFILE = Path(os.environ.get("APPDATA", "")) / "creator-desktop"
DEFAULT_TITLES = ["E2E A Manifest", "E2E B Accounts"]
SCHEMA = "codevalanche.real-model-e2e-observer@1"
SECRET_KEY = re.compile(r"^(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|credential|credentials|credentialFingerprint|auth)$", re.I)
CLI_PATH_CACHE = {}


def utc():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def clean(value):
    if isinstance(value, dict):
        return {k: "[REDACTED]" if SECRET_KEY.match(k) else clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [clean(x) for x in value]
    if isinstance(value, str):
        value = re.sub(r"(?i)Bearer\s+[A-Za-z0-9._~-]+", "Bearer [REDACTED]", value)
        value = re.sub(r"\bsk-[A-Za-z0-9_-]{16,}", "[REDACTED_API_KEY]", value)
    return value


def dump(path, value):
    path.write_text(json.dumps(clean(value), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def ro_connection(profile):
    path = profile / "codevalanche-store" / "codevalanche.db"
    c = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=3)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA query_only=ON")
    return c


def sqlite_snapshot(profile, workspace):
    with ro_connection(profile) as c:
        # Snapshot is limited to this workspace. No auth/config tables are read.
        c.execute("BEGIN")
        result = {"readAtUtc": utc(), "database": str(profile / "codevalanche-store" / "codevalanche.db"), "mode": "ro; PRAGMA query_only=ON", "workspaceId": workspace}
        for table in ("missions_projects", "missions_agents", "missions_inbox", "missions_usage", "missions_posts"):
            result[table] = [dict(r) for r in c.execute("SELECT * FROM " + table + " WHERE workspace_id=?", (workspace,))]
        c.rollback()
        return result


def begin(args):
    out = args.output.resolve()
    assert_report_output(out, args.profile)
    out.mkdir(parents=True, exist_ok=True)
    journal = args.profile / "agent-events-v2" / "events.jsonl"
    # Capture complete line boundary. If the live writer has a partial last line,
    # preserve it for verify rather than skipping its eventual completion.
    with journal.open("rb") as f:
        end = f.seek(0, 2)
        f.seek(max(0, end - 131072))
        tail = f.read()
    cut = tail.rfind(b"\n")
    offset = end if tail.endswith(b"\n") else end - len(tail) + cut + 1
    snap = sqlite_snapshot(args.profile, args.workspace)
    projects = snap["missions_projects"]
    if len(projects) != 1:
        raise ValueError("workspace must have exactly one native missions_projects row")
    bookmark = {"schema": SCHEMA + "/bookmark", "workspaceId": args.workspace, "coordinatorConversationId": projects[0]["coordinator_conversation_id"], "marker": args.marker, "journalPath": str(journal), "journalOffsetBytes": offset, "startedAtUtc": utc(), "initialAgentIds": [x["agent_id"] for x in snap["missions_agents"]], "journalIdentity": {"device": journal.stat().st_dev, "inode": journal.stat().st_ino}, "prefixWindowSha256": digest(tail[max(0, len(tail) - 4096 - (end-offset)):len(tail)-(end-offset) if end != offset else None]), "profile": str(args.profile)}
    dump(out / "bookmark.json", bookmark)
    dump(out / "sqlite-before.json", snap)
    print(json.dumps({"status": "BOOKMARKED", "bookmark": str(out / "bookmark.json"), "journalOffsetBytes": offset}))
    return 0


def assert_report_output(out, profile):
    # A bad CLI argument must never turn this observer into a profile writer.
    p = profile.resolve()
    if out == p or p in out.parents:
        raise ValueError("report output must be outside the live profile")


def semantic(event):
    p = event.get("payload", {})
    if event.get("kind") != "evidence.added" or p.get("kind") != "stream_json":
        return None
    try:
        j = json.loads(p.get("content", ""))
    except (ValueError, TypeError):
        return None
    if not isinstance(j, dict) or j.get("schema") not in ("codevalanche.harness_semantic_event.v1", "creator.harness_semantic_event.v1"):
        return None
    return j


def claude_frame(event):
    p = event.get("payload", {})
    if event.get("kind") != "evidence.added" or p.get("kind") != "stream_json":
        return None
    try:
        j = json.loads(p.get("content", ""))
    except (ValueError, TypeError):
        return None
    if isinstance(j, dict) and j.get("schema") in ("codevalanche.harness_semantic_event.v1", "creator.harness_semantic_event.v1") and j.get("harnessId") in ("claude", "claude-code"):
        j = j.get("raw")
    return j if isinstance(j, dict) and j.get("type") in ("system", "assistant", "user", "result") else None


def project_claude_frame(frame):
    if frame.get("type") != "user":
        return frame
    # Only tool results are evidence. Owner/history messages stay a digest,
    # including when a native adapter wraps the provider's frame.
    content = frame.get("message", {}).get("content", [])
    results = [x for x in content if isinstance(x, dict) and x.get("type") == "tool_result"] if isinstance(content, list) else []
    projected = {"type": "user", "session_id": frame.get("session_id"), "parent_tool_use_id": frame.get("parent_tool_use_id"), "message": {"content": results}, "contentSha256": digest(json.dumps(content).encode())}
    native_result = frame.get("tool_use_result")
    if isinstance(native_result, dict):
        projected["tool_use_result"] = {k: native_result[k] for k in ("interrupted", "exitCode", "exit_code", "isImage") if k in native_result}
    return projected


def ref(e):
    return {k: e.get(k) for k in ("runId", "seq", "ts", "kind", "_offsetBytes", "_endOffsetBytes", "_sourceSha256")}


class Tail:
    def __init__(self, path, offset):
        self.path, self.offset = path, offset
        self.events = []
        self.errors = []
        self.identity = (path.stat().st_dev, path.stat().st_ino)

    def read(self):
        current = self.path.stat()
        if current.st_size < self.offset or (current.st_dev, current.st_ino) != self.identity:
            raise ValueError("journal truncated/replaced after bookmark; proof is invalid")
        with self.path.open("rb") as f:
            f.seek(self.offset)
            while True:
                start = f.tell()
                raw = f.readline()
                if not raw or not raw.endswith(b"\n"):
                    self.offset = start
                    break
                self.offset = f.tell()
                try:
                    e = json.loads(raw)
                except (ValueError, UnicodeError) as exc:
                    self.errors.append({"offsetBytes": start, "error": str(exc), "sourceSha256": digest(raw)})
                    continue
                e.update({"_offsetBytes": start, "_endOffsetBytes": self.offset, "_sourceSha256": digest(raw)})
                self.events.append(e)


def source_projection(e):
    """Keep relevant native proof; avoid dumping unrelated conversation history."""
    result = ref(e)
    p = e.get("payload", {})
    if e.get("kind") == "tool.requested" and p.get("capabilityId") == "external_agent.run":
        i = p.get("input", {})
        result["payload"] = {k: v for k, v in p.items() if k != "input"}
        result["payload"]["input"] = {k: i.get(k) for k in ("nativePermission", "workspaceRoot", "selectedModelId", "modelChoice", "reasoningEffort")}
        result["payload"]["input"]["promptSha256"] = digest(str(i.get("prompt", "")).encode())
    elif semantic(e):
        result["semantic"] = semantic(e)
        # User message contains earlier conversation history: only hash it.
        item = result["semantic"].get("raw", {}).get("item", {})
        if item.get("type") == "userMessage":
            result["semantic"]["raw"]["item"] = {"type": "userMessage", "id": item.get("id"), "contentSha256": digest(json.dumps(item.get("content", [])).encode())}
        elif result["semantic"].get("harnessId") in ("claude", "claude-code") and isinstance(result["semantic"].get("raw"), dict):
            result["semantic"]["raw"] = project_claude_frame(result["semantic"]["raw"])
    elif claude_frame(e):
        result["claude"] = project_claude_frame(claude_frame(e))
    else:
        result["payload"] = p
    return clean(result)


def turn_records(profile, run_id):
    # Owning source: workspace/turns.rs turn_id: short run ids are used verbatim,
    # long ids SHA256. The workspace key is the canonical root path SHA256.
    # Read matching records across keys so worktrees/canonical prefix differences
    # cannot cause us to read an unrelated before/after file tree.
    turn_id = run_id if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", run_id) else digest(run_id.encode())
    out = []
    for file in (profile / "agent-turns").glob("*/turns/" + turn_id + ".json"):
        try:
            data = file.read_bytes()
            j = json.loads(data)
            out.append({"path": str(file), "sha256": digest(data), "record": j.get("record"), "rekeyedFrom": j.get("rekeyedFrom"), "afterPresent": j.get("after") is not None})
        except (OSError, ValueError) as exc:
            out.append({"path": str(file), "readError": str(exc)})
    return out


def cli_turn_contexts(profile, turn_ids, thread_ids, explicit_paths):
    """Read only Codex's context records for the exact native thread/turn ids.

    The runtime tool.requested event is pre-prepare. Effective sandbox/approval
    policy must come from the native CLI rollout context, never that request.
    No response content or credential/config file is read from these roots.
    """
    paths = set()
    for name in explicit_paths:
        path = Path(name)
        try:
            resolved = path.resolve()
            if profile.resolve() in resolved.parents and path.is_file() and path.suffix == ".jsonl":
                paths.add(path)
        except OSError:
            pass
    for thread_id in thread_ids:
        if not re.fullmatch(r"[A-Za-z0-9-]{1,100}", thread_id):
            continue
        cache_key = (str(profile), thread_id)
        paths.update(CLI_PATH_CACHE.get(cache_key, []))
        if any(thread_id in path.name for path in paths):
            continue
        for base in (profile / "providers" / "codex-subscription" / "sessions", profile / "codex-local-homes", profile / "codex-api-key-homes"):
            if base.is_dir():
                found = list(base.rglob("rollout-*" + thread_id + ".jsonl"))
                if found:
                    paths.update(found)
                    CLI_PATH_CACHE[cache_key] = found
                    break
    result = []
    for path in sorted(paths):
        with path.open("rb") as f:
            session = None
            while True:
                offset = f.tell()
                raw = f.readline()
                if not raw:
                    break
                # Avoid parsing complete model/user transcripts.
                if b'"turn_context"' not in raw and b'"session_meta"' not in raw:
                    continue
                try:
                    event = json.loads(raw)
                except (ValueError, UnicodeError):
                    continue
                context = event.get("payload", {})
                if event.get("type") == "session_meta" and context.get("id") in thread_ids:
                    session = {"offsetBytes": offset, "sourceSha256": digest(raw), **{k: context.get(k) for k in ("id", "originator", "cli_version", "source", "model_provider")}}
                if event.get("type") == "turn_context" and context.get("turn_id") in turn_ids:
                    result.append({"path": str(path), "offsetBytes": offset, "sourceSha256": digest(raw), "timestamp": event.get("timestamp"), "nativeSession": session, "context": {k: context.get(k) for k in ("turn_id", "cwd", "approval_policy", "sandbox_policy", "model", "model_provider", "effort")}})
    return result


def claude_run_summary(run_id, events, expected_model, expected_permission, profile, marker):
    """Require provider init, resolved model, joined tool result and root result.

    Claude's native Bash/PowerShell tool_result need not expose a numeric exit
    code. Tool-success evidence never invents exit 0. PowerShell additionally
    requires prior native init advertisement and its structured output metadata.
    """
    es = [e for e in events if e.get("runId") == run_id]
    starts = [e for e in es if e.get("kind") == "run.started"]
    requests = [e for e in es if e.get("kind") == "tool.requested" and e.get("payload", {}).get("capabilityId") == "external_agent.run"]
    providers = [e for e in es if e.get("kind") == "tool.provider_entered" and e.get("payload", {}).get("capabilityId") == "external_agent.run"]
    frames = [(e, claude_frame(e)) for e in es if claude_frame(e)]
    inits = [(e, j) for e, j in frames if j.get("type") == "system" and j.get("subtype") == "init" and j.get("session_id") and not j.get("parent_tool_use_id")]
    sessions, session_tools = {}, {}
    expected_native = expected_model.split(":", 1)[1]
    resolved_models, tools, outputs, terminal = set(), {}, {}, {}
    for e, j in frames:
        session = j.get("session_id")
        if j.get("type") == "system" and j.get("subtype") == "init" and session and not j.get("parent_tool_use_id"):
            sessions.setdefault(session, e.get("seq", 0))
            session_tools[session] = {name for name in j.get("tools", []) if isinstance(name, str)} if isinstance(j.get("tools"), list) else set()
            continue
        if session not in sessions or j.get("parent_tool_use_id") or e.get("seq", 0) <= sessions[session]:
            continue
        if j.get("type") == "assistant":
            message = j.get("message", {})
            if message.get("model"):
                resolved_models.add(message["model"])
            for block in message.get("content", []) if isinstance(message.get("content"), list) else []:
                if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("id"):
                    tools[(session, block["id"])] = {"event": ref(e), "sessionId": session, **block, "nativeAdvertised": block.get("name") in session_tools.get(session, set())}
        elif j.get("type") == "user":
            for block in j.get("message", {}).get("content", []) if isinstance(j.get("message", {}).get("content"), list) else []:
                if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("tool_use_id"):
                    outputs[(session, block["tool_use_id"])] = {"event": ref(e), **block, "nativeResult": j.get("tool_use_result")}
        elif j.get("type") == "result":
            # Empty zero-turn notifications are not work or terminal failures.
            failed = j.get("is_error") is True or str(j.get("subtype", "")).startswith("error")
            if not failed and not j.get("result") and not j.get("num_turns"):
                continue
            terminal[session] = (e, j)
            resolved_models.update(j.get("modelUsage", {}).keys())
    answers, turns = [], []
    for session, (e, j) in terminal.items():
        if j.get("subtype") != "success" or j.get("is_error") is not False or not str(j.get("result") or "").strip() or not j.get("num_turns", 0):
            continue
        turn_id = f"{session}:result:{e.get('seq')}"
        turns.append({"event": ref(e), "id": turn_id, "sessionId": session, "status": "completed", "modelUsage": j.get("modelUsage", {})})
        answers.append({"event": ref(e), "id": turn_id, "turnId": turn_id, "sessionId": session, "text": j["result"], "source": "claude.root_success_result"})
    commands, spawn = [], []
    for key, tool in tools.items():
        output = outputs.get(key)
        if not output:
            continue
        body = output.get("content")
        text_body = body if isinstance(body, str) else "\n".join(str(x.get("text", "")) for x in body if isinstance(x, dict)) if isinstance(body, list) else ""
        good_answer = next((a for a in answers if a["sessionId"] == key[0] and (tool["event"].get("seq") or 0) <= (output["event"].get("seq") or 0) <= (a["event"].get("seq") or 0)), None)
        success = output.get("is_error", False) is False and bool(text_body.strip())
        tool_name = tool.get("name")
        if tool_name == "PowerShell":
            native_result = output.get("nativeResult")
            command = tool.get("input", {}).get("command")
            success = success and tool.get("nativeAdvertised") is True and output.get("is_error") is False \
                and isinstance(command, str) and bool(command.strip()) and isinstance(native_result, dict) \
                and native_result.get("interrupted") is False and native_result.get("isImage", False) is False \
                and isinstance(native_result.get("stdout"), str) and bool(native_result["stdout"].strip()) \
                and not native_result.get("error") \
                and all(type(native_result[k]) is int and native_result[k] == 0 for k in ("exitCode", "exit_code") if k in native_result)
        if tool_name in ("Bash", "PowerShell"):
            commands.append({"event": output["event"], "requestEvent": tool["event"], "id": key[1], "sessionId": key[0], "toolName": tool_name, "command": tool.get("input", {}).get("command"), "aggregatedOutput": text_body, "toolResultSuccess": success, "status": "completed" if success else "failed", "turnId": good_answer["turnId"] if good_answer else None, "exitCodeEvidence": "not inferred from Claude tool_result success"})
        elif tool.get("name", "").endswith("missions_start_agents"):
            spawn.append({"event": output["event"], "id": key[1], "success": success and bool(good_answer), "arguments": tool.get("input", {}), "contentItems": [{"type": "text", "text": text_body}]})
    command_answers = [c for c in commands if c["toolResultSuccess"] and c["turnId"]]
    start = starts[0].get("payload", {}) if starts else {}
    choice = start.get("engine", {}).get("modelChoice", {})
    selected = start.get("engine", {}).get("selectedModelId") == expected_model and choice.get("driverId") == "anthropic-cli" and choice.get("modelId") == expected_native and choice.get("harnessId") == "claude-code" and bool(choice.get("connectionId"))
    native_inputs = [e.get("payload", {}).get("input", {}) for e in requests]
    failed = [ref(e) for e in es if e.get("kind") in ("run.failed", "run.cancel.requested", "tool.failed")]
    finish = [ref(e) for e in es if e.get("kind") == "run.finished"]
    aliases = {expected_native, expected_native.removeprefix("claude-").split("-", 1)[0]}
    checks = {"nativeRunStarted": len(starts) == 1, "externalModelRequest": bool(requests), "providerEntered": bool(providers), "selectedModelMatches": bool(selected), "inputModelMatches": bool(native_inputs) and all(i.get("selectedModelId") == expected_model and i.get("modelChoice") == choice for i in native_inputs), "effectiveCliModelMatches": resolved_models == {expected_native} and bool(inits) and all(j.get("model") in aliases for _, j in inits), "nativeHarnessMatches": bool(inits), "effectiveCliPermissionMatches": bool(inits) and all(j.get("permissionMode") == expected_permission.removeprefix(":") for _, j in inits), "completedNativeCommandWithOutputAndAnswer": bool(command_answers), "completedNativeFinalAnswer": bool(answers), "nativeTurnCompleted": bool(turns), "runFinished": bool(finish), "noRunFailureOrCancellation": not failed}
    return {"runId": run_id, "evidenceSupport": "SUPPORTED", "eventCount": len(es), "firstEvent": ref(es[0]) if es else None, "lastEvent": ref(es[-1]) if es else None, "start": start, "externalRequests": [{"event": ref(e), "selectedModelId": e["payload"]["input"].get("selectedModelId"), "modelChoice": e["payload"]["input"].get("modelChoice"), "nativePermission": e["payload"]["input"].get("nativePermission"), "permissionStage": "pre-prepare; effective permission requires native init", "promptContainsMarker": marker in str(e["payload"]["input"].get("prompt", ""))} for e in requests], "providerEntered": [ref(e) for e in providers], "nativeHarnesses": ["claude-code"] if inits else [], "nativeThreadIdentities": [{"event": ref(e), **{k: j.get(k) for k in ("session_id", "model", "permissionMode", "cwd")}} for e, j in inits], "nativeCliTurnContexts": [], "resolvedProviderModels": sorted(resolved_models), "commands": commands, "successfulCommandsWithCompletedAnswers": command_answers, "finalAnswers": answers, "nativeCompletedTurns": turns, "spawnCalls": spawn, "approvals": [{"event": ref(e), "payload": e.get("payload")} for e in es if e.get("kind", "").startswith("approval.")], "runFinished": finish, "runFailures": failed, "filesystemTurnRecords": turn_records(profile, run_id), "checks": checks}


def run_summary(run_id, events, expected_model, expected_permission, profile, marker):
    if expected_model.startswith("claude:"):
        return claude_run_summary(run_id, events, expected_model, expected_permission, profile, marker)
    es = [e for e in events if e.get("runId") == run_id]
    starts = [e for e in es if e.get("kind") == "run.started"]
    requests = [e for e in es if e.get("kind") == "tool.requested" and e.get("payload", {}).get("capabilityId") == "external_agent.run"]
    providers = [e for e in es if e.get("kind") == "tool.provider_entered" and e.get("payload", {}).get("capabilityId") == "external_agent.run"]
    commands, answers, turns, identities, spawn = [], [], [], [], []
    native_turn_ids, native_thread_ids, rollout_paths = set(), set(), set()
    native_harnesses = set()
    for e in es:
        j = semantic(e)
        if not j:
            continue
        native_harnesses.add(j.get("harnessId"))
        raw = j.get("raw", {})
        item, et = raw.get("item", {}), j.get("eventType")
        if raw.get("threadId"):
            native_thread_ids.add(raw["threadId"])
        if raw.get("turnId"):
            native_turn_ids.add(raw["turnId"])
        if raw.get("turn", {}).get("id"):
            native_turn_ids.add(raw["turn"]["id"])
        if et in ("item/completed", "item.completed") and item.get("type") == "commandExecution":
            commands.append({"event": ref(e), "threadId": raw.get("threadId"), "turnId": raw.get("turnId"), **item})
        if et in ("item/completed", "item.completed") and item.get("type") == "agentMessage" and item.get("phase") == "final_answer":
            answers.append({"event": ref(e), "threadId": raw.get("threadId"), "turnId": raw.get("turnId"), **item})
        if et in ("turn/completed", "turn.completed"):
            t = raw.get("turn", {})
            turns.append({"event": ref(e), "threadId": raw.get("threadId"), **t})
            for it in t.get("items", []):
                if it.get("type") == "agentMessage" and it.get("phase") == "final_answer":
                    answers.append({"event": ref(e), "threadId": raw.get("threadId"), "turnId": t.get("id"), **it})
        if et in ("thread/started", "thread/resumed"):
            thread = raw.get("thread", {})
            if thread.get("path"):
                rollout_paths.add(thread["path"])
            if thread.get("id"):
                native_thread_ids.add(thread["id"])
            identities.append({"event": ref(e), **{k: thread.get(k) for k in ("id", "model", "modelProvider", "cliVersion", "originator", "cwd")}})
        if et in ("item/completed", "item.completed") and item.get("type") in ("dynamicToolCall", "mcpToolCall") and item.get("tool") == "missions_start_agents":
            spawn.append({"event": ref(e), **item})
    # Native duplicates must not inflate evidence counts.
    commands = list({(x.get("turnId"), x.get("id")): x for x in commands}.values())
    answers = list({(x.get("turnId"), x.get("id")): x for x in answers}.values())
    successful_commands = [c for c in commands if c.get("exitCode") == 0 and c.get("status") == "completed" and str(c.get("aggregatedOutput") or "").strip()]
    successful_turns = [t for t in turns if t.get("status") == "completed" and not t.get("error")]
    # An answer must belong to a completed native turn. Async question cards and
    # queued inbox messages do not count as completed answers.
    good_turn_ids = {t.get("id") for t in successful_turns}
    good_answers = [a for a in answers if str(a.get("text") or "").strip() and a.get("turnId") in good_turn_ids and not a.get("questions") and a.get("delivery") != "async"]
    completed_command_turns = {a.get("turnId") for a in good_answers}
    commands_with_answers = [c for c in successful_commands if c.get("turnId") in completed_command_turns]
    start = starts[0].get("payload", {}) if starts else {}
    expected_driver, expected_native_model = expected_model.split(":", 1)
    expected_harness = "codex" if expected_driver == "codex" else "claude-code"
    choice = start.get("engine", {}).get("modelChoice", {})
    selected_ok = (start.get("engine", {}).get("selectedModelId") == expected_model and choice.get("driverId") == expected_driver and choice.get("modelId") == expected_native_model and choice.get("harnessId") == expected_harness and bool(choice.get("connectionId")))
    native_inputs = [x["payload"].get("input", {}) for x in requests]
    contexts = cli_turn_contexts(profile, native_turn_ids, native_thread_ids, rollout_paths)
    effective = [x["context"] for x in contexts]
    permission_type = expected_permission.removeprefix(":")
    expected_approval = "never" if permission_type == "danger-full-access" else "on-request"
    permission_ok = bool(effective) and all(x.get("sandbox_policy", {}).get("type") == permission_type and x.get("approval_policy") == expected_approval for x in effective)
    effective_model_ok = bool(effective) and all(x.get("model") == expected_native_model for x in effective)
    input_model_ok = bool(native_inputs) and all(x.get("selectedModelId") == expected_model and x.get("modelChoice") == choice for x in native_inputs)
    records = turn_records(profile, run_id)
    finish = [ref(e) for e in es if e.get("kind") == "run.finished"]
    failed = [ref(e) for e in es if e.get("kind") in ("run.failed", "run.cancel.requested", "tool.failed")]
    return {"runId": run_id, "evidenceSupport": "SUPPORTED" if expected_driver == "codex" else "UNSUPPORTED_EVIDENCE", "eventCount": len(es), "firstEvent": ref(es[0]) if es else None, "lastEvent": ref(es[-1]) if es else None, "start": start, "externalRequests": [{"event": ref(e), "nativePermission": e["payload"].get("input", {}).get("nativePermission"), "permissionStage": "pre-prepare; not proof of effective CLI policy", "selectedModelId": e["payload"].get("input", {}).get("selectedModelId"), "modelChoice": e["payload"].get("input", {}).get("modelChoice"), "promptContainsMarker": marker in str(e["payload"].get("input", {}).get("prompt", ""))} for e in requests], "providerEntered": [ref(e) for e in providers], "nativeHarnesses": sorted(str(x) for x in native_harnesses), "nativeThreadIdentities": identities, "nativeCliTurnContexts": contexts, "commands": commands, "successfulCommandsWithCompletedAnswers": commands_with_answers, "finalAnswers": good_answers, "nativeCompletedTurns": successful_turns, "spawnCalls": spawn, "approvals": [{"event": ref(e), "payload": e.get("payload")} for e in es if e.get("kind", "").startswith("approval.")], "runFinished": finish, "runFailures": failed, "filesystemTurnRecords": records, "checks": {"nativeRunStarted": len(starts) == 1, "externalModelRequest": bool(requests), "providerEntered": bool(providers), "selectedModelMatches": selected_ok, "inputModelMatches": input_model_ok, "effectiveCliModelMatches": effective_model_ok, "nativeHarnessMatches": expected_harness in native_harnesses, "effectiveCliPermissionMatches": permission_ok, "completedNativeCommandWithOutputAndAnswer": bool(commands_with_answers), "completedNativeFinalAnswer": bool(good_answers), "nativeTurnCompleted": bool(successful_turns), "runFinished": bool(finish), "noRunFailureOrCancellation": not failed}}


def evaluate(bookmark, events, snapshot, args):
    workspace, conversation, marker = bookmark["workspaceId"], bookmark["coordinatorConversationId"], bookmark["marker"]
    starts = {e.get("runId"): e.get("payload", {}) for e in events if e.get("kind") == "run.started" and e.get("payload", {}).get("workspace", {}).get("id") == workspace}
    scope_runs = set(starts)
    scoped = [e for e in events if e.get("runId") in scope_runs]
    candidates = []
    for e in scoped:
        i = e.get("payload", {}).get("input", {})
        if e.get("kind") == "tool.requested" and e.get("payload", {}).get("capabilityId") == "external_agent.run" and marker in str(i.get("prompt", "")) and starts.get(e.get("runId"), {}).get("workspace", {}).get("conversationId") == conversation:
            candidates.append(e["runId"])
    all_coordinator_candidates = list(dict.fromkeys(candidates))
    # The initial owner-triggered coordinator turn is the test subject. Later
    # automatic wakeups may quote the marker/history but need not read again.
    candidates = all_coordinator_candidates[:1]
    agents = [r for r in snapshot["missions_agents"] if marker in r.get("instructions", "")]
    expected_agents = {title: [a for a in agents if a["title"] == title] for title in args.titles}
    matched = [rows[0] for rows in expected_agents.values() if len(rows) == 1]
    coordinator_model = getattr(args, "coordinator_model", None) or args.model
    coordinator_permission = getattr(args, "coordinator_permission", None) or args.permission
    worker_models = getattr(args, "worker_models", None) or [args.model] * 2
    worker_permissions = getattr(args, "worker_permissions", None) or [args.permission] * 2
    by_conversation = {conversation: (coordinator_model, coordinator_permission)}
    for title, model, permission in zip(args.titles, worker_models, worker_permissions):
        for agent in expected_agents[title]:
            by_conversation[agent["conversation_id"]] = (model, permission)
    expected_by_run = {run: by_conversation.get(start.get("workspace", {}).get("conversationId"), (args.model, args.permission)) for run, start in starts.items()}
    selected_run_ids = set(candidates) | {agent.get("run_id") for agent in matched}
    summaries = {r: run_summary(r, scoped, *expected_by_run[r], args.profile, marker) for r in starts if r in selected_run_ids}
    coordinators = [summaries[r] for r in candidates]
    worker_summaries = [summaries[a["run_id"]] for a in matched if a.get("run_id") in summaries]
    checks = {}
    def ck(name, ok, detail=None):
        checks[name] = {"pass": bool(ok), "detail": detail}
    ck("exactlyTwoExpectedNewAgents", len(agents) == 2 and all(len(x) == 1 for x in expected_agents.values()), {k: len(v) for k, v in expected_agents.items()})
    initial_ids = set(bookmark.get("initialAgentIds", []))
    start_ms = int(dt.datetime.fromisoformat(bookmark["startedAtUtc"].replace("Z", "+00:00")).timestamp() * 1000)
    ck("agentsCreatedAfterBookmark", len(matched) == 2 and all(a["created_at_ms"] >= start_ms and a["agent_id"] not in initial_ids for a in matched))
    ck("coordinatorRealNativeRunForMarker", bool(coordinators), candidates)
    ck("bothAgentsRealNativeRuns", len(worker_summaries) == 2 and len({x["runId"] for x in worker_summaries}) == 2, [a.get("run_id") for a in matched])
    all_runs = coordinators + worker_summaries
    unsupported = [r["runId"] for r in all_runs if r.get("evidenceSupport") != "SUPPORTED"]
    ck("supportedEvidence", len(all_runs) >= 3 and not unsupported, unsupported)
    ck("threeDistinctRunIds", len({r["runId"] for r in all_runs}) >= 3)
    for role, runs in (("coordinator", coordinators), ("agents", worker_summaries)):
        for check in ("nativeRunStarted", "externalModelRequest", "providerEntered", "selectedModelMatches", "inputModelMatches", "effectiveCliModelMatches", "nativeHarnessMatches", "effectiveCliPermissionMatches", "completedNativeCommandWithOutputAndAnswer", "completedNativeFinalAnswer", "nativeTurnCompleted", "runFinished", "noRunFailureOrCancellation"):
            ck(role + "." + check, bool(runs) and all(r["checks"][check] for r in runs))
    ck("coordinatorNoApproval", bool(coordinators) and all(not r["approvals"] for r in coordinators), [a for r in coordinators for a in r["approvals"]])
    ck("neitherAgentBlockedOnApproval", len(matched) == 2 and all(not (a.get("state") == "waiting" and a.get("waiting_reason") == "approval") for a in matched))
    ck("agentRunConversationProvenance", len(matched) == 2 and all(a.get("run_id") in starts and starts[a["run_id"]].get("workspace", {}).get("conversationId") == a["conversation_id"] and starts[a["run_id"]].get("nativeRunBinding", {}).get("workspaceId") == workspace for a in matched))
    spawned_ids, spawn_calls = set(), []
    for coordinator in coordinators:
        for call in coordinator["spawnCalls"]:
            if not call.get("success"):
                continue
            items = call.get("contentItems") or []
            for content in items:
                try:
                    body = json.loads(content.get("text", ""))
                except (ValueError, TypeError):
                    continue
                if body.get("ok"):
                    returned = body.get("agents", [])
                    spawned_ids.update(x.get("id") for x in returned)
                    spawn_calls.append({"event": call["event"], "arguments": call.get("arguments"), "returnedAgents": returned})
    ck("coordinatorNativeSpawnProvenance", len(matched) == 2 and all(a["agent_id"] in spawned_ids for a in matched), spawn_calls)
    ck("exactlyTwoNativeSpawnTargets", bool(spawn_calls) and len(matched) == 2 and spawned_ids == {a["agent_id"] for a in matched} and sum(len(c.get("arguments", {}).get("agents", [])) for c in spawn_calls) == 2 and {a.get("title") for c in spawn_calls for a in c.get("arguments", {}).get("agents", [])} == set(args.titles))
    ck("bothAgentsCompletedInSQLite", len(matched) == 2 and all(a.get("state") in ("done", "idle") and a.get("last_answer") and not a.get("waiting_reason") for a in matched), [{k: a.get(k) for k in ("agent_id", "state", "waiting_reason", "last_answer")} for a in matched])
    normalize_answer = lambda text: re.sub(r"\s+", " ", str(text or "")).strip()
    ck("agentAnswersMatchNativeTurns", len(matched) == 2 and all(any(normalize_answer(x.get("text")) and normalize_answer(x.get("text")) == normalize_answer(a.get("last_answer")) for x in summaries.get(a.get("run_id"), {}).get("finalAnswers", [])) for a in matched))
    usage = {u["run_id"]: u for u in snapshot["missions_usage"]}
    ck("threeRunsHaveSQLiteUsage", len(all_runs) >= 3 and all(usage.get(r["runId"], {}).get("total_tokens", 0) > 0
        and usage[r["runId"]].get("model_id") == expected_by_run[r["runId"]][0]
        and usage[r["runId"]].get("workspace_id") == workspace
        and usage[r["runId"]].get("conversation_id") == r["start"].get("workspace", {}).get("conversationId") for r in all_runs), [usage.get(r["runId"]) for r in all_runs])
    # Filesystem snapshots are additional turn state receipts, not model proof.
    # Read-only snapshots can legitimately be unavailable; native semantic turn
    # completion above is always required and never inferred from snapshots.
    failed = [k for k, v in checks.items() if not v["pass"]]
    findings = []
    for a in matched:
        if a.get("state") == "queued" and not a.get("run_id"):
            findings.append({"title": a["title"], "code": "QUEUED_WITHOUT_NATIVE_RUN", "message": "Native SQLite row exists, but no real model run has started"})
        if a.get("state") == "waiting" and a.get("waiting_reason") == "approval":
            findings.append({"title": a["title"], "code": "NATIVE_COMMAND_APPROVAL_BLOCKED", "message": "Native agent is waiting for command approval; it has not completed the requested command and answer"})
    result = {"schema": SCHEMA, "observedAtUtc": utc(), "status": "PASS" if not failed else "PENDING", "bookmark": bookmark, "expectations": {"model": args.model, "permission": args.permission, "coordinatorModel": coordinator_model, "coordinatorPermission": coordinator_permission, "workerModels": worker_models, "workerPermissions": worker_permissions, "titles": args.titles, "requiresSuccessfulNativeCommands": "coordinator and each of 2 workers; Claude proves joined successful Bash or advertised native PowerShell tool_result; no numeric exit code is invented", "allowsInboxOrUICardsAsCompletionProof": False}, "checks": checks, "failedChecks": failed, "findings": findings, "coordinatorRunIds": candidates, "additionalCoordinatorRunsQuotingMarker": all_coordinator_candidates[1:], "agents": matched, "runs": {r["runId"]: r for r in all_runs}, "sqlite": {**snapshot, "missions_inbox": [{k: x.get(k) for k in ("id", "recipient", "kind", "created_at_ms", "delivered_at_ms", "delivered_run_id")} for x in snapshot["missions_inbox"]]}, "evidenceBoundary": "Native installed-app journal; Codex exact rollout turn_context policy/model or Claude native init permission/resolved assistant model/root result; native mission SQLite; scoped filesystem turn records. This observer does not start or mock models. API/provider internals, mounted UI and later coordinator synthesis are not independently asserted."}
    selected = set(result["runs"])
    return result, [source_projection(e) for e in scoped if e.get("runId") in selected and (e.get("kind") != "evidence.added" or semantic(e) or claude_frame(e))]


def verify(args):
    bookmark = json.loads(args.bookmark.read_text(encoding="utf-8-sig"))
    out = args.output.resolve()
    assert_report_output(out, args.profile)
    for name in (args.receipt, args.evidence, args.log):
        if Path(name).name != name or "/" in name or "\\" in name or name in (".", ".."):
            raise ValueError("artifact file names must be plain basenames in the report output")
    out.mkdir(parents=True, exist_ok=True)
    path = Path(bookmark["journalPath"])
    if args.profile.resolve() not in path.resolve().parents:
        raise ValueError("bookmark journal is outside the specified profile")
    tail = Tail(path, bookmark["journalOffsetBytes"])
    identity = bookmark.get("journalIdentity")
    if identity and (identity["device"], identity["inode"]) != tail.identity:
        raise ValueError("journal identity differs from begin bookmark")
    if bookmark.get("prefixWindowSha256"):
        offset = bookmark["journalOffsetBytes"]
        with path.open("rb") as f:
            start = max(0, offset - 4096)
            f.seek(start)
            prefix = f.read(offset - start)
        if digest(prefix) != bookmark["prefixWindowSha256"]:
            raise ValueError("journal bytes before the bookmark changed; proof is invalid")
    deadline = time.monotonic() + args.timeout
    iterations, last_status = 0, None
    while True:
        tail.read()
        snapshot = sqlite_snapshot(args.profile, bookmark["workspaceId"])
        result, evidence = evaluate(bookmark, tail.events, snapshot, args)
        iterations += 1
        result["observer"] = {"readOnly": True, "pollCount": iterations, "journalEndOffsetBytes": tail.offset, "parseErrors": tail.errors, "scriptSha256": digest(Path(__file__).read_bytes()), "verifyStartedAtUtc": getattr(args, "verify_started", None)}
        if tail.errors:
            result["failedChecks"].append("journalParseErrors")
            result["checks"]["journalParseErrors"] = {"pass": False, "detail": tail.errors}
            result["status"] = "PENDING"
        expired = time.monotonic() >= deadline
        if expired and result["status"] != "PASS":
            result["status"] = "FAIL"
            result["failureReason"] = "Observation deadline reached before every required native proof was present"
        dump(out / args.receipt, result)
        with (out / args.evidence).open("w", encoding="utf-8") as f:
            for e in evidence:
                f.write(json.dumps(clean(e), ensure_ascii=False) + "\n")
        status = (result["status"], tuple(result["failedChecks"]), tuple(result["coordinatorRunIds"]), tuple((a["agent_id"], a["state"], a.get("run_id")) for a in result["agents"]))
        if status != last_status:
            compact = {"atUtc": utc(), "status": result["status"], "failedChecks": result["failedChecks"], "coordinatorRunIds": result["coordinatorRunIds"], "agents": [{k: a.get(k) for k in ("agent_id", "title", "state", "run_id", "waiting_reason")} for a in result["agents"]], "receipt": str(out / args.receipt)}
            print(json.dumps(compact, ensure_ascii=False), flush=True)
            with (out / args.log).open("a", encoding="utf-8") as f:
                f.write(json.dumps(compact, ensure_ascii=False) + "\n")
            last_status = status
        if result["status"] == "PASS":
            return 0
        if expired:
            return 1
        time.sleep(min(args.poll, max(0, deadline - time.monotonic())))


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="action", required=True)
    for cmd in ("begin", "verify"):
        q = sub.add_parser(cmd)
        q.add_argument("--profile", type=Path, default=DEFAULT_PROFILE)
        q.add_argument("--output", type=Path, required=True)
        if cmd == "begin":
            q.add_argument("--workspace", required=True)
            q.add_argument("--marker", required=True)
        else:
            q.add_argument("--bookmark", type=Path, required=True)
            q.add_argument("--timeout", type=float, default=900)
            q.add_argument("--poll", type=float, default=3)
            q.add_argument("--model", default="codex:gpt-6-luna")
            q.add_argument("--permission", default=":danger-full-access")
            q.add_argument("--coordinator-model")
            q.add_argument("--coordinator-permission")
            q.add_argument("--worker-models", nargs=2)
            q.add_argument("--worker-permissions", nargs=2)
            q.add_argument("--titles", nargs=2, default=DEFAULT_TITLES)
            q.add_argument("--receipt", default="real-models-receipt.json")
            q.add_argument("--evidence", default="native-evidence.jsonl")
            q.add_argument("--log", default="observer-status.jsonl")
    return p


if __name__ == "__main__":
    args = parser().parse_args()
    args.verify_started = utc()
    try:
        sys.exit(begin(args) if args.action == "begin" else verify(args))
    except Exception as exc:
        print(json.dumps({"schema": SCHEMA, "status": "FAIL", "error": type(exc).__name__, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)

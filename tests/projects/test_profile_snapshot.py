"""Upgrade checks operate on owned fixture profiles, never the live profile."""
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

MODULE = Path(__file__).resolve().parents[2] / "scripts/testing/projects_profile_snapshot.py"
spec = importlib.util.spec_from_file_location("profile_snapshot", MODULE)
snapshot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(snapshot)


class ProfilePreservationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def project(self, account="account-a", workspace="workspace-a", conversations=None):
        folder = self.root / ".creator-workspaces" / account / workspace / ".creator"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "workspace.json").write_text(json.dumps({"id":workspace,"name":"My project","rootDir":"C:/source/project"}), encoding="utf-8")
        (folder / "conversations.json").write_text(json.dumps({"workspaceId":workspace,"conversations":conversations if conversations is not None else [{"id":"coordinator"},{"id":"worker","archived":True}]}), encoding="utf-8")
        return folder

    def test_snapshot_preserves_archived_and_normal_conversation_ids(self):
        self.project()
        result = snapshot.collect(self.root)
        self.assertEqual(result["projects"][0]["conversationIds"], ["coordinator", "worker"])

    def test_accounts_with_the_same_workspace_id_stay_distinct(self):
        self.project()
        self.project("account-b")
        self.assertEqual(len(snapshot.collect(self.root)["projects"]), 2)

    def test_missing_project_is_reported_by_identity(self):
        self.project()
        before = snapshot.collect(self.root)
        self.assertEqual(snapshot.compare(before, {**before,"projects":[]})[0]["kind"], "missing_project")

    def test_missing_conversation_is_reported_even_when_project_still_exists(self):
        self.project()
        before = snapshot.collect(self.root)
        self.project(conversations=[{"id":"coordinator"}])
        self.assertEqual(snapshot.compare(before, snapshot.collect(self.root))[0]["kind"], "missing_conversation")

    def test_new_conversations_and_updated_read_markers_are_allowed(self):
        self.project()
        before = snapshot.collect(self.root)
        self.project(conversations=[{"id":"coordinator","readAt":"new"},{"id":"worker"},{"id":"new-worker"}])
        self.assertEqual(snapshot.compare(before, snapshot.collect(self.root)), [])

    def test_malformed_registry_stops_snapshot_instead_of_saying_there_are_no_projects(self):
        folder = self.project()
        (folder / "conversations.json").write_text("broken", encoding="utf-8")
        with self.assertRaises(ValueError):
            snapshot.collect(self.root)

    def test_mission_agents_survive_sqlite_wal_and_reopen(self):
        folder = self.root / "codevalanche-store"
        folder.mkdir()
        db = sqlite3.connect(folder / "codevalanche.db")
        self.addCleanup(db.close)
        db.executescript("PRAGMA journal_mode=WAL; CREATE TABLE missions_projects(workspace_id TEXT); CREATE TABLE missions_agents(agent_id TEXT, workspace_id TEXT, conversation_id TEXT); INSERT INTO missions_projects VALUES('workspace-a'); INSERT INTO missions_agents VALUES('agent-a','workspace-a','worker');")
        db.commit()
        self.assertEqual(snapshot.collect(self.root)["missionAgentIds"], ["agent-a"])

    def test_missing_mission_agent_is_reported(self):
        before={"projects":[],"missionProjectIds":["p"],"missionAgentIds":["a"]}
        after={"projects":[],"missionProjectIds":["p"],"missionAgentIds":[]}
        self.assertEqual(snapshot.compare(before,after), [{"kind":"missing_mission_agent","id":"a"}])


if __name__ == "__main__":
    unittest.main()

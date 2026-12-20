"""Read-only project/conversation inventory and loss checks across a local upgrade."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"Cannot read project metadata: {path}") from error


def collect(profile):
    profile = Path(profile).resolve(strict=True)
    projects = []
    for path in sorted((profile / ".creator-workspaces").glob("*/*/.creator/workspace.json")):
        manifest = read_json(path)
        workspace_id = manifest.get("id")
        if not isinstance(workspace_id, str) or not workspace_id:
            raise ValueError(f"Missing workspace identity: {path}")
        conversations_path = path.with_name("conversations.json")
        payload = read_json(conversations_path) if conversations_path.exists() else {"conversations": []}
        rows = payload.get("conversations")
        if not isinstance(rows, list) or any(not isinstance(row, dict) or not isinstance(row.get("id"), str) for row in rows):
            raise ValueError(f"Invalid conversations: {conversations_path}")
        projects.append({
            "key": path.parent.parent.relative_to(profile / ".creator-workspaces").as_posix(),
            "workspaceId": workspace_id,
            "rootDir": manifest.get("rootDir"),
            "conversationIds": sorted(row["id"] for row in rows),
        })
    project_ids, agent_ids = [], []
    db_path = profile / "codevalanche-store/codevalanche.db"
    if db_path.exists():
        with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
            if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Project database integrity check failed")
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if "missions_projects" in tables:
                project_ids = sorted(row[0] for row in db.execute("SELECT workspace_id FROM missions_projects"))
            if "missions_agents" in tables:
                agent_ids = sorted(row[0] for row in db.execute("SELECT agent_id FROM missions_agents"))
    return {"schema": "codevalanche.projects-upgrade-inventory@1", "projects": projects,
            "missionProjectIds": project_ids, "missionAgentIds": agent_ids}


def compare(before, after):
    problems = []
    current = {project["key"]: project for project in after["projects"]}
    for project in before["projects"]:
        found = current.get(project["key"])
        if found is None:
            problems.append({"kind": "missing_project", "key": project["key"]})
            continue
        if found["workspaceId"] != project["workspaceId"] or found.get("rootDir") != project.get("rootDir"):
            problems.append({"kind": "changed_project_binding", "key": project["key"]})
        for conversation_id in sorted(set(project["conversationIds"]) - set(found["conversationIds"])):
            problems.append({"kind": "missing_conversation", "key": project["key"], "id": conversation_id})
    for key, kind in [("missionProjectIds", "missing_mission_project"), ("missionAgentIds", "missing_mission_agent")]:
        problems.extend({"kind": kind, "id": value} for value in sorted(set(before[key]) - set(after[key])))
    return problems


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--before", type=Path)
    args = parser.parse_args()
    result = collect(args.profile)
    problems = compare(read_json(args.before), result) if args.before else []
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({**result, "problems": problems}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"projects": len(result["projects"]), "conversations": sum(len(p["conversationIds"]) for p in result["projects"]),
                      "missionProjects": len(result["missionProjectIds"]), "missionAgents": len(result["missionAgentIds"]), "problems": len(problems)}))
    return bool(problems)


if __name__ == "__main__":
    raise SystemExit(main())

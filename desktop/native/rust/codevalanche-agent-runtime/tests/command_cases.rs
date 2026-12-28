//! Which commands run, ask first or are refused, case by case.
use codevalanche_agent_process::delete_scope::refuses_delete_outside;
use codevalanche_agent_runtime::{
    kernel,
    runtime::{cancel_journal, policy::{command_decision, provider_context}},
    JournalConfig, RuntimeStore,
};
use serde_json::{json, Value};

fn risk(command: &str) -> String {
    command_decision(command)["risk"].as_str().unwrap().into()
}

#[test]
fn a_delete_of_a_system_home_or_outside_folder_is_blocked_in_every_spelling() {
    for command in [
        r"Remove-Item -Recurse -Force C:\Windows", r"ri -Recurse -Force C:\Windows\System32", r"rm -Recurse -Force C:\Windows",
        r"rm -rf C:\Windows", r#"rm -rf "C:\Windows""#, r"rm   -rf   C:\Windows", r"Rm -Rf C:\Windows",
        r#"REMOVE-ITEM -Recurse -Force "C:\Windows""#, r"Remove-Item -Path:C:\Windows -Recurse -Force",
        r"Remove-Item -LiteralPath:C:\Windows -Recurse -Force", r"Remove-Item -Literal-Path=C:\Windows -Recurse -Force",
        r"rm -rf C:\Users\dev\Desktop", r"rm -rf \server\share", r"Remove-Item -Recurse -Force \server\share", r"rm -rf ~/Documents",
        r"rm -rf %USERPROFILE%\Desktop", r"rm -rf $HOME\Documents", r"rm -rf $env:USERPROFILE\Desktop", r"Remove-Item -Recurse -Force .",
        r"rd C:\Windows /s /q", r"del C:\Windows\System32 /f /s /q", r"Remove-Item ..\outside -Recurse -Force", "rm -rf ../outside",
        "$(rm -rf /)", "`rm -rf /`", "eval 'rm -rf /'", "dd if=/dev/zero of=/dev/sda", "chmod 777 /", "mkfs.ext4 /dev/sda1",
    ] {
        assert_eq!(risk(command), "blocked", "{command}");
    }
}

#[test]
fn everyday_development_commands_are_never_blocked() {
    for command in [
        "npm run build", "pnpm test", "npx tsc", "node build.js", "node ./scripts/build.js", "node --version", r#"git commit -m "x""#,
        "git status", "Remove-Item ./dist -Recurse -Force", "Remove-Item -Path ./dist -Recurse -Force", "rm -rf ./node_modules",
        "chmod +x ./scripts/run-campaign.sh", "dd if=./fixtures/input.bin of=./artifacts/output.bin bs=4k",
        "$report = Get-Content ./report.json; Write-Output $report", "rmdir /s /q ./dist",
    ] {
        assert_eq!(risk(command), "allow", "{command}");
    }
    // These reach the network or change something outside the project.
    for command in ["npm install", "git push"] {
        assert_eq!(risk(command), "approval_required", "{command}");
    }
}

#[test]
fn a_command_that_cannot_be_read_in_advance_asks_first() {
    for command in [
        "Remove-Item $target -Recurse -Force", "rm -rf $unknownTarget", "Remove-Item * -Recurse -Force",
        r"powershell -EncodedCommand UgBlAG0AbwB2AGUALQBJAHQAZQBtACAAQwA6AFwA", "echo $(git rev-parse --short HEAD)",
    ] {
        assert_eq!(risk(command), "approval_required", "{command}");
    }
    for command in [
        r"$cmd='Remove-Item'; & $cmd -Recurse C:\", r"& ('Remove-'+'Item') C:\", r"`Remove-Item` C:\",
        r#"node -e "require('fs').rmSync('C:/Windows',{recursive:true})""#, r#"node-e "require('fs').rmSync('C:/Windows',{recursive:true})""#,
        r#"python -c "import shutil; shutil.rmtree('C:/Windows')""#, r#"python-c "import shutil; shutil.rmtree('C:/Windows')""#,
        r#"powershell -Command "Remove-Item C:\Windows -Recurse -Force""#, r#"powershell-command "Remove-Item C:\Windows -Recurse -Force""#,
        r#"pwsh -c "rm -rf /""#, r#"cmd /c "rmdir /s /q C:\Windows""#, r"gci C:\ -Recurse | Remove-Item -Force",
        r#"deno eval "console.log(1)""#, r#"bun -e "console.log(1)""#, r"REMOVE-ITEM -Path:C:\Windows -Recurse -Force", r#"Rm   -Rf   "C:\Windows""#,
        r"echo hi > C:\Users\dev\Desktop\proof.txt", r"echo hi >> %USERPROFILE%\proof.txt", r"Move-Item ./dist C:\Windows\Temp\dist",
        r"Remove-Item $HOME\Documents -Force", r"rename-item ./dist ..\dist-old",
    ] {
        assert_ne!(risk(command), "allow", "{command}");
    }
}

/// Every spelling of a delete is read for the folder it goes into: a plain one
/// may go, one that is a link to a folder outside the project may not.
#[cfg(unix)]
#[test]
fn a_delete_through_a_link_out_of_the_project_is_refused_in_every_spelling() {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("project");
    std::fs::create_dir_all(project.join("deep")).unwrap();
    std::fs::create_dir(root.path().join("outside")).unwrap();
    for folder in ["dist", "node_modules"] {
        std::fs::create_dir(project.join(folder)).unwrap();
    }
    let refused = |command: &str| refuses_delete_outside(command, &project, &project);
    let commands = [
        "rm -rf ./dist", "rm -r ./dist", "rm -fr ./dist/", "rm --recursive --force ./dist", "rm -rf ./node_modules ./dist/",
        "Remove-Item ./dist -Recurse -Force", "Remove-Item -Path ./dist -Recurse", "Remove-Item -LiteralPath:./dist -Recurse",
        "ri -Recurse -Force ./dist/", "del -Recurse ./dist", "Remove-Item ./node_modules -Recurse -Force; rm -rf ./dist/",
        "rm -rf node_modules && rm -rf dist",
    ];
    for command in commands {
        assert!(!refused(command), "{command}");
    }
    std::fs::remove_dir(project.join("dist")).unwrap();
    std::os::unix::fs::symlink(root.path().join("outside"), project.join("dist")).unwrap();
    for command in commands {
        assert!(refused(command), "{command}");
    }
    assert!(!refused("rm -rf ./node_modules") && !refused("npm run build"));
    // A folder above is judged from where the command runs.
    let deep = project.join("deep");
    assert!(!refuses_delete_outside("rm -r ../node_modules", &project, &deep));
    assert!(refuses_delete_outside("rm -r ../../outside", &project, &deep));
}

const NOW: &str = "2026-01-01T00:00:00.000Z";

/// Whatever the tool allows, a stop is confirmed only once it has ended.
#[test]
fn a_stop_waits_for_every_running_tool() {
    let root = tempfile::tempdir().unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: root.path().join("journal"), owner_id: "fixture".into(), external_key: None, created_at: NOW.into(),
    }).unwrap();
    for policy in ["reversible", "boundary_only", "non_cancelable_after_start"] {
        for running in [true, false] {
            let run = format!("run_{policy}_{running}");
            let tool = json!({"toolCallId": "call", "capabilityId": "fixture.echo", "providerId": "fixture"});
            let with = |extra: Value| {
                let mut payload = tool.clone();
                payload.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
                payload
            };
            store.append(&run, "run.started", &json!({"actor": {"id": "fixture", "kind": "local_user"}, "workspace": {"id": "fixture"},
                "permissionSnapshot": [], "goal": "Fixture"}), NOW).unwrap();
            store.append(&run, "tool.requested", &with(json!({"input": {}, "cancelPolicy": policy})), NOW).unwrap();
            store.append(&run, "tool.started", &tool, NOW).unwrap();
            if !running {
                store.append(&run, "tool.resolved", &with(json!({"output": {}})), NOW).unwrap();
            }
            cancel_journal(&store, &run, "user", NOW).unwrap();
            let state = kernel::replay(&store.read_run(&run).unwrap()).unwrap();
            assert_eq!((state["cancelRequested"] == true, state["status"] == "cancelled"), (running, !running), "{run}");
        }
    }
}

#[test]
fn only_a_tool_that_changes_something_is_given_the_permissions_of_the_run() {
    let state = json!({"runId": "run", "actor": {"id": "actor"}, "workspace": {"rootRef": "local:/tmp/project"}, "permissionMode": "ask",
        "permissionSnapshot": [{"scope": "fs.write", "grant": "ask", "boundary": "run"}], "toolCalls": []});
    let tool = |capability: &str| json!({"capabilityId": capability, "providerId": "fs", "toolCallId": "call", "input": {"relativePath": "x.txt"}});
    assert!(provider_context(&state, &tool("fs.list_dir"), &[]).is_null());
    let context = provider_context(&state, &tool("fs.write_file"), &[]);
    assert_eq!((&context["runId"], &context["permissionMode"], &context["oneTimeGrants"]), (&json!("run"), &json!("ask"), &json!([])));
    assert_eq!(context["permissionSnapshot"], state["permissionSnapshot"]);
    let mut nobody = state.clone();
    nobody["actor"] = Value::Null;
    assert!(provider_context(&nobody, &tool("fs.write_file"), &[]).is_null());
}

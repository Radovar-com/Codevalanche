//! Compile the real native tool host and broker without compiling Tauri.
#![allow(dead_code)]
#[path = "../../../../../desktop/src-tauri/src/native_composition/agents_owners_browser.rs"]
mod agents_owners_browser;
#[path = "../../../../../desktop/src-tauri/src/native_composition/agents_tools_browser.rs"]
mod agents_tools_browser;
mod agents_tools {
    use serde_json::{Map, Value};
    use std::{path::PathBuf, sync::Arc};
    pub struct ToolCall {
        pub run_id: String,
        pub workspace_id: String,
        pub workspace_root: PathBuf,
        pub conversation_id: String,
        pub call_id: String,
        pub tool: String,
        pub arguments: Map<String, Value>,
        pub cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
    }
}
// `execute` reads the live browser authority for its consent registry. The
// tests drive `execute_on` / `execute_with_owned` with an explicit host, so
// there is no authority here, exactly as before the shell has created one.
mod web {
    pub struct NoBrowserAuthority;
    impl NoBrowserAuthority {
        pub fn consent_store(&self) -> codevalanche_browser_runtime::consent::ConsentStore {
            unreachable!("no browser authority exists in this harness")
        }
    }
    pub fn browser_authority() -> Option<NoBrowserAuthority> {
        None
    }
}
mod agents_tools_preview {
    use super::agents_tools::ToolCall;
    use codevalanche_agent_runtime::AgentContext;
    use codevalanche_browser_runtime::OwnedPreviewSession;
    // Live app admission is replaced by a synthetic owner in the test below.
    pub fn owned_browser(_: &AgentContext, _: &ToolCall, _: &str) -> Option<OwnedPreviewSession> {
        None
    }
}
#[cfg(test)]
#[path = "../../../../git/fn6-preview-contract.rs"]
mod preview_fixture;

#[cfg(test)]
mod tests {
    use super::{
        agents_owners_browser::EmbeddedBrowserBroker,
        agents_tools::ToolCall,
        agents_tools_browser::{execute_on, execute_with_owned, Host, CONSENT_UNAVAILABLE},
        preview_fixture,
    };
    use codevalanche_agent_runtime::AgentContext;
    use codevalanche_browser_runtime::{
        BrowserAuthority, BrowserRequest, BrowserSubject, OwnedPreviewSession, PreviewLaunch,
    };
    use codevalanche_workspace_preview::{PreviewAuthority, PreviewService};
    use codevalanche_workspace_web_core::{Context, WebResult};
    use serde_json::{json, Value};
    use std::{collections::HashMap, fs, path::PathBuf, sync::Arc};
    struct Cleanup;
    impl PreviewAuthority for Cleanup {
        fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
            Ok(())
        }
        fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
            Ok(())
        }
    }

    #[test]
    fn owned_preview_native_tools_only_bypass_ask_with_a_current_exact_proof() {
        let (_temp, ctx, manifest) = preview_fixture::fixture(false);
        let id = manifest["id"].as_str().unwrap();
        let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
        fs::write(root.join("index.html"), "<p>synthetic marker</p>").unwrap();
        let service = PreviewService::with_authority(Arc::new(Cleanup));
        service.start(&ctx, id, None, true).unwrap();
        let running = preview_fixture::wait_running(&service, &ctx, &manifest);
        let url = running["url"].as_str().unwrap();
        let settings = ctx
            .projects
            .profile_dir
            .join("synthetic-browser-settings.json");
        let set = |mode| {
            fs::write(&settings, serde_json::to_vec(&json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":mode}})).unwrap()).unwrap()
        };
        set("ask");
        // No browser executable or fallback root configured. The real FN5 owner
        // reaches its driver boundary; the test does not invent a successful open.
        let browser = BrowserAuthority::from_values(&HashMap::from([
            (
                "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
                settings.to_string_lossy().into_owned(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_ROOT".into(),
                ctx.projects.storage_root.to_string_lossy().into_owned(),
            ),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                ctx.projects.profile_dir.to_string_lossy().into_owned(),
            ),
        ]))
        .unwrap();
        let agent = AgentContext {
            projects: ctx.projects.clone(),
            request_id: "synthetic".into(),
            now: ctx.now(),
        };
        let mut call = ToolCall {
            run_id: "owned-preview-contract-run".into(),
            workspace_id: id.into(),
            workspace_root: root.clone(),
            conversation_id: "synthetic".into(),
            call_id: "synthetic".into(),
            tool: "browser_open".into(),
            arguments: json!({"url":url}).as_object().unwrap().clone(),
            cancelled: Arc::new(|| false),
        };
        let broker = EmbeddedBrowserBroker::default();
        broker.register(id, "synthetic-client", true);
        let host = Host {
            broker: &broker,
            settings: &|| json!({"openWebsites":"ask"}),
            // No browser authority here, so an Ask site has no one to ask.
            consents: None,
        };
        let resolve = |_: &AgentContext, call: &ToolCall, url: &str| {
            service
                .owned_browser(&ctx, &manifest, &call.run_id, &call.workspace_root, url)
                .ok()
                .flatten()
                .map(|proof| OwnedPreviewSession::new(&browser, proof))
        };
        assert_eq!(execute_on(&host, &call)["error"], CONSENT_UNAVAILABLE);
        assert_eq!(
            execute_with_owned(&host, Some(&agent), &call, resolve)["error"],
            "browser_executable_unavailable"
        );
        let mut foreign = agent.clone();
        foreign.projects.owner_id = "foreign-user".into();
        assert_eq!(
            execute_with_owned(&host, Some(&foreign), &call, resolve)["error"],
            "embedded_browser_run_binding_mismatch"
        );
        foreign.projects.tenant_id = "foreign-tenant".into();
        assert_eq!(
            execute_with_owned(&host, Some(&foreign), &call, resolve)["error"],
            "embedded_browser_run_binding_mismatch"
        );
        set("block");
        let blocked = execute_with_owned(&host, Some(&agent), &call, resolve);
        assert!(blocked["error"]
            .as_str()
            .unwrap()
            .contains("blocked by Settings"));
        set("ask");
        for foreign_url in ["http://127.0.0.1:1", "https://example.invalid/"] {
            call.arguments.insert("url".into(), json!(foreign_url));
            assert_eq!(
                execute_with_owned(&host, Some(&agent), &call, resolve)["error"],
                CONSENT_UNAVAILABLE
            );
        }
        call.tool = "browser_snapshot".into();
        call.arguments = json!({"tabId":"owned-preview-00000000-0000-0000-0000-000000000000"})
            .as_object()
            .unwrap()
            .clone();
        assert_eq!(
            execute_with_owned(&host, Some(&agent), &call, resolve)["error"],
            "embedded_browser_site_unavailable"
        );
        // Even a wire caller with the exact known launch cannot assert a proof.
        browser.publish_launch(PreviewLaunch {
            tenant_id: ctx.projects.tenant_id.clone(),
            workspace_id: id.into(),
            launch_id: running["launchId"].as_str().unwrap().into(),
            url: url.into(),
            status: "running".into(),
        });
        let wire = browser.answer(BrowserRequest { method: "POST".into(), path: "/api/codevalanche-desktop/browser/preview".into(),
            query: vec![], headers: vec![], body: serde_json::to_vec(&json!({"workspaceId":id,"action":"observe","url":url,"ownedPreview":true,"runKey":"wire"})).unwrap(),
            subject: BrowserSubject { tenant_id: ctx.projects.tenant_id.clone(), user_id: ctx.projects.owner_id.clone(), roles: vec!["owner".into()], disabled_actions: vec![] }, app_origin: String::new() });
        assert_eq!(wire.status, 202);
        assert_eq!(
            serde_json::from_slice::<Value>(&wire.body).unwrap()["result"]["pending"],
            true
        );
        service.stop(&ctx, id, None).unwrap();
        call.tool = "browser_open".into();
        call.arguments = json!({"url":url}).as_object().unwrap().clone();
        assert_eq!(
            execute_with_owned(&host, Some(&agent), &call, resolve)["error"],
            CONSENT_UNAVAILABLE
        );
        super::agents_tools_browser::forget(&call.run_id);
    }

    /// The Chromium the browser tests use: the explicit one, else the one the
    /// repository's Playwright resolves (it honours PLAYWRIGHT_BROWSERS_PATH, as
    /// the Node browser tests do).
    fn test_chromium() -> String {
        if let Ok(explicit) = std::env::var("CODEVALANCHE_TEST_OWNED_PREVIEW_CHROMIUM") {
            return explicit;
        }
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let out = std::process::Command::new("node")
            .current_dir(repo)
            .args(["--input-type=module", "-e", "const { chromium } = await import('@playwright/test'); process.stdout.write(chromium.executablePath())"])
            .output()
            .expect("node runs");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    }

    #[test]
    fn owned_preview_browser_actions_close_before_the_proxy_port_releases() {
        use std::{
            io::{BufRead, BufReader},
            net::{TcpListener, TcpStream},
            sync::{atomic::AtomicBool, Mutex},
            time::Duration,
        };
        struct CheckClose(Mutex<Option<(u16, u16)>>);
        impl PreviewAuthority for CheckClose {
            fn human_control(&self, _: &Context, _: &str, _: &str) -> WebResult<()> {
                Ok(())
            }
            fn dispose_browser_sessions(&self, _: &Context, _: &str) -> WebResult<()> {
                if let Some((proxy, devtools)) = self.0.lock().unwrap().take() {
                    assert!(TcpStream::connect_timeout(&([127,0,0,1], devtools).into(), Duration::from_millis(250)).is_err(),
                        "the actual owned browser endpoint must be closed before Preview cleanup returns");
                    assert!(
                        TcpListener::bind(("127.0.0.1", proxy)).is_err(),
                        "browser cleanup runs before the actual proxy port releases"
                    );
                }
                Ok(())
            }
        }
        let executable = test_chromium();
        assert!(std::path::Path::new(&executable).is_file(), "Chromium missing: {executable}");
        let (_temp, ctx, manifest) = preview_fixture::fixture(false);
        let id = manifest["id"].as_str().unwrap();
        let root = PathBuf::from(manifest["rootDir"].as_str().unwrap());
        fs::write(root.join("index.html"), r#"<!doctype html><title>Owned home</title><h1>OWNED_PREVIEW_HOME</h1><a id="next" href="/next.html">Open next</a>"#).unwrap();
        // Managed Preview blocks form submissions. Observe the real focused
        // keyboard event and input value within the served document.
        fs::write(root.join("next.html"), r#"<!doctype html>
<title>Owned next</title><h1>OWNED_PREVIEW_NEXT</h1>
<input id="typed" aria-label="Field"><output id="pressed"></output>
<script>
const field = document.getElementById("typed");
field.addEventListener("keydown", event => {
  if (event.key === "Enter") {
    document.getElementById("pressed").textContent = "OWNED_PREVIEW_TYPED:" + field.value;
  }
});
</script><div style="height:2400px"></div>"#).unwrap();
        let hooks = Arc::new(CheckClose(Mutex::new(None)));
        let service = PreviewService::with_authority(hooks.clone());
        service.start(&ctx, id, None, true).unwrap();
        let running = preview_fixture::wait_running(&service, &ctx, &manifest);
        let url = running["url"].as_str().unwrap();
        let port = running["port"].as_u64().unwrap() as u16;
        let browser_profiles = ctx.projects.profile_dir.join("owned-cdp-fixture");
        let browser = BrowserAuthority::from_values(&HashMap::from([
            ("CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE".into(), executable),
            (
                "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
                browser_profiles.to_string_lossy().into_owned(),
            ),
            (
                "CODEVALANCHE_WORKSPACE_ROOT".into(),
                ctx.projects.storage_root.to_string_lossy().into_owned(),
            ),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                ctx.projects.profile_dir.to_string_lossy().into_owned(),
            ),
        ]))
        .unwrap();
        let agent = AgentContext {
            projects: ctx.projects.clone(),
            request_id: "synthetic".into(),
            now: ctx.now(),
        };
        let broker = EmbeddedBrowserBroker::default();
        broker.register(id, "synthetic-client", true);
        let host = Host {
            broker: &broker,
            settings: &|| json!({"openWebsites":"ask"}),
            // No browser authority here, so an Ask site has no one to ask.
            consents: None,
        };
        let resolve = |_: &AgentContext, call: &ToolCall, url: &str| {
            service
                .owned_browser(&ctx, &manifest, &call.run_id, &call.workspace_root, url)
                .ok()
                .flatten()
                .map(|proof| OwnedPreviewSession::new(&browser, proof))
        };
        let run = "headless-owned-preview-contract";
        let execute = |run_id: &str, tool: &str, arguments: Value| {
            execute_with_owned(
                &host,
                Some(&agent),
                &ToolCall {
                    run_id: run_id.into(),
                    workspace_id: id.into(),
                    workspace_root: root.clone(),
                    conversation_id: "synthetic".into(),
                    call_id: "synthetic".into(),
                    tool: tool.into(),
                    arguments: arguments.as_object().unwrap().clone(),
                    cancelled: Arc::new(|| false),
                },
                resolve,
            )
        };
        let call = |tool: &str, arguments: Value| execute(run, tool, arguments);
        let ok = |tool: &str, args: Value| {
            let answer = call(tool, args);
            assert_eq!(answer["ok"], true, "{tool}: {:?}", answer.get("error"));
            answer
        };
        let opened = ok("browser_open", json!({"url":url}));
        let tab = opened["result"]["tabId"].as_str().unwrap();
        assert!(tab.starts_with("owned-preview-"));
        let mut profiles = fs::read_dir(&browser_profiles).unwrap();
        let profile = profiles.next().unwrap().unwrap().path();
        assert!(profiles.next().is_none());
        let mut first = String::new();
        BufReader::new(fs::File::open(profile.join("DevToolsActivePort")).unwrap())
            .read_line(&mut first)
            .unwrap();
        let devtools: u16 = first.trim().parse().unwrap();
        *hooks.0.lock().unwrap() = Some((port, devtools));
        std::thread::scope(|threads| {
            let studio = threads.spawn(|| {
                let commands = broker
                    .wait(id, "synthetic-client", 3000, &AtomicBool::new(false))
                    .unwrap();
                assert_eq!(commands.len(), 1);
                assert_eq!(commands[0]["request"]["action"], "list");
                let id_in = commands[0]["id"].as_str().unwrap();
                assert!(broker.begin(id, "synthetic-client", id_in));
                assert!(broker.complete(
                    id,
                    "synthetic-client",
                    id_in,
                    &json!({"ok":true,"result":{"tabs":[]}})
                ));
            });
            let list = ok("browser_list_tabs", json!({}));
            studio.join().unwrap();
            assert_eq!(list["result"]["tabs"][0]["tabId"], tab);
        });
        let snapshot = ok("browser_snapshot", json!({"tabId":tab}));
        assert!(snapshot["result"]["visibleText"]
            .as_str()
            .unwrap()
            .contains("OWNED_PREVIEW_HOME"));
        let element = snapshot["result"]["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["text"] == "Open next")
            .unwrap();
        let click =
            json!({"tabId":tab,"snapshotId":snapshot["result"]["snapshotId"],"ref":element["ref"]});
        ok("browser_click", click.clone());
        assert_eq!(call("browser_click", click)["ok"], false);
        let next = ok("browser_snapshot", json!({"tabId":tab}));
        assert!(next["result"]["visibleText"]
            .as_str()
            .unwrap()
            .contains("OWNED_PREVIEW_NEXT"));
        let input = next["result"]["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["ariaLabel"] == "Field")
            .unwrap();
        ok(
            "browser_type",
            json!({"tabId":tab,"snapshotId":next["result"]["snapshotId"],"ref":input["ref"],"text":"typed-marker"}),
        );
        ok("browser_press", json!({"tabId":tab,"key":"Enter"}));
        let after_press = ok("browser_snapshot", json!({"tabId":tab}));
        assert!(after_press["result"]["visibleText"]
            .as_str()
            .unwrap()
            .contains("OWNED_PREVIEW_TYPED:typed-marker"));
        ok(
            "browser_scroll",
            json!({"tabId":tab,"direction":"down","amount":200}),
        );
        ok("browser_navigate", json!({"tabId":tab,"url":url}));
        let history = ok("browser_history", json!({"tabId":tab,"direction":"back"}));
        assert_eq!(history["result"]["history"]["moved"], true);
        let screenshot = ok("browser_screenshot", json!({"tabId":tab}));
        assert_eq!(screenshot["screenshot"]["mimeType"], "image/png");
        assert!(screenshot["screenshot"]["dataBase64"]
            .as_str()
            .unwrap()
            .starts_with("iVBORw0KGgo"));
        assert_eq!(
            call(
                "browser_navigate",
                json!({"tabId":tab,"url":"http://127.0.0.1:1"})
            )["ok"],
            false
        );
        assert_eq!(
            execute("foreign-run", "browser_snapshot", json!({"tabId":tab}))["error"],
            "embedded_browser_site_unavailable"
        );
        assert_eq!(service.stop(&ctx, id, None).unwrap()["status"], "stopped");
        assert!(hooks.0.lock().unwrap().is_none());
        assert!(TcpListener::bind(("127.0.0.1", port)).is_ok());
        assert_eq!(call("browser_snapshot", json!({"tabId":tab}))["ok"], false);
        super::agents_tools_browser::forget(run);
    }
}

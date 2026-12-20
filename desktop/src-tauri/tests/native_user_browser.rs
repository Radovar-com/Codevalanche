//! Real production UI-thread owner and WebView2, with an isolated loopback page.
//! Run explicitly: cargo test --test native_user_browser -- --ignored --nocapture
//! This integration target receives the existing ComCtl32 v6 test manifest.

#![cfg(target_os = "windows")]

use std::io::{BufRead, Read, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};

use codevalanche_desktop_shell::commands::authorities::user_browser::production_runtime;
use codevalanche_desktop_shell::commands::user_browser::UserBrowserAuthority;
use codevalanche_desktop_shell::host_bridge::{HostAuthorities, HostGroup, HostInvoke};
use serde_json::{json, Value};
use tauri::{WebviewUrl, WebviewWindowBuilder};

struct RegisteredAuthority(HostInvoke);
impl UserBrowserAuthority for RegisteredAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        (self.0)(path, request)
    }
}

const PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>Native browser fixture</title>
<style>body{font:18px system-ui;margin:48px}label,input,button,output{display:block;margin:16px 0}input,button{font:inherit;padding:12px}</style>
<label for="name">Name</label><input id="name"><button id="submit">Submit</button><output id="result">Ready</output>
<script>
let clicks=0;
document.querySelector('#submit').addEventListener('click',()=>{
  clicks++;
  // Tab 6 (23 Oct): nothing of the agent is drawn in the page's own world any more.
  const marker=document.querySelector('[data-codevalanche-agent-cursor]')?'page':'none';
  document.querySelector('#result').textContent='Submitted: '+document.querySelector('#name').value+' | clicks='+clicks+' | marker='+marker+' | engine='+navigator.userAgent;
});
if (location.search) {
  const role = new URLSearchParams(location.search).get("set")
  if (role) {
    document.cookie = "testRole=" + role + "; Path=/"
    localStorage.setItem("role", role)
  }
  if (location.search === "?logout") {
    document.cookie = "testRole=; Max-Age=0; Path=/"
    localStorage.removeItem("role")
  }
  const cookie = document.cookie.split("; ").find(x => x.startsWith("testRole="))
  document.title = "proof-" + (cookie || "none") + "-" + (localStorage.getItem("role") || "none")
}
</script>"#;
// Lot G — G3 (N1): the attachment the Downloads drill asks for.
const DOWNLOAD_PATH: &str = "/fixture-download";
const DOWNLOAD_BODY: &str = "native download fixture";

#[test]
#[ignore = "creates a real WebView2 owner with a disposable scratch profile"]
fn native_user_browser_agent_fixture() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let fixture = format!("http://{address}/");
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else {
                break;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buffer = [0u8; 4096];
            let _ = stream.read(&mut buffer);
            // Lot G — G3 (N1): one harmless attachment, for the Downloads setting.
            if buffer.starts_with(format!("GET {DOWNLOAD_PATH} ").as_bytes()) {
                let response = format!("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=\"fixture.txt\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", DOWNLOAD_BODY.len(), DOWNLOAD_BODY);
                let _ = stream.write_all(response.as_bytes());
                continue;
            }
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", PAGE.len(), PAGE);
            let _ = stream.write_all(response.as_bytes());
        }
    });
    let scratch = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors().nth(2).expect("desktop project root")
        .join("scratchpad/public-readiness-20260907");
    std::fs::create_dir_all(&scratch).unwrap();
    let profile = tempfile::Builder::new()
        .prefix("native-browser-owner-")
        .tempdir_in(scratch)
        .unwrap();
    let profile_path = profile.path().to_path_buf();
    let (completed_send, completed_receive) = std::sync::mpsc::sync_channel(1);
    let app = tauri::Builder::<tauri::Wry>::default().any_thread().setup(move |app| {
        WebviewWindowBuilder::new(app, codevalanche_desktop_shell::MAIN_STUDIO_LABEL, WebviewUrl::External(url::Url::parse("about:blank").unwrap()))
            .visible(false).inner_size(1000.0, 800.0).data_directory(profile_path.join("studio")).build()?;
        let (event_send, event_receive) = std::sync::mpsc::channel();
        let settings_path = profile_path.join("settings.json"); // Lot G — G3 (N1)
        let chosen_folder = profile_path.join("chosen-downloads"); // Lot G — G3 (N1)
        let runtime = production_runtime(app.handle().clone(), profile_path.clone(), settings_path.clone(), Arc::new(move |value| { let _ = event_send.send(value); }));
        let authorities = HostAuthorities::default();
        runtime.register(&authorities);
        let registered = RegisteredAuthority(authorities.get(HostGroup::UserBrowser).expect("native registration"));
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            let result = (|| -> Result<Value, String> {
                let invoke = |path: &str, request: &Value| codevalanche_desktop_shell::commands::user_browser::dispatch(&registered, path, request);
                let call = |path: &str, request: Value| -> Result<Value, String> {
                    let value = invoke(path, &request);
                    if value.get("ok").and_then(Value::as_bool) == Some(true) { Ok(value) } else { Err(format!("{path}: {value}")) }
                };
                let workspace_id = "browser-workspace-fixture";
                call("userBrowser.createTab", json!({ "workspaceId": workspace_id, "tabId": "fixture-tab", "url": fixture,
                    "bounds": { "x": 0, "y": 0, "width": 900, "height": 700 }, "visible": true }))?;
                let deadline = Instant::now() + Duration::from_secs(20);
                loop {
                    let event = event_receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|error| error.to_string())?;
                    if event.get("type").and_then(Value::as_str) == Some("loadFinished") { break; }
                }
                // The opt-in MCP test supplies only agent requests over this
                // disposable test process's stdin. No product transport is added.
                if std::env::var("CODEVALANCHE_NATIVE_BROWSER_STDIO_FIXTURE").as_deref() == Ok("1") {
                    println!("BROWSER_READY");
                    let _ = std::io::stdout().flush();
                    for line in std::io::stdin().lock().lines() {
                        let line = line.map_err(|error| error.to_string())?;
                        let command: Value = serde_json::from_str(&line).map_err(|error| error.to_string())?;
                        let response = invoke("userBrowser.agent", &command["request"]);
                        println!("BROWSER_REPLY {}", json!({ "id": command["id"], "response": response }));
                        let _ = std::io::stdout().flush();
                    }
                    return Ok(json!({ "nativeWebView2": true, "stdioFixtureCompleted": true }));
                }
                let listed = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "list" }))?;
                // Lot E — E5 (Q89): the shell now says it can take pictures (was `false`).
                if listed["result"]["tabs"][0]["tabId"] != "fixture-tab" || listed["result"]["screenshotSupported"] != true { return Err(listed.to_string()); }
                let request = |action: &str| json!({ "workspaceId": workspace_id, "action": action, "tabId": "fixture-tab" });
                // A picture of the fixture tab from the real WebView2: a PNG, bounded.
                let shot = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "screenshot", "tabId": "fixture-tab", "expectedUrl": fixture.clone() }))?;
                let data = shot["screenshot"]["dataBase64"].as_str().ok_or_else(|| format!("screenshot without a picture: {}", shot["result"]))?;
                let (width, height) = (shot["result"]["width"].as_u64().unwrap_or(0), shot["result"]["height"].as_u64().unwrap_or(0));
                if !data.starts_with("iVBORw0KGgo") || width == 0 || height == 0 || width.max(height) > 1568 || data.len() > 2_097_152 {
                    return Err(format!("unbounded screenshot {width}x{height}, {} base64 chars", data.len()));
                }
                // The page the person allowed is the only page whose picture leaves.
                let elsewhere = invoke("userBrowser.agent", &json!({ "workspaceId": workspace_id, "action": "screenshot", "tabId": "fixture-tab", "expectedUrl": "http://127.0.0.1:1/elsewhere" }));
                if elsewhere["error"] != "user_browser_agent_site_changed" { return Err(elsewhere.to_string()); }
                let first = call("userBrowser.agent", request("snapshot"))?;
                let elements = first["result"]["elements"].as_array().ok_or("missing elements")?;
                let input = elements.iter().find(|element| element["name"] == "Name").ok_or("Name input missing")?;
                let typed = json!({ "workspaceId": workspace_id, "action": "type", "tabId": "fixture-tab",
                    "snapshotId": first["result"]["snapshotId"], "ref": input["ref"], "text": "native owner <proof>" });
                call("userBrowser.agent", typed.clone())?;
                if invoke("userBrowser.agent", &typed)["error"] != "user_browser_agent_snapshot_stale" { return Err("consumed snapshot accepted".into()); }
                let second = call("userBrowser.agent", request("snapshot"))?;
                let button = second["result"]["elements"].as_array().ok_or("missing elements")?.iter().find(|element| element["name"] == "Submit").ok_or("Submit missing")?;
                let clicked = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "click", "tabId": "fixture-tab",
                    "snapshotId": second["result"]["snapshotId"], "ref": button["ref"] }))?;
                // Tab 6: the cursor, ring and name drawn from an isolated world at the rect the click measured.
                let target = &clicked["result"]["target"];
                let drawn = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "overlay", "tabId": "fixture-tab", "kind": "click",
                    "x": target["x"], "y": target["y"], "width": target["width"], "height": target["height"], "color": "#d97757", "reducedMotion": true, "label": "Opus 5.5 overlay canary" }))?;
                if drawn["result"]["drawn"] != true { return Err(drawn.to_string()); }
                let final_snapshot = call("userBrowser.agent", request("snapshot"))?;
                let final_text = final_snapshot["result"]["text"].as_str().unwrap_or("");
                if !final_text.contains("Submitted: native owner <proof> | clicks=1 | marker=none") || final_text.contains("overlay canary") { return Err(final_snapshot.to_string()); }
                let wrong_owner = invoke("userBrowser.agent", &json!({ "workspaceId": "other-owner", "action": "snapshot", "tabId": "fixture-tab" }));
                if wrong_owner["error"] != "user_browser_agent_workspace_mismatch" { return Err(wrong_owner.to_string()); }
                // Lot E — E5 (Q89): the picture passes the same gates.
                let wrong_owner_shot = invoke("userBrowser.agent", &json!({ "workspaceId": "other-owner", "action": "screenshot", "tabId": "fixture-tab" }));
                if wrong_owner_shot["error"] != "user_browser_agent_workspace_mismatch" { return Err(wrong_owner_shot.to_string()); }
                // Lot G — G3 (N1): Settings > Browser > Downloads reaches the real
                // WebView2 tab. Block refuses the file and the Studio hears it;
                // Allow with a chosen folder saves it there. Red before: Wry's
                // default handler saved both into WebView2's default folder.
                let download_url = format!("{}{DOWNLOAD_PATH}", fixture.trim_end_matches('/'));
                std::fs::write(&settings_path, json!({ "browser": { "downloads": "block" } }).to_string()).map_err(|error| error.to_string())?;
                call("userBrowser.navigateTab", json!({ "tabId": "fixture-tab", "url": download_url }))?;
                let deadline = Instant::now() + Duration::from_secs(20);
                loop {
                    let event = event_receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|error| format!("blocked download not refused: {error}"))?;
                    // The refusal has had its own event since `downloadRefused` (was `navigationDenied`).
                    if matches!(event.get("type").and_then(Value::as_str), Some("downloadRefused" | "navigationDenied")) && event.get("url").and_then(Value::as_str) == Some(download_url.as_str()) { break; }
                }
                std::fs::write(&settings_path, json!({ "browser": { "downloads": "allow", "downloadDirectory": chosen_folder.to_string_lossy() } }).to_string()).map_err(|error| error.to_string())?;
                call("userBrowser.navigateTab", json!({ "tabId": "fixture-tab", "url": download_url }))?;
                let saved = chosen_folder.join("fixture.txt");
                let deadline = Instant::now() + Duration::from_secs(20);
                while std::fs::read_to_string(&saved).ok().as_deref() != Some(DOWNLOAD_BODY) {
                    if Instant::now() >= deadline { return Err(format!("allowed download not saved in the chosen folder: {}", saved.display())); }
                    std::thread::sleep(Duration::from_millis(100));
                }
                call("userBrowser.setTabVisibility", json!({ "tabId": "fixture-tab", "visible": false }))?;
                let hidden = invoke("userBrowser.agent", &request("snapshot"));
                if hidden["error"] != "user_browser_agent_tab_hidden" { return Err(hidden.to_string()); }
                let hidden_shot = invoke("userBrowser.agent", &request("screenshot"));
                if hidden_shot["error"] != "user_browser_agent_tab_hidden" { return Err(hidden_shot.to_string()); }
                // Owner, 12 Oct 2026: a conversation that is not on screen keeps
                // its tab live and HIDDEN, and its run reads, types, clicks and
                // takes pictures there; no other conversation's run sees it.
                call("userBrowser.createTab", json!({ "workspaceId": workspace_id, "tabId": "background-tab", "url": fixture, "owner": "cvo-background",
                    "bounds": { "x": 0, "y": 0, "width": 900, "height": 700 }, "visible": false }))?;
                let deadline = Instant::now() + Duration::from_secs(20);
                loop {
                    let event = event_receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|error| format!("hidden tab never loaded: {error}"))?;
                    if event.get("type").and_then(Value::as_str) == Some("loadFinished") && event.get("tabId").and_then(Value::as_str) == Some("background-tab") { break; }
                }
                let owned = |action: &str, owner: &str| json!({ "workspaceId": workspace_id, "action": action, "tabId": "background-tab", "owner": owner });
                // The first picture of a tab loaded hidden: without the off-screen
                // reveal (capture.rs) this waited out the 15 s agent timeout.
                let first_started = Instant::now();
                let first_shot = call("userBrowser.agent", owned("screenshot", "cvo-background"))
                    .map_err(|error| format!("first hidden screenshot after {} ms: {error}", first_started.elapsed().as_millis()))?;
                let first_ms = first_started.elapsed().as_millis();
                if !first_shot["screenshot"]["dataBase64"].as_str().is_some_and(|data| data.starts_with("iVBORw0KGgo")) { return Err(first_shot["result"].to_string()); }
                let own_list = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "list", "owner": "cvo-background" }))?;
                if own_list["result"]["tabs"] != json!([{ "tabId": "background-tab", "url": fixture, "visible": false }]) { return Err(own_list.to_string()); }
                let other_list = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "list", "owner": "cvo-on-screen" }))?;
                let nobody_list = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "list" }))?;
                if other_list["result"]["tabs"] != json!([]) || nobody_list["result"]["tabs"].to_string().contains("background-tab") { return Err(format!("{other_list} {nobody_list}")); }
                let read = call("userBrowser.agent", owned("snapshot", "cvo-background"))?;
                let field = read["result"]["elements"].as_array().ok_or("missing elements")?.iter().find(|element| element["name"] == "Name").ok_or("Name input missing")?.clone();
                call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "type", "tabId": "background-tab", "owner": "cvo-background",
                    "snapshotId": read["result"]["snapshotId"], "ref": field["ref"], "text": "background run" }))?;
                let again = call("userBrowser.agent", owned("snapshot", "cvo-background"))?;
                let submit = again["result"]["elements"].as_array().ok_or("missing elements")?.iter().find(|element| element["name"] == "Submit").ok_or("Submit missing")?.clone();
                call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "click", "tabId": "background-tab", "owner": "cvo-background",
                    "snapshotId": again["result"]["snapshotId"], "ref": submit["ref"] }))?;
                let background_text = call("userBrowser.agent", owned("snapshot", "cvo-background"))?["result"]["text"].as_str().unwrap_or("").to_owned();
                if !background_text.contains("Submitted: background run | clicks=1") { return Err(background_text); }
                let started = Instant::now();
                let background_shot = call("userBrowser.agent", json!({ "workspaceId": workspace_id, "action": "screenshot", "tabId": "background-tab", "owner": "cvo-background", "expectedUrl": fixture.clone() }))
                    .map_err(|error| format!("hidden screenshot after {} ms: {error}", started.elapsed().as_millis()))?;
                let background_data = background_shot["screenshot"]["dataBase64"].as_str().ok_or("hidden screenshot without a picture")?;
                let background_size = (background_shot["result"]["width"].as_u64().unwrap_or(0), background_shot["result"]["height"].as_u64().unwrap_or(0));
                if !background_data.starts_with("iVBORw0KGgo") || background_size.0 == 0 || background_size.1 == 0 { return Err(background_shot["result"].to_string()); }
                let capture_ms = started.elapsed().as_millis();
                for refused in [invoke("userBrowser.agent", &owned("snapshot", "cvo-on-screen")), invoke("userBrowser.agent", &owned("screenshot", "cvo-on-screen")), invoke("userBrowser.agent", &request("snapshot").as_object().map(|object| { let mut object = object.clone(); object.insert("tabId".into(), json!("background-tab")); Value::Object(object) }).unwrap_or_default())] {
                    if refused["error"] != "user_browser_tab_not_found" { return Err(format!("another conversation reached the hidden tab: {refused}")); }
                }
                // The reveal is off screen and silent: the tab never turned visible.
                if let Some(leak) = event_receive.try_iter().find(|event| event.get("tabId").and_then(Value::as_str) == Some("background-tab") && event.get("type").and_then(Value::as_str) == Some("visibilityChanged")) { return Err(format!("the hidden tab announced a visibility change: {leak}")); }
                // Each read is from a fresh WebView2 at the same origin. The first role
                // survives sign-in and sign-out in the other profile.
                for (id, query, expected) in [
                    ("primary-set", "set=admin", "proof-testRole=admin-admin"),
                    ("cv2-first", "read", "proof-none-none"),
                    ("cv2-set", "set=client", "proof-testRole=client-client"),
                    ("primary-read", "read", "proof-testRole=admin-admin"),
                    ("cv2-read", "read", "proof-testRole=client-client"),
                    ("cv2-logout", "logout", "proof-none-none"),
                    ("primary-last", "read", "proof-testRole=admin-admin"),
                ] {
                    call("userBrowser.createTab", json!({ "workspaceId": workspace_id, "tabId": id,
                        "url": format!("{fixture}?{query}"), "bounds": { "x": 0, "y": 0, "width": 720, "height": 480 }, "visible": false }))?;
                    let until = Instant::now() + Duration::from_secs(12);
                    loop {
                        let event = event_receive.recv_timeout(until.saturating_duration_since(Instant::now()))
                            .map_err(|error| format!("{id}: {error}"))?;
                        if event["tabId"] == id && event["type"] == "titleChanged"
                            && event["title"].as_str().is_some_and(|s| s.starts_with("proof-")) {
                            if event["title"] != expected { return Err(format!("{id}: {event}")); }
                            break;
                        }
                    }
                    if id.starts_with("cv2-") && invoke("userBrowser.agent", &json!({
                        "workspaceId":workspace_id, "action":"snapshot", "tabId":id
                    }))["error"] != "user_browser_tab_not_found" { return Err(format!("secondary tab reached: {id}")); }
                    println!("verified {id}: {expected}");
                }
                Ok(json!({ "nativeWebView2": true, "separateSignIns": true, "result": final_text, "consumedSnapshotRefused": true, "wrongWorkspaceRefused": true, "hiddenTabRefused": true, "downloads": { "blockRefused": true, "allowSavedInChosenFolder": true }, "screenshot": { "width": width, "height": height, "base64Chars": data.len() },
                    "backgroundConversation": { "hiddenTabWorked": background_text, "hiddenScreenshot": { "width": background_size.0, "height": background_size.1, "base64Chars": background_data.len(), "ms": capture_ms, "firstAfterLoadMs": first_ms }, "otherConversationRefused": true } }))
            })();
            runtime.shutdown();
            let _ = completed_send.send(result);
            handle.exit(0);
        });
        Ok(())
    }).build(tauri::test::mock_context(tauri::test::noop_assets())).expect("native fixture app");
    app.run_return(|_, _| {});
    let result = completed_receive
        .recv_timeout(Duration::from_secs(2))
        .expect("native fixture completed")
        .expect("native owner actions");
    println!("{result}");
}

use super::*;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};

// Native proxy and Node bridge are real. Since TR-01/TR-02 the proxy answers every product path
// natively and never forwards to the retired Node backend, so provider execution is a deterministic
// native route on the companion paths, admitted by the proxy's own session check. It records the
// principal that admission resolved from the cookie the native jar actually carried.
const SESSION_SECRET:&str="synthetic-local-session-secret-must-not-be-used";
const COMPANION_PATH:&str="/api/codevalanche-desktop/agent/companion";
const RUNS_PATH:&str="/api/codevalanche-desktop/agent/runs";
struct CompanionRoute { seen: Arc<Mutex<Vec<String>>> }
impl crate::proxy::http_ingress::extensions::ExtensionHandler for CompanionRoute {
    fn methods(&self)->&'static [(&'static str,&'static str)] {&[("GET","workspace.read"),("POST","workspace.edit")]}
    // The catalog, and the run sequence the bridge drives: start, then `/input`, then `/run`.
    fn matches(&self,path:&str)->bool {path==COMPANION_PATH||path==RUNS_PATH||path.strip_prefix(RUNS_PATH).is_some_and(|rest|rest.starts_with('/'))}
    fn max_body(&self,method:&::http::Method,_:&'static str)->usize {if *method==::http::Method::POST {65_536} else {0}}
    fn serve(&self,request:&crate::proxy::http_ingress::extensions::ExtensionRequest<'_>)->Result<crate::proxy::http_ingress::extensions::ExtensionResponse,&'static str> {
        let mut headers=format!("{} {}\r\n",request.method.as_str().to_ascii_lowercase(),request.uri.path());
        for (name,value) in request.headers {headers.push_str(&format!("{}: {}\r\n",name.as_str(),String::from_utf8_lossy(value.as_bytes()).to_ascii_lowercase()));}
        self.seen.lock().unwrap().push(headers);
        // The local-owner cookie a signed-out or Guest desktop carries is the Guest principal.
        let principal=if request.session.user_id=="local-user" {"guest".to_owned()} else {request.session.user_id.clone()};
        let body=if *request.method==::http::Method::GET {
            json!({"ok":true,"workspaces":[{"id":principal,"name":"Account project","rootDir":"D:/fixture/project","slug":"project","updatedAt":"2026-10-12T00:00:00Z"}],"conversations":[],"defaults":{"workspaceRoot":null,"modelId":null}})
        }else{json!({"ok":true,"runId":format!("run_{principal}")})};
        Ok(crate::proxy::http_ingress::extensions::ExtensionResponse{status:200,headers:vec![("content-type".into(),"application/json".into())],body:body.to_string().into_bytes()})
    }
}
/// A desktop account session the proxy's admission accepts: the canonical signed envelope, minted
/// with the fixture secret for a named account in the local tenant.
fn account_cookie(user:&str,expires_at_ms:u64)->String {
    use base64::Engine;use hmac::Mac;
    let format=time::format_description::parse("[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z").unwrap();
    let expires=time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(expires_at_ms)*1_000_000).unwrap().format(&format).unwrap();
    let payload=json!({"claims":{"tenantId":"local-dev","userId":user,"displayName":"Fixture","email":null,"avatarUrl":null,"groups":[],
        "provider":"codevalanche-desktop","expiresAt":expires,"source":"local-dev","sourceVersion":null},
        "jti":format!("jti-{user}-{expires_at_ms}"),"issuedAtMs":crate::proxy::cookies::now_ms()});
    let payload=base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string());
    let mut mac=<hmac::Hmac<sha2::Sha256> as Mac>::new_from_slice(SESSION_SECRET.as_bytes()).unwrap();mac.update(payload.as_bytes());
    format!("{payload}.{}",base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}
fn adopt_account(jar:&crate::proxy::cookies::SessionCookieJar,user:&str) {
    let expires=crate::proxy::cookies::now_ms()+60_000;jar.adopt(account_cookie(user,expires),Some(expires));
}
struct NativeCompanion {
    proxy: crate::proxy::AuthenticatedProxy, seen: Arc<Mutex<Vec<String>>>,
    retired: Arc<std::sync::atomic::AtomicUsize>, stopped: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>, _root: tempfile::TempDir,
}
impl NativeCompanion {
    fn start(jar:Arc<crate::proxy::cookies::SessionCookieJar>)->Self {
        Self::start_with_agent(jar, None)
    }
    fn start_with_agent(
        jar: Arc<crate::proxy::cookies::SessionCookieJar>,
        agent: Option<(crate::native_route_extensions::agents::AgentIngress, codevalanche_static_pages::StaticStudio)>,
    ) -> Self {
        let root=tempfile::tempdir().unwrap();let profile=root.path().join("profile");std::fs::create_dir(&profile).unwrap();
        let kernel=root.path().join("kernel-host-presence-marker");std::fs::write(&kernel,b"").unwrap();
        let environment=std::collections::BTreeMap::from([
            ("NODE_ENV".to_owned(),"production".to_owned()),
            ("CODEVALANCHE_IDENTITY_ADAPTER".to_owned(),"desktop-cookie".to_owned()),
            ("CODEVALANCHE_SESSION_SECRET".to_owned(),SESSION_SECRET.to_owned()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),profile.to_string_lossy().into_owned()),
            ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".to_owned(),kernel.to_string_lossy().into_owned()),
        ]);
        // A trap for any forwarding to the retired backend: it only counts.
        let listener=std::net::TcpListener::bind("127.0.0.1:0").unwrap();listener.set_nonblocking(true).unwrap();
        let retired_origin=format!("http://{}",listener.local_addr().unwrap());
        let retired=Arc::new(std::sync::atomic::AtomicUsize::new(0));let stopped=Arc::new(AtomicBool::new(false));
        let (count,stop)=(retired.clone(),stopped.clone());
        let thread=std::thread::spawn(move || while !stop.load(Ordering::Acquire) {
            match listener.accept() {
                Ok(_)=>{count.fetch_add(1,Ordering::SeqCst);}
                Err(error) if error.kind()==std::io::ErrorKind::WouldBlock=>std::thread::sleep(Duration::from_millis(5)),
                Err(error)=>panic!("retired sentinel accept: {error}"),
            }
        });
        let seen=Arc::new(Mutex::new(Vec::new()));
        let mut native=crate::proxy::http_ingress::NativeRoutesConfig::from_values(Some("1"),&environment,Some(root.path())).unwrap();
        assert!(native.session.profile_ok,"fixture must satisfy canonical desktop admission");
        use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRoute};
        let (handler, studio): (Arc<dyn ExtensionHandler>, _) = match agent {
            Some((ingress, studio)) => (Arc::new(ingress), Some(Arc::new(studio))),
            None => (Arc::new(CompanionRoute { seen: seen.clone() }), None),
        };
        native.extensions.routes.push(ExtensionRoute { name: "companion-fixture", handler });
        let ingress=crate::proxy::http_ingress::HttpIngress::from_values(Some("1"),&environment).unwrap().with_native_routes(Some(native));
        let config=crate::proxy::ProxyConfig::new(retired_origin,"synthetic-launch-token")
            .with_http_ingress(Some(ingress)).with_static_studio(studio);
        let proxy=crate::proxy::AuthenticatedProxy::start(config,jar).unwrap();
        Self{proxy,seen,retired,stopped,thread:Some(thread),_root:root}
    }
}
impl Drop for NativeCompanion {
    fn drop(&mut self){
        self.stopped.store(true,Ordering::Release);let joined=self.thread.take().unwrap().join();
        if !std::thread::panicking(){joined.unwrap();assert_eq!(self.retired.load(Ordering::SeqCst),0,"a companion request reached the retired backend");}
    }
}
fn harness(input:Value)->Value {
    let script=repository_root().join("desktop/src-tauri/tests/companion_current_session_harness.mjs");
    let mut child=std::process::Command::new(test_node_executable()).arg(script)
        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(input.to_string().as_bytes()).unwrap();
    let output=child.wait_with_output().unwrap();assert!(output.status.success(),"fixture Node exited without an answer");
    serde_json::from_slice(&output.stdout).unwrap()
}
fn enrol(profile:&Path)->Value{harness(json!({"action":"enrol","registryPath":registry_path(profile)}))}
fn phone(port:u16,device:&Value,path:&str,body:Option<Value>)->Value {
    let mut input=json!({"action":"request","origin":format!("http://127.0.0.1:{port}"),"path":path,"deviceId":device["deviceId"],"deviceSecret":device["deviceSecret"]});
    if let Some(body)=body{input["method"]=json!("POST");input["body"]=body;}harness(input)
}
struct ProxyBridgeGuard(Arc<MobileBridgeAuthorityImpl>);
impl std::ops::Deref for ProxyBridgeGuard {type Target=MobileBridgeAuthorityImpl;fn deref(&self)->&Self::Target{&self.0}}
impl Drop for ProxyBridgeGuard {fn drop(&mut self){self.0.shutdown();}}
fn enabled_proxy_bridge(profile:&Path,proxy:&crate::proxy::AuthenticatedProxy)->ProxyBridgeGuard {
    let mut config=profile_config(profile);config.sidecar_origin=proxy.origin().to_owned();
    config.session_secret=Some("synthetic-local-session-secret-must-not-be-used".into());
    let authority=ProxyBridgeGuard(Arc::new(authority_for_test(config,free_port())));
    // Match the existing inert_authority fixture; the real enable must spawn.
    *authority.core.slot.lock().unwrap()=Slot::Disabled;
    authority.core.access_enabled.store(false,Ordering::SeqCst);
    assert_eq!(authority.invoke("mobileBridge.enable",&Value::Null)["ok"],true);
    assert_eq!(wait_for_ready(&authority)["status"],"ready");authority
}
#[test]
fn companion_proxy_catalog_and_run_use_current_account_without_exporting_session() {
        let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts));
    adopt_account(&jar,"account-a");
    let companion=NativeCompanion::start(jar.clone());let proxy=&companion.proxy;
    let profile=tempfile::tempdir().unwrap();let device=enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
    let first=phone(authority.core.port,&device,"/companion/options",None);
    assert_eq!(first["status"],200,"paired catalog did not reach the desktop principal");
    assert_eq!(first["body"]["workspaces"][0]["id"],"account-a");
    let run=phone(authority.core.port,&device,"/companion/runs",Some(json!({"workspaceRoot":"D:/fixture/project","prompt":"fixture prompt","modelId":"codex:gpt-5.5"})));
    assert_eq!(run["status"],200);assert_eq!(run["body"]["runId"],"run_account-a");
    adopt_account(&jar,"account-b");
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["body"]["workspaces"][0]["id"],"account-b","startup principal was cached");
    jar.adopt(account_cookie("account-b",crate::proxy::cookies::now_ms()+60_000),Some(crate::proxy::cookies::now_ms()-1));
    // An expired desktop session is refused, never forwarded; since the reconnect lot (GAP3) it is the
    // retriable 503 desktop_session_unavailable, distinct from the device-auth 401 a revoked phone gets.
    let expired=phone(authority.core.port,&device,"/companion/options",None);
    assert_eq!(expired["status"],503,"expired desktop session was forwarded");
    assert_eq!(expired["body"]["error"],"desktop_session_unavailable","{expired}");
    let capability=crate::proxy::host_capability_for_origin(proxy.origin()).unwrap();
    for value in [&first,&run,&authority.invoke("mobileBridge.getState",&Value::Null)] {
        let public=value.to_string();assert!(!public.contains(&capability));assert!(!public.contains("synthetic-local-session-secret"));assert!(!public.contains("codevalanche_session="));
    }
    // Catalog, the run's start, `/input` and `/run`, then the second account's catalog. The expired
    // session is refused by the proxy's own admission and never reaches a route.
    let seen=companion.seen.lock().unwrap();assert_eq!(seen.len(),5,"{seen:#?}");
    for headers in seen.iter(){assert!(!headers.contains(crate::proxy::HOST_CAPABILITY_HEADER));assert!(!headers.contains("phone-cannot-name-desktop-user"));}
    drop(seen);authority.shutdown();
}
#[test]
fn companion_message_contract_preserves_native_runs_and_the_browser_policy() {
    use crate::native_composition::agents::{compose_runtime, runtime_tier, tests::{complete_owners, Fixture}};
    use codevalanche_agent_runtime::http::routes::MESSAGE_CONTRACT_REVISION;
    use codevalanche_static_pages::{StaticStudio, StudioMessageContract};
    use sha2::{Digest, Sha256};

    let fixture = Fixture::new();
    let composed = compose_runtime(complete_owners(&fixture.root, &fixture.profile.join("journal"))).unwrap();
    let generation = "a".repeat(64);
    let contract = || StudioMessageContract::new(MESSAGE_CONTRACT_REVISION, &generation, "Fixture window is incompatible.");
    // The wire fingerprint the real Studio export and window carry since the
    // message contract gained it (LOT-2 F2): without it a revision-2 window is
    // incompatible and the handshake answers 409.
    let wire: Value = serde_json::from_str(include_str!("../../../../../lib/generated/contracts/agent-message/manifest.json")).unwrap();
    let fingerprint = wire["wireSha256"].as_str().unwrap().to_owned();
    let export = tempfile::tempdir().unwrap();
    let html = b"<html>fixture</html>";
    std::fs::write(export.path().join("studio.html"), html).unwrap();
    std::fs::write(export.path().join("studio-static-manifest.json"), json!({
        "schemaVersion": 1, "entrypoint": "/studio.html", "messageContractRevision": MESSAGE_CONTRACT_REVISION,
        "messageContractFingerprint": fingerprint,
        "documents": {"/studio": {
            "file": "studio.html", "sha256": format!("{:x}", Sha256::digest(html)),
            "scriptSrc": ["'self'"],
            "contentSecurityPolicy": include_str!("../../proxy/studio_static_policy.txt")
                .trim().replace("@SCRIPT_SOURCES@", "'self' 'wasm-unsafe-eval'"),
        }},
        "assets": {},
    }).to_string()).unwrap();
    for guarded in [false, true] {
        let ingress = fixture.ingress(runtime_tier(&composed));
        let (ingress, studio) = if guarded {
            (
                ingress.with_message_contract(contract()),
                StaticStudio::load_for_shell(export.path(), contract()).unwrap(),
            )
        } else {
            (ingress, StaticStudio::load(export.path()).unwrap())
        };
        let jar = Arc::new(crate::proxy::cookies::SessionCookieJar::new(
            crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET),
        ));
        let companion = NativeCompanion::start_with_agent(jar, Some((ingress, studio)));
        if guarded {
            let studio = harness(json!({
                "action": "studio-message-contract",
                "bootstrapUrl": companion.proxy.bootstrap_url("/studio"),
                "origin": companion.proxy.origin(),
                "revision": MESSAGE_CONTRACT_REVISION,
                "fingerprint": fingerprint,
            }));
            assert_eq!(studio, json!({"metadata":204,"marked":200,"markedOk":true,"unmarked":409}));
        }
        let profile = tempfile::tempdir().unwrap();
        let devices = harness(json!({"action":"enrol-siblings","registryPath":registry_path(profile.path())}));
        let authority = enabled_proxy_bridge(profile.path(), &companion.proxy);
        let port = authority.core.port;

        let runs = phone(port, &devices["phone"], "/mirror/runs", None);
        assert_eq!(runs["status"], 200, "guarded {guarded}, phone {runs}");
        assert_eq!(runs["body"]["ok"], true);
        assert_eq!(runs["body"]["runs"], json!([]));
        let receipt = phone(port, &devices["phone"], "/companion/admissions/receipt", Some(json!({
            "admissionKey": "fixture",
            "workspaceId": fixture.workspace,
            "workspaceRoot": fixture.root,
            "conversationId": null,
        })));
        assert_eq!(receipt["status"], 200, "guarded {guarded}, receipt {receipt}");
        assert_eq!(receipt["body"]["status"], "not_found");
        assert!(!runs.to_string().contains(&generation) && !receipt.to_string().contains(&generation));

        // The retired Node host forwarded browser dispatch upstream (and
        // answered 502 browser_response_not_json here). The Rust host has no
        // browser dispatch route yet: it refuses closed. A finding, not a
        // policy; this flips when the route is ported.
        let browser = phone(port, &devices["browser"], "/companion/browser/dispatch", Some(json!({"operationId":"runs.list"})));
        assert_eq!(browser["status"], 404, "guarded {guarded}, browser {browser}");
        assert_eq!(browser["body"]["error"], "route_not_found");
    }
}

#[test]
fn companion_proxy_sign_out_closes_channel_before_local_guest_fallback() {
        let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET)));
    adopt_account(&jar,"account-a");
    let companion=NativeCompanion::start(jar.clone());let proxy=&companion.proxy;
    let profile=tempfile::tempdir().unwrap();let device=enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
    // Boot restore can publish before registration installs the bridge observer.
    // Its first observed frame may therefore be this later sign-out.
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["status"],200);
    jar.clear();authority.observe_account_state(&json!({"phase":"idle","mode":"welcome","user":null}));
    assert!(!authority.access_enabled());assert_eq!(authority.host_lease(),None);
    let after=phone(authority.core.port,&device,"/companion/runs",Some(json!({"workspaceRoot":"D:/fixture/project","prompt":"must not run as Guest","modelId":"codex:gpt-5.5"})));
    assert_eq!(after["connectionClosed"],true);
    authority.observe_account_state(&json!({"phase":"success","mode":"guest","user":null}));
    assert!(!authority.access_enabled(),"Guest choice must not silently reopen a prior account channel");
    assert_eq!(companion.seen.lock().unwrap().len(),1);authority.shutdown();
}

#[test]
fn companion_proxy_account_change_closes_old_channel_until_explicit_reenable() {
        let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts));
    adopt_account(&jar,"account-a");
    let companion=NativeCompanion::start(jar.clone());let proxy=&companion.proxy;
    let profile=tempfile::tempdir().unwrap();let device=enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
    authority.observe_account_state(&json!({"phase":"success","user":{"tenantId":"tenant-a","userId":"user-a"}}));
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["body"]["workspaces"][0]["id"],"account-a");
    adopt_account(&jar,"account-b");
    authority.observe_account_state(&json!({"phase":"success","user":{"tenantId":"tenant-b","userId":"user-b"}}));
    assert!(!authority.access_enabled());assert_eq!(authority.host_lease(),None);
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["connectionClosed"],true);
    assert_eq!(companion.seen.lock().unwrap().len(),1,"old channel disclosed the new account");
    assert_eq!(authority.invoke("mobileBridge.enable",&Value::Null)["ok"],true);
    assert_eq!(wait_for_ready(&authority)["status"],"ready");
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["body"]["workspaces"][0]["id"],"account-b");
    assert_eq!(authority.invoke("mobileBridge.listDevices",&Value::Null)["devices"].as_array().unwrap().len(),1,"the existing pairing should survive account invalidation");
    authority.shutdown();
}

#[test]
fn companion_proxy_first_explicit_guest_frame_preserves_a_cold_guest_channel() {
    use super::super::super::account_auth::{AccountAuthAuthorityImpl,AccountAuthConfig};
    let account_profile=tempfile::tempdir().unwrap();
    let config=||{let mut config=AccountAuthConfig::unavailable();config.binding.user_data_path=account_profile.path().to_string_lossy().into_owned();config};
    let account=AccountAuthAuthorityImpl::new(config());
    let chosen=account.invoke("accountAuth.skip",&Value::Null)["state"].clone();
    assert_eq!(chosen["phase"],"success");assert_eq!(chosen["mode"],"skip");
    let restored=AccountAuthAuthorityImpl::new(config()).invoke("accountAuth.getState",&Value::Null)["state"].clone();
    assert_eq!(restored["phase"],"idle");assert_eq!(restored["mode"],"skip");
    for frame in [chosen,restored,json!({"phase":"guest","user":null})] {
                let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET)));
        let companion=NativeCompanion::start(jar);let proxy=&companion.proxy;
        let profile=tempfile::tempdir().unwrap();let device=enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
        let lease=authority.host_lease();authority.observe_account_state(&frame);
        assert!(authority.access_enabled(),"explicit Guest closed its own channel: {frame}");assert_eq!(authority.host_lease(),lease);
        assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["body"]["workspaces"][0]["id"],"guest");
        authority.shutdown();
    }
}

struct TransitionGate {
    jar: Arc<crate::proxy::cookies::SessionCookieJar>,
    entered: std::sync::mpsc::Sender<()>,
    release: Arc<(Mutex<bool>,std::sync::Condvar)>,
}
impl TransitionGate {
    fn pause_after_clear(&self) {
        self.jar.clear();self.entered.send(()).unwrap();
        let (held,changed)=self.release.as_ref();let mut open=held.lock().unwrap();
        while !*open {open=changed.wait(open).unwrap();}
    }
    fn user(name:&str)->Value {json!({"tenantId":format!("tenant-{name}"),"userId":format!("user-{name}"),"displayName":"Fixture","roles":["owner"]})}
}
impl super::super::super::account_auth::AccountAuthBackend for TransitionGate {
    fn capabilities(&self)->super::super::super::account_auth::AccountAuthCapabilities {
        super::super::super::account_auth::AccountAuthCapabilities{accounts:"configured",signup:false,google:false,apple:false,github:false,local_fallback:true}
    }
    fn list_accounts(&self)->Value {json!({"ok":true,"accounts":[{"accountRef":format!("acct_{}","B".repeat(43))}]})}
    fn sign_in(&self,_mode:&str,_cancel:&super::super::super::account_auth::CancellationToken,_progress:&mut dyn FnMut(super::super::super::account_auth::AuthProgress))->Result<Value,String> {
        adopt_account(&self.jar,"account-a");Ok(Self::user("a"))
    }
    fn sign_out(&self)->Result<(),String> {self.pause_after_clear();Ok(())}
    fn switch_account(&self,_account:&str,_progress:&mut dyn FnMut(super::super::super::account_auth::AuthProgress))->Result<Value,String> {
        self.pause_after_clear();adopt_account(&self.jar,"account-b");Ok(Self::user("b"))
    }
}
struct ReleaseTransition(Arc<(Mutex<bool>,std::sync::Condvar)>,Option<std::thread::JoinHandle<Value>>);
impl Drop for ReleaseTransition {
    fn drop(&mut self){let (held,changed)=self.0.as_ref();*held.lock().unwrap()=true;changed.notify_all();if let Some(thread)=self.1.take(){thread.join().unwrap();}}
}

#[test]
fn companion_proxy_validated_account_transition_closes_before_backend_cleanup() {
    use super::super::super::account_auth::{AccountAuthAuthorityImpl,AccountAuthConfig};
    for path in ["accountAuth.signOut","accountAuth.switchAccount"] {
                let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET)));
        let companion=NativeCompanion::start(jar.clone());let proxy=&companion.proxy;
        let profile=tempfile::tempdir().unwrap();let device=enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
        let observer=Arc::new(Mutex::new(Some(authority.0.clone())));
        let (entered,waiting)=std::sync::mpsc::channel();let release=Arc::new((Mutex::new(false),std::sync::Condvar::new()));
        let mut config=AccountAuthConfig::unavailable();
        config.backend=Some(Arc::new(TransitionGate{jar,entered,release:release.clone()}));
        let sink=observer.clone();config.state_sink=Arc::new(move |frame|{if let Some(bridge)=sink.lock().unwrap().clone(){bridge.observe_account_state(&frame);}});
        let account=Arc::new(AccountAuthAuthorityImpl::new(config));
        account.invoke("accountAuth.start",&json!("signin"));
        let deadline=Instant::now()+Duration::from_secs(3);
        while account.invoke("accountAuth.getState",&Value::Null)["state"]["phase"]!="success"&&Instant::now()<deadline{std::thread::sleep(Duration::from_millis(5));}
        assert_eq!(account.invoke("accountAuth.getState",&Value::Null)["state"]["phase"],"success");
        assert!(authority.access_enabled());
        let lease=authority.host_lease();
        for (invalid_path,invalid) in [("accountAuth.signOut",json!({"unexpected":true})),
            ("accountAuth.switchAccount",json!({"accountRef":"not-an-account-ref"}))] {
            assert_eq!(super::super::super::invoke_registered_account_auth(&account,&observer,invalid_path,&invalid)["ok"],false);
            assert!(authority.access_enabled());assert_eq!(authority.host_lease(),lease);
            assert!(waiting.try_recv().is_err(),"invalid request entered backend cleanup");
        }
        super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.cancel",&Value::Null);
        assert!(authority.access_enabled());assert_eq!(authority.host_lease(),lease,"Cancel tore down the phone bridge");
        let account_for_call=account.clone();let observer_for_call=observer.clone();
        let request=if path=="accountAuth.switchAccount" {json!({"accountRef":format!("acct_{}","B".repeat(43))})} else {Value::Null};
        let thread=std::thread::spawn(move ||super::super::super::invoke_registered_account_auth(&account_for_call,&observer_for_call,path,&request));
        let _release=ReleaseTransition(release,Some(thread));
        // W64: the bridge's teardown before cleanup is bounded by the host's
        // own kill and shutdown waits (1 s each); 3 s left a loaded Windows no
        // margin. A miss still fails, and says where the transition stood.
        let asked=Instant::now();
        if waiting.recv_timeout(Duration::from_secs(10)).is_err() {
            panic!("backend never reached the cleanup interval: {path} after {:?}, access_enabled={}, host_lease={:?}",
                asked.elapsed(),authority.access_enabled(),authority.host_lease());
        }
        assert!(!authority.access_enabled(),"channel survived into native session cleanup: {path}");
        assert_eq!(authority.host_lease(),None);
        assert_eq!(phone(authority.core.port,&device,"/companion/runs",Some(json!({"workspaceRoot":"D:/fixture/project","prompt":"must not run during cleanup","modelId":"codex:gpt-5.5"})))["connectionClosed"],true);
        assert!(companion.seen.lock().unwrap().is_empty(),"cleanup admitted a fallback Guest request");
    }
}

struct WaitingSignin {
    entered: std::sync::mpsc::Sender<()>,
    finished: std::sync::mpsc::Sender<()>,
}
impl super::super::super::account_auth::AccountAuthBackend for WaitingSignin {
    fn capabilities(&self)->super::super::super::account_auth::AccountAuthCapabilities {
        super::super::super::account_auth::AccountAuthCapabilities{accounts:"configured",signup:false,google:false,apple:false,github:false,local_fallback:true}
    }
    fn list_accounts(&self)->Value {json!({"ok":true,"accounts":[]})}
    fn sign_in(&self,_mode:&str,cancel:&super::super::super::account_auth::CancellationToken,_progress:&mut dyn FnMut(super::super::super::account_auth::AuthProgress))->Result<Value,String> {
        self.entered.send(()).unwrap();
        let deadline=Instant::now()+Duration::from_secs(3);
        while !cancel.is_cancelled()&&Instant::now()<deadline{std::thread::sleep(Duration::from_millis(5));}
        self.finished.send(()).unwrap();Err("operation_canceled".into())
    }
    fn sign_out(&self)->Result<(),String> {Ok(())}
    fn switch_account(&self,_account:&str,_progress:&mut dyn FnMut(super::super::super::account_auth::AuthProgress))->Result<Value,String> {Err("unsupported".into())}
}

#[test]
fn companion_proxy_active_guest_signin_cancel_preserves_the_existing_guest_channel() {
    use super::super::super::account_auth::{AccountAuthAuthorityImpl,AccountAuthConfig};
        let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET)));
    let companion=NativeCompanion::start(jar);let proxy=&companion.proxy;
    let profile=tempfile::tempdir().unwrap();let device=enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
    let observer=Arc::new(Mutex::new(Some(authority.0.clone())));
    let (entered,waiting)=std::sync::mpsc::channel();let (finished,done)=std::sync::mpsc::channel();
    let mut config=AccountAuthConfig::unavailable();config.backend=Some(Arc::new(WaitingSignin{entered,finished}));
    let sink=observer.clone();config.state_sink=Arc::new(move |frame|{if let Some(bridge)=sink.lock().unwrap().clone(){bridge.observe_account_state(&frame);}});
    let account=AccountAuthAuthorityImpl::new(config);
    let chosen=super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.skip",&Value::Null);
    assert_eq!(chosen["state"]["mode"],"skip");
    // Like LoginModal, reach Guest through the delivered native state event;
    // an immediate new operation can supersede the queued Guest publication.
    let ready=Instant::now()+Duration::from_secs(3);
    while authority.core.account_principal.lock().unwrap().as_deref()!=Some("guest")&&Instant::now()<ready {std::thread::sleep(Duration::from_millis(5));}
    assert_eq!(authority.core.account_principal.lock().unwrap().as_deref(),Some("guest"));let lease=authority.host_lease();
    super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.start",&json!("signin"));
    waiting.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(account.invoke("accountAuth.getState",&Value::Null)["state"]["phase"],"waiting_browser");
    let cancelled=super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.cancel",&Value::Null);
    // Cancel deliberately keeps the interactive mode, distinguishing the
    // returned idle Guest flow from an explicit logout/Welcome transition.
    assert_eq!(cancelled["state"]["phase"],"idle");assert_eq!(cancelled["state"]["mode"],"signin");
    done.recv_timeout(Duration::from_secs(3)).unwrap();
    assert!(authority.access_enabled(),"cancelled Guest sign-in was treated as Welcome/sign-out");assert_eq!(authority.host_lease(),lease);
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["body"]["workspaces"][0]["id"],"guest");
    super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.signOut",&Value::Null);
    assert!(!authority.access_enabled(),"explicit Guest sign-out must still close before fallback");
    authority.shutdown();
}

#[test]
fn companion_update_restart_committed_pairing_survives_an_unsettled_trial_marker() {
    let profile=tempfile::tempdir().unwrap();
    let settings=preferences_path(profile.path());
    assert!(write_access_decision(&settings,true,Some(now_ms()+300_000)));
    // This is the real enrolment writer used by /pair, after its durable commit
    // and before the native 100 ms promotion watch can clear the trial marker.
    let device=enrol(profile.path());
    assert_eq!(read_device_registry(&registry_path(profile.path()))[0]["deviceId"],device["deviceId"]);
    let mut config=profile_config(profile.path());
    config.in_process_host=None; // No listener is needed to test the boot decision.
    let authority=ProxyBridgeGuard(Arc::new(MobileBridgeAuthorityImpl::create(config)));
    assert!(authority.access_enabled(),"committed pairing was demoted to an unpaired trial at restart");
    assert!(read_access_enabled(&settings),"paired restart did not retain the durable access decision");
}

#[test]
fn companion_update_restart_cold_guest_cancel_retains_the_unseeded_channel() {
    use super::super::super::account_auth::{AccountAuthAuthorityImpl,AccountAuthConfig};
    let profile=tempfile::tempdir().unwrap();
    let initial_config=||{let mut c=AccountAuthConfig::unavailable();c.binding.user_data_path=profile.path().to_string_lossy().into_owned();c};
    // A prior process made the real persisted Guest choice; the fresh account
    // constructor must restore it without an artificial observer seed.
    assert_eq!(AccountAuthAuthorityImpl::new(initial_config()).invoke("accountAuth.skip",&Value::Null)["state"]["mode"],"skip");
    let observer=Arc::new(Mutex::new(None::<Arc<MobileBridgeAuthorityImpl>>));
    let account_for_sink=Arc::new(Mutex::new(std::sync::Weak::<AccountAuthAuthorityImpl>::new()));
    let (entered,waiting)=std::sync::mpsc::channel();let (finished,done)=std::sync::mpsc::channel();
    let mut config=initial_config();config.backend=Some(Arc::new(WaitingSignin{entered,finished}));
    let sink=observer.clone();let current=account_for_sink.clone();config.state_sink=Arc::new(move |frame|{if let Some(account)=current.lock().unwrap().upgrade(){super::super::super::observe_registered_account_state(&account,&sink,&frame);}});
    let account=Arc::new(AccountAuthAuthorityImpl::new(config));
    *account_for_sink.lock().unwrap()=Arc::downgrade(&account);
    account.restore_at_boot();
    assert_eq!(account.invoke("accountAuth.getState",&Value::Null)["state"]["mode"],"skip");
        let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET)));
    let companion=NativeCompanion::start(jar);let proxy=&companion.proxy;
    let device=enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
    assert_eq!(*authority.core.account_principal.lock().unwrap(),None,"fixture must use the real unseeded registration order");
    super::super::super::install_mobile_bridge_account_observer(&account,&observer,authority.0.clone());
    super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.start",&json!("signin"));
    waiting.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(account.invoke("accountAuth.getState",&Value::Null)["state"]["phase"],"waiting_browser");
    super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.cancel",&Value::Null);
    done.recv_timeout(Duration::from_secs(3)).unwrap();
    let delivered=Instant::now()+Duration::from_secs(3);
    while authority.core.account_principal.lock().unwrap().is_none()&&Instant::now()<delivered{std::thread::sleep(Duration::from_millis(5));}
    assert!(authority.access_enabled(),"a restored Guest sign-in cancel closed the unseeded phone channel");
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["body"]["workspaces"][0]["id"],"guest");
}

#[test]
fn companion_update_restart_does_not_promote_off_unpaired_corrupt_or_revoked_access() {
    for case in ["off", "unpaired", "expired", "corrupt", "revoked", "uppercase-secret", "long-name"] {
        let profile=tempfile::tempdir().unwrap();let settings=preferences_path(profile.path());
        let until=if case=="expired"{1}else{now_ms()+300_000};
        assert!(write_access_decision(&settings,case!="off",Some(until)));
        if case=="off" {enrol(profile.path());}
        if case=="corrupt" {std::fs::create_dir_all(registry_path(profile.path()).parent().unwrap()).unwrap();std::fs::write(registry_path(profile.path()),"not a registry").unwrap();}
        if case=="revoked" {enrol(profile.path());std::fs::write(registry_path(profile.path()),r#"{"version":1,"devices":[]}"#).unwrap();}
        if matches!(case,"uppercase-secret"|"long-name") {
            enrol(profile.path());
            let mut document:Value=serde_json::from_slice(&std::fs::read(registry_path(profile.path())).unwrap()).unwrap();
            if case=="uppercase-secret" {document["devices"][0]["secret"]=json!("A".repeat(64));}
            else {document["devices"][0]["name"]=json!("x".repeat(65));}
            std::fs::write(registry_path(profile.path()),document.to_string()).unwrap();
        }
        let mut config=profile_config(profile.path());config.in_process_host=None;
        let authority=ProxyBridgeGuard(Arc::new(MobileBridgeAuthorityImpl::create(config)));
        assert!(!authority.access_enabled(),"{case} access was promoted");
        assert!(!read_access_enabled(&settings),"{case} persisted access was promoted");
    }
}

#[test]
fn companion_update_restart_registration_ignores_stale_frames_and_keeps_guest_signout_closed() {
    use super::super::super::account_auth::{AccountAuthAuthorityImpl,AccountAuthConfig};
    let account_profile=tempfile::tempdir().unwrap();let mut config=AccountAuthConfig::unavailable();config.binding.user_data_path=account_profile.path().to_string_lossy().into_owned();
    let account=AccountAuthAuthorityImpl::new(config);
    let stale=account.invoke("accountAuth.onState",&Value::Null)["state"].clone();
    account.invoke("accountAuth.skip",&Value::Null);
    let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET)));
    let companion=NativeCompanion::start(jar);let proxy=&companion.proxy;
    let profile=tempfile::tempdir().unwrap();enrol(profile.path());let authority=enabled_proxy_bridge(profile.path(),&proxy);
    let observer=Arc::new(Mutex::new(None));
    super::super::super::install_mobile_bridge_account_observer(&account,&observer,authority.0.clone());
    super::super::super::observe_registered_account_state(&account,&observer,&stale);
    assert!(authority.access_enabled(),"queued old Welcome frame undid current Guest registration");
    super::super::super::invoke_registered_account_auth(&account,&observer,"accountAuth.signOut",&Value::Null);
    assert!(!authority.access_enabled(),"explicit Guest signout must still close before backend cleanup");
}

// ── The Rust bridge in process (owner, 17 Dec 2026) ─────────────────────────
// The same phone, signed by the same harness, against the Rust host: the
// bridge's engine calls the proxy's native routes in process, as the current
// desktop session, and the capability never leaves the proxy.
fn enabled_rust_bridge(profile:&Path,proxy:&crate::proxy::AuthenticatedProxy)->ProxyBridgeGuard {
    let mut config=profile_config(profile);config.sidecar_origin=proxy.origin().to_owned();
    config.session_secret=Some(SESSION_SECRET.into());
    config.in_process_host=Some(rust_host::rust_bridge_factory_lan_only());
    let authority=ProxyBridgeGuard(Arc::new(authority_for_test(config,free_port())));
    *authority.core.slot.lock().unwrap()=Slot::Disabled;
    authority.core.access_enabled.store(false,Ordering::SeqCst);
    assert_eq!(authority.invoke("mobileBridge.enable",&Value::Null)["ok"],true);
    assert_eq!(wait_for_ready(&authority)["status"],"ready");authority
}
#[test]
fn rust_bridge_serves_the_phone_from_the_native_routes_in_process_as_the_current_account() {
    let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts));
    adopt_account(&jar,"account-a");
    let companion=NativeCompanion::start(jar.clone());let proxy=&companion.proxy;
    let profile=tempfile::tempdir().unwrap();let device=enrol(profile.path());let authority=enabled_rust_bridge(profile.path(),proxy);
    assert_eq!(authority.host_pid(),None,"no child process hosts the bridge");
    let first=phone(authority.core.port,&device,"/companion/options",None);
    assert_eq!(first["status"],200,"{first}");
    assert_eq!(first["body"]["workspaces"][0]["id"],"account-a");
    let run=phone(authority.core.port,&device,"/companion/runs",Some(json!({"workspaceRoot":"D:/fixture/project","prompt":"fixture prompt","modelId":"codex:gpt-5.5"})));
    assert_eq!(run["status"],200,"{run}");assert_eq!(run["body"]["runId"],"run_account-a");
    adopt_account(&jar,"account-b");
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["body"]["workspaces"][0]["id"],"account-b","startup principal was cached");
    jar.adopt(account_cookie("account-b",crate::proxy::cookies::now_ms()+60_000),Some(crate::proxy::cookies::now_ms()-1));
    let expired=phone(authority.core.port,&device,"/companion/options",None);
    assert_eq!(expired["status"],503,"expired desktop session was forwarded: {expired}");
    assert_eq!(expired["body"]["error"],"desktop_session_unavailable","{expired}");
    // Catalog, start, `/input`, `/run`, then the second account's catalog.
    let seen=companion.seen.lock().unwrap();assert_eq!(seen.len(),5,"{seen:#?}");
    for headers in seen.iter(){assert!(!headers.contains(crate::proxy::HOST_CAPABILITY_HEADER));}
    drop(seen);
    let capability=crate::proxy::host_capability_for_origin(proxy.origin()).unwrap();
    for value in [&first,&run,&authority.invoke("mobileBridge.getState",&Value::Null)] {
        let public=value.to_string();assert!(!public.contains(&capability));assert!(!public.contains(SESSION_SECRET));assert!(!public.contains("codevalanche_session="));
    }
    // Revoked on the desktop: the next signed read is refused by the Rust bridge.
    assert_eq!(authority.invoke("mobileBridge.revokeDevice",&json!({"deviceId":device["deviceId"]}))["ok"],true);
    assert_eq!(phone(authority.core.port,&device,"/companion/options",None)["status"],401);
    authority.shutdown();
}
#[test]
fn the_in_process_engine_is_unreachable_once_its_proxy_is_gone() {
    use codevalanche_phone_bridge::policy::dispatch::{Engine, EngineRequest};
    let jar=Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::local_owner(SESSION_SECRET)));
    let companion=NativeCompanion::start(jar);let origin=companion.proxy.origin().to_owned();
    let engine=rust_host::InProcessEngine::for_origin(origin.clone());
    let request=||EngineRequest{method:"GET",path:COMPANION_PATH.into(),body:None,message_route:false,timeout:None,headers:Vec::new()};
    let runtime=tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let answer=runtime.block_on(engine.call(request())).unwrap();
    assert_eq!(answer.status,200);
    let body:Value=serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(body["workspaces"][0]["id"],"guest","the local owner's session reached the route");
    assert!(crate::proxy::in_process::available(&origin));
    drop(companion);
    assert!(!crate::proxy::in_process::available(&origin));
    let gone=runtime.block_on(engine.call(request())).unwrap_err();
    assert_eq!(gone.0,"native_proxy_unavailable");
}

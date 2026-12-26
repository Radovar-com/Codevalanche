use crate::{proxy::{AuthenticatedProxy,ProxyConfig,studio_static::StaticStudio,cookies::{SessionAuthority,SessionCookieJar}},sidecar_supervisor::{SidecarSupervisor,SupervisorPolicy,demand::DemandConfig}};
use std::{fs,io::{Read,Write},net::TcpStream,sync::{Arc,atomic::{AtomicUsize,Ordering}},time::Duration};
use serde_json::json;use sha2::{Digest,Sha256};
fn request(origin:&str,path:&str,token:Option<&str>)->TcpStream {let mut s=TcpStream::connect(origin.trim_start_matches("http://")).unwrap();s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();let token=token.map(|t|format!("x-codevalanche-proxy-host-capability: {t}\r\n")).unwrap_or_default();write!(s,"GET {path} HTTP/1.1\r\nHost: {}\r\n{token}Connection: close\r\n\r\n",origin.trim_start_matches("http://")).unwrap();s}
#[test] fn static_admission_and_body_backpressure_share_the_proxy_request_limit(){
 let root=std::env::temp_dir().join(format!("astra129-static-pressure-{}",std::process::id()));fs::create_dir_all(&root).unwrap();let bytes=vec![b'x';16*1024*1024];fs::write(root.join("large.js"),&bytes).unwrap();fs::write(root.join("studio.html"),b"studio").unwrap();
 let csp=include_str!("../../proxy/studio_static_policy.txt").trim().replace("@SCRIPT_SOURCES@","'self' 'wasm-unsafe-eval'");
 fs::write(root.join("studio-static-manifest.json"),json!({"schemaVersion":1,"entrypoint":"/studio.html","documents":{"/studio":{"file":"studio.html","sha256":format!("{:x}",Sha256::digest(b"studio")),"scriptSrc":["'self'"],"contentSecurityPolicy":csp}},"assets":{"/large.js":{"file":"large.js","sha256":format!("{:x}",Sha256::digest(&bytes)),"contentType":"application/javascript"}}}).to_string()).unwrap();drop(bytes);
 let launches=Arc::new(AtomicUsize::new(0));let counter=launches.clone();let supervisor=SidecarSupervisor::dormant(Arc::new(move |_|{counter.fetch_add(1,Ordering::SeqCst);Err("deliberate fixture refusal".into())}),SupervisorPolicy::default(),DemandConfig{enabled:true,idle_timeout:Duration::ZERO,wait_timeout:Duration::from_secs(1)});
 let mut config=ProxyConfig::new("http://127.0.0.1:1","a".repeat(64)).supervised_by(supervisor.status()).with_node_demand(supervisor.node_demand()).with_static_studio(Some(Arc::new(StaticStudio::load(&root).unwrap())));config.max_concurrent_requests=1;
 let proxy=AuthenticatedProxy::start(config,Arc::new(SessionCookieJar::new(SessionAuthority::local_owner("fixture-session-secret-at-least-32-chars")))).unwrap();
 for path in ["/studio","/large.js"] {let mut rejected=String::new();request(proxy.origin(),path,None).read_to_string(&mut rejected).unwrap();assert!(rejected.contains("403 Forbidden"));}
 let bootstrap=proxy.bootstrap_url("/studio");let bootstrap_path=bootstrap.strip_prefix(proxy.origin()).unwrap();let mut ack=String::new();request(proxy.origin(),bootstrap_path,None).read_to_string(&mut ack).unwrap();assert!(ack.contains("200 OK"),"static bootstrap must commit a same-site document before navigating");assert!(ack.contains("HttpOnly; SameSite=Strict; Path=/"));assert!(ack.contains("location.replace('/studio')"));assert!(ack.contains("script-src 'sha256-"));assert!(!ack.contains("unsafe-inline"));let mut replay=String::new();request(proxy.origin(),bootstrap_path,None).read_to_string(&mut replay).unwrap();assert!(replay.contains("403 Forbidden"));
 assert_eq!(launches.load(Ordering::SeqCst),0);let token=crate::proxy::host_capability_for_origin(proxy.origin()).unwrap();
 let mut asset=request(proxy.origin(),"/large.js",Some(&token));let mut header=Vec::new();let mut byte=[0;1];while !header.ends_with(b"\r\n\r\n"){asset.read_exact(&mut byte).unwrap();header.push(byte[0]);}
 // While the static body holds the only permit, the next request waits for it.
 let mut api=request(proxy.origin(),"/api/fallback",Some(&token));api.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
 let waited=api.read(&mut byte);assert!(matches!(&waited,Err(error) if matches!(error.kind(),std::io::ErrorKind::WouldBlock|std::io::ErrorKind::TimedOut)),"answered while the static body held the only permit: {waited:?}");
 drop(asset);api.set_read_timeout(Some(Duration::from_secs(3))).unwrap();let mut answer=String::new();api.read_to_string(&mut answer).unwrap();
 // Since 4573255777 an unknown path is a native 404: it never wakes Node.
 assert!(answer.starts_with("HTTP/1.1 404 Not Found"),"{answer}");assert!(answer.contains("native_route_not_found"));assert_eq!(launches.load(Ordering::SeqCst),0);drop(proxy);let _=fs::remove_dir_all(root);
}

#[test]
fn legacy_bootstrap_keeps_its_original_redirect_and_strict_cookie() {
 let proxy=AuthenticatedProxy::start(ProxyConfig::new("http://127.0.0.1:1","a".repeat(64)),Arc::new(SessionCookieJar::new(SessionAuthority::local_owner("fixture-session-secret-at-least-32-chars")))).unwrap();
 let bootstrap=proxy.bootstrap_url("/studio");let path=bootstrap.strip_prefix(proxy.origin()).unwrap();let mut ack=String::new();request(proxy.origin(),path,None).read_to_string(&mut ack).unwrap();
 assert!(ack.starts_with("HTTP/1.1 303 See Other"),"{ack}");assert!(ack.to_ascii_lowercase().contains("location: /studio"));assert!(ack.contains("HttpOnly; SameSite=Strict; Path=/"));assert!(ack.to_ascii_lowercase().contains("cache-control: no-store"));assert!(!ack.contains("location.replace"));
 let mut replay=String::new();request(proxy.origin(),path,None).read_to_string(&mut replay).unwrap();assert!(replay.contains("403 Forbidden"));
}

#[test]
fn authenticated_bootstrap_keeps_the_loading_mark_without_asset_requests() {
    use base64::Engine;
    let root = std::env::temp_dir().join(format!("astra129-bootstrap-mark-{}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("studio.html"), b"studio").unwrap();
    let csp = include_str!("../../proxy/studio_static_policy.txt")
        .trim().replace("@SCRIPT_SOURCES@", "'self' 'wasm-unsafe-eval'");
    fs::write(root.join("studio-static-manifest.json"), json!({
        "schemaVersion":1,"entrypoint":"/studio.html",
        "documents":{"/studio":{"file":"studio.html","sha256":format!("{:x}",Sha256::digest(b"studio")),"scriptSrc":["'self'"],"contentSecurityPolicy":csp}},
        "assets":{}
    }).to_string()).unwrap();
    let config = ProxyConfig::new("http://127.0.0.1:1", "a".repeat(64))
        .with_static_studio(Some(Arc::new(StaticStudio::load(&root).unwrap())));
    let proxy = AuthenticatedProxy::start(config, Arc::new(SessionCookieJar::new(
        SessionAuthority::local_owner("fixture-session-secret-at-least-32-chars"),
    ))).unwrap();
    let bootstrap = proxy.bootstrap_url("/studio");
    let path = bootstrap.strip_prefix(proxy.origin()).unwrap();
    let mut response = String::new();
    request(proxy.origin(), path, None).read_to_string(&mut response).unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    assert!(headers.starts_with("HTTP/1.1 200 OK"));
    assert!(headers.contains("HttpOnly; SameSite=Strict; Path=/"));
    assert!(body.contains("<svg class=\"mark\""), "bootstrap committed an empty canvas instead of the canonical loading mark");
    assert!(body.contains("codevalanche-brand-mark-begin"));
    assert!(!body.contains("<img"));
    assert!(!body.contains("<link"));
    assert!(!body.contains("http-equiv=\"Content-Security-Policy\""), "the splash's script-src none must not block the fixed navigation script");
    let style = body.split_once("<style>").unwrap().1.split_once("</style>").unwrap().0;
    let script = body.split_once("<script>").unwrap().1.split_once("</script>").unwrap().0;
    let style_hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(style.as_bytes()));
    let script_hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(script.as_bytes()));
    assert!(headers.contains(&format!("style-src 'sha256-{style_hash}'")));
    assert!(headers.contains(&format!("script-src 'sha256-{script_hash}'")));
    assert!(!headers.contains("unsafe-inline"));
    assert!(!headers.contains("unsafe-eval"));
    assert!(script.contains("requestAnimationFrame"));
    assert!(script.contains("location.replace('/studio')"));
    drop(proxy);
    fs::remove_dir_all(root).unwrap();
}

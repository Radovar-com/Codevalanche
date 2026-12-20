#[path = "../../../../desktop/src-tauri/src/proxy/studio_static.rs"]
mod studio_static;

#[cfg(test)]
mod contracts {
    use super::studio_static::StaticStudio;
    use http::{HeaderMap, Method, Uri};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::{fs, path::PathBuf, sync::atomic::{AtomicUsize, Ordering}};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    struct Fixture(PathBuf);
    impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); let _ = fs::remove_file(self.0.with_extension("outside")); } }
    fn hash(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }
    fn fixture() -> Fixture {
        let dir = std::env::temp_dir().join(format!("astra129-static-{}-{}",std::process::id(),NEXT.fetch_add(1,Ordering::Relaxed)));
        fs::create_dir_all(dir.join("_next/static")).unwrap();
        fs::write(dir.join("studio.html"), b"<html>static Studio</html>").unwrap();
        fs::write(dir.join("studio.txt"), b"static-flight").unwrap();
        fs::write(dir.join("_not-found.txt"), b"not-found-flight").unwrap();
        fs::write(dir.join("_next/static/app.js"), b"window.boot=true").unwrap();
        let manifest=json!({"schemaVersion":1,"entrypoint":"/studio.html","documents":{"/studio":{"file":"studio.html","sha256":hash(b"<html>static Studio</html>"),"scriptSrc":["'self'","'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='"],"contentSecurityPolicy":include_str!("../../../../desktop/src-tauri/src/proxy/studio_static_policy.txt").trim().replace("@SCRIPT_SOURCES@","'self' 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' 'wasm-unsafe-eval'")}},"assets":{"/_not-found.txt":{"file":"_not-found.txt","sha256":hash(b"not-found-flight"),"contentType":"text/x-component"},"/_next/static/app.js":{"file":"_next/static/app.js","sha256":hash(b"window.boot=true"),"contentType":"application/javascript; charset=utf-8"},"/studio.txt":{"file":"studio.txt","sha256":hash(b"static-flight"),"contentType":"text/plain; charset=utf-8"}}});
        fs::write(dir.join("studio-static-manifest.json"),manifest.to_string()).unwrap(); Fixture(dir)
    }
    fn request(app:&StaticStudio, method:Method, uri:&str, headers:HeaderMap)->Option<super::studio_static::StaticAnswer>{app.answer(&method,&uri.parse::<Uri>().unwrap(),&headers)}
    #[test] fn studio_query_never_changes_the_static_document(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap(); let a=request(&app,Method::GET,"/studio?workspaceId=abc&conversationId=last",HeaderMap::new()).unwrap();assert_eq!(a.status,200);assert_eq!(a.body,b"<html>static Studio</html>");assert!(a.headers.iter().any(|(k,v)|k=="content-security-policy"&&v.contains("'sha256-")));}
    #[test] fn static_response_does_not_allow_unsafe_inline_or_eval(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();let a=request(&app,Method::GET,"/studio",HeaderMap::new()).unwrap();let csp=&a.headers.iter().find(|(k,_)|k=="content-security-policy").unwrap().1;assert!(!csp.split(';').find(|v|v.trim_start().starts_with("script-src ")).unwrap().contains("'unsafe-inline'"));assert!(!csp.contains("'unsafe-eval'"));assert!(csp.contains("object-src 'none'"));assert!(csp.contains("base-uri 'none'"));}
    #[test] fn api_and_other_documents_fall_through(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();for uri in ["/api/codevalanche/workspaces","/studio/settings","/","/missing.js"]{assert!(request(&app,Method::GET,uri,HeaderMap::new()).is_none(),"{uri}");}}
    #[test] fn post_is_never_answered_as_a_document(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();assert!(request(&app,Method::POST,"/studio",HeaderMap::new()).is_none());}
    #[test] fn head_returns_headers_without_body(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();let a=request(&app,Method::HEAD,"/studio",HeaderMap::new()).unwrap();assert_eq!(a.status,200);assert!(a.body.is_empty());assert!(a.headers.iter().any(|(k,v)|k=="content-length"&&v=="26"));}
    #[test] fn flight_request_returns_exported_rsc_payload(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();let mut h=HeaderMap::new();h.insert("rsc","1".parse().unwrap());let a=request(&app,Method::GET,"/studio?_rsc=cache",h).unwrap();assert_eq!(a.body,b"static-flight");assert!(a.headers.iter().any(|(k,v)|k=="content-type"&&v=="text/x-component"));}
    #[test] fn invalid_tab_preserves_not_found_status(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();let a=request(&app,Method::GET,"/studio?tab=unknown",HeaderMap::new()).unwrap();assert_eq!(a.status,404);for query in ["?tab=code","?tab=preview","?tab="]{assert_eq!(request(&app,Method::GET,&format!("/studio{query}"),HeaderMap::new()).unwrap().status,200);}}
    #[test] fn corruption_refuses_static_load(){let f=fixture();fs::write(f.0.join("studio.html"),b"injected").unwrap();assert!(StaticStudio::load(&f.0).is_err());}
    #[test] fn traversal_manifest_refuses_static_load(){let f=fixture();let path=f.0.join("studio-static-manifest.json");let mut m:serde_json::Value=serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();let outside=f.0.with_extension("outside");fs::write(&outside,b"x").unwrap();m["assets"]["/outside"] = json!({"file":format!("../{}",outside.file_name().unwrap().to_str().unwrap()),"sha256":hash(b"x"),"contentType":"text/plain"});fs::write(path,m.to_string()).unwrap();assert!(StaticStudio::load(&f.0).is_err());}
    #[test] fn injected_csp_source_refuses_static_load(){let f=fixture();let path=f.0.join("studio-static-manifest.json");let mut m:serde_json::Value=serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();m["documents"]["/studio"]["scriptSrc"]=json!(["'self'","'unsafe-inline'"]);fs::write(path,m.to_string()).unwrap();assert!(StaticStudio::load(&f.0).is_err());}
    #[cfg(unix)] #[test] fn symlink_asset_refuses_static_load(){use std::os::unix::fs::symlink;let f=fixture();fs::remove_file(f.0.join("_next/static/app.js")).unwrap();fs::write(f.0.join("app-copy.js"),b"window.boot=true").unwrap();symlink("../../app-copy.js",f.0.join("_next/static/app.js")).unwrap();assert!(StaticStudio::load(&f.0).is_err());}
    #[test] fn overriding_script_policy_refuses_static_load(){let f=fixture();let path=f.0.join("studio-static-manifest.json");let mut m:serde_json::Value=serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();let csp=m["documents"]["/studio"]["contentSecurityPolicy"].as_str().unwrap().to_owned()+"; script-src-elem 'unsafe-inline'";m["documents"]["/studio"]["contentSecurityPolicy"]=json!(csp);fs::write(path,m.to_string()).unwrap();assert!(StaticStudio::load(&f.0).is_err());}
    #[test] fn weakening_connect_policy_refuses_static_load(){let f=fixture();let path=f.0.join("studio-static-manifest.json");let mut m:serde_json::Value=serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();let csp=m["documents"]["/studio"]["contentSecurityPolicy"].as_str().unwrap().replace("connect-src 'self'", "connect-src https: 'self'");m["documents"]["/studio"]["contentSecurityPolicy"]=json!(csp);fs::write(path,m.to_string()).unwrap();assert!(StaticStudio::load(&f.0).is_err());}

    #[test] fn invalid_tab_in_exported_flight_path_returns_not_found_flight(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();for uri in ["/studio.txt?tab=bad","/studio?tab=bad"]{let mut h=HeaderMap::new();h.insert("rsc","1".parse().unwrap());let a=request(&app,Method::GET,uri,h).unwrap();assert_eq!(a.status,404);assert_eq!(a.body,b"not-found-flight");assert!(a.headers.iter().any(|(k,v)|k=="content-type"&&v=="text/x-component"));}}

    #[test] fn control_bytes_in_asset_header_refuse_load(){let f=fixture();let path=f.0.join("studio-static-manifest.json");let mut m:serde_json::Value=serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();m["assets"]["/_next/static/app.js"]["contentType"]=json!("application/javascript\0bad");fs::write(path,m.to_string()).unwrap();assert!(StaticStudio::load(&f.0).is_err());}
    #[test] fn a_corrupt_asset_is_refused_when_served_not_hashed_at_load(){let f=fixture();let v:serde_json::Value=serde_json::from_slice(&fs::read(f.0.join("studio-static-manifest.json")).unwrap()).unwrap();let (url,row)=v["assets"].as_object().unwrap().iter().next().unwrap();fs::write(f.0.join(row["file"].as_str().unwrap()),b"injected").unwrap();let app=StaticStudio::load(&f.0).unwrap();let a=request(&app,Method::GET,url,HeaderMap::new()).unwrap();assert_eq!(a.status,503);assert_eq!(a.body,b"studio_static_unavailable");}
    #[test] fn post_load_corruption_returns_explicit_unavailable(){let f=fixture();let app=StaticStudio::load(&f.0).unwrap();fs::write(f.0.join("studio.html"),b"injected after load").unwrap();let a=request(&app,Method::GET,"/studio",HeaderMap::new()).unwrap();assert_eq!(a.status,503);assert_eq!(a.body,b"studio_static_unavailable");}

}

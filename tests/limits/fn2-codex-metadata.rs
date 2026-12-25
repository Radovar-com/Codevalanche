use crate::{Context,HttpRequest,HttpResponse,HttpTransport,SecretCustody,TransportError};
use std::{collections::BTreeMap,sync::Arc,process::Command,time::{Duration,Instant}};
use serde_json::json;
struct NoneAuthority;
impl HttpTransport for NoneAuthority {fn execute(&self,_:HttpRequest)->Result<HttpResponse,TransportError>{Err(TransportError::Upstream)}}
impl SecretCustody for NoneAuthority {fn available(&self)->bool{false}fn encrypt(&self,_:&str)->Result<Vec<u8>,String>{Err("absent".into())}fn decrypt(&self,_:&[u8])->Result<String,String>{Err("absent".into())}}
fn fixture()->(tempfile::TempDir,Context,std::path::PathBuf) {
    let root=tempfile::tempdir().unwrap();
    let executable=root.path().join(if cfg!(windows){"codex-fixture.exe"}else{"codex-fixture"});
    let source=std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/limits/fn2-codex-metadata-fixture.rs");
    assert!(Command::new("rustup").args(["run","1.100.1","rustc","--edition=2021"]).arg(source).arg("-o").arg(&executable).status().unwrap().success());
    let ctx=Context::new(root.path().to_owned(),BTreeMap::from([("OPENAI_API_KEY".into(),"synthetic-key-must-not-reach-child".into()),("NODE_OPTIONS".into(),"injected-node-option".into())]),0,Arc::new(NoneAuthority),Arc::new(NoneAuthority)).unwrap();
    (root,ctx,executable)
}
#[test]
fn native_quota_probe_uses_initialize_initialized_and_no_turn_or_node_process() {
    let (_root,ctx,executable)=fixture();
    let result=super::request(&ctx,&executable,&ctx.user_data,"account/rateLimits/read",json!({}),2000).unwrap();
    assert_eq!(result,json!({"rateLimits":{"primary":{"usedPercent":17,"windowDurationMins":300}}}));
}
#[test]
fn an_unknown_metadata_method_does_not_start_a_process() {
    let root=tempfile::tempdir().unwrap();
    let ctx=Context::new(root.path().to_owned(),BTreeMap::new(),0,Arc::new(NoneAuthority),Arc::new(NoneAuthority)).unwrap();
    let start=Instant::now();
    assert!(super::request(&ctx,&root.path().join("missing.exe"),root.path(),"thread/start",json!({}),2000).is_err());
    assert!(start.elapsed()<Duration::from_millis(100));
}

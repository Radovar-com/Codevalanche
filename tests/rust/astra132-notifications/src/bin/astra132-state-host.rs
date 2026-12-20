//! Production transport fixture for the controlled renderer-freshness probe.
use astra129_demand::proxy::{AuthenticatedProxy,ProxyConfig,cookies::{SessionAuthority,SessionCookieJar},state_notifications::{StateNotifications,WatchSpec,SOURCES}};
use std::{fs,io::{Read,Write},path::PathBuf,sync::Arc};
fn option(name:&str)->String{let args:Vec<_>=std::env::args().collect();args.windows(2).find(|p|p[0]==name).expect("fixture argument")[1].clone()}
fn main()->Result<(),Box<dyn std::error::Error>>{
    let root=PathBuf::from(option("--root"));let control=PathBuf::from(option("--control-file"));
    let broker=StateNotifications::start(SOURCES.iter().enumerate().map(|(i,name)|WatchSpec::file(root.join(format!("{name}.json")),vec![i])).collect())?;
    let jar=Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(std::env::var("ASTRA132_FIXTURE_SECRET")?)));
    let proxy=AuthenticatedProxy::start(ProxyConfig::new(option("--upstream"),"a".repeat(64)).with_state_notifications(Some(broker)),jar)?;
    let mut options=fs::OpenOptions::new();options.create_new(true).write(true);
    #[cfg(unix)] {use std::os::unix::fs::OpenOptionsExt;options.mode(0o600);}
    options.open(&control)?.write_all(serde_json::json!({"origin":proxy.origin(),"capability":astra129_demand::host_capability(proxy.origin())}).to_string().as_bytes())?;
    let mut line=[0;1];let _=std::io::stdin().read(&mut line);drop(proxy);let _=fs::remove_file(control);Ok(())
}

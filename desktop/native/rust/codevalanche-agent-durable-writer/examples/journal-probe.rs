use codevalanche_agent_durable_writer::Journal;
use serde_json::{json, Value};
use std::{
    io::{self, Read},
    path::Path,
};
fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
fn run() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&input).map_err(|e| e.to_string())?;
    let root = Path::new(v["root"].as_str().ok_or("root")?);
    let key = v["auditKeyPath"].as_str().map(Path::new);
    let mut writer = Journal::open_with_key(
        root,
        v["now"].as_str().ok_or("now")?,
        v["owner"].as_str().ok_or("owner")?,
        key,
    )?;
    let mut receipts = Vec::new();
    for e in v["events"].as_array().ok_or("events")? {
        receipts.push(writer.append(e, v["now"].as_str().ok_or("now")?)?);
    }
    println!(
        "{}",
        json!({"receipts":receipts,"manifest":writer.manifest(),"head":writer.head(),"anchor":writer.anchor_path()})
    );
    if v["hold"] == true {
        loop {
            std::thread::park();
        }
    }
    Ok(())
}

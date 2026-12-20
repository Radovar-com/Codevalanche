//! Developer-only Kimi Code `acp --login` fixture: plays the script named by
//! `FN3_KIMI_SCRIPT` on standard error and ends as it says. No account, no network.
//!
//! script: [ {"stderr": text} | {"stderrBytes": [n..]} | {"repeat": {"text": t, "count": n}}
//!         | {"delay": ms} | {"exit": code} | {"hang": true} ]
use serde_json::Value;
use std::io::Write;

fn main() {
    let steps: Vec<Value> = std::env::var("FN3_KIMI_SCRIPT")
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    let mut err = std::io::stderr().lock();
    for step in steps {
        if let Some(text) = step["stderr"].as_str() {
            let _ = err.write_all(text.as_bytes());
        } else if let Some(bytes) = step["stderrBytes"].as_array() {
            let bytes: Vec<u8> = bytes.iter().filter_map(|b| b.as_u64().map(|b| b as u8)).collect();
            let _ = err.write_all(&bytes);
        } else if let Some(repeat) = step.get("repeat") {
            let text = repeat["text"].as_str().unwrap_or_default().repeat(repeat["count"].as_u64().unwrap_or(0) as usize);
            let _ = err.write_all(text.as_bytes());
        } else if let Some(ms) = step["delay"].as_u64() {
            std::thread::sleep(std::time::Duration::from_millis(ms));
        } else if let Some(code) = step["exit"].as_i64() {
            let _ = err.flush();
            std::thread::sleep(std::time::Duration::from_millis(20));
            std::process::exit(code as i32);
        } else if step["hang"] == true {
            let _ = err.flush();
            loop {
                std::thread::sleep(std::time::Duration::from_secs(60));
            }
        }
        let _ = err.flush();
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
}

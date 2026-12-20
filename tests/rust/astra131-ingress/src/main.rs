#[path = "../../../../desktop/src-tauri/src/proxy/http_ingress/gate.rs"]
mod gate;
use std::io::{self, BufRead, Write};
fn main() {
    let mut output = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let input: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        let result = match input["operation"].as_str().unwrap() {
            "gate" => gate::evaluate(&input["input"]),
            "origin" => gate::browser_origin(&input["input"]["headers"], &input["input"]["env"]),
            _ => panic!("unknown operation"),
        };
        writeln!(output, "{result}").unwrap();
    }
}

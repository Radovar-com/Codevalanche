use std::io::{self, Read};
fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let input: serde_json::Value = serde_json::from_str(&input).unwrap();
    let output = if input["operation"] == "args" {
        match codevalanche_claude_adapter::build_args(&input["options"]) {
            Ok(args) => serde_json::json!(args),
            Err(error) => serde_json::json!({"error":error}),
        }
    } else {
        codevalanche_claude_adapter::replay_with_clock(&input, || 1000)
    };
    println!("{}", output);
}

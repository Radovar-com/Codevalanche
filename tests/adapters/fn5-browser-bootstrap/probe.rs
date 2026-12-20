use std::io::{self, Read};
fn main() {
    let mut source = String::new();
    io::stdin().read_to_string(&mut source).unwrap();
    let request: serde_json::Value = serde_json::from_str(&source).unwrap();
    let context: browser_bootstrap::Context =
        serde_json::from_value(request["context"].clone()).unwrap();
    let query: Vec<(String, String)> = serde_json::from_value(request["query"].clone()).unwrap();
    let answer = browser_bootstrap::handle(
        request["method"].as_str().unwrap_or("GET"),
        &query,
        &context,
    );
    println!(
        "{}",
        serde_json::json!({"status":answer.status,"body":serde_json::from_slice::<serde_json::Value>(&answer.body).unwrap_or(serde_json::Value::Null),"headers":answer.headers})
    );
}

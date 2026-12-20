use std::io::{self, BufRead};
fn main() {
    for line in io::stdin().lock().lines() {
        let input: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        let value=match input["op"].as_str().unwrap_or(""){"routes"=>serde_json::json!(codevalanche_workspace_web::routes().iter().map(|route|serde_json::json!({"path":route.path,"methods":route.methods.iter().map(|(m,a)|serde_json::json!({"method":m,"action":a})).collect::<Vec<_>>()})).collect::<Vec<_>>()),_=>serde_json::json!({"error":"unknown fixture operation"})};
        println!("{value}");
    }
}

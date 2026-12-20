use std::io::{self, Read};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut source = String::new();
    io::stdin().read_to_string(&mut source)?;
    let input = serde_json::from_str(&source)?;
    println!("{}", codevalanche_agent_control::replay(&input));
    Ok(())
}

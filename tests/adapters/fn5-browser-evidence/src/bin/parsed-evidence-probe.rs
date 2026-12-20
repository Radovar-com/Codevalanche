use std::io::{self, BufRead};
fn main() {
    for line in io::stdin().lock().lines() {
        println!(
            "{}",
            fn5_browser_evidence_contracts::parsed_probe(&line.unwrap())
        );
    }
}

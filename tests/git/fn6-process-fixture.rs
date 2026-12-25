use std::{
    io::{Read, Write},
    time::{Duration, Instant},
};
fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str).unwrap_or("") {
        "echo" => {
            let mut input = String::new();
            std::io::stdin().read_to_string(&mut input).unwrap();
            print!(
                "{}|{}|{}",
                args.get(2).map(String::as_str).unwrap_or(""),
                std::env::var("FN6_VALUE").unwrap_or_default(),
                input
            );
            eprint!("diagnostic");
        }
        "flood" => {
            let bytes = vec![b'x'; 1024 * 1024];
            let _ = std::io::stdout().write_all(&bytes);
            let _ = std::io::stderr().write_all(&bytes);
        }
        "sleep" => {
            if let Some(path) = args.get(2) {
                std::fs::write(path, std::process::id().to_string()).unwrap();
            }
            std::thread::sleep(Duration::from_secs(30));
        }
        // Works for a second and a half and says so after each part.
        "work" => {
            let start = Instant::now();
            while start.elapsed() < Duration::from_millis(1500) {
                std::hint::black_box((0..1_000_000u64).fold(0, |sum, n| std::hint::black_box(sum ^ n)));
                eprint!(".");
            }
        }
        "child" => {
            let path = args.get(2).unwrap();
            std::fs::write(path, std::process::id().to_string()).unwrap();
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["sleep", args.get(3).unwrap()])
                .spawn()
                .unwrap();
            std::thread::sleep(Duration::from_secs(30));
            let _ = child.wait();
        }
        _ => std::process::exit(7),
    }
}

//! Owned native test process speaking a tiny HTTP subset. Never ships with the app.
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpListener,
    time::Duration,
};
fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let mut flags = BTreeMap::new();
    let mut i = 0;
    while i < args.len() {
        let flag = &args[i];
        if i + 1 < args.len() && !args[i + 1].starts_with("--") {
            flags.insert(flag.clone(), args[i + 1].clone());
            i += 2;
        } else {
            i += 1;
        }
    }
    let model = flags
        .get("--model")
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    if model.starts_with("crash") {
        eprintln!("synthetic engine startup failure");
        std::process::exit(23)
    }
    // The GPU is busy while the test says so; the processor path answers.
    let beside = std::env::current_exe().unwrap();
    let busy = model.starts_with("gpu-busy")
        && std::env::args().any(|arg| arg == "--device")
        && beside.with_file_name("gpu-is-busy").exists();
    if busy {
        std::fs::write(beside.with_file_name("gpu-was-asked"), b"").unwrap();
    }
    if busy || model.starts_with("silent") {
        std::thread::sleep(Duration::from_secs(30));
        return;
    }
    let host = if model.starts_with("public") {
        "0.0.0.0"
    } else {
        flags
            .get("--host")
            .map(String::as_str)
            .unwrap_or("127.0.0.1")
    };
    let port = flags.get("--port").unwrap();
    let key = flags.get("--request-path").unwrap();
    if model.starts_with("gpu") {
        if let Some(device) = flags.get("--device") {
            println!("ggml_vulkan: 0 = Integrated fixture (test driver) | uma: 1 | fp16: 1");
            println!("ggml_vulkan: 1 = Discrete fixture (test driver) | uma: 0 | fp16: 1");
            if model.starts_with("gpu-refuse") {
                println!("failed to initialize Vulkan{device} backend");
            } else {
                println!("using Vulkan{device} backend");
            }
        }
    }
    let listener = TcpListener::bind(format!("{host}:{port}")).unwrap();
    for connection in listener.incoming() {
        let mut stream = connection.unwrap();
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut data = Vec::new();
        let mut buffer = [0u8; 8192];
        let mut wanted = None;
        loop {
            let n = stream.read(&mut buffer).unwrap_or(0);
            if n == 0 {
                break;
            }
            data.extend_from_slice(&buffer[..n]);
            if wanted.is_none() {
                if let Some(end) = data.windows(4).position(|b| b == b"\r\n\r\n") {
                    let text = String::from_utf8_lossy(&data[..end]);
                    let length = text
                        .lines()
                        .filter_map(|l| l.split_once(':'))
                        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    wanted = Some(end + 4 + length);
                }
            }
            if wanted.is_some_and(|n| data.len() >= n) || data.len() > 1024 * 1024 {
                break;
            }
        }
        let request = String::from_utf8_lossy(&data);
        let path = request
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("");
        let allowed = path.starts_with(key) || path.starts_with(&key.replace("/audio", ""));
        let (status, body) = if allowed {
            ("200 OK", r#"{"text":"owned native probe"}"#)
        } else {
            ("404 Not Found", "")
        };
        let _=stream.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes());
        if allowed && path.ends_with("/exit") {
            std::process::exit(0)
        }
        // The port goes first and the process a moment later, as in a slow exit.
        if allowed && path.ends_with("/leave") {
            drop(listener);
            std::thread::park_timeout(std::time::Duration::from_millis(200));
            std::process::exit(0)
        }
        // The port goes and the process stays, as in a hang.
        if allowed && path.ends_with("/hang") {
            drop(listener);
            loop {
                std::thread::park()
            }
        }
    }
}

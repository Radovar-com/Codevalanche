use std::{
    env, fs,
    io::{self, Read},
};
fn main() {
    assert!(
        !env::vars().any(|(_, value)| value == "unrelated-provider-secret"),
        "An unrelated provider credential crossed the native auth boundary"
    );
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() == 2 && std::path::Path::new(&args[0]).ends_with("zcode.cjs") {
        use std::{io::BufRead, path::PathBuf};
        let trace = env::var_os("FN2_ZCODE_TRACE").unwrap();
        fs::write(&trace, &args[1]).unwrap();
        assert!(!args.iter().any(|s| s.contains("fixture-plan-secret")));
        assert!(!env::vars().any(|(_, v)| v.contains("fixture-plan-secret")));
        let home = PathBuf::from(env::var_os("HOME").unwrap());
        let personal = PathBuf::from(env::var_os("ZCODE_PERSONAL_PROVIDER_CONFIG_FILE").unwrap());
        assert_eq!(personal, home.join(".zcode/v2/provider_config.json"));
        if args[1] == "version" {
            assert!(!personal.try_exists().unwrap());
            println!("0.16.9");
            return;
        }
        assert_eq!(args[1], "app-server");
        assert_ne!(env::current_dir().unwrap(), home);
        let builtin = env::var_os("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE").unwrap();
        assert_eq!(fs::read(builtin).unwrap(), b"{}");
        let mut line = String::new();
        io::stdin().lock().read_line(&mut line).unwrap();
        assert!(!line.contains("fixture-plan-secret"));
        assert!(line.contains(r#""method":"session/create""#));
        assert!(line.contains(r#""id":"1""#));
        assert!(line.contains(r#""providerId":"codevalanche-zai-coding-plan""#));
        assert!(line.contains(r#""modelId":"GLM-5.2""#));
        assert!(line.contains(r#""thoughtLevel":"high""#));
        let config = fs::read_to_string(&personal).unwrap();
        assert!(config.contains(r#""apiKey":"fixture-plan-secret""#));
        fs::write(&trace, personal.to_str().unwrap()).unwrap();
        if let Ok(path) = env::var("FN2_ZCODE_ROTATE_CONFIG") {
            fs::write(path, "{rotated").unwrap();
        }
        let model = if env::var("FN2_ZCODE_MISMATCH").as_deref() == Ok("1") {
            "unentitled"
        } else {
            "GLM-5.2"
        };
        let reply = concat!(
            r#"{"id":"1","result":{"session":{"sessionId":"sess_fixture123","#,
            r#""model":{"providerId":"codevalanche-zai-coding-plan","modelId":"GLM-5.2"}},"#,
            r#""settings":{"thoughtLevel":{"current":"high"},"model":{"available":["#,
            r#"{"ref":{"providerId":"codevalanche-zai-coding-plan","modelId":"MODEL"},"#,
            r#""contextWindow":1000000,"maxOutputTokens":64000,"reasoning":{"levels":[{"value":"high"}]}},"#,
            r#"{"ref":{"providerId":"codevalanche-zai-coding-plan","modelId":"GLM-5-Turbo"},"#,
            r#""contextWindow":200000,"maxOutputTokens":64000,"reasoning":{"levels":[{"value":"high"}]}}]}}}}"#,
        );
        println!("{}", reply.replace("MODEL", model));
        std::thread::sleep(std::time::Duration::from_secs(60));
        return;
    }
    if args.first().map(String::as_str) == Some("-p") {
        if let Ok(path)=env::var("FN2_CLAUDE_DECLARATION_COUNT"){let count=fs::read_to_string(&path).ok().and_then(|s|s.parse::<u64>().ok()).unwrap_or(0);fs::write(path,(count+1).to_string()).unwrap();}
        if env::var("FN2_CLAUDE_DECLARATION_FAIL").as_deref()==Ok("1"){return;}
        use std::io::BufRead;
        for line in io::stdin().lock().lines() {
            let line = line.unwrap();
            let id = line
                .split("\"request_id\":\"")
                .nth(1)
                .and_then(|s| s.split('"').next())
                .unwrap_or("");
            if line.contains("\"initialize\"") {
                println!("{{\"type\":\"control_response\",\"response\":{{\"request_id\":\"{id}\",\"subtype\":\"success\",\"response\":{{\"models\":[{{\"value\":\"claude-haiku-5-5\",\"resolvedModel\":\"claude-haiku-5-5\",\"displayName\":\"Haiku native\",\"supportsEffort\":false,\"supportedEffortLevels\":[\"high\"]}},{{\"value\":\"opus\",\"resolvedModel\":\"claude-opus-5-5\",\"displayName\":\"Opus native\",\"supportsEffort\":true,\"supportedEffortLevels\":[\"xhigh\",\"max\"]}}]}}}}}}");
            }
            if line.contains("\"get_settings\"") {
                println!("{{\"type\":\"control_response\",\"response\":{{\"request_id\":\"{id}\",\"subtype\":\"success\",\"response\":{{\"applied\":{{\"model\":\"claude-opus-5-5\",\"ultracodeAvailable\":true}}}}}}}}");
            }
        }
        return;
    }
    if args.first().map(String::as_str) == Some("app-server") {
        use std::io::BufRead;
        let stdin = io::stdin();
        let mut account_read=false;
        for line in stdin.lock().lines() {
            let line = line.unwrap();
            let Some(idpart) = line.split("\"id\":").nth(1) else {
                continue;
            };
            let id = idpart
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>();
            if line.contains("\"initialize\"") {
                println!("{{\"id\":{id},\"result\":{{}}}}");
            } else if line.contains("\"account/read\"") {
                assert!(line.contains("\"refreshToken\":false"),"Metadata cannot request credential renewal");account_read=true;
                println!("{{\"id\":{id},\"result\":{{\"account\":{{\"type\":\"chatgpt\"}}}}}}");
            } else if line.contains("\"model/list\"") {
                assert!(account_read,"Original discovery performs the native account/read handshake before the model inventory");
                let exe = env::current_exe().unwrap();
                let root = exe.parent().unwrap();
                let counter = root.join("model-list-count");
                let scoped = counter.is_file();
                if let Some(path) = env::var("FN2_CODEX_MODELS_COUNT").ok().map(std::path::PathBuf::from)
                    .or_else(|| scoped.then_some(counter)) {
                    let count = fs::read_to_string(&path).map_or(0, |s| s.parse::<u64>().unwrap());
                    fs::write(path, (count + 1).to_string()).unwrap();
                }
                if env::var("FN2_CODEX_MODELS_FAIL").as_deref() == Ok("1")
                    || (scoped && root.join("model-list-fail").is_file()) {
                    println!("{{\"id\":{id},\"result\":{{\"data\":false}}}}");
                    continue;
                }
                if let Some(path) = env::var("FN2_ROTATE_SOURCE").ok().map(std::path::PathBuf::from)
                    .or_else(|| (scoped && root.join("model-list-rotate").is_file())
                        .then(|| root.join("source-codex/auth.json"))) {
                    fs::write(path, "rotated source").unwrap();
                }
                let home = std::path::PathBuf::from(env::var_os("CODEX_HOME").unwrap());
                fs::write(home.join("models_cache.json"), br#"{"models":[{"slug":"fixture-live"}]}"#).unwrap();
                println!("{{\"id\":{id},\"result\":{{\"data\":[{{\"id\":\"fixture-live\",\"displayName\":\"Native Fixture Model\",\"supportedReasoningEfforts\":[\"high\",\"max\"],\"defaultReasoningEffort\":\"high\"}}],\"nextCursor\":null}}}}");
            } else {
                println!("{{\"id\":{id},\"result\":{{}}}}");
            }
        }
        return;
    }
    if args == ["login", "status"] {
        let home = std::path::PathBuf::from(env::var_os("CODEX_HOME").unwrap_or_default());
        match fs::read_to_string(home.join("status-mode")).as_deref() {
            Ok("timeout") => {
                let (owner, _active) = fixture_locks();
                let (release, released) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    let _ = release.send(owner.lock());
                });
                released.recv_timeout(std::time::Duration::from_secs(30)).unwrap().unwrap();
            }
            Ok("logout") => {
                eprintln!("Not logged in");
                std::process::exit(1);
            }
            Ok("recover") if !home.join("attempt").is_file() => {
                fs::write(home.join("attempt"), "first").unwrap();
                std::process::exit(1);
            }
            _ => {}
        }
    }
    if args == ["login", "--device-auth"] && env::var("FN2_DEVICE_CHALLENGE").as_deref() == Ok("1") {
        let (owner, _active) = fixture_locks();
        let (release, released) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = release.send(owner.lock());
        });
        println!("\x1b[94mhttps://auth.openai.com/codex/device\x1b[0m");
        println!("Enter this one-time code:\n\x1b[94mABCD-12345\x1b[0m");
        released.recv_timeout(std::time::Duration::from_secs(60)).unwrap().unwrap();
        return;
    }
    if args == ["login"] || args == ["login", "--device-auth"] {
        if let Ok(delay) = env::var("FN2_DELAY_URL_MS") {
            std::thread::sleep(std::time::Duration::from_millis(delay.parse().unwrap()));
        }
        println!("https://auth.openai.com/oauth/authorize?fixture=1");
        if env::var("FN2_LOGIN_LINGER").as_deref() == Ok("1") {
            std::thread::sleep(std::time::Duration::from_secs(60));
        }
        return;
    }
    if args == ["--version"] {
        if let Some(directory)=env::current_exe().ok().and_then(|p|p.parent().map(|p|p.to_path_buf())){if directory.join("count-version-probes").is_file(){let path=directory.join("version-probe-count");let count=fs::read_to_string(&path).ok().and_then(|s|s.parse::<u64>().ok()).unwrap_or(0);fs::write(path,(count+1).to_string()).unwrap();}}
        println!("2.1.79");
        return;
    }
    if let Ok(path) = env::var("FN2_ROTATE_CREDENTIAL") {
        fs::write(path, "rotated fixture session bytes").unwrap();
    }
    if env::var("FN2_CLI_MODE").as_deref() == Ok("claude") {
        if args == ["auth", "status", "--json"] {
            if let Ok(path)=env::var("FN2_CLAUDE_PROBE_COUNT"){let count=fs::read_to_string(&path).ok().and_then(|s|s.parse::<u64>().ok()).unwrap_or(0);fs::write(path,(count+1).to_string()).unwrap();}
            if env::var("FN2_CLAUDE_NO_ANSWER").as_deref()==Ok("1"){return;}
            println!("{{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"apiProvider\":\"firstParty\",\"email\":\"Fixture@Example.com\",\"subscriptionType\":\"max\"}}");
        }
        return;
    }
    if args == ["login", "--with-access-token"] {
        let mut token = String::new();
        io::stdin().read_to_string(&mut token).unwrap();
        assert_eq!(token, "fixture-secret-token\n");
        assert!(!args.iter().any(|s| s.contains("fixture-secret-token")));
        assert!(!env::vars().any(|(_, v)| v.contains("fixture-secret-token")));
        fs::write(env::var("FN2_STDIN_PROOF").unwrap(), "stdin-only").unwrap();
    }
    eprintln!("Logged in using ChatGPT");
}

// The synthetic parent owns the gate until it has checked process cleanup.
// Login closes stdin at launch. A separate observer waits on the parent's
// lock. The main thread bounds that wait even if the owner never releases it.
fn fixture_locks() -> (fs::File, fs::File) {
    let home = std::path::PathBuf::from(env::var_os("CODEX_HOME").unwrap());
    let owner = fs::File::options()
        .read(true)
        .write(true)
        .open(home.join("fixture-owner.lock"))
        .unwrap();
    assert!(matches!(owner.try_lock(), Err(fs::TryLockError::WouldBlock)));

    let active = fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(home.join("fixture-active.lock"))
        .unwrap();
    active.try_lock().unwrap();
    (owner, active)
}

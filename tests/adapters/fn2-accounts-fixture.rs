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
    if args.len() == 2 && args[1] == "app-server" {
        use std::io::BufRead;
        let mut line = String::new();
        io::stdin().lock().read_line(&mut line).unwrap();
        assert!(line.contains("fixture-plan-secret"));
        assert!(!args.iter().any(|s| s.contains("fixture-plan-secret")));
        assert!(!env::vars().any(|(_, v)| v.contains("fixture-plan-secret")));
        if let Ok(path) = env::var("FN2_ZCODE_ROTATE_CONFIG") {
            fs::write(path, "{rotated").unwrap();
        }
        let model = if env::var("FN2_ZCODE_MISMATCH").as_deref() == Ok("1") {
            "unentitled"
        } else {
            "GLM-5.2"
        };
        println!("{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{\"workspaceState\":{{\"modelCatalog\":{{\"available\":[{{\"ref\":{{\"modelId\":\"{model}\"}},\"reasoning\":{{\"levels\":[{{\"value\":\"high\"}}]}}}},{{\"ref\":{{\"modelId\":\"GLM-5-Turbo\"}},\"reasoning\":{{\"levels\":[{{\"value\":\"high\"}}]}}}}]}}}}}}}}");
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
                if let Ok(path)=env::var("FN2_CODEX_MODELS_COUNT"){let count=fs::read_to_string(&path).ok().and_then(|s|s.parse::<u64>().ok()).unwrap_or(0);fs::write(path,(count+1).to_string()).unwrap();}
                if env::var("FN2_CODEX_MODELS_FAIL").as_deref()==Ok("1"){println!("{{\"id\":{id},\"result\":{{\"data\":false}}}}");continue;}
                if let Ok(path) = env::var("FN2_ROTATE_SOURCE") {
                    fs::write(path, "rotated source").unwrap();
                }
                println!("{{\"id\":{id},\"result\":{{\"data\":[{{\"id\":\"fixture-live\",\"displayName\":\"Native Fixture Model\",\"supportedReasoningEfforts\":[\"high\",\"max\"],\"defaultReasoningEffort\":\"high\"}}],\"nextCursor\":null}}}}");
            } else {
                println!("{{\"id\":{id},\"result\":{{}}}}");
            }
        }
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

use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, Write},
    path::PathBuf,
};

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let home = PathBuf::from(std::env::var_os("CODEX_HOME").unwrap());
    let trace = std::env::var_os("FN2_SOL38_TRACE").unwrap();
    let auth = fs::read_to_string(home.join("auth.json")).unwrap();
    let account = ["terminal-fixture", "app-fixture", "extra-fixture"]
        .into_iter()
        .find(|id| auth.contains(&format!(r#""account_id":"{id}""#)))
        .expect("a synthetic account must be present");
    if args != ["app-server", "--stdio"] {
        record(&trace, &format!("{} {account}", args.join(" ")));
        match args.first().map(String::as_str) {
            Some("exec") => {
                assert!(args.iter().any(|arg| arg == "--ephemeral"));
                assert!(args
                    .windows(2)
                    .any(|pair| pair == ["--sandbox", "read-only"]));
                assert_eq!(
                    io::stdin().lock().lines().next().unwrap().unwrap(),
                    "fixture recap"
                );
                println!("Recap for {account}");
            }
            Some("login") => {
                assert_eq!(args, ["login", "status"]);
                println!("Logged in using ChatGPT");
            }
            Some("plugin") if args == ["plugin","list","--available","--json"] => {
                let listing=if home.join("empty-market").exists() { r#"{"installed":[],"available":[]}"# }
                    else {r#"{"installed":[],"available":[{"pluginId":"data-analytics@openai-curated-remote"},{"pluginId":"deep-research@third-party"},{"name":"template-creator","pluginId":"template-creator@openai-primary-runtime","marketplaceName":"openai-primary-runtime"}]}"#};
                println!("{listing}");
            }
            Some("plugin") => {
                assert_eq!(
                    args,
                    ["plugin", "add", "template-creator@openai-primary-runtime"]
                );
                assert_eq!(account, "app-fixture");
                fs::write(
                    home.join("config.toml"),
                    "[plugins.\"template-creator@openai-primary-runtime\"]\nenabled = true\n",
                )
                .unwrap();
            }
            other => panic!("unexpected fixture command: {other:?}"),
        }
        return;
    }
    assert!(auth.contains("codevalanche-disabled-refresh-"));
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line.unwrap();
        let (id, operation, result) = if line.contains(r#""method":"initialize""#) {
            (1, "start", r#"{"userAgent":"synthetic"}"#.to_string())
        } else if line.contains(r#""method":"initialized""#) {
            continue;
        } else if line.contains("account/read") {
            assert!(line.contains(r#""refreshToken":false"#));
            (
                2,
                "account",
                r#"{"account":{"type":"chatgpt"}}"#.to_string(),
            )
        } else if line.contains("model/list") {
            (3, "models", format!(r#"{{"data":[{{"id":"{account}"}}]}}"#))
        } else if line.contains("account/rateLimits/read") {
            let used = if account == "extra-fixture" { 29 } else { 17 };
            (
                2,
                "quota",
                format!(
                    r#"{{"rateLimits":{{"primary":{{"usedPercent":{used},"windowDurationMins":300}}}},"rateLimitResetCredits":{{"availableCount":1,"credits":[{{"id":"fixture-credit","resetType":"codexRateLimits","status":"available","expiresAt":1900000000}}]}}}}"#
                ),
            )
        } else if line.contains("account/rateLimitResetCredit/consume") {
            assert!(line.contains(r#""creditId":"fixture-credit""#));
            (2, "consume", r#"{"outcome":"reset"}"#.to_string())
        } else {
            panic!("unexpected fixture request");
        };
        record(&trace, &format!("{operation} {account}"));
        writeln!(out, r#"{{"id":{id},"result":{result}}}"#).unwrap();
        out.flush().unwrap();
    }
}

fn record(trace: &std::ffi::OsStr, value: &str) {
    writeln!(
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(trace)
            .unwrap(),
        "{value}"
    )
    .unwrap();
}

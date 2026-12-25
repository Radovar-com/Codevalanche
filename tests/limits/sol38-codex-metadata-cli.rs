use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, Write},
    path::PathBuf,
};

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let home = PathBuf::from(std::env::var_os("CODEX_HOME").unwrap());
    let trace = std::env::var_os("FN2_SOL38_TRACE")
        .unwrap_or_else(|| std::env::current_exe().unwrap().with_file_name("requests").into_os_string());
    let scenario = fs::read_to_string(PathBuf::from(&trace).with_file_name("catalog-scenario")).unwrap_or_default();
    let auth = fs::read_to_string(home.join("auth.json")).unwrap();
    let account = ["terminal-fixture", "app-fixture", "extra-fixture"]
        .into_iter()
        .find(|id| auth.contains(&format!(r#""account_id":"{id}""#)))
        .expect("a synthetic account must be present");
    if scenario == "renew-app" && !auth.contains("codevalanche-disabled-refresh-") {
        assert_eq!(args, ["app-server", "--stdio"]);
        let root = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
        let owned = root.join("app-data/providers/codex-subscription");
        assert_eq!(home.canonicalize().unwrap(), owned.canonicalize().unwrap());
        assert_eq!(account, "app-fixture");
        assert!(auth.contains("synthetic-expired"));
        let mut out = io::stdout().lock();
        for line in io::stdin().lock().lines() {
            let line = line.unwrap();
            if line.contains(r#""method":"initialize""#) {
                writeln!(out, r#"{{"id":1,"result":{{"userAgent":"synthetic"}}}}"#).unwrap();
            } else if line.contains(r#""method":"initialized""#) {
                continue;
            } else {
                assert!(line.contains(r#""method":"account/read""#));
                assert!(line.contains(r#""refreshToken":true"#));
                let next = fs::read_to_string(root.join("renewed-fixture.json")).unwrap();
                assert!(next.contains("synthetic-renewed"));
                fs::write(owned.join("auth.json"), next).unwrap();
                record(&trace, "renew app-fixture");
                writeln!(out, r#"{{"id":2,"result":{{"account":null}}}}"#).unwrap();
            }
            out.flush().unwrap();
        }
        return;
    }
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
            if scenario == "offline" || (scenario == "offline-extra" && account == "extra-fixture") {
                writeln!(out, r#"{{"id":2,"error":{{"code":-32000,"message":"offline"}}}}"#).unwrap();
                out.flush().unwrap();
                continue;
            }
            (
                2,
                "account",
                r#"{"account":{"type":"chatgpt"}}"#.to_string(),
            )
        } else if line.contains("model/list") {
            if scenario == "malformed" || scenario == "unrelated" {
                let marker = if scenario == "malformed" { "{" } else { r#"{"models":[{"slug":"other-only"}]}"# };
                fs::write(home.join("models_cache.json"), marker).unwrap();
                record(&trace, &format!("unconfirmed {account}"));
                writeln!(out, r#"{{"id":3,"result":{{"data":[{{"id":"bundled-only"}}]}}}}"#).unwrap();
                out.flush().unwrap();
                continue;
            }
            if scenario == "peer-down" && account == "extra-fixture" {
                record(&trace, "offline extra-fixture");
                writeln!(out, r#"{{"id":3,"error":{{"code":-32000,"message":"offline"}}}}"#).unwrap();
                out.flush().unwrap();
                continue;
            }
            if scenario == "local" {
                writeln!(out, r#"{{"id":3,"result":{{"data":[{{"id":"bundled-only"}}]}}}}"#).unwrap();
                out.flush().unwrap();
                continue;
            }
            if scenario == "replacement" {
                fs::write(home.join("models_cache.json"), br#"{"models":[{"slug":"replacement"}]}"#).unwrap();
                writeln!(out, r#"{{"id":3,"result":{{"data":[{{"id":"replacement"}}]}}}}"#).unwrap();
                out.flush().unwrap();
                continue;
            }
            fs::write(home.join("models_cache.json"), format!(r#"{{"models":[{{"slug":"{account}"}}]}}"#)).unwrap();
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

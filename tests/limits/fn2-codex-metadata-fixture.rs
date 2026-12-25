use std::io::{BufRead,Write};
fn main() {
    // What a test asks of this program when the app does not hand the name on.
    if let Ok(orders)=std::fs::read_to_string(std::env::current_exe().unwrap().with_extension("orders")) {
        for (name,value) in orders.lines().filter_map(|line|line.split_once('=')) {std::env::set_var(name,value);}
    }
    assert_eq!(std::env::args().skip(1).collect::<Vec<_>>(),vec!["app-server","--stdio"]);
    assert!(std::env::var("OPENAI_API_KEY").is_err());
    assert!(std::env::var("NODE_OPTIONS").is_err());
    let mut initialized=false;
    for line in std::io::stdin().lock().lines() {
        let line=line.unwrap();
        if line.contains("\"method\":\"initialize\"") {
            assert!(line.contains("\"requestAttestation\":false"));
            assert!(line.contains("\"experimentalApi\":true"));
            println!("{{\"id\":1,\"result\":{{\"userAgent\":\"fixture\"}}}}");
        }else if line.contains("\"method\":\"initialized\"") {initialized=true;}
        else if line.contains("account/rateLimits/read") {
            assert!(initialized);
            if let Ok(path)=std::env::var("FN2_QUOTA_COUNTER") {use std::fs::OpenOptions;writeln!(OpenOptions::new().create(true).append(true).open(path).unwrap(),"probe").unwrap();}
            if std::env::var("FN2_QUOTA_SLEEP").is_ok(){std::thread::sleep(std::time::Duration::from_millis(50));}
            if let Ok(path)=std::env::var("FN2_QUOTA_ROTATE"){std::fs::write(path,b"{}").unwrap();}
            if std::env::var("FN2_METADATA_SILENT").is_ok() {std::thread::sleep(std::time::Duration::from_secs(30));}
            if std::env::var("FN2_QUOTA_FAIL").is_ok(){println!("{{\"id\":2,\"error\":{{\"code\":-32603,\"message\":\"synthetic refusal\"}}}}");std::io::stdout().flush().unwrap();continue;}
            if std::env::var("FN2_CREDITS_WITHOUT_WINDOWS").is_ok() {
                println!("{}", r#"{"id":2,"result":{"rateLimits":{"credits":{"hasCredits":true,"unlimited":true,"balance":null}}}}"#);
            } else if std::env::var("FN2_RESET_CREDITS").is_ok() {
                print!("{}",r#"{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":17,"windowDurationMins":300},"credits":{"hasCredits":true,"unlimited":false,"balance":"250.25"}},"rateLimitResetCredits":{"availableCount":1,"credits":[{"id":"credit-a","resetType":"codexRateLimits","status":"available","title":"Weekly reset","grantedAt":1890000000,"expiresAt":1900000000},{"id":"credit-b","resetType":"codexRateLimits","status":"redeemed","expiresAt":1900000100}]}}}"#);
                println!();
            } else {
            println!("{{\"id\":2,\"result\":{{\"rateLimits\":{{\"primary\":{{\"usedPercent\":17,\"windowDurationMins\":300}}}}}}}}");
            }
        }else if line.contains("account/rateLimitResetCredit/consume") {
            assert!(initialized);
            if let Ok(path)=std::env::var("FN2_QUOTA_COUNTER") {use std::fs::OpenOptions;writeln!(OpenOptions::new().create(true).append(true).open(path).unwrap(),"consume {}",line).unwrap();}
            let outcome=std::env::var("FN2_RESET_OUTCOME").unwrap_or_else(|_|"reset".into());
            println!("{{\"id\":2,\"result\":{{\"outcome\":\"{}\"}}}}",outcome);
        }
        std::io::stdout().flush().unwrap();
    }
}

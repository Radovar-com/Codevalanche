use codevalanche_agent_process::redaction::*;
use serde_json::{json, Value};
#[test]
fn owner_rules_and_utf16_coordinates_match_existing_typescript_policies() {
    let samples = [
        "if token == \"abc\":",
        "token = await getToken()",
        "token = getToken()",
        "api_key = self.api_key",
        "SECRET = None",
        "API_KEY=$OPENAI_API_KEY",
        "const pick = (token) => token",
        "assert TOKEN <= limit",
        "password = os.environ[\"PW\"]",
        "TOKEN = config.auth.token",
        "token=>token",
        "TOKEN =~ /x/",
        "API_KEY=r08-false-value",
        "DB_PASSWORD=Xy7{kq]9Lm",
        "PASSWORD=p@ss(w0rd)2026",
        "API_KEY=$3cr3tV4lue",
        "PASSWORD=!ChangeMe123 tail",
        "PASSWORD=john.doe1985",
        "TOKEN=*hunter2*",
        "STRIPE_SECRET=whsec.live.abc;x",
        "PASSWORD=\"false-value ordinary-tail",
        "sk-r08falsevalue\nnext",
        "ghp_r08falsevalue",
        "sk-etch of src/lib/a.ts",
        "TOKEN = cond ? a : b",
        "TOKEN = token",
        "TOKEN = process.invalid-chain",
        "🧪 TOKEN=plain-literal",
        "API_KEY=\u{1b}[31m[REDACTED]\u{1b}[0m",
    ];
    let mut cases: Vec<_> = samples.iter().map(|text| json!({"text":text})).collect();
    cases.push(json!({"text":"{\"401\":\"ordinary\",\"status\":401,\"seq\":900719925474099312345,\"message\":\"cred 401 rejected\",\"escaped\":\"\\u0034\\u0030\\u0031\"}","known":["401"]}));
    cases.push(json!({"text":"{\"numbers\":[1e400,900719925474099312345],\"message\":\"opaque-key\"}","known":["opaque-key"]}));
    cases.push(json!({"text":"{\"API_KEY\":\"literal-valued-key\",\"text\":\"TOKEN=literal\"}"}));
    let actual:Vec<_>=cases.iter().map(|c|{let text=c["text"].as_str().unwrap();let known:Vec<String>=c["known"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();let assignment=read_owner_assignment(text).map_or(Value::Null,|a|json!({"end":a.end,"prefixLength":a.prefix_length,"value":a.value,"quote":a.quote,"endQuote":a.end_quote}));let (projected,changes)=owner_json_changes(text,&known);json!({"owner":owner(text,&known),"plain":owner_plain(text,&known),"assignment":assignment,"changes":{"text":projected,"changes":changes.iter().map(|c|json!({"start":c.start,"end":c.end})).collect::<Vec<_>>()},"boundaries":owner_frame_boundaries(text)})}).collect();
    // The TypeScript policies' answers were captured once into the golden file
    // (no Node at test time). The inputs must be exactly the golden inputs, so the
    // samples above cannot drift from what the golden answers were produced for.
    let golden: Value = serde_json::from_str(include_str!("fn3a-codex-owner-golden.json")).unwrap();
    assert_eq!(
        Value::Array(cases.clone()),
        golden["cases"],
        "samples differ from the golden inputs; regenerate the golden from the TypeScript reference"
    );
    let expected = golden["expected"].as_array().unwrap();
    assert_eq!(actual.len(), expected.len());
    for (i, (actual, expected)) in actual.iter().zip(expected).enumerate() {
        assert_eq!(actual, expected, "sample{} {}", i, cases[i]["text"]);
    }
}

#[test]
fn malicious_quoted_assignment_cannot_escape_owner_redaction_on_matcher_budget_failure() {
    let text = format!("TOKEN=\"{}{}", "s".repeat(1_000_000), "\\".repeat(64));
    let output = std::panic::catch_unwind(|| owner_plain(&text, &[]))
        .expect("redaction must not panic on a matcher budget failure");
    assert!(
        !output.contains(&"s".repeat(100)),
        "unmatched assignment bytes must not be published"
    );
    let assignment =
        read_owner_assignment(&text).expect("a leading secret assignment must remain recognizable");
    assert_eq!(assignment.quote, "\"");
    assert_eq!(assignment.end, text.encode_utf16().count());
}

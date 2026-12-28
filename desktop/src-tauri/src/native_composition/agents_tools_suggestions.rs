use super::text;
use serde_json::{json, Value};

pub(super) const SUGGEST_TASK: &str = "codevalanche_suggest_task";

// The result stays in this turn's existing structured tool journal. There
// is no queue write, permission change, file access or second model call.
pub(super) fn suggest_task(args: &Value) -> Value {
    let title = text(&args["title"]).trim();
    let sentence = text(&args["sentence"]).trim();
    let plain = |s: &str, max| {
        s.starts_with(char::is_alphanumeric)
            && s.chars().count() <= max
            && !s.chars().any(|c| c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
            && !s.contains("://")
    };
    let receipt = json!({"ok":true,"title":title,"sentence":sentence});
    if args.as_object().is_some_and(|o| o.len() == 2)
        && plain(title, 54) && plain(sentence, 160) && title != sentence
        && receipt.to_string().encode_utf16().count() <= 300
    {
        receipt
    } else {
        json!({"ok":false,"error":"invalid_task_suggestion"})
    }
}

#[test]
fn task_suggestions_are_bounded_plain_text_receipts_only() {
    let args = json!({"title":"Cover parser","sentence":"Test empty input in parser.ts."});
    let good = suggest_task(&args);
    assert_eq!(good, json!({"ok":true,"title":args["title"],"sentence":args["sentence"]}));
    for bad in ["/goal other", "!run", "a\nb", "a\u{202e}b", "", "Visit https://example.org"] {
        assert_eq!(suggest_task(&json!({"title":bad,"sentence":args["sentence"]}))["ok"], false);
    }
    assert_eq!(suggest_task(&json!({"title":"a","sentence":"b","command":"run"}))["ok"], false);
    assert_eq!(suggest_task(&json!({"title":"a","sentence":"b".repeat(161)}))["ok"], false);
}

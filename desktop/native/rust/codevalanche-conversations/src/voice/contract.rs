use super::text;
use base64::Engine;
use codevalanche_voice::synthesis::NATURAL_VOICE_LANGUAGES;
use serde_json::{json, Value};
pub fn js_space(c: char) -> bool {
    c.is_whitespace() && c != '\u{85}' || c == '\u{feff}'
}
pub fn parse_synthesis(value: &Value) -> Value {
    let Some(object) = value.as_object() else {
        return Value::Null;
    };
    let only = |keys: &[&str]| object.keys().all(|k| keys.contains(&k.as_str()));
    match text(value, "action") {
        "cancel" if only(&["action"]) => json!({"action":"cancel"}),
        "warm" if only(&["action"]) => json!({"action":"warm"}),
        "install"
            if only(&["action", "confirmationToken"])
                && value["confirmationToken"] == "download-natural-voices" =>
        {
            json!({"action":"install","confirmationToken":"download-natural-voices"})
        }
        "speak" if only(&["action", "text", "voiceId", "rate", "language"]) => {
            let text = text(value, "text").trim_matches(js_space);
            let rate = value.get("rate").map_or(Some(1.), Value::as_f64);
            let language = value.get("language");
            if language.is_some_and(|tag| {
                !tag.as_str()
                    .is_some_and(|tag| NATURAL_VOICE_LANGUAGES.contains(&tag))
            }) {
                return Value::Null;
            }
            if text.is_empty()
                || text.encode_utf16().count() > 300
                || text
                    .chars()
                    .any(|c| matches!(c,'\u{0}'..='\u{8}'|'\u{b}'|'\u{c}'|'\u{e}'..='\u{1f}'))
                || !["local:F1", "local:M1"].contains(&super::text(value, "voiceId"))
                || rate.is_none_or(|r| !r.is_finite() || !(0.5..=2.).contains(&r))
            {
                return Value::Null;
            }
            let rate = rate.unwrap();
            let rate = if rate.fract() == 0. {
                json!(rate as u64)
            } else {
                json!(rate)
            };
            let mut speak =
                json!({"action":"speak","text":text,"voiceId":value["voiceId"],"rate":rate});
            if let Some(language) = language {
                speak["language"] = language.clone();
            }
            speak
        }
        _ => Value::Null,
    }
}
pub fn parse_activity(value: &Value) -> Value {
    let id = text(value, "sessionId");
    let uuid = regex::Regex::new(
        r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    )
    .unwrap();
    if !value.is_object() || !uuid.is_match(id) {
        return Value::Null;
    }
    if value["action"] == "mediaFocus" {
        return if value.as_object().is_some_and(|o| o.len() == 3) && value["active"].is_boolean() {
            value.clone()
        } else {
            Value::Null
        };
    }
    if value["action"] == "close" {
        return json!({"action":"close","sessionId":id});
    }
    // Whose voice was in the last N milliseconds this stream heard (`neural.rs`).
    if value["action"] == "voiceprint" {
        return match value["milliseconds"]
            .as_f64()
            .filter(|n| n.fract() == 0. && (200.0..=30_000.0).contains(n))
        {
            Some(milliseconds) => {
                json!({"action":"voiceprint","sessionId":id,"milliseconds":milliseconds as u64})
            }
            None => Value::Null,
        };
    }
    let sequence = value["sequence"]
        .as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0. && *n >= 0. && *n <= 9_007_199_254_740_991.)
        .map(|n| n as u64);
    let source = text(value, "audioBase64");
    if value["action"] != "analyze"
        || sequence.is_none()
        || !(4..=8600).contains(&source.len())
        || source.len() % 4 != 0
    {
        return Value::Null;
    }
    let padding = source.bytes().rev().take_while(|b| *b == b'=').count();
    if padding > 2
        || !source[..source.len() - padding]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    {
        return Value::Null;
    }
    let decoder = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
    );
    let Ok(bytes) = decoder.decode(source) else {
        return Value::Null;
    };
    if bytes.is_empty() || bytes.len() % 2 != 0 || bytes.len() / 2 > 3200 {
        return Value::Null;
    }
    json!({"action":"analyze","sessionId":id,"sequence":sequence.unwrap(),"audioBase64":source})
}

#[cfg(test)]
mod tests {
    use super::parse_synthesis;
    use serde_json::json;

    #[test]
    fn speak_keeps_the_reply_language_the_studio_sends() {
        let speak = json!({"action":"speak","text":"Salut.","voiceId":"local:F1","rate":1,"language":"ro"});
        assert_eq!(parse_synthesis(&speak)["language"], "ro");
        let plain = json!({"action":"speak","text":"Hi.","voiceId":"local:F1","rate":1});
        assert_eq!(parse_synthesis(&plain).get("language"), None);
        let unknown = json!({"action":"speak","text":"Hi.","voiceId":"local:F1","rate":1,"language":"xx"});
        assert!(parse_synthesis(&unknown).is_null());
    }

    #[test]
    fn a_voiceprint_is_asked_for_by_stream_and_length_only() {
        use super::parse_activity;
        let id = "00000000-0000-4000-8000-000000000001";
        let ask = json!({"action":"voiceprint","sessionId":id,"milliseconds":4200});
        assert_eq!(parse_activity(&ask), ask);
        for bad in [json!(199), json!(30_001), json!(1500.5), json!("1500"), json!(null)] {
            assert!(parse_activity(&json!({"action":"voiceprint","sessionId":id,"milliseconds":bad})).is_null());
        }
        assert!(parse_activity(&json!({"action":"voiceprint","sessionId":"nope","milliseconds":4200})).is_null());
    }

    #[test]
    fn warm_is_an_action_of_its_own() {
        assert_eq!(parse_synthesis(&json!({"action":"warm"}))["action"], "warm");
        assert!(parse_synthesis(&json!({"action":"warm","text":"x"})).is_null());
    }
}

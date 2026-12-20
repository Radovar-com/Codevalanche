//! Bounded session updates and exact dialogue prompt packets.
use super::util::*;
use super::{Host, Outcome};
use serde_json::{json, Value};
pub(super) fn validate_session(value: &Value, id: &str) -> Outcome<()> {
    if serde_json::to_vec(value).unwrap().len() > 128000 {
        return Err(fail("voice_dialogue_session_oversize", 400));
    }
    if value["version"] != 1
        || text(value, "id") != id
        || !uuid(text(value, "conversationId").get(4..).unwrap_or(""))
        || !value["turns"].is_array()
        || value["turns"].as_array().unwrap().len() > 12
        || has(value, "retiredUtteranceIds")
            && (!value["retiredUtteranceIds"].is_array()
                || value["retiredUtteranceIds"].as_array().unwrap().len() > 256)
    {
        return Err(fail("voice_dialogue_session_corrupt", 400));
    }
    Ok(())
}
pub(super) fn update<H: Host, T>(
    host: &mut H,
    id: &str,
    change: impl FnOnce(&mut H, Option<Value>) -> Outcome<(Value, T)>,
) -> Outcome<T> {
    host.transact(id, |host, current| {
        if let Some(value) = &current {
            validate_session(value, id)?;
        }
        let (next, result) = change(host, current)?;
        if text(&next, "id") != id
            || next["turns"]
                .as_array()
                .map(|turns| turns.len() > 12)
                .unwrap_or(true)
        {
            return Err(fail("voice_dialogue_session_invalid", 400));
        }
        if serde_json::to_vec(&next).unwrap().len() > 128000 {
            return Err(fail("voice_dialogue_session_full", 400));
        }
        Ok((next, result))
    })
}
pub(super) fn json_slice(value: &str, count: usize) -> String {
    let mut output = String::from("\"");
    for character in std::char::decode_utf16(value.encode_utf16().take(count)) {
        match character {
            Ok(character) => {
                let encoded = serde_json::to_string(&character.to_string()).unwrap();
                output.push_str(&encoded[1..encoded.len() - 1]);
            }
            Err(error) => output.push_str(&format!("\\u{:04x}", error.unpaired_surrogate())),
        }
    }
    output.push('"');
    output
}
pub(super) fn packet(session: &Value, utterance: &str, source: &str, worker: &str) -> String {
    let mut history = vec![];
    let turns = session["turns"].as_array().unwrap();
    for turn in turns.iter().skip(turns.len().saturating_sub(6)) {
        let user = if turn["source"] == "worker_update" {
            "null".into()
        } else {
            json_slice(text(turn, "text"), 200)
        };
        let generated = turn["reply"]
            .as_str()
            .map(|value| json_slice(value, 200))
            .unwrap_or_else(|| "null".into());
        let heard = json_slice(text(turn, "heardText"), 200);
        let interrupted = turn
            .get("interrupted")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(json!(false));
        history.push(format!("{{\"user\":{user},\"generated\":{generated},\"heard\":{heard},\"interrupted\":{interrupted}}}"));
    }
    format!("{{\"format\":\"codevalanche.voice_dialogue.prompt.v1\",\"sessionId\":{},\"utteranceId\":{},\"text\":{},\"authoritativeWorkerSnapshot\":{},\"heardHistory\":[{}]}}",serde_json::to_string(&session["id"]).unwrap(),serde_json::to_string(utterance).unwrap(),serde_json::to_string(source).unwrap(),worker,history.join(","))
}
pub(super) fn reply(session: &Value, turn: &Value) -> Value {
    let mut value = json!({"ok":true,"sessionId":session["id"],"utteranceId":turn["utteranceId"],"replyId":turn["replyId"],"text":turn["reply"]});
    if has(turn, "followUp") {
        value["followUp"] = turn["followUp"].clone();
    }
    value
}

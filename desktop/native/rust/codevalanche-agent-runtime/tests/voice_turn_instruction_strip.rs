//! The hidden hands-free instruction (`<codevalanche_voice_turn>`) never reaches
//! what a person sees or what another turn reads as history, wherever it sits.
//! Owner, 12 Nov 2026, conversation "Fonctionnaient": two phrases said while the
//! agent worked were joined into one bubble and the first one's instruction stood
//! between them. Mirrors `tests/codevalanche-voice-spoken-reply.test.mts`.
use codevalanche_agent_runtime::runtime::native_plans_context;
use codevalanche_agent_runtime::workspace::queue_coalesce::{build_voice, fold_texts, has_voice, strip_voice, VOICE_TURN_CLOSE, VOICE_TURN_OPEN};
use serde_json::json;

#[test]
fn every_block_the_app_wrote_is_removed_wherever_it_sits() {
    let first = build_voice("Trebuie să o eliminăm.");
    let second = build_voice("Doar pe personal loan, doar pe Europa.");
    let words = "Trebuie să o eliminăm.\n\nDoar pe personal loan, doar pe Europa.";
    assert_eq!(strip_voice(&format!("{first} {second}")), words);
    assert_eq!(strip_voice(&format!("{first}\n\n{second}")), words);
    let middle = format!("{first} and then this");
    assert_eq!(strip_voice(&middle), "Trebuie să o eliminăm.\n\nand then this");
    assert!(has_voice(&middle));
    let rebuilt = build_voice(&middle);
    assert_eq!(rebuilt.matches(VOICE_TURN_OPEN).count(), 1);
    assert!(rebuilt.starts_with("Trebuie să o eliminăm.\n\nand then this\n\n"));
    // The wording of 22 Oct 2026, kept in older conversations.
    let older = format!("Fă asta\n\n{VOICE_TURN_OPEN}\nThe user is talking to you by voice, hands-free, and will hear only the start of your reply. Keep it short.\n{VOICE_TURN_CLOSE} și asta");
    assert_eq!(strip_voice(&older), "Fă asta\n\nși asta");
    assert_eq!(strip_voice(&build_voice("")), "");
    // A quoted marker keeps every character; as before, a plain trailing block goes.
    let quoted = format!("Why does {VOICE_TURN_OPEN} appear in my log?");
    assert_eq!(strip_voice(&quoted), quoted);
    assert!(!has_voice(&quoted));
    let midway = format!("{VOICE_TURN_OPEN}x{VOICE_TURN_CLOSE} and then more words");
    assert_eq!(strip_voice(&midway), midway);
    assert_eq!(strip_voice(&format!("said\n\n{VOICE_TURN_OPEN}x{VOICE_TURN_CLOSE}")), "said");
}

#[test]
fn a_fold_of_rows_that_carry_the_instruction_anywhere_sends_it_once_at_the_end() {
    let folded = fold_texts(&[format!("{} doi", build_voice("Unu")), build_voice("Trei")]);
    assert_eq!(folded, build_voice("Unu\n\ndoi\n\nTrei"));
}

#[test]
fn a_handoff_never_carries_a_persons_hidden_instruction() {
    let said = build_voice("Eu vreau sa vorbesc cu tine");
    let other = json!({"harnessId":"claude-code","connectionId":"conn_claude","driverId":"claude"});
    let message = |id: &str, role: &str, body: &str, at: &str| json!({"id":id,"runId":format!("run_{id}"),"role":role,"body":body,"createdAt":at,"nativeAccepted":true,"destination":other});
    let input = json!({
        "messages":[message("u1","user",&said,"2026-11-12T10:15:58.454Z"), message("a1","assistant","<voice lang=\"ro\">Te aud.</voice>","2026-11-12T10:16:06.000Z")],
        "destination":{"harnessId":"codex","connectionId":"conn_codex","driverId":"codex"},
        "currentRunId":"run_now","currentPrompt":"Mai departe","windowTokens":200000,
    });
    let result = native_plans_context::build(&input).unwrap();
    let context = result["context"].as_str().unwrap();
    assert!(context.contains("Eu vreau sa vorbesc cu tine"), "{context}");
    assert!(!context.contains(VOICE_TURN_OPEN) && !context.contains("talking to you by voice"), "{context}");
    // The agent's own answer is handed off as it was.
    assert!(context.contains("Te aud."));
}

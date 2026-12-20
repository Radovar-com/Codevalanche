use codevalanche_index_core::conversation::{
    search_conversation_messages, ConversationSearchMessage,
};

fn message(
    conversation_id: &str,
    id: &str,
    created_at: &str,
    title: &str,
    body: &str,
) -> ConversationSearchMessage {
    ConversationSearchMessage {
        id: id.to_owned(),
        conversation_id: conversation_id.to_owned(),
        role: "user".to_owned(),
        created_at: created_at.to_owned(),
        title: title.to_owned(),
        body: body.to_owned(),
    }
}

fn utf16_slice(value: &str, start: usize, length: usize) -> String {
    String::from_utf16(&value.encode_utf16().skip(start).take(length).collect::<Vec<_>>())
        .expect("the published span stays on Unicode scalar boundaries")
}

#[test]
fn whole_body_unicode_search_preserves_original_snippets_and_utf16_coordinates() {
    let messages = vec![
        message(
            "conversation-unicode",
            "message-unicode",
            "2026-01-01T00:00:01.000Z",
            "Prompt",
            "😀 Știință CAFÉ İstanbul",
        ),
        message(
            "conversation-decomposed",
            "message-decomposed",
            "2026-01-01T00:00:02.000Z",
            "Prompt",
            "St\u{0326}iint\u{0326}a\u{0306}",
        ),
    ];

    let unicode =
        search_conversation_messages(&messages, "stiinta cafe istanbul", 0, 50).expect("search");
    assert_eq!(unicode.total_matches, 1);
    assert_eq!(unicode.results[0].message_id, "message-unicode");
    // Q30: the snippet is a window of the BODY; the "Prompt" title is not in it.
    assert_eq!(unicode.results[0].snippet_match_start, 3);
    assert!(unicode.results[0].snippet.starts_with("😀 Știință"));
    assert_eq!(unicode.results[0].snippet_match_length, 7);
    assert_eq!(
        utf16_slice(
            &unicode.results[0].snippet,
            unicode.results[0].snippet_match_start,
            unicode.results[0].snippet_match_length,
        ),
        "Știință",
    );

    let decomposed = search_conversation_messages(&messages, "Știință", 0, 50).expect("search");
    assert_eq!(decomposed.total_matches, 2);
    assert_eq!(decomposed.results[0].message_id, "message-decomposed");
    assert!(decomposed.results[0].snippet.contains("St\u{0326}iint\u{0326}a\u{0306}"));
}

#[test]
fn whole_string_lowercasing_preserves_contextual_greek_sigma_behavior() {
    let messages = vec![message(
        "conversation-greek",
        "message-greek",
        "2026-01-01T00:00:01.000Z",
        "Prompt",
        "ΟΣ",
    )];

    assert_eq!(
        search_conversation_messages(&messages, "ος", 0, 50).expect("search").total_matches,
        1,
    );
    assert_eq!(
        search_conversation_messages(&messages, "οσ", 0, 50).expect("search").total_matches,
        0,
    );
}

#[test]
fn javascript_case_ignorable_and_trim_semantics_are_preserved() {
    let messages = vec![message(
        "conversation-special-casing",
        "message-special-casing",
        "2026-01-01T00:00:01.000Z",
        "Prompt",
        "AΣ\u{0483}B",
    )];
    assert_eq!(
        search_conversation_messages(&messages, "aσ\u{0483}b", 0, 50)
            .expect("search")
            .total_matches,
        1,
    );

    let joined = vec![message(
        "conversation-joiner",
        "message-joiner",
        "2026-01-01T00:00:01.000Z",
        "Prompt",
        "ΟΣ\u{200d}Α",
    )];
    assert_eq!(
        search_conversation_messages(&joined, "οσ\u{200d}α", 0, 50).expect("search").total_matches,
        1,
    );

    let modifier = vec![message(
        "conversation-modifier",
        "message-modifier",
        "2026-01-01T00:00:01.000Z",
        "Prompt",
        "ΟΣ\u{02b0}Α",
    )];
    assert_eq!(
        search_conversation_messages(&modifier, "οσ\u{02b0}α", 0, 50)
            .expect("search")
            .total_matches,
        1,
    );

    let plain = vec![message(
        "conversation-trim",
        "message-trim",
        "2026-01-01T00:00:01.000Z",
        "Prompt",
        "a",
    )];
    assert_eq!(
        search_conversation_messages(&plain, "a\u{0085}", 0, 50).expect("search").total_matches,
        0,
        "JavaScript trim does not discard NEXT LINE (U+0085)",
    );
}

#[test]
fn snippet_windows_never_split_a_surrogate_pair_or_invent_replacement_text() {
    let body = format!("😀{}needle{}", "a".repeat(47), "b".repeat(200));
    let messages = vec![message(
        "conversation-window",
        "message-window",
        "2026-01-01T00:00:01.000Z",
        "T",
        &body,
    )];
    let page = search_conversation_messages(&messages, "needle", 0, 50).expect("search");
    let hit = &page.results[0];
    assert!(hit.snippet.encode_utf16().count() <= 160);
    assert!(!hit.snippet.contains('\u{fffd}'));
    assert_eq!(
        utf16_slice(&hit.snippet, hit.snippet_match_start, hit.snippet_match_length),
        "needle",
    );
}

#[test]
fn pagination_is_stable_complete_and_independent_of_input_order() {
    let messages = vec![
        message("conversation-b", "m-b", "2026-01-03T00:00:00.000Z", "", "marker"),
        message("conversation-a", "m-a", "2026-01-03T00:00:00.000Z", "", "marker"),
        message("conversation-2", "m-2", "2026-01-02T00:00:00.000Z", "", "marker"),
        message("conversation-1", "m-1", "2026-01-01T00:00:00.000Z", "", "marker"),
        message("conversation-z", "m-z", "2026-01-04T00:00:00.000Z", "", "unrelated"),
    ];

    let first = search_conversation_messages(&messages, "marker", 0, 2).expect("first page");
    assert_eq!(
        first.results.iter().map(|hit| hit.message_id.as_str()).collect::<Vec<_>>(),
        ["m-a", "m-b"],
    );
    assert_eq!(first.next_offset, Some(2));
    assert_eq!(first.total_matches, 4);

    let second = search_conversation_messages(&messages, "marker", 2, 2).expect("second page");
    assert_eq!(
        second.results.iter().map(|hit| hit.message_id.as_str()).collect::<Vec<_>>(),
        ["m-2", "m-1"],
    );
    assert_eq!(second.next_offset, None);
    assert_eq!(second.total_matches, 4);

    let past_end = search_conversation_messages(&messages, "marker", 4, 2).expect("past end");
    assert!(past_end.results.is_empty());
    assert_eq!(past_end.next_offset, None);
    assert_eq!(past_end.total_matches, 4);

    let reversed = messages.into_iter().rev().collect::<Vec<_>>();
    let replay = search_conversation_messages(&reversed, "marker", 0, 2).expect("replay");
    assert_eq!(replay, first);
}

#[test]
fn snippets_are_built_from_the_message_text_never_from_its_title() {
    // Q30 (0.2.7811, 25 Sep 2026): an answer's record is titled with the model
    // id that wrote it, and the sidebar result read "AI: pt-6-astra Added a
    // header..." -- the window started inside the title.
    let mut answer = message(
        "conversation-answer",
        "message-answer",
        "2026-01-01T00:00:01.000Z",
        "codex:gpt-6-astra",
        "Added a header with the project name and a short tagline.",
    );
    answer.role = "assistant".to_owned();
    let messages = vec![answer];

    let page = search_conversation_messages(&messages, "header", 0, 50).expect("search");
    assert_eq!(page.total_matches, 1);
    let hit = &page.results[0];
    assert!(hit.snippet.starts_with("Added a header"), "{}", hit.snippet);
    assert!(!hit.snippet.contains("astra"), "{}", hit.snippet);
    assert!(!hit.snippet.contains("codex:"), "{}", hit.snippet);
    assert_eq!(
        utf16_slice(&hit.snippet, hit.snippet_match_start, hit.snippet_match_length),
        "header",
    );

    // The model id is not message text: searching it finds nothing.
    let by_model = search_conversation_messages(&messages, "astra", 0, 50).expect("search");
    assert_eq!(by_model.total_matches, 0);
    // Nor is the "Prompt" label every prompt carries.
    let prompts = vec![message(
        "conversation-prompt",
        "message-prompt",
        "2026-01-01T00:00:02.000Z",
        "Prompt",
        "Make it blue.",
    )];
    assert_eq!(
        search_conversation_messages(&prompts, "prompt", 0, 50).expect("search").total_matches,
        0,
    );
}

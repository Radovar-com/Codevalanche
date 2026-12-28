//! A conversation's id is counted in UTF-16 units when it is deleted from the archive, as Studio
//! counts it: exactly at the limit it is taken, one unit more is refused, whatever it is written in.
use codevalanche_conversations::archive::deletion::{validate, Reference, Request};

fn deletes(conversation_id: String) -> bool {
    validate(&Request {
        project_id: "project_a".into(),
        conversation_ids: vec![Reference { workspace_id: "workspace_a".into(), conversation_id }],
    })
}

#[test]
fn a_conversation_id_is_taken_up_to_its_limit_in_utf16_units() {
    for (one, units) in [("a", 1), ("ș", 1), ("ж", 1), ("会", 1), ("🙂", 2)] {
        assert!(deletes(one.repeat(96 / units)), "{one} at the limit");
        assert!(!deletes(one.repeat(96 / units) + "a"), "{one} past the limit");
    }
    assert!(!deletes(String::new()));
}

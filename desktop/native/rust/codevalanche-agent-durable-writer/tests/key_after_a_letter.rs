//! In Chinese or Japanese a word and a key often stand with no space between.
//! The interface's journal mask (`codevalancheAgentJournalSecretMask.ts`) reads
//! a word start by ASCII letters only; what is kept on disk reads it the same.
use codevalanche_agent_durable_writer::masking::mask_text;

#[test]
fn a_bearer_token_and_an_address_password_after_a_letter_are_masked() {
    for before in ["令牌", "é", "ю", " ", ""] {
        let bearer = mask_text(&format!("{before}Bearer Ab1Cd2Ef3Gh4Ij5Kl6"), "secret").unwrap();
        assert!(!bearer.contains("Ab1Cd2Ef3Gh4Ij5Kl6"), "{bearer}");
        assert!(bearer.starts_with(&format!("{before}Bearer …[masked·")), "{bearer}");
        let address = mask_text(&format!("{before}postgres://app:Pa55word9@db.local/x"), "secret").unwrap();
        assert!(!address.contains("Pa55word9"), "{address}");
        assert!(address.ends_with("@db.local/x"), "{address}");
    }
}

#[test]
fn a_longer_word_and_plain_words_stay_as_written() {
    for text in ["xBearer Ab1Cd2Ef3Gh4Ij5Kl6", "令牌Bearer authentication-is-used-here", "数据库postgres://db.local/x"] {
        assert_eq!(mask_text(text, "secret").unwrap(), text);
    }
}

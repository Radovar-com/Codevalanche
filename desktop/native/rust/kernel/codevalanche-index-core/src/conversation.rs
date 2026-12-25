//! Whole-body search over the bounded conversation-message ledger.
//!
//! The product supplies already-authorized message records. This module owns
//! the deterministic text mechanism only: Unicode normalization, token
//! conjunction, original-text snippets, stable ordering, and offset paging.

use serde::{Deserialize, Serialize};
use unicode_normalization::{
    char::{canonical_combining_class, decompose_canonical},
    UnicodeNormalization,
};

use crate::error::{IndexError, IndexResult};

/// The workspace ledger never retains more than this many message records.
pub const MAX_CONVERSATION_SEARCH_MESSAGES: usize = 1_000;
/// The HTTP contract refuses pages wider than this.
pub const MAX_CONVERSATION_SEARCH_LIMIT: usize = 200;
/// Snippets are measured in UTF-16 code units because the browser slices them.
pub const CONVERSATION_SEARCH_SNIPPET_UTF16_LIMIT: usize = 160;

const SNIPPET_CONTEXT_BEFORE_MATCH: usize = 48;

/// The authorized, persisted fields of one message.
///
/// Only `body` is searched and quoted. `title` is the record's label, not the
/// message: the runtime writes "Prompt" on every prompt and the MODEL ID on
/// every answer, so searching it matched every answer a model gave, and the
/// snippet built from "title + body" quoted the model id (Q30, 0.2.7811: a
/// sidebar result read "AI: pt-6-astra Added a header..."). Conversation titles
/// are matched by the Studio's own title search, which these hits merge with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSearchMessage {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub created_at: String,
    pub title: String,
    pub body: String,
}

/// One message hit, ready for the Studio sidebar to merge with title hits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSearchHit {
    pub conversation_id: String,
    pub message_id: String,
    pub role: String,
    pub created_at: String,
    pub snippet: String,
    pub snippet_match_start: usize,
    pub snippet_match_length: usize,
}

/// One stable offset page over the complete match set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSearchPage {
    pub results: Vec<ConversationSearchHit>,
    pub next_offset: Option<usize>,
    pub total_matches: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SourceMatch {
    start: usize,
    end: usize,
}

struct NormalizedWithMap {
    units: Vec<u16>,
    source_index_by_unit: Vec<usize>,
}

/// Searches each message's text (its body) for every normalized query token,
/// then orders and pages the complete set. Offsets in the response are UTF-16
/// code units into the snippet, which is always a window of the body.
pub fn search_conversation_messages(
    messages: &[ConversationSearchMessage],
    query: &str,
    offset: usize,
    limit: usize,
) -> IndexResult<ConversationSearchPage> {
    if messages.len() > MAX_CONVERSATION_SEARCH_MESSAGES {
        return Err(IndexError::limit_exceeded(format!(
            "conversation search received {} messages, limit is {MAX_CONVERSATION_SEARCH_MESSAGES}",
            messages.len(),
        )));
    }
    if !(1..=MAX_CONVERSATION_SEARCH_LIMIT).contains(&limit) {
        return Err(IndexError::limit_exceeded(format!(
            "conversation search page limit is {limit}, allowed range is 1..={MAX_CONVERSATION_SEARCH_LIMIT}",
        )));
    }

    let tokens = tokenize(query);
    if tokens.is_empty() {
        return Ok(ConversationSearchPage {
            results: Vec::new(),
            next_offset: None,
            total_matches: 0,
        });
    }

    let mut hits = Vec::new();
    for message in messages {
        let Some(found) = find_match(&message.body, &tokens) else {
            continue;
        };
        let (snippet, snippet_match_start, snippet_match_length) =
            build_snippet(&message.body, found);
        hits.push(ConversationSearchHit {
            conversation_id: message.conversation_id.clone(),
            message_id: message.id.clone(),
            role: message.role.clone(),
            created_at: message.created_at.clone(),
            snippet,
            snippet_match_start,
            snippet_match_length,
        });
    }

    hits.sort_by(|left, right| {
        right
            .created_at
            .cmp(&left.created_at)
            .then_with(|| left.message_id.cmp(&right.message_id))
            .then_with(|| left.conversation_id.cmp(&right.conversation_id))
    });
    let total_matches = hits.len();
    let results = hits.into_iter().skip(offset).take(limit).collect();
    let page_end = offset.saturating_add(limit);
    let next_offset = (page_end < total_matches).then_some(page_end);

    Ok(ConversationSearchPage { results, next_offset, total_matches })
}

fn tokenize(query: &str) -> Vec<Vec<u16>> {
    normalize(query)
        .split(is_javascript_whitespace)
        .filter(|token| !token.is_empty())
        .map(|token| token.encode_utf16().collect())
        .collect()
}

/// The one folded form of conversation text: the search index stores it, a
/// query is reduced to it, and a match is located in it. Default lowercase
/// (a capital sigma that ends a word becomes the final one, as in
/// JavaScript), then no accents.
pub fn normalize(value: &str) -> String {
    value
        .trim_matches(is_javascript_whitespace)
        .to_lowercase()
        .nfd()
        .filter(|character| !is_dropped_mark(*character))
        .collect()
}

fn is_dropped_mark(character: char) -> bool {
    ('\u{0300}'..='\u{036f}').contains(&character)
}

pub fn is_javascript_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn find_match(source: &str, tokens: &[Vec<u16>]) -> Option<SourceMatch> {
    let mapped = normalize_with_map(source);
    let mut earliest: Option<(usize, usize)> = None;
    for token in tokens {
        let index = find_units(&mapped.units, token)?;
        if earliest.is_none_or(|(first, _)| index < first) {
            earliest = Some((index, token.len()));
        }
    }
    let (start, length) = earliest?;
    let source_length = source.encode_utf16().count();
    let end_unit = start.saturating_add(length);
    let source_start = mapped.source_index_by_unit.get(start).copied().unwrap_or(0);
    let source_end = if end_unit < mapped.units.len() {
        mapped.source_index_by_unit.get(end_unit).copied().unwrap_or(source_length)
    } else {
        source_length
    };
    Some(SourceMatch { start: source_start, end: source_end })
}

/// [`normalize`] of the untrimmed text, with the place in `source` every unit
/// came from. A token holds no whitespace, so the trim changes no match.
fn normalize_with_map(source: &str) -> NormalizedWithMap {
    // Only the whole text says which sigma ends a word; every other letter
    // lowers by itself, to as many characters as it does here.
    let lowered = source.to_lowercase();
    let mut lowered = lowered.chars();
    let mut parts: Vec<(char, usize)> = Vec::with_capacity(source.len());
    let mut source_index = 0;
    for character in source.chars() {
        for part in lowered.by_ref().take(character.to_lowercase().count()) {
            decompose_canonical(part, |part| parts.push((part, source_index)));
        }
        source_index += character.len_utf16();
    }
    // NFD also puts each run of marks in canonical order.
    for marks in parts.chunk_by_mut(|left, right| is_mark(left.0) && is_mark(right.0)) {
        if marks.len() > 1 {
            marks.sort_by_key(|(mark, _)| canonical_combining_class(*mark));
        }
    }
    let mut units = Vec::with_capacity(parts.len());
    let mut source_index_by_unit = Vec::with_capacity(parts.len());
    for (part, index) in parts {
        if !is_dropped_mark(part) {
            let mut encoded = [0_u16; 2];
            let encoded = part.encode_utf16(&mut encoded);
            units.extend_from_slice(encoded);
            source_index_by_unit.extend(std::iter::repeat_n(index, encoded.len()));
        }
    }
    NormalizedWithMap { units, source_index_by_unit }
}

fn is_mark(character: char) -> bool {
    canonical_combining_class(character) != 0
}

fn find_units(haystack: &[u16], needle: &[u16]) -> Option<usize> {
    (!needle.is_empty() && needle.len() <= haystack.len())
        .then(|| haystack.windows(needle.len()).position(|window| window == needle))
        .flatten()
}

fn build_snippet(source: &str, found: SourceMatch) -> (String, usize, usize) {
    let source_units = source.encode_utf16().collect::<Vec<_>>();
    let mut window_start = found.start.saturating_sub(SNIPPET_CONTEXT_BEFORE_MATCH);
    let mut window_end = source_units
        .len()
        .min(window_start.saturating_add(CONVERSATION_SEARCH_SNIPPET_UTF16_LIMIT));
    window_start =
        window_start.min(window_end.saturating_sub(CONVERSATION_SEARCH_SNIPPET_UTF16_LIMIT));
    if window_start > 0 && is_low_surrogate(source_units[window_start]) {
        window_start -= 1;
    }
    while window_end.saturating_sub(window_start) > CONVERSATION_SEARCH_SNIPPET_UTF16_LIMIT {
        window_end -= 1;
    }
    if window_end < source_units.len() && is_low_surrogate(source_units[window_end]) {
        window_end -= 1;
    }
    let snippet_units = &source_units[window_start..window_end];
    let snippet = String::from_utf16(snippet_units)
        .expect("snippet boundaries are adjusted to complete surrogate pairs");
    let match_start = found.start.saturating_sub(window_start).min(snippet_units.len());
    let match_length =
        found.end.saturating_sub(found.start).min(snippet_units.len().saturating_sub(match_start));
    (snippet, match_start, match_length)
}

fn is_low_surrogate(unit: u16) -> bool {
    (0xdc00..=0xdfff).contains(&unit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_located_text_is_the_indexed_text() {
        let romanian = "ȘCOALĂ,BUCURES\u{0326}TI İstanbul Å \u{212b} \u{1e9e}ß";
        let composed = romanian.replace("S\u{0326}", "Ș");
        for text in [
            "ΚΟΣΜΟΣ,ΑΘΗΝΑ ΚΟΣΜΟΣ.ΑΘΗΝΑ ΟΣ Σ ΑΣ\u{0301}",
            composed.as_str(),
            romanian,
            // Marks that NFD reorders, inside one letter and across two.
            "a\u{0301}\u{0323}\u{05b0} \u{05d1}\u{05bc}\u{05b0} e\u{0483}\u{0323}",
            "한국어 😀 क्\u{093c} \u{0f73}\u{0f71}",
        ] {
            let folded = normalize(text).encode_utf16().collect::<Vec<_>>();
            assert_eq!(normalize_with_map(text).units, folded, "{text}");
        }
    }
}

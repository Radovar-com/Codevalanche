//! Decoding bytes into text that survives a byte-exact round trip, and
//! recording the newline and byte-order-mark conventions the original used.
//!
//! Codevalanche rewrites files other tools wrote. If a rewrite silently normalizes
//! CRLF to LF, or drops a UTF-8 BOM, the resulting diff says every line
//! changed — which is indistinguishable from a real edit and destroys review.
//! So decoding is lossless in the only sense that matters here: whatever
//! [`decode`] strips or normalizes, it also records, and [`encode`] puts back.
//!
//! The invariant the rest of the kernel depends on:
//!
//! ```text
//! encode(decode(bytes)) == bytes
//! ```
//!
//! for every input `decode` accepts without setting `lossy`. The two
//! documented exceptions are a document with mixed terminators (the counts
//! cannot reconstruct which line had which) and a lossy decode (the original
//! bytes are gone by definition). Both are flagged in [`DecodedText`] so a
//! caller can refuse to write back rather than corrupt a file.

use std::borrow::Cow;

use serde::{Deserialize, Serialize};

use crate::error::{TextError, TextResult};
use crate::limits::TextLimits;

/// How a document terminates its lines.
///
/// Recorded rather than normalized away, because the convention belongs to the
/// file's owner — the checkout, the generator, the other editor — and not to
/// whoever happens to write next.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Newline {
    /// `\n`, the form every `text` in this crate is normalized to.
    Lf,
    /// `\r\n`.
    Crlf,
    /// A bare `\r`. Rare but real in generated fixtures and old exports;
    /// treating it as "not a terminator" collapses a whole file onto one line,
    /// which turns every subsequent line-addressed edit into a wrong edit.
    Cr,
    /// The document contains no terminator at all — a single unterminated line,
    /// or nothing.
    None,
    /// More than one convention is present. Kept as counts rather than
    /// collapsed to a winner, because the counts are the evidence a caller
    /// needs to tell a genuinely mixed file from one stray terminator.
    Mixed(MixedNewline),
}

impl Newline {
    /// The byte sequence [`encode`] writes for this convention.
    ///
    /// [`Newline::None`] yields `\n` because a document with no terminator has
    /// nothing to restore and any future line appended to it needs *some*
    /// answer. [`Newline::Mixed`] yields its dominant kind: a rewrite has to
    /// pick one, and picking the majority keeps the spurious diff confined to
    /// the minority lines.
    pub const fn terminator(self) -> &'static str {
        match self {
            Self::Lf | Self::None => "\n",
            Self::Crlf => "\r\n",
            Self::Cr => "\r",
            // Flattened rather than recursive: `dominant` never returns
            // `Mixed`, but writing it as a recursive call would invite someone
            // to make it able to.
            Self::Mixed(mixed) => match mixed.dominant() {
                Self::Crlf => "\r\n",
                Self::Cr => "\r",
                _ => "\n",
            },
        }
    }
}

/// The terminator census of a document that uses more than one convention.
///
/// A CRLF that ends a line is counted once as `crlf`, never as one `cr` plus
/// one `lf`; otherwise every Windows file would look mixed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixedNewline {
    pub lf: usize,
    pub crlf: usize,
    pub cr: usize,
}

impl MixedNewline {
    /// The convention a rewrite should use: the most frequent one, with ties
    /// broken `Crlf` > `Lf` > `Cr`.
    ///
    /// The tie order is not arbitrary. Losing CRLF on a Windows checkout is the
    /// most destructive of the three outcomes (every line shows as changed, and
    /// some toolchains treat the file as modified on disk), so a tie resolves
    /// toward keeping it. `Cr` loses every tie because a file that is half
    /// bare-CR is already damaged and preserving that damage helps nobody.
    ///
    /// An all-zero census reports [`Newline::None`], which only happens if a
    /// caller builds the struct by hand — [`detect_newline`] never returns
    /// `Mixed` with fewer than two kinds present.
    pub const fn dominant(self) -> Newline {
        if self.crlf > 0 && self.crlf >= self.lf && self.crlf >= self.cr {
            Newline::Crlf
        } else if self.lf > 0 && self.lf >= self.cr {
            Newline::Lf
        } else if self.cr > 0 {
            Newline::Cr
        } else {
            Newline::None
        }
    }
}

/// The byte-order mark a document opened with, if any.
///
/// UTF-32 is deliberately absent: Codevalanche has never seen one in a workspace,
/// and a decoder for an encoding nobody uses is a liability. A UTF-32LE file
/// (`FF FE 00 00`) is therefore reported as [`ByteOrderMark::Utf16Le`] and its
/// embedded NULs make [`decode`] refuse it under [`DecodeOptions::STRICT`],
/// which is the correct outcome by a different route.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ByteOrderMark {
    None,
    Utf8,
    Utf16Le,
    Utf16Be,
}

impl ByteOrderMark {
    /// The literal prefix bytes, so a rewrite can put back exactly what it
    /// found. Dropping a UTF-8 BOM is not cosmetic: MSBuild, several CSV
    /// importers, and Windows PowerShell change behaviour on its presence, and
    /// in review it shows up as a change to line 1.
    pub const fn bytes(self) -> &'static [u8] {
        match self {
            Self::None => &[],
            Self::Utf8 => &[0xEF, 0xBB, 0xBF],
            Self::Utf16Le => &[0xFF, 0xFE],
            Self::Utf16Be => &[0xFE, 0xFF],
        }
    }
}

/// A decoded document plus everything needed to write it back unchanged.
///
/// `text` is the working form the rest of the kernel operates on: UTF-8,
/// LF-terminated, no BOM. Every other field exists so that normalization is
/// reversible.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedText {
    /// UTF-8, normalized to LF, BOM stripped. The final terminator is *kept* —
    /// `trailing_newline` records its presence, it does not replace it. A
    /// decoder that also trimmed it would make "file ends with a newline" and
    /// "file does not" produce the same `text`, and the difference is a real
    /// one-line diff.
    pub text: String,
    /// The convention the original used, so [`encode`] can restore it.
    pub newline: Newline,
    /// The prefix the original opened with, so [`encode`] can restore it.
    pub bom: ByteOrderMark,
    /// Whether the original ended with a terminator. Derived from `text`, but
    /// carried explicitly because callers that append a line need it and
    /// re-deriving it at each call site is where the missing-newline-at-EOF
    /// diff noise comes from.
    pub trailing_newline: bool,
    /// True when decoding substituted U+FFFD for bytes it could not interpret.
    /// A lossy document must never be written back: the substitution is not
    /// reversible and the write would destroy the bytes it could not read.
    pub lossy: bool,
}

/// What a caller is willing to tolerate in the input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodeOptions {
    /// Substitute U+FFFD for undecodable bytes instead of refusing. Set
    /// `lossy` on the result so the caller still learns the file is unsafe to
    /// rewrite.
    pub allow_lossy: bool,
    /// Refuse a document containing U+0000. A NUL almost always means the
    /// caller handed a binary file to a text operation, and the failure mode of
    /// proceeding — writing a truncated or mangled binary back to disk — is far
    /// worse than a refusal.
    pub reject_nul: bool,
}

impl DecodeOptions {
    /// What the product uses when it intends to *write the file back*: no
    /// guessing, no NULs.
    pub const STRICT: Self = Self { allow_lossy: false, reject_nul: true };

    /// What a read-only consumer uses — search, preview, similarity — where
    /// showing an approximation of an odd file beats showing nothing. The
    /// resulting `lossy` flag is what stops it from being written back.
    pub const LOSSY: Self = Self { allow_lossy: true, reject_nul: false };
}

impl Default for DecodeOptions {
    /// Strict, because the safe default for a tool that writes files is to
    /// refuse what it cannot reproduce.
    fn default() -> Self {
        Self::STRICT
    }
}

/// Decodes `bytes` into UTF-8 text normalized to LF, recording the conventions
/// needed to reverse the normalization.
///
/// UTF-16 is decoded only when the input carries a UTF-16 BOM. Guessing UTF-16
/// from a NUL-heavy byte pattern is a coin flip that mangles latin-1 and binary
/// alike, so it is not attempted; a NUL-heavy file without a BOM is refused
/// under [`DecodeOptions::STRICT`] instead.
///
/// # Errors
///
/// * [`crate::TextErrorCode::LimitExceeded`] when the input, or the UTF-8 form
///   it decodes to, exceeds `limits.max_document_bytes`. Both are checked:
///   UTF-16 grows by up to 50% on its way to UTF-8, so an input that fits can
///   still produce a document that does not.
/// * [`crate::TextErrorCode::InvalidUtf8`] for undecodable bytes when
///   `allow_lossy` is off, for a lone UTF-16 surrogate, for an odd byte count
///   in a UTF-16 document, and for an embedded NUL when `reject_nul` is on.
pub fn decode(
    bytes: &[u8],
    options: &DecodeOptions,
    limits: &TextLimits,
) -> TextResult<DecodedText> {
    limits.check_document(bytes.len())?;

    let bom = detect_bom(bytes);
    let skip = bom.bytes().len();
    let payload = &bytes[skip..];

    let (raw, lossy) = match bom {
        ByteOrderMark::Utf16Le => decode_utf16(payload, true, options.allow_lossy, skip)?,
        ByteOrderMark::Utf16Be => decode_utf16(payload, false, options.allow_lossy, skip)?,
        ByteOrderMark::None | ByteOrderMark::Utf8 => {
            decode_utf8(payload, options.allow_lossy, skip)?
        }
    };

    // Re-check against the decoded size, not just the input size: UTF-16 to
    // UTF-8 and U+FFFD substitution both expand, and the limit is a statement
    // about the document the caller will hold, not about the file on disk.
    limits.check_document(raw.len())?;

    if options.reject_nul {
        if let Some(offset) = raw.find('\0') {
            return Err(TextError::invalid_utf8(format!(
                "document contains a NUL byte (U+0000) at offset {offset}; \
                 refusing to treat binary content as text"
            ))
            .at_offset(offset)
            .at_line(line_at(raw.as_bytes(), offset)));
        }
    }

    let newline = detect_newline(&raw);
    let trailing_newline = raw.ends_with('\n') || raw.ends_with('\r');
    let text = match newline {
        // `detect_newline` can only report Lf or None when the document holds
        // no `\r` at all, so normalization would be a copy with no changes.
        Newline::Lf | Newline::None => raw,
        _ => normalize_to_lf(&raw),
    };

    Ok(DecodedText { text, newline, bom, trailing_newline, lossy })
}

/// Reverses [`decode`]: restores the BOM and the line terminators.
///
/// Byte-exact for anything `decode` produced without setting `lossy` and
/// without reporting [`Newline::Mixed`]. For a mixed document the dominant
/// convention is applied to every line (see [`MixedNewline::dominant`]) — the
/// counts do not say which line had which, and inventing an answer per line
/// would be worse than a documented, uniform one.
///
/// Any stray `\r` in `text` is normalized to LF first. That guard exists
/// because the alternative is writing `\r\r\n` into a Windows file, which is
/// silent, corrupts every line, and is exactly what happens when
/// already-CRLF text reaches a CRLF document.
pub fn encode(decoded: &DecodedText) -> Vec<u8> {
    encode_with(&decoded.text, decoded.newline, decoded.bom)
}

/// Encodes new content using the conventions of an existing document.
///
/// This is the rewrite path: `text` is whatever the edit produced, `like` is
/// what was read off disk. The trailing newline is deliberately *not* forced to
/// match — adding a terminator the caller did not write is a content edit that
/// shows up as a changed last line, so callers that want to preserve the habit
/// consult `like.trailing_newline` and decide for themselves.
pub fn encode_like(text: &str, like: &DecodedText) -> Vec<u8> {
    encode_with(text, like.newline, like.bom)
}

/// Classifies the terminators in already-decoded text.
///
/// Reports [`Newline::Mixed`] only when at least two kinds are actually
/// present; a uniform document always reports its single kind, so callers can
/// match on `Crlf` without also handling a one-kind `Mixed`.
///
/// Applied to text that already came out of [`decode`] this can only answer
/// `Lf` or `None`, since that text is normalized. It is public for the case
/// that matters: classifying a string that arrived from somewhere else — a
/// model response, a clipboard paste — before it is written into a file.
pub fn detect_newline(text: &str) -> Newline {
    let bytes = text.as_bytes();
    let mut census = MixedNewline::default();
    let mut index = 0;

    // Byte scanning is safe here without any UTF-8 bookkeeping: every byte of a
    // multi-byte sequence is >= 0x80, so `\r` and `\n` can never appear inside
    // one.
    while index < bytes.len() {
        match bytes[index] {
            b'\r' => {
                if bytes.get(index + 1) == Some(&b'\n') {
                    census.crlf += 1;
                    index += 2;
                } else {
                    census.cr += 1;
                    index += 1;
                }
            }
            b'\n' => {
                census.lf += 1;
                index += 1;
            }
            _ => index += 1,
        }
    }

    let kinds =
        usize::from(census.lf > 0) + usize::from(census.crlf > 0) + usize::from(census.cr > 0);
    if kinds > 1 {
        Newline::Mixed(census)
    } else {
        census.dominant()
    }
}

/// Identifies the byte-order mark a document opens with.
///
/// UTF-8 is tested first because its three bytes cannot be confused with the
/// two-byte UTF-16 marks, and a partial mark (`EF BB` with nothing after it) is
/// reported as [`ByteOrderMark::None`] so the bytes stay in the payload and get
/// refused as invalid UTF-8 rather than silently vanishing.
pub fn detect_bom(bytes: &[u8]) -> ByteOrderMark {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        ByteOrderMark::Utf8
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        ByteOrderMark::Utf16Le
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        ByteOrderMark::Utf16Be
    } else {
        ByteOrderMark::None
    }
}

/// Cheap "is this a text file at all" test, used to keep binaries out of text
/// operations before the expensive decode runs.
///
/// Two signals, both taken from the first 8000 bytes because that is what `git`
/// samples and matching it avoids the situation where Codevalanche and `git`
/// disagree about whether a file is text:
///
/// * any NUL byte in the sample, which no text encoding this crate accepts
///   produces (a UTF-16 file is caught by its BOM before it gets here);
/// * more than 30% of the sample being control characters or bytes that are not
///   part of a valid UTF-8 sequence.
///
/// Tab, LF, CR and form feed are not counted as control characters: all four
/// occur in ordinary source. A multi-byte sequence cut in half by the 8000-byte
/// sample boundary is not counted as invalid either, because that damage is
/// ours, not the file's.
///
/// This is a heuristic and it is only ever used to *refuse* work, never to
/// decide how to interpret bytes — that decision belongs to [`decode`].
pub fn looks_binary(bytes: &[u8]) -> bool {
    const SNIFF_BYTES: usize = 8000;

    let truncated = bytes.len() > SNIFF_BYTES;
    let sample = if truncated { &bytes[..SNIFF_BYTES] } else { bytes };
    if sample.is_empty() {
        return false;
    }
    if sample.contains(&0) {
        return true;
    }

    let mut suspicious = 0usize;
    let mut rest = sample;
    loop {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                suspicious += count_control(valid.as_bytes());
                break;
            }
            Err(err) => {
                let good = err.valid_up_to();
                suspicious += count_control(&rest[..good]);
                match err.error_len() {
                    // Each pass consumes at least one byte, so the loop is
                    // bounded by the sample length.
                    Some(len) => {
                        suspicious += len;
                        rest = &rest[good + len..];
                    }
                    None => {
                        if !truncated {
                            suspicious += rest.len() - good;
                        }
                        break;
                    }
                }
            }
        }
    }

    suspicious * 10 > sample.len() * 3
}

// --- internals -------------------------------------------------------------

/// Shared body of [`encode`] and [`encode_like`].
fn encode_with(text: &str, newline: Newline, bom: ByteOrderMark) -> Vec<u8> {
    let normalized: Cow<'_, str> = if text.as_bytes().contains(&b'\r') {
        Cow::Owned(normalize_to_lf(text))
    } else {
        Cow::Borrowed(text)
    };

    let terminator = newline.terminator();
    let body: Cow<'_, str> = if terminator == "\n" {
        normalized
    } else {
        Cow::Owned(normalized.replace('\n', terminator))
    };

    let prefix = bom.bytes();
    match bom {
        ByteOrderMark::Utf16Le | ByteOrderMark::Utf16Be => {
            let little_endian = matches!(bom, ByteOrderMark::Utf16Le);
            let mut out = Vec::with_capacity(prefix.len() + body.len() * 2);
            out.extend_from_slice(prefix);
            for unit in body.encode_utf16() {
                let pair = if little_endian { unit.to_le_bytes() } else { unit.to_be_bytes() };
                out.extend_from_slice(&pair);
            }
            out
        }
        ByteOrderMark::None | ByteOrderMark::Utf8 => {
            let mut out = Vec::with_capacity(prefix.len() + body.len());
            out.extend_from_slice(prefix);
            out.extend_from_slice(body.as_bytes());
            out
        }
    }
}

/// Rewrites every `\r\n` and bare `\r` as `\n`, copying the untouched runs
/// wholesale so no UTF-8 revalidation is needed.
fn normalize_to_lf(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut index = 0;

    while index < bytes.len() {
        if bytes[index] == b'\r' {
            // `copied` and `index` are both character boundaries: `\r` is ASCII
            // and every run between two of them is whole.
            out.push_str(&text[copied..index]);
            out.push('\n');
            index += if bytes.get(index + 1) == Some(&b'\n') { 2 } else { 1 };
            copied = index;
        } else {
            index += 1;
        }
    }
    out.push_str(&text[copied..]);
    out
}

/// Decodes a UTF-8 payload, reporting the offset of the first bad byte in terms
/// of the *original* input so the caller can point at the file.
fn decode_utf8(payload: &[u8], allow_lossy: bool, base: usize) -> TextResult<(String, bool)> {
    match std::str::from_utf8(payload) {
        Ok(text) => Ok((text.to_owned(), false)),
        Err(_) if allow_lossy => {
            let text = String::from_utf8_lossy(payload);
            // `from_utf8_lossy` borrows when nothing was substituted, so the
            // ownership of the result is itself the "was it lossy" answer.
            let lossy = matches!(text, Cow::Owned(_));
            Ok((text.into_owned(), lossy))
        }
        Err(err) => {
            let offset = base + err.valid_up_to();
            let detail = match err.error_len() {
                Some(len) => {
                    format!("invalid UTF-8: {len} byte(s) at offset {offset} decode to nothing")
                }
                None => format!("invalid UTF-8: truncated sequence at offset {offset}"),
            };
            Err(TextError::invalid_utf8(detail)
                .at_offset(offset)
                .at_line(line_at(payload, err.valid_up_to())))
        }
    }
}

/// Decodes a UTF-16 payload, pairing surrogates by hand.
///
/// Hand-rolled rather than routed through `String::from_utf16` because that
/// function reports failure without a location, and "this file is not valid
/// UTF-16" with no offset is not a diagnosis.
fn decode_utf16(
    payload: &[u8],
    little_endian: bool,
    allow_lossy: bool,
    base: usize,
) -> TextResult<(String, bool)> {
    let mut out = String::with_capacity(payload.len());
    let mut lossy = false;
    let mut index = 0;

    while index + 1 < payload.len() {
        let unit = unit_at(payload, index, little_endian);
        let unit_offset = base + index;
        index += 2;

        match unit {
            // High surrogate: valid only when a low surrogate follows.
            0xD800..=0xDBFF => {
                let low = if index + 1 < payload.len() {
                    Some(unit_at(payload, index, little_endian))
                } else {
                    None
                };
                match low {
                    Some(low @ 0xDC00..=0xDFFF) => {
                        index += 2;
                        let code = 0x1_0000
                            + ((u32::from(unit) - 0xD800) << 10)
                            + (u32::from(low) - 0xDC00);
                        // Always in 0x10000..=0x10FFFF, so the fallback is
                        // unreachable; it exists so this stays panic-free.
                        out.push(char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER));
                    }
                    // The unpaired unit is not consumed: whatever follows is
                    // decoded on its own terms on the next pass.
                    _ => {
                        if !allow_lossy {
                            return Err(lone_surrogate(unit, unit_offset));
                        }
                        lossy = true;
                        out.push(char::REPLACEMENT_CHARACTER);
                    }
                }
            }
            // Low surrogate with no high surrogate before it.
            0xDC00..=0xDFFF => {
                if !allow_lossy {
                    return Err(lone_surrogate(unit, unit_offset));
                }
                lossy = true;
                out.push(char::REPLACEMENT_CHARACTER);
            }
            _ => out.push(char::from_u32(u32::from(unit)).unwrap_or(char::REPLACEMENT_CHARACTER)),
        }
    }

    if index < payload.len() {
        if !allow_lossy {
            return Err(TextError::invalid_utf8(format!(
                "invalid UTF-16: payload has an odd byte count, trailing byte at offset {}",
                base + index
            ))
            .at_offset(base + index));
        }
        lossy = true;
        out.push(char::REPLACEMENT_CHARACTER);
    }

    Ok((out, lossy))
}

fn lone_surrogate(unit: u16, offset: usize) -> TextError {
    TextError::invalid_utf8(format!(
        "invalid UTF-16: unpaired surrogate U+{unit:04X} at offset {offset}"
    ))
    .at_offset(offset)
}

#[inline]
fn unit_at(bytes: &[u8], index: usize, little_endian: bool) -> u16 {
    let low = u16::from(bytes[index]);
    let high = u16::from(bytes[index + 1]);
    if little_endian {
        low | (high << 8)
    } else {
        (low << 8) | high
    }
}

/// 1-based line number of `offset`, counting all three terminator conventions
/// so the number matches what an editor shows for a CRLF or CR file.
fn line_at(bytes: &[u8], offset: usize) -> usize {
    let end = offset.min(bytes.len());
    let mut line = 1;
    let mut index = 0;
    while index < end {
        match bytes[index] {
            b'\r' => {
                line += 1;
                if bytes.get(index + 1) == Some(&b'\n') {
                    index += 1;
                }
            }
            b'\n' => line += 1,
            _ => {}
        }
        index += 1;
    }
    line
}

/// Counts control bytes that no text file should be full of. Tab (0x09), LF
/// (0x0A), form feed (0x0C) and CR (0x0D) are excluded: all four are ordinary
/// in source.
fn count_control(bytes: &[u8]) -> usize {
    bytes.iter().filter(|byte| matches!(**byte, 0x00..=0x08 | 0x0B | 0x0E..=0x1F | 0x7F)).count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::TextErrorCode;

    const DEFAULTS: TextLimits = TextLimits::DEFAULT;

    // Written as escapes rather than literal characters so the expectations
    // survive any tool that re-encodes this source file.
    const E_ACUTE: &str = "b\u{ea}ta"; // "bêta"
    const CJK: &str = "\u{65e5}\u{672c}\u{8a9e}"; // "日本語"
    const EMOJI: &str = "\u{1f642} tail"; // slightly-smiling face, a surrogate pair in UTF-16
    const COMBINING: &str = "e\u{301}\u{300}"; // "e" + acute + grave
    const ZWJ_FAMILY: &str = "\u{1f468}\u{200d}\u{1f469}\u{200d}\u{1f467}";

    fn strict(bytes: &[u8]) -> TextResult<DecodedText> {
        decode(bytes, &DecodeOptions::STRICT, &DEFAULTS)
    }

    fn lossy(bytes: &[u8]) -> TextResult<DecodedText> {
        decode(bytes, &DecodeOptions::LOSSY, &DEFAULTS)
    }

    fn utf16_bytes(text: &str, little_endian: bool) -> Vec<u8> {
        let mut out = Vec::new();
        for unit in text.encode_utf16() {
            let pair = if little_endian { unit.to_le_bytes() } else { unit.to_be_bytes() };
            out.extend_from_slice(&pair);
        }
        out
    }

    fn build(bom: ByteOrderMark, body: &str) -> Vec<u8> {
        let mut raw = bom.bytes().to_vec();
        match bom {
            ByteOrderMark::Utf16Le => raw.extend_from_slice(&utf16_bytes(body, true)),
            ByteOrderMark::Utf16Be => raw.extend_from_slice(&utf16_bytes(body, false)),
            ByteOrderMark::None | ByteOrderMark::Utf8 => raw.extend_from_slice(body.as_bytes()),
        }
        raw
    }

    // --- the round trip, which is the whole point of the module -------------

    #[test]
    fn round_trip_over_bom_newline_and_trailing_matrix() {
        let boms = [
            ByteOrderMark::None,
            ByteOrderMark::Utf8,
            ByteOrderMark::Utf16Le,
            ByteOrderMark::Utf16Be,
        ];
        let terminators = [("\n", Newline::Lf), ("\r\n", Newline::Crlf), ("\r", Newline::Cr)];
        let lines = ["alpha", E_ACUTE, CJK, EMOJI, COMBINING, ZWJ_FAMILY];

        let mut cases = 0;
        for bom in boms {
            for (terminator, expected) in terminators {
                for trailing in [false, true] {
                    let mut body = lines.join(terminator);
                    if trailing {
                        body.push_str(terminator);
                    }
                    let raw = build(bom, &body);

                    let decoded = strict(&raw).expect("matrix case must decode");
                    assert_eq!(decoded.bom, bom, "bom for {expected:?}/{trailing}");
                    assert_eq!(decoded.newline, expected, "newline for {bom:?}/{trailing}");
                    assert_eq!(decoded.trailing_newline, trailing, "trailing for {bom:?}");
                    assert!(!decoded.lossy);
                    assert!(!decoded.text.contains('\r'), "text must be LF-normalized");
                    assert_eq!(decoded.text.lines().next(), Some("alpha"));
                    assert_eq!(encode(&decoded), raw, "round trip for {bom:?}/{expected:?}");
                    cases += 1;
                }
            }

            // The unterminated single line, which has no terminator to restore.
            let raw = build(bom, "one line, no terminator");
            let decoded = strict(&raw).expect("unterminated case must decode");
            assert_eq!(decoded.newline, Newline::None);
            assert!(!decoded.trailing_newline);
            assert_eq!(encode(&decoded), raw);
            cases += 1;

            // The empty document, which is nothing but its BOM.
            let raw = build(bom, "");
            let decoded = strict(&raw).expect("empty case must decode");
            assert_eq!(decoded.text, "");
            assert_eq!(decoded.newline, Newline::None);
            assert_eq!(decoded.bom, bom);
            assert!(!decoded.trailing_newline);
            assert_eq!(encode(&decoded), raw);
            cases += 1;
        }

        assert_eq!(cases, 32, "the matrix must actually have run");
    }

    #[test]
    fn round_trip_over_literal_byte_fixtures() {
        let fixtures: [&[u8]; 10] = [
            b"",
            b"\n",
            b"\r\n",
            b"\r",
            b"no terminator",
            b"a\nb\n",
            b"a\r\nb\r\n",
            b"a\rb\r",
            &[0xEF, 0xBB, 0xBF, b'x', b'\r', b'\n'],
            &[0xFF, 0xFE, b'x', 0x00, b'\r', 0x00, b'\n', 0x00],
        ];
        for raw in fixtures {
            let decoded = strict(raw).unwrap_or_else(|err| panic!("{raw:?} must decode: {err}"));
            assert_eq!(encode(&decoded), raw, "round trip for {raw:?}");
        }
    }

    // --- newline classification ---------------------------------------------

    #[test]
    fn detect_newline_reports_a_single_kind_without_wrapping_it_in_mixed() {
        assert_eq!(detect_newline(""), Newline::None);
        assert_eq!(detect_newline("no terminator here"), Newline::None);
        assert_eq!(detect_newline("a\nb"), Newline::Lf);
        assert_eq!(detect_newline("a\r\nb"), Newline::Crlf);
        assert_eq!(detect_newline("a\rb"), Newline::Cr);
        assert_eq!(detect_newline("\n\n\n"), Newline::Lf);
        assert_eq!(detect_newline("\r\n\r\n"), Newline::Crlf);
        assert_eq!(detect_newline("\r\r"), Newline::Cr);
    }

    #[test]
    fn crlf_is_counted_once_not_as_a_cr_plus_an_lf() {
        // The bug this pins: counting bytes instead of terminators makes every
        // Windows file report as mixed.
        assert_eq!(detect_newline("a\r\nb\r\nc"), Newline::Crlf);
    }

    #[test]
    fn detect_newline_censuses_a_mixed_document() {
        let census = match detect_newline("a\r\nb\nc\rd\ne") {
            Newline::Mixed(census) => census,
            other => panic!("expected mixed, got {other:?}"),
        };
        assert_eq!(census, MixedNewline { lf: 2, crlf: 1, cr: 1 });
    }

    #[test]
    fn cr_immediately_before_crlf_is_one_cr_and_one_crlf() {
        // Off-by-one bait: a naive scanner that peeks without advancing past
        // the pair reads "\r\r\n" as two CRs or as a CRLF preceded by nothing.
        let census = match detect_newline("a\r\r\nb") {
            Newline::Mixed(census) => census,
            other => panic!("expected mixed, got {other:?}"),
        };
        assert_eq!(census, MixedNewline { lf: 0, crlf: 1, cr: 1 });
    }

    #[test]
    fn lf_followed_by_cr_is_two_separate_terminators() {
        let census = match detect_newline("a\n\rb") {
            Newline::Mixed(census) => census,
            other => panic!("expected mixed, got {other:?}"),
        };
        assert_eq!(census, MixedNewline { lf: 1, crlf: 0, cr: 1 });
    }

    #[test]
    fn terminators_inside_multibyte_text_are_still_found() {
        let text = format!("{CJK}\r\n{EMOJI}\n");
        let census = match detect_newline(&text) {
            Newline::Mixed(census) => census,
            other => panic!("expected mixed, got {other:?}"),
        };
        assert_eq!(census, MixedNewline { lf: 1, crlf: 1, cr: 0 });
    }

    #[test]
    fn dominant_prefers_the_majority_then_breaks_ties_crlf_lf_cr() {
        assert_eq!(MixedNewline { lf: 5, crlf: 1, cr: 0 }.dominant(), Newline::Lf);
        assert_eq!(MixedNewline { lf: 1, crlf: 5, cr: 0 }.dominant(), Newline::Crlf);
        assert_eq!(MixedNewline { lf: 0, crlf: 0, cr: 3 }.dominant(), Newline::Cr);
        // Ties.
        assert_eq!(MixedNewline { lf: 2, crlf: 2, cr: 2 }.dominant(), Newline::Crlf);
        assert_eq!(MixedNewline { lf: 2, crlf: 0, cr: 2 }.dominant(), Newline::Lf);
        assert_eq!(MixedNewline { lf: 0, crlf: 2, cr: 2 }.dominant(), Newline::Crlf);
        // A census with nothing in it.
        assert_eq!(MixedNewline::default().dominant(), Newline::None);
    }

    #[test]
    fn terminator_maps_every_variant() {
        assert_eq!(Newline::Lf.terminator(), "\n");
        assert_eq!(Newline::Crlf.terminator(), "\r\n");
        assert_eq!(Newline::Cr.terminator(), "\r");
        assert_eq!(Newline::None.terminator(), "\n");
        assert_eq!(Newline::Mixed(MixedNewline { lf: 1, crlf: 4, cr: 0 }).terminator(), "\r\n");
        assert_eq!(Newline::Mixed(MixedNewline { lf: 4, crlf: 1, cr: 0 }).terminator(), "\n");
        assert_eq!(Newline::Mixed(MixedNewline { lf: 0, crlf: 0, cr: 4 }).terminator(), "\r");
    }

    #[test]
    fn mixed_document_encodes_to_its_dominant_kind() {
        // The documented exception to the round-trip property.
        let raw = b"a\r\nb\r\nc\nd";
        let decoded = strict(raw).expect("mixed input decodes");
        assert_eq!(decoded.newline, Newline::Mixed(MixedNewline { lf: 1, crlf: 2, cr: 0 }));
        assert_eq!(decoded.text, "a\nb\nc\nd");
        assert_eq!(encode(&decoded), b"a\r\nb\r\nc\r\nd");
        assert_ne!(encode(&decoded), raw, "mixed is explicitly not byte-exact");
    }

    // --- BOM detection -------------------------------------------------------

    #[test]
    fn detect_bom_recognizes_the_three_supported_marks() {
        assert_eq!(detect_bom(&[0xEF, 0xBB, 0xBF]), ByteOrderMark::Utf8);
        assert_eq!(detect_bom(&[0xEF, 0xBB, 0xBF, b'a']), ByteOrderMark::Utf8);
        assert_eq!(detect_bom(&[0xFF, 0xFE]), ByteOrderMark::Utf16Le);
        assert_eq!(detect_bom(&[0xFE, 0xFF]), ByteOrderMark::Utf16Be);
        assert_eq!(detect_bom(b""), ByteOrderMark::None);
        assert_eq!(detect_bom(b"plain"), ByteOrderMark::None);
    }

    #[test]
    fn a_partial_bom_is_not_a_bom() {
        // Two of the three UTF-8 BOM bytes must stay in the payload, where they
        // are refused as invalid UTF-8 rather than silently swallowed.
        assert_eq!(detect_bom(&[0xEF, 0xBB]), ByteOrderMark::None);
        assert_eq!(detect_bom(&[0xEF]), ByteOrderMark::None);
        assert_eq!(detect_bom(&[0xFF]), ByteOrderMark::None);
        let err = strict(&[0xEF, 0xBB]).expect_err("a truncated BOM is not valid UTF-8");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
    }

    #[test]
    fn a_utf32le_bom_is_read_as_utf16le_and_then_refused_for_its_nuls() {
        let raw = [0xFF, 0xFE, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00];
        assert_eq!(detect_bom(&raw), ByteOrderMark::Utf16Le);
        let err = strict(&raw).expect_err("UTF-32 must not be accepted as text");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert!(err.detail.contains("NUL"), "detail was {:?}", err.detail);
    }

    #[test]
    fn a_bom_in_the_middle_stays_in_the_text() {
        // U+FEFF is a legal (if annoying) character once it is not the first
        // thing in the file, and eating it would change the content.
        let raw = "a\u{feff}b\n".as_bytes();
        let decoded = strict(raw).expect("mid-document U+FEFF is content");
        assert_eq!(decoded.bom, ByteOrderMark::None);
        assert_eq!(decoded.text, "a\u{feff}b\n");
        assert_eq!(encode(&decoded), raw);
    }

    #[test]
    fn bom_bytes_are_the_literal_prefixes() {
        assert_eq!(ByteOrderMark::None.bytes(), b"");
        assert_eq!(ByteOrderMark::Utf8.bytes(), &[0xEF, 0xBB, 0xBF]);
        assert_eq!(ByteOrderMark::Utf16Le.bytes(), &[0xFF, 0xFE]);
        assert_eq!(ByteOrderMark::Utf16Be.bytes(), &[0xFE, 0xFF]);
    }

    // --- decode behaviour ----------------------------------------------------

    #[test]
    fn decode_keeps_the_final_terminator_in_the_text() {
        let decoded = strict(b"a\nb\n").expect("decodes");
        assert_eq!(decoded.text, "a\nb\n");
        assert!(decoded.trailing_newline);

        let decoded = strict(b"a\nb").expect("decodes");
        assert_eq!(decoded.text, "a\nb");
        assert!(!decoded.trailing_newline);
    }

    #[test]
    fn trailing_flag_is_set_for_every_terminator_kind() {
        assert!(strict(b"a\n").expect("lf").trailing_newline);
        assert!(strict(b"a\r\n").expect("crlf").trailing_newline);
        assert!(strict(b"a\r").expect("cr").trailing_newline);
        assert!(!strict(b"a").expect("none").trailing_newline);
        assert!(!strict(b"").expect("empty").trailing_newline);
    }

    #[test]
    fn decode_empty_input() {
        let decoded = strict(b"").expect("an empty file is a valid text file");
        assert_eq!(
            decoded,
            DecodedText {
                text: String::new(),
                newline: Newline::None,
                bom: ByteOrderMark::None,
                trailing_newline: false,
                lossy: false,
            }
        );
        assert_eq!(encode(&decoded), b"");
    }

    #[test]
    fn decode_strips_the_utf8_bom_from_the_text_but_remembers_it() {
        let raw = build(ByteOrderMark::Utf8, "hello\n");
        let decoded = strict(&raw).expect("decodes");
        assert_eq!(decoded.text, "hello\n");
        assert_eq!(decoded.bom, ByteOrderMark::Utf8);
        assert!(!decoded.text.starts_with('\u{feff}'));
        assert_eq!(encode(&decoded), raw);
    }

    #[test]
    fn multibyte_and_combining_sequences_survive_unchanged() {
        let body = format!("{COMBINING} {CJK} {ZWJ_FAMILY}\n");
        for bom in [
            ByteOrderMark::None,
            ByteOrderMark::Utf8,
            ByteOrderMark::Utf16Le,
            ByteOrderMark::Utf16Be,
        ] {
            let raw = build(bom, &body);
            let decoded = strict(&raw).expect("decodes");
            assert_eq!(decoded.text, body, "content changed under {bom:?}");
            assert_eq!(encode(&decoded), raw);
        }
    }

    #[test]
    fn utf16_surrogate_pairs_decode_to_astral_characters() {
        for little_endian in [true, false] {
            let bom = if little_endian { ByteOrderMark::Utf16Le } else { ByteOrderMark::Utf16Be };
            let raw = build(bom, EMOJI);
            let decoded = strict(&raw).expect("surrogate pair decodes");
            assert_eq!(decoded.text, EMOJI);
            assert_eq!(decoded.text.chars().next(), Some('\u{1f642}'));
            assert_eq!(encode(&decoded), raw);
        }
    }

    #[test]
    fn utf16_endianness_is_taken_from_the_bom_not_guessed() {
        // The same scalar, written both ways, must decode to the same string.
        let le = build(ByteOrderMark::Utf16Le, CJK);
        let be = build(ByteOrderMark::Utf16Be, CJK);
        assert_ne!(le[2..], be[2..], "the fixtures must actually differ");
        assert_eq!(strict(&le).expect("le").text, strict(&be).expect("be").text);
    }

    #[test]
    fn utf16_lone_high_surrogate_is_refused() {
        let raw = [0xFF, 0xFE, 0x00, 0xD8, 0x41, 0x00];
        let err = strict(&raw).expect_err("an unpaired high surrogate is not text");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert_eq!(err.offset, Some(2));
        assert!(err.detail.contains("D800"), "detail was {:?}", err.detail);
    }

    #[test]
    fn utf16_lone_low_surrogate_is_refused() {
        let raw = [0xFE, 0xFF, 0xDC, 0x00, 0x00, 0x41];
        let err = strict(&raw).expect_err("an unpaired low surrogate is not text");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert_eq!(err.offset, Some(2));
        assert!(err.detail.contains("DC00"), "detail was {:?}", err.detail);
    }

    #[test]
    fn utf16_high_surrogate_at_the_very_end_is_refused() {
        // Boundary case: there is no next unit to inspect at all.
        let raw = [0xFF, 0xFE, 0x00, 0xD8];
        let err = strict(&raw).expect_err("a trailing high surrogate is not text");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert_eq!(err.offset, Some(2));
    }

    #[test]
    fn utf16_lone_surrogates_become_replacement_characters_when_lossy() {
        let raw = [0xFF, 0xFE, 0x00, 0xD8, 0x41, 0x00, 0x00, 0xDC];
        let decoded = lossy(&raw).expect("lossy decoding tolerates the damage");
        assert!(decoded.lossy);
        assert_eq!(decoded.text, "\u{fffd}A\u{fffd}");
    }

    #[test]
    fn utf16_odd_byte_count_is_refused_and_located() {
        let mut raw = build(ByteOrderMark::Utf16Le, "hi");
        raw.push(0x41);
        let err = strict(&raw).expect_err("a half unit cannot be decoded");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert_eq!(err.offset, Some(6));
        assert!(err.detail.contains("odd byte count"), "detail was {:?}", err.detail);
    }

    #[test]
    fn utf16_odd_byte_count_becomes_one_replacement_when_lossy() {
        let mut raw = build(ByteOrderMark::Utf16Be, "hi");
        raw.push(0x41);
        let decoded = lossy(&raw).expect("lossy decoding tolerates the damage");
        assert!(decoded.lossy);
        assert_eq!(decoded.text, "hi\u{fffd}");
    }

    #[test]
    fn utf16_bom_with_no_payload_is_an_empty_document() {
        for bom in [ByteOrderMark::Utf16Le, ByteOrderMark::Utf16Be] {
            let raw = bom.bytes().to_vec();
            let decoded = strict(&raw).expect("a bare BOM decodes to nothing");
            assert_eq!(decoded.text, "");
            assert_eq!(decoded.bom, bom);
            assert_eq!(encode(&decoded), raw);
        }
    }

    #[test]
    fn utf16_without_a_bom_is_not_guessed() {
        // "a\0b\0" is UTF-16LE to a guessing decoder and a NUL-bearing UTF-8
        // file to this one. Guessing is what mangles latin-1 and binaries, so
        // the NUL policy decides instead.
        let raw = b"a\x00b\x00";
        let err = strict(raw).expect_err("STRICT refuses the NULs");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);

        let permissive = DecodeOptions { allow_lossy: false, reject_nul: false };
        let decoded = decode(raw, &permissive, &DEFAULTS).expect("no guessing, no rewriting");
        assert_eq!(decoded.bom, ByteOrderMark::None);
        assert_eq!(decoded.text, "a\u{0}b\u{0}");
        assert!(!decoded.lossy);
        assert_eq!(encode(&decoded), raw, "even a NUL-bearing file round trips");
    }

    #[test]
    fn nul_refusal_names_the_byte_and_locates_it() {
        let err = strict(b"line one\nline\x00two\n").expect_err("STRICT refuses NUL");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert!(err.detail.contains("NUL"), "detail was {:?}", err.detail);
        assert_eq!(err.offset, Some(13));
        assert_eq!(err.line, Some(2));
    }

    #[test]
    fn invalid_utf8_is_refused_with_an_offset_and_a_line() {
        let raw = b"ok line\nbad \xFF byte\n";
        let err = strict(raw).expect_err("0xFF starts no sequence");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert_eq!(err.offset, Some(12));
        assert_eq!(err.line, Some(2));
        assert!(err.detail.contains("invalid UTF-8"), "detail was {:?}", err.detail);
    }

    #[test]
    fn truncated_utf8_sequence_is_reported_as_truncated() {
        // The first three bytes of a four-byte emoji.
        let raw = [0xF0, 0x9F, 0x99];
        let err = strict(&raw).expect_err("a cut sequence is not valid");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);
        assert!(err.detail.contains("truncated"), "detail was {:?}", err.detail);
        assert_eq!(err.offset, Some(0));

        let decoded = lossy(&raw).expect("lossy tolerates it");
        assert!(decoded.lossy);
        assert_eq!(decoded.text, "\u{fffd}");
    }

    #[test]
    fn lossy_decoding_flags_itself_and_leaves_valid_input_alone() {
        let decoded = lossy(b"clean\n").expect("valid input");
        assert!(!decoded.lossy, "lossy must be earned, not assumed");
        assert_eq!(encode(&decoded), b"clean\n");

        let decoded = lossy(b"before \xC3\x28 after").expect("invalid continuation");
        assert!(decoded.lossy);
        assert!(decoded.text.contains('\u{fffd}'));
    }

    #[test]
    fn an_overlong_encoding_cannot_smuggle_a_nul_past_reject_nul() {
        // 0xC0 0x80 is the classic overlong encoding of U+0000, used to slip a
        // NUL past validators that decode before they check. Rust's decoder
        // rejects it outright; lossy decoding must produce replacements, never
        // an actual U+0000.
        let raw = [0xC0, 0x80];
        let err = strict(&raw).expect_err("overlong sequences are invalid UTF-8");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);

        let paranoid = DecodeOptions { allow_lossy: true, reject_nul: true };
        let decoded = decode(&raw, &paranoid, &DEFAULTS).expect("substituted, not decoded");
        assert!(decoded.lossy);
        assert!(!decoded.text.contains('\u{0}'), "a NUL was smuggled through");
        assert!(decoded.text.chars().all(|ch| ch == char::REPLACEMENT_CHARACTER));
    }

    #[test]
    fn adversarial_mixture_refuses_instead_of_panicking() {
        // Truncated sequence, a stray BOM, mixed terminators, DEL, and a lone
        // continuation byte, all in one document.
        let raw: &[u8] = &[
            0xEF, 0xBB, 0xBF, b'a', b'\r', b'\n', 0x7F, b'\r', 0xEF, 0xBB, 0xBF, b'\n', 0x80, b'z',
            0xF0, 0x9F,
        ];
        let err = strict(raw).expect_err("the stray continuation byte is fatal");
        assert_eq!(err.code, TextErrorCode::InvalidUtf8);

        let decoded = lossy(raw).expect("lossy still produces a document");
        assert!(decoded.lossy);
        assert_eq!(decoded.bom, ByteOrderMark::Utf8);
        assert!(matches!(decoded.newline, Newline::Mixed(_)));
        assert!(!decoded.text.contains('\r'));
    }

    // --- limits --------------------------------------------------------------

    #[test]
    fn input_over_the_document_limit_is_refused() {
        let raw = vec![b'a'; TextLimits::TINY.max_document_bytes + 1];
        let err = decode(&raw, &DecodeOptions::STRICT, &TextLimits::TINY)
            .expect_err("the limit is enforced, not declared");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);

        let raw = vec![b'a'; TextLimits::TINY.max_document_bytes];
        assert!(decode(&raw, &DecodeOptions::STRICT, &TextLimits::TINY).is_ok(), "off by one");
    }

    #[test]
    fn utf16_that_expands_past_the_limit_on_decode_is_refused() {
        // 2000 Thai characters: 2 bytes each in UTF-16, 3 bytes each in UTF-8.
        // The input fits in TINY's 4096-byte budget; the decoded form does not.
        let body: String = std::iter::repeat_n('\u{0e01}', 2000).collect();
        let raw = build(ByteOrderMark::Utf16Le, &body);
        assert!(raw.len() <= TextLimits::TINY.max_document_bytes, "input must fit");
        assert!(body.len() > TextLimits::TINY.max_document_bytes, "output must not");

        let err = decode(&raw, &DecodeOptions::STRICT, &TextLimits::TINY)
            .expect_err("the decoded size is what the limit is about");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn replacement_expansion_is_also_charged_against_the_limit() {
        // Every invalid byte becomes a 3-byte U+FFFD, so a file of them triples.
        let raw = vec![0xFFu8; TextLimits::TINY.max_document_bytes];
        let err = decode(&raw, &DecodeOptions::LOSSY, &TextLimits::TINY)
            .expect_err("substitution must not escape the budget");
        assert_eq!(err.code, TextErrorCode::LimitExceeded);
    }

    #[test]
    fn a_large_document_normalizes_and_round_trips_without_recursion() {
        // Every loop here is iterative on purpose; 50k CR-terminated lines is
        // the shape that would blow a recursive normalizer's stack.
        let body = "line\r".repeat(50_000);
        let raw = body.as_bytes();
        let decoded = strict(raw).expect("a large CR document is still text");
        assert_eq!(decoded.newline, Newline::Cr);
        assert!(decoded.trailing_newline);
        assert_eq!(decoded.text.len(), raw.len());
        assert!(!decoded.text.contains('\r'));
        assert_eq!(encode(&decoded), raw);
    }

    // --- encode / encode_like ------------------------------------------------

    #[test]
    fn encode_like_applies_the_model_document_conventions() {
        let model = strict(&build(ByteOrderMark::Utf8, "old\r\nlines\r\n")).expect("model");
        let out = encode_like("new\nlines\n", &model);
        let mut expected = ByteOrderMark::Utf8.bytes().to_vec();
        expected.extend_from_slice(b"new\r\nlines\r\n");
        assert_eq!(out, expected);
    }

    #[test]
    fn encode_like_does_not_invent_a_trailing_newline() {
        let model = strict(b"old\n").expect("model ends with a newline");
        assert!(model.trailing_newline);
        assert_eq!(encode_like("new", &model), b"new", "adding one is a content edit");
    }

    #[test]
    fn encode_like_normalizes_stray_cr_before_applying_the_convention() {
        // A model that emits CRLF into a CRLF file must not produce "\r\r\n".
        let model = strict(b"old\r\n").expect("crlf model");
        assert_eq!(encode_like("a\r\nb\r\n", &model), b"a\r\nb\r\n");
        assert_eq!(encode_like("a\rb", &model), b"a\r\nb");

        let lf_model = strict(b"old\n").expect("lf model");
        assert_eq!(encode_like("a\r\nb", &lf_model), b"a\nb");
    }

    #[test]
    fn encode_like_carries_the_utf16_encoding_over() {
        let model = strict(&build(ByteOrderMark::Utf16Be, "old\r\n")).expect("model");
        let out = encode_like(&format!("{EMOJI}\n"), &model);
        assert_eq!(out, build(ByteOrderMark::Utf16Be, &format!("{EMOJI}\r\n")));
    }

    #[test]
    fn encode_of_a_none_newline_document_uses_lf_for_anything_appended() {
        let mut decoded = strict(b"single").expect("unterminated");
        assert_eq!(decoded.newline, Newline::None);
        decoded.text.push_str("\nsecond");
        assert_eq!(encode(&decoded), b"single\nsecond");
    }

    // --- looks_binary ---------------------------------------------------------

    #[test]
    fn looks_binary_flags_a_nul_and_spares_ordinary_text() {
        assert!(!looks_binary(b""));
        assert!(!looks_binary(b"plain ascii source\n"));
        assert!(!looks_binary(b"tabs\tand\r\nterminators\x0c\n"));
        assert!(looks_binary(b"MZ\x90\x00\x03"));
        assert!(looks_binary(b"text then \x00 a nul"));
    }

    #[test]
    fn looks_binary_does_not_flag_dense_multibyte_text() {
        // The regression this pins: counting every byte >= 0x80 as suspicious
        // declares every non-English file binary.
        let text = format!("{CJK} {EMOJI} {ZWJ_FAMILY} {COMBINING}\n").repeat(40);
        assert!(!looks_binary(text.as_bytes()));
        assert!(!looks_binary(&build(ByteOrderMark::Utf8, &text)));
    }

    #[test]
    fn looks_binary_uses_the_thirty_percent_threshold() {
        // 100 bytes, 30 of them DEL: at the threshold, not over it.
        let mut at_threshold = vec![b'a'; 70];
        at_threshold.extend(std::iter::repeat_n(0x7Fu8, 30));
        assert!(!looks_binary(&at_threshold), "exactly 30% is not more than 30%");

        let mut over_threshold = vec![b'a'; 69];
        over_threshold.extend(std::iter::repeat_n(0x7Fu8, 31));
        assert!(looks_binary(&over_threshold));
    }

    #[test]
    fn looks_binary_only_samples_the_first_8000_bytes() {
        let mut late_nul = vec![b'a'; 8000];
        late_nul.push(0x00);
        assert!(!looks_binary(&late_nul), "the sample window is 8000 bytes");

        let mut early_nul = vec![b'a'; 7999];
        early_nul.push(0x00);
        early_nul.extend(std::iter::repeat_n(b'a', 100));
        assert!(looks_binary(&early_nul), "the last byte of the window still counts");
    }

    #[test]
    fn a_multibyte_sequence_cut_by_the_sample_window_is_not_evidence() {
        // 7999 filler bytes then a 4-byte emoji: the window slices the emoji.
        // That damage is ours and must not push the file over the threshold.
        let mut bytes = vec![b'a'; 7999];
        bytes.extend_from_slice("\u{1f642}".as_bytes());
        assert!(bytes.len() > 8000);
        assert!(!looks_binary(&bytes));

        // The same cut sequence at the end of a short file IS evidence, but one
        // bad sequence in four bytes is still under the threshold only if the
        // file is long enough — here it is the whole file, so it is flagged.
        assert!(looks_binary(&[0xF0, 0x9F, 0x99]));
    }

    #[test]
    fn looks_binary_and_decode_agree_on_ordinary_files() {
        for bom in [
            ByteOrderMark::None,
            ByteOrderMark::Utf8,
            ByteOrderMark::Utf16Le,
            ByteOrderMark::Utf16Be,
        ] {
            let raw = build(bom, &format!("{CJK}\r\n{EMOJI}\n"));
            let decodes = strict(&raw).is_ok();
            let binary = looks_binary(&raw);
            // UTF-16 is full of NUL bytes, so the sniffer calls it binary while
            // the decoder accepts it. That asymmetry is intended and is why
            // `looks_binary` is only ever consulted for BOM-less input.
            match bom {
                ByteOrderMark::Utf16Le | ByteOrderMark::Utf16Be => {
                    assert!(binary && decodes, "utf16 is sniffed binary but decodes");
                }
                _ => assert!(!binary && decodes),
            }
        }
    }

    // --- options and wire shapes ----------------------------------------------

    #[test]
    fn default_options_are_strict() {
        assert_eq!(DecodeOptions::default(), DecodeOptions::STRICT);
        assert_eq!(DecodeOptions::STRICT, DecodeOptions { allow_lossy: false, reject_nul: true });
        assert_eq!(DecodeOptions::LOSSY, DecodeOptions { allow_lossy: true, reject_nul: false });
    }

    #[test]
    fn wire_shapes_are_pinned() {
        // These strings cross the process boundary; renaming one is a protocol
        // change and this test is the tripwire.
        assert_eq!(serde_json::to_string(&Newline::Lf).unwrap(), "\"lf\"");
        assert_eq!(serde_json::to_string(&Newline::Crlf).unwrap(), "\"crlf\"");
        assert_eq!(serde_json::to_string(&Newline::Cr).unwrap(), "\"cr\"");
        assert_eq!(serde_json::to_string(&Newline::None).unwrap(), "\"none\"");
        assert_eq!(
            serde_json::to_string(&Newline::Mixed(MixedNewline { lf: 1, crlf: 2, cr: 3 })).unwrap(),
            "{\"mixed\":{\"lf\":1,\"crlf\":2,\"cr\":3}}"
        );
        assert_eq!(serde_json::to_string(&ByteOrderMark::Utf8).unwrap(), "\"utf8\"");
        assert_eq!(serde_json::to_string(&ByteOrderMark::Utf16Le).unwrap(), "\"utf16_le\"");
        assert_eq!(serde_json::to_string(&ByteOrderMark::Utf16Be).unwrap(), "\"utf16_be\"");
        assert_eq!(serde_json::to_string(&ByteOrderMark::None).unwrap(), "\"none\"");

        let decoded = strict(b"a\r\n").expect("decodes");
        assert_eq!(
            serde_json::to_string(&decoded).unwrap(),
            "{\"text\":\"a\\n\",\"newline\":\"crlf\",\"bom\":\"none\",\
             \"trailingNewline\":true,\"lossy\":false}"
        );
        assert_eq!(
            serde_json::to_string(&DecodeOptions::STRICT).unwrap(),
            "{\"allowLossy\":false,\"rejectNul\":true}"
        );
    }

    #[test]
    fn decoded_text_survives_a_serde_round_trip() {
        let decoded = strict(&build(ByteOrderMark::Utf16Le, &format!("{EMOJI}\r\n"))).expect("ok");
        let json = serde_json::to_string(&decoded).expect("serializes");
        let back: DecodedText = serde_json::from_str(&json).expect("deserializes");
        assert_eq!(back, decoded);
        assert_eq!(encode(&back), build(ByteOrderMark::Utf16Le, &format!("{EMOJI}\r\n")));
    }
}

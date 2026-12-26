use crate::{error, js_space, Result};
use unicode_normalization::UnicodeNormalization;

/// The languages Supertonic 3 speaks. Each voice speaks all of them: the text
/// is wrapped in the language's tag, as `lib/codevalanche/voice` does.
pub const NATURAL_VOICE_LANGUAGES: [&str; 31] = [
    "en", "ko", "ja", "ar", "bg", "cs", "da", "de", "el", "es", "et", "fi", "fr", "hi", "hr", "hu",
    "id", "it", "lt", "lv", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sv", "tr", "uk", "vi",
];

pub fn normalize_text(text: &str) -> Result<String> {
    normalize_text_in(text, "en")
}

pub fn normalize_text_in(text: &str, language: &str) -> Result<String> {
    if !NATURAL_VOICE_LANGUAGES.contains(&language) {
        return Err(error("Natural voice language is not supported"));
    }
    if text.trim_matches(js_space).is_empty() || text.encode_utf16().count() > 300 {
        return Err(error("Natural voice text must contain 1–300 characters"));
    }
    let mut result: String = text
        .nfkd()
        .filter(|&c| {
            !matches!(c as u32,
        0x1F600..=0x1F64F | 0x1F300..=0x1F5FF | 0x1F680..=0x1F6FF | 0x1F700..=0x1F77F |
        0x1F780..=0x1F7FF | 0x1F800..=0x1F8FF | 0x1F900..=0x1F9FF | 0x1FA00..=0x1FA6F |
        0x1FA70..=0x1FAFF | 0x2600..=0x26FF | 0x1F1E6..=0x1F1FF)
        })
        .collect();
    for (from, to) in [
        ('–', "-"),
        ('‑', "-"),
        ('—', "-"),
        ('_', " "),
        ('“', "\""),
        ('”', "\""),
        ('‘', "'"),
        ('’', "'"),
        ('´', "'"),
        ('`', "'"),
        ('[', " "),
        (']', " "),
        ('|', " "),
        ('/', " "),
        ('#', " "),
        ('→', " "),
        ('←', " "),
    ] {
        result = result.replace(from, to);
    }
    result.retain(|c| !matches!(c, '♥' | '☆' | '♡' | '©' | '\\'));
    if language == "en" {
        result = result
            .replace('@', " at ")
            .replace("e.g.,", "for example, ")
            .replace("i.e.,", "that is, ");
    }
    result = regex::Regex::new(" ([,.!?;:'])")
        .unwrap()
        .replace_all(&result, "$1")
        .into_owned();
    result = regex::Regex::new("\"\"+")
        .unwrap()
        .replace_all(&result, "\"")
        .into_owned();
    result = regex::Regex::new("''+")
        .unwrap()
        .replace_all(&result, "'")
        .into_owned();
    let mut collapsed = String::new();
    let mut whitespace = false;
    for c in result.chars() {
        if js_space(c) {
            if !whitespace {
                collapsed.push(' ');
            }
            whitespace = true;
        } else {
            collapsed.push(c);
            whitespace = false;
        }
    }
    result = collapsed.trim_matches(js_space).to_owned();
    if result.is_empty() {
        return Err(error("Natural voice text has no speakable characters"));
    }
    if !result.ends_with(SENTENCE_ENDS) {
        result.push('.');
    }
    Ok(format!("<{language}>{result}</{language}>"))
}

const SENTENCE_ENDS: [char; 20] = [
    '.', '!', '?', ';', ':', ',', '\'', '"', ')', ']', '}', '…', '。', '」', '』', '】', '〉',
    '》', '›', '»',
];

/// What the voice model has no sound for is stood in for or skipped, never a
/// reason to refuse the sentence.
///
/// Owner, 11 Nov 2026: "the voice suddenly changed from the good one to the
/// very poor one". The agent had quoted a title the Romanian way, „At a
/// glance". The model's character table has no entry for „ (U+201E), the
/// whole sentence was refused as "unsupported character", and the reply was
/// handed to the system voice. The same happened to `@` outside English.
///
/// `normalized` is what [`normalize_text_in`] returned (that function stays
/// as it is: it is compared with the model's own reference). A text the model
/// knows entirely comes back untouched. Otherwise an unknown character is
/// said as its stand-in ([`stand_in`]) when it has one the model knows,
/// becomes a pause (a space) when it has none, and only a text with nothing
/// left to say is refused.
///
/// Every language, not one (owner, same day: "there can be many other cases,
/// in Turkish, in Russian, in Chinese"). The installed table was checked
/// against the letters, digits, quotes and punctuation of each language the
/// app speaks. Its letters are there, but not: the low and angle quotes of
/// German, Russian, Romanian and French („ ‚ ‹ ›), Devanagari and Persian
/// digits, the Arabic semicolon and number separators, the double danda,
/// the lira, rouble and dong signs, the marks that join or order letters
/// without being seen (zero-width joiners, direction marks, the soft
/// hyphen, emoji variation selectors) and most pictographs (✅ ✨ ➜).
pub fn keep_speakable(normalized: &str, supported: impl Fn(u16) -> bool) -> Result<String> {
    let known = |c: char| {
        let mut units = [0u16; 2];
        c.encode_utf16(&mut units)
            .iter()
            .all(|&unit| supported(unit))
    };
    if normalized.chars().all(known) {
        return Ok(normalized.to_owned());
    }
    // `<ro>…</ro>`: the language tags are the model's own and stay as they are.
    let tagged = normalized.len() >= 9
        && normalized.is_char_boundary(4)
        && normalized.is_char_boundary(normalized.len() - 5)
        && normalized.starts_with('<')
        && normalized[normalized.len() - 5..].starts_with("</");
    let (open, inner, close) = if tagged {
        (
            &normalized[..4],
            &normalized[4..normalized.len() - 5],
            &normalized[normalized.len() - 5..],
        )
    } else {
        ("", normalized, "")
    };
    let mut kept = String::with_capacity(inner.len());
    let mut one = [0u8; 4];
    for c in inner.chars() {
        let stand_in = stand_in(c);
        let say: &str = if known(c) {
            c.encode_utf8(&mut one)
        } else if stand_in.chars().all(known) {
            &stand_in
        } else {
            " "
        };
        for c in say.chars() {
            if c != ' ' || !kept.ends_with(' ') {
                kept.push(c);
            }
        }
    }
    let mut kept = regex::Regex::new(" ([,.!?;:'])")
        .unwrap()
        .replace_all(kept.trim_matches(' '), "$1")
        .into_owned();
    if !kept.chars().any(char::is_alphanumeric) {
        return Err(error("Natural voice text has no speakable characters"));
    }
    if !kept.ends_with(SENTENCE_ENDS) {
        kept.push('.');
    }
    Ok(format!("{open}{kept}{close}"))
}

/// What is said in place of a character the model has no sound for: the same
/// mark in a form it knows, a word for a sign that carries meaning, nothing
/// for a mark nobody hears, a pause for anything else.
fn stand_in(c: char) -> std::borrow::Cow<'static, str> {
    let digit = |zero: char| char::from(b'0' + (c as u32 - zero as u32) as u8).to_string();
    match c {
        '„' | '‟' | '〝' | '〞' | '〟' | '‹' | '›' => "\"".into(),
        '‚' | '‛' => "'".into(),
        // Devanagari and Persian digits (the Arabic-Indic ones are known).
        '०'..='९' => digit('०').into(),
        '۰'..='۹' => digit('۰').into(),
        '؛' => ";".into(),
        '٫' => ".".into(),
        '٬' => ",".into(),
        '॥' | '॰' => ".".into(),
        // Letters with a near twin the model knows.
        'ẞ' => "ß".into(),
        'ٱ' => "ا".into(),
        'ऋ' => "रि".into(),
        'ॐ' => "ओम".into(),
        'ゑ' => "え".into(),
        'ヱ' => "エ".into(),
        // Money, as people of that language say it.
        '₺' => " TL ".into(),
        '₽' => " руб ".into(),
        '₫' => " đồng ".into(),
        '₴' => " грн ".into(),
        // Marks that join, order or style letters and have no sound: a space
        // in their place would cut a word in two.
        '\u{00AD}'
        | '\u{200B}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{2064}'
        | '\u{20E3}'
        | '\u{FE00}'..='\u{FE0F}'
        | '\u{FEFF}'
        | 'ऽ' => "".into(),
        _ => " ".into(),
    }
}

/// The model writes speech at about -26 LUFS, half the amplitude of the voices of
/// Windows. Every sentence gets the same lift, so the volume never jumps from one
/// to the next; only a peak that would pass -2 dBFS is rounded off, and none
/// reaches -1 dBFS.
pub fn speech_level(samples: &[f32]) -> Vec<f32> {
    const LIFT: f32 = 2.;
    const KNEE: f32 = 0.8;
    const ROOM: f32 = 0.09;
    let lifted = |value: f32| {
        let loud = value.abs() * LIFT;
        if loud > KNEE && loud.is_finite() {
            (KNEE + ROOM * ((loud - KNEE) / ROOM).tanh()).copysign(value)
        } else {
            value * LIFT
        }
    };
    samples.iter().copied().map(lifted).collect()
}

pub fn encode_wav(samples: &[f32], sample_rate: u32) -> Result<Vec<u8>> {
    if sample_rate == 0 || sample_rate > 192_000 {
        return Err(error("Invalid natural voice sample rate"));
    }
    if samples.is_empty() || samples.len() > sample_rate as usize * 30 {
        return Err(error("Natural voice audio duration exceeds the limit"));
    }
    let mut wav = crate::audio::wav_header(samples.len(), sample_rate);
    for &value in samples {
        if !value.is_finite() {
            return Err(error("Natural voice audio contains a non-finite sample"));
        }
        let value = (value as f64).clamp(-1., 1.);
        let scaled = if value < 0. {
            value * 32768.
        } else {
            value * 32767.
        };
        wav.extend_from_slice(&((scaled + 0.5).floor() as i16).to_le_bytes());
    }
    Ok(wav)
}

pub fn trim_samples(samples: &[f32], duration: f64, sample_rate: u32) -> Result<&[f32]> {
    let count = (duration * sample_rate as f64).floor();
    if !duration.is_finite() || duration <= 0. || count < 1. || count > samples.len() as f64 {
        return Err(error("Invalid natural voice predicted duration"));
    }
    Ok(&samples[..count as usize])
}

use crate::runtime::{floats, verify_file, OrtRuntime};
use ort::{session::Session, value::Tensor};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

#[derive(Clone, Copy, Debug)]
pub enum VoiceId {
    Female,
    Male,
}
struct Style {
    ttl: Tensor<f32>,
    dp: Tensor<f32>,
}
pub struct SynthesisRuntime {
    duration: Session,
    text: Session,
    vector: Session,
    vocoder: Session,
    indexer: Vec<i64>,
    styles: [Style; 2],
}
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SynthesisLoadMetrics {
    pub asset_validation_ms: f64,
    pub configuration_ms: f64,
    pub unicode_indexer_ms: f64,
    pub voice_styles_ms: f64,
    pub sessions_ms: f64,
    /// Duration predictor, text encoder, vector estimator, vocoder. These
    /// durations overlap when sessions initialize in parallel.
    pub session_graphs_ms: [f64; 4],
    pub total_ms: f64,
}
fn cancelled(signal: &AtomicBool) -> Result<()> {
    if signal.load(Ordering::Relaxed) {
        Err(error("Natural voice synthesis aborted"))
    } else {
        Ok(())
    }
}
fn style(value: &serde_json::Value) -> Result<Tensor<f32>> {
    let dims = value["dims"]
        .as_array()
        .ok_or_else(|| error("Invalid natural voice style"))?;
    let dims: Vec<usize> = dims
        .iter()
        .map(|d| {
            d.as_u64()
                .filter(|v| *v > 0 && *v <= 20000)
                .map(|v| v as usize)
                .ok_or_else(|| error("Invalid natural voice style"))
        })
        .collect::<Result<_>>()?;
    if dims.len() != 3 || dims[0] != 1 || dims.iter().product::<usize>() > 20000 {
        return Err(error("Invalid natural voice style"));
    }
    fn flatten(value: &serde_json::Value, out: &mut Vec<f32>) -> Result<()> {
        match value {
            serde_json::Value::Array(items) => {
                for item in items {
                    flatten(item, out)?;
                }
            }
            _ => {
                let value = value
                    .as_f64()
                    .filter(|v| v.is_finite())
                    .ok_or_else(|| error("Invalid natural voice style"))?;
                out.push(value as f32);
            }
        }
        Ok(())
    }
    if !value["data"].is_array() {
        return Err(error("Invalid natural voice style"));
    }
    let mut data = vec![];
    flatten(&value["data"], &mut data)?;
    if data.len() != dims.iter().product::<usize>() {
        return Err(error("Invalid natural voice style"));
    }
    Ok(Tensor::from_array((dims, data))?)
}
fn read_model_json<R: std::io::Read, T: serde::de::DeserializeOwned>(reader: R) -> Result<T> {
    Ok(serde_json::from_reader(std::io::BufReader::new(reader))?)
}
#[cfg(test)]
#[path = "../../../../../tests/voice/fn4a-voice-json-reader.rs"]
mod reader_tests;
#[cfg(test)]
mod language_tests {
    use super::{normalize_text, normalize_text_in};

    #[test]
    fn the_language_tag_follows_the_reply_and_english_spellings_stay_english() {
        assert_eq!(normalize_text_in("Salut", "ro").unwrap(), "<ro>Salut.</ro>");
        assert_eq!(normalize_text_in("a@b", "ro").unwrap(), "<ro>a@b.</ro>");
        assert_eq!(normalize_text("a@b").unwrap(), "<en>a at b.</en>");
        assert!(normalize_text_in("Salut", "xx").is_err());
    }
}
#[cfg(test)]
mod speakable_tests {
    use super::{keep_speakable, normalize_text_in};

    /// The model's table as it matters here. It has no entry for „ ‚ ‹ › @ 中,
    /// Devanagari digits, ऋ, ẞ, the zero-width joiners and marks, ✅ and its
    /// variation selector, the lira and rouble signs, the Arabic semicolon.
    fn supported(unit: u16) -> bool {
        !matches!(
            unit,
            0x201E | 0x201A | 0x2039 | 0x203A | 0x0040 | 0x4E2D | 0x0966..=0x096F | 0x090B
                | 0x1E9E | 0x200B..=0x200F | 0x2705 | 0xFE0F | 0x20BA | 0x20BD | 0x061B
        )
    }
    fn say(text: &str, language: &str) -> Result<String, String> {
        keep_speakable(&normalize_text_in(text, language).unwrap(), supported)
            .map_err(|error| error.to_string())
    }

    #[test]
    fn a_romanian_opening_quote_is_said_as_a_quote_and_the_sentence_is_not_refused() {
        // The reply of 11 Nov 2026, 06:41:49 UTC, as the agent wrote it.
        assert_eq!(
            say("Gata, titlul „At a glance\" este acum „Overview\".", "ro").unwrap(),
            "<ro>Gata, titlul \"At a glance\" este acum \"Overview\".</ro>"
        );
        assert_eq!(say("‚da’ a zis", "ro").unwrap(), "<ro>'da' a zis.</ro>");
    }

    #[test]
    fn every_language_keeps_its_own_marks_speakable() {
        // German and Russian quote like Romanian; French and German nest ‹ › and ‚ ‘.
        assert_eq!(
            say("Er sagte „Hallo“ und ging.", "de").unwrap(),
            "<de>Er sagte \"Hallo\" und ging.</de>"
        );
        assert_eq!(
            say("Он сказал „привет“.", "ru").unwrap(),
            "<ru>Он сказал \"привет\".</ru>"
        );
        assert_eq!(
            say("Il dit ‹ oui ›", "fr").unwrap(),
            "<fr>Il dit \" oui \"</fr>"
        );
        // Hindi written with its own digits, and a vowel the table lacks.
        assert_eq!(
            say("मेरे पास १२ किताबें हैं", "hi").unwrap(),
            "<hi>मेरे पास 12 किताबें हैं.</hi>"
        );
        assert_eq!(say("ऋतु", "hi").unwrap(), "<hi>रितु.</hi>");
        // Marks nobody hears go without leaving a gap inside the word.
        assert_eq!(say("नम\u{200D}स्ते", "hi").unwrap(), "<hi>नमस्ते.</hi>");
        assert_eq!(
            say("مرحبا\u{200F} بك؛ شكرا", "ar").unwrap(),
            "<ar>مرحبا بك; شكرا.</ar>"
        );
        assert_eq!(say("STRAẞE", "de").unwrap(), "<de>STRAßE.</de>");
        // Money is said, a pictograph is a pause.
        assert_eq!(say("Fiyat 100 ₺", "tr").unwrap(), "<tr>Fiyat 100 TL.</tr>");
        assert_eq!(say("Цена 100₽.", "ru").unwrap(), "<ru>Цена 100 руб.</ru>");
        assert_eq!(
            say("✅\u{FE0F} Gata, am terminat", "ro").unwrap(),
            "<ro>Gata, am terminat.</ro>"
        );
    }

    #[test]
    fn any_other_unknown_character_is_a_pause_not_a_refusal() {
        assert_eq!(
            say("Scrie la ion@firma.ro azi", "ro").unwrap(),
            "<ro>Scrie la ion firma.ro azi.</ro>"
        );
        assert_eq!(
            say("Gata 中 , am terminat 中", "ro").unwrap(),
            "<ro>Gata, am terminat.</ro>"
        );
        assert_eq!(say("中 Salut", "ro").unwrap(), "<ro>Salut.</ro>");
    }

    #[test]
    fn a_text_the_model_knows_entirely_comes_back_untouched() {
        for text in ["Salut, ce faci?", "Stop -- now (please)…", "!"] {
            let normalized = normalize_text_in(text, "ro").unwrap();
            assert_eq!(keep_speakable(&normalized, supported).unwrap(), normalized);
        }
    }

    #[test]
    fn only_a_text_with_nothing_left_to_say_is_refused() {
        assert!(say("„ @ 中", "ro").is_err());
        assert!(say("@.", "ro").is_err());
    }
}
/// One file of the model: its path in the model folder, its size and its SHA-256.
type Pin = (&'static str, u64, &'static str);
/// The model as its maker published it (32-bit numbers, 401 MB): what the app
/// downloaded into the profile until 1.1.55, and still reads from there.
const PINS_DOWNLOADED: [Pin; 8] = [
    (
        "onnx/duration_predictor.onnx",
        3700147,
        "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db",
    ),
    (
        "onnx/text_encoder.onnx",
        36416150,
        "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff",
    ),
    (
        "onnx/tts.json",
        8253,
        "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09",
    ),
    (
        "onnx/unicode_indexer.json",
        277676,
        "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f",
    ),
    (
        "onnx/vector_estimator.onnx",
        256534781,
        "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c",
    ),
    (
        "onnx/vocoder.onnx",
        101424195,
        "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba",
    ),
    (
        "voice_styles/F1.json",
        292046,
        "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2",
    ),
    (
        "voice_styles/M1.json",
        291748,
        "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b",
    ),
];
/// The same model with every number stored on 16 bits (203 MB): what ships
/// inside the installer since 11 Nov 2026 (see `voice/catalog.rs`, `BUNDLE`).
/// Its inputs and outputs are still 32-bit, so nothing else in this file changes.
const PINS_BUNDLED: [Pin; 8] = [
    (
        "onnx/duration_predictor.onnx",
        2059197,
        "95bf8c2dd3affd6e40bb57ad1c76018e47abc7b56a7978fe211ebe1359e478f1",
    ),
    (
        "onnx/text_encoder.onnx",
        18578974,
        "fdfb21cb1596a6ac84699a6a0e236add97f95bfb492264209807777dd6c2e046",
    ),
    (
        "onnx/tts.json",
        8253,
        "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09",
    ),
    (
        "onnx/unicode_indexer.json",
        277676,
        "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f",
    ),
    (
        "onnx/vector_estimator.onnx",
        128517269,
        "a1e4899fb6294b3cd7d30e23bba08468b9b9c2b89d4a47fe65cf993df4e374fb",
    ),
    (
        "onnx/vocoder.onnx",
        50773459,
        "f409960b6e74ef6e51c32b2cc77047ffbd426179f341214f42efb2a61aa91e57",
    ),
    (
        "voice_styles/F1.json",
        292046,
        "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2",
    ),
    (
        "voice_styles/M1.json",
        291748,
        "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b",
    ),
];
/// Which of the two known copies a folder holds, told by the size of its
/// largest file. Every file is then checked against that copy's sizes and
/// digests, so a folder that is neither is refused as before.
fn model_pins(size_of: impl Fn(&str) -> Option<u64>) -> &'static [Pin] {
    const LARGEST: &str = "onnx/vector_estimator.onnx";
    let bundled = PINS_BUNDLED
        .iter()
        .find(|pin| pin.0 == LARGEST)
        .map(|pin| pin.1);
    if size_of(LARGEST) == bundled {
        &PINS_BUNDLED
    } else {
        &PINS_DOWNLOADED
    }
}
#[cfg(test)]
mod pin_tests {
    use super::{model_pins, PINS_BUNDLED, PINS_DOWNLOADED};

    #[test]
    fn a_folder_is_checked_against_the_copy_it_holds_and_an_unknown_one_against_the_download() {
        assert_eq!(model_pins(|_| Some(128517269)), &PINS_BUNDLED);
        assert_eq!(model_pins(|_| Some(256534781)), &PINS_DOWNLOADED);
        assert_eq!(model_pins(|_| Some(1)), &PINS_DOWNLOADED);
        assert_eq!(model_pins(|_| None), &PINS_DOWNLOADED);
    }

    #[test]
    fn both_copies_are_the_same_eight_files_and_only_the_models_differ() {
        for (downloaded, bundled) in PINS_DOWNLOADED.iter().zip(&PINS_BUNDLED) {
            assert_eq!(downloaded.0, bundled.0);
            assert_eq!(
                downloaded.0.ends_with(".onnx"),
                downloaded.2 != bundled.2,
                "{}",
                downloaded.0
            );
        }
    }
}
impl SynthesisRuntime {
    pub fn load(runtime: &OrtRuntime, assets: &Path, threads: usize) -> Result<Self> {
        Self::load_profiled(runtime, assets, threads).map(|(runtime, _)| runtime)
    }
    pub fn load_profiled(
        runtime: &OrtRuntime,
        assets: &Path,
        threads: usize,
    ) -> Result<(Self, SynthesisLoadMetrics)> {
        let total_started = std::time::Instant::now();
        let mut metrics = SynthesisLoadMetrics::default();
        let phase = std::time::Instant::now();
        if !assets.is_absolute() {
            return Err(error("Natural voice assets root must be absolute"));
        }
        if !(1..=4).contains(&threads) {
            return Err(error("Natural voice CPU threads must be between 1 and 4"));
        }
        for directory in [
            assets.to_path_buf(),
            assets.join("onnx"),
            assets.join("voice_styles"),
        ] {
            let metadata = std::fs::symlink_metadata(directory)?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err(error("Invalid natural voice assets directory"));
            }
        }
        let pins = model_pins(|relative| {
            std::fs::metadata(assets.join(relative))
                .map(|metadata| metadata.len())
                .ok()
        });
        for &(relative, size, digest) in pins {
            verify_file(&assets.join(relative), size, digest)?;
        }
        metrics.asset_validation_ms = phase.elapsed().as_secs_f64() * 1000.;
        let phase = std::time::Instant::now();
        let config: serde_json::Value =
            read_model_json(std::fs::File::open(assets.join("onnx/tts.json"))?)?;
        if config["ae"]["sample_rate"] != 44100
            || config["ae"]["base_chunk_size"] != 512
            || config["ttl"]["chunk_compress_factor"] != 6
            || config["ttl"]["latent_dim"] != 24
        {
            return Err(error("Unsupported natural voice model configuration"));
        }
        metrics.configuration_ms = phase.elapsed().as_secs_f64() * 1000.;
        let phase = std::time::Instant::now();
        let indexer: Vec<i64> = read_model_json(std::fs::File::open(
            assets.join("onnx/unicode_indexer.json"),
        )?)?;
        if indexer.len() != 65536 {
            return Err(error("Unsupported natural voice model configuration"));
        }
        metrics.unicode_indexer_ms = phase.elapsed().as_secs_f64() * 1000.;
        let phase = std::time::Instant::now();
        let mut styles = vec![];
        for voice in ["F1", "M1"] {
            let value: serde_json::Value = read_model_json(std::fs::File::open(
                assets.join("voice_styles").join(format!("{voice}.json")),
            )?)?;
            styles.push(Style {
                ttl: style(&value["style_ttl"])?,
                dp: style(&value["style_dp"])?,
            });
        }
        metrics.voice_styles_ms = phase.elapsed().as_secs_f64() * 1000.;
        let phase = std::time::Instant::now();
        // These graphs are independent. Initialize them together while keeping
        // the caller's per-session inference thread bound unchanged.
        let (duration, text, vector, vocoder) = std::thread::scope(|scope| {
            let load = |filename: &str| -> Result<(Session, f64)> {
                let started = std::time::Instant::now();
                let session = runtime.session(
                    &assets.join("onnx").join(format!("{filename}.onnx")),
                    threads,
                )?;
                Ok((session, started.elapsed().as_secs_f64() * 1000.))
            };
            let duration = scope.spawn(move || load("duration_predictor"));
            let text = scope.spawn(move || load("text_encoder"));
            let vector = scope.spawn(move || load("vector_estimator"));
            let vocoder = scope.spawn(move || load("vocoder"));
            Ok::<_, crate::VoiceError>((
                duration
                    .join()
                    .map_err(|_| error("Voice duration model loader panicked"))??,
                text.join()
                    .map_err(|_| error("Voice text model loader panicked"))??,
                vector
                    .join()
                    .map_err(|_| error("Voice vector model loader panicked"))??,
                vocoder
                    .join()
                    .map_err(|_| error("Voice vocoder loader panicked"))??,
            ))
        })?;
        metrics.sessions_ms = phase.elapsed().as_secs_f64() * 1000.;
        metrics.session_graphs_ms = [duration.1, text.1, vector.1, vocoder.1];
        metrics.total_ms = total_started.elapsed().as_secs_f64() * 1000.;
        Ok((
            Self {
                duration: duration.0,
                text: text.0,
                vector: vector.0,
                vocoder: vocoder.0,
                indexer,
                styles: styles.try_into().ok().unwrap(),
            },
            metrics,
        ))
    }
    pub fn synthesize(
        &mut self,
        text: &str,
        voice: VoiceId,
        rate: f64,
        signal: &AtomicBool,
    ) -> Result<Vec<u8>> {
        self.synthesize_in(text, "en", voice, rate, signal)
    }
    pub fn synthesize_in(
        &mut self,
        text: &str,
        language: &str,
        voice: VoiceId,
        rate: f64,
        signal: &AtomicBool,
    ) -> Result<Vec<u8>> {
        use rand::Rng;
        self.synthesize_with_noise_in(text, language, voice, rate, signal, |length| {
            let mut rng = rand::thread_rng();
            let mut data = vec![0.; length];
            for pair in data.chunks_mut(2) {
                let radius = (-2. * rng.gen::<f64>().max(f64::EPSILON).ln()).sqrt();
                let angle = 2. * std::f64::consts::PI * rng.gen::<f64>();
                pair[0] = (radius * angle.cos()) as f32;
                if pair.len() > 1 {
                    pair[1] = (radius * angle.sin()) as f32;
                }
            }
            Ok(data)
        })
    }
    /// Supplies the complete initial latent. This supports reproducible host
    /// inference using exactly the same float32 noise as another runtime.
    pub fn synthesize_with_noise(
        &mut self,
        text: &str,
        voice: VoiceId,
        rate: f64,
        signal: &AtomicBool,
        noise: impl FnOnce(usize) -> Result<Vec<f32>>,
    ) -> Result<Vec<u8>> {
        self.synthesize_with_noise_in(text, "en", voice, rate, signal, noise)
    }
    pub fn synthesize_with_noise_in(
        &mut self,
        text: &str,
        language: &str,
        voice: VoiceId,
        rate: f64,
        signal: &AtomicBool,
        noise: impl FnOnce(usize) -> Result<Vec<f32>>,
    ) -> Result<Vec<u8>> {
        if !rate.is_finite() || !(0.5..=2.).contains(&rate) {
            return Err(error("Natural voice rate must be between 0.5 and 2"));
        }
        cancelled(signal)?;
        // Numbers as words in the reply's language; a sentence the words would
        // take past the voice's length limit keeps its digits.
        let said = crate::numbers::say_numbers(text, language);
        let text = if said.encode_utf16().count() <= 300 { said.as_str() } else { text };
        let normalized = keep_speakable(&normalize_text_in(text, language)?, |unit| {
            self.indexer.get(unit as usize).is_some_and(|&id| id >= 0)
        })?;
        let ids: Vec<i64> = normalized
            .encode_utf16()
            .map(|c| self.indexer[c as usize])
            .collect();
        if ids.iter().any(|&id| id < 0) {
            return Err(error(
                "Natural voice text contains an unsupported character",
            ));
        }
        let length = ids.len();
        let text_ids = Tensor::from_array(([1, length], ids))?;
        let mask = Tensor::from_array(([1, 1, length], vec![1f32; length]))?;
        let style = &self.styles[match voice {
            VoiceId::Female => 0,
            VoiceId::Male => 1,
        }];
        cancelled(signal)?;
        let duration = {
            let outputs = self.duration.run(
                ort::inputs!["text_ids"=>&text_ids,"style_dp"=>&style.dp,"text_mask"=>&mask],
            )?;
            cancelled(signal)?;
            floats(&outputs, "duration", 1)?[0] as f64 / rate
        };
        if !duration.is_finite() || duration <= 0. || duration > 30. {
            return Err(error(
                "Natural voice predicted audio duration exceeds the limit",
            ));
        }
        let latent_length = ((duration * 44100. + 3072. - 1.) / 3072.).floor() as usize;
        let latent_size = 144 * latent_length;
        if latent_length == 0 || latent_size > 144 * (30f64 * 44100. / 3072.).ceil() as usize {
            return Err(error("Natural voice latent duration exceeds the limit"));
        }
        cancelled(signal)?;
        let embedding = {
            let mut outputs = self.text.run(
                ort::inputs!["text_ids"=>&text_ids,"style_ttl"=>&style.ttl,"text_mask"=>&mask],
            )?;
            cancelled(signal)?;
            floats(&outputs, "text_emb", length * 2048)?;
            outputs.remove("text_emb").unwrap()
        };
        let latent_mask = Tensor::from_array(([1, 1, latent_length], vec![1f32; latent_length]))?;
        let mut noisy = noise(latent_size)?;
        if noisy.len() != latent_size || noisy.iter().any(|v| !v.is_finite()) {
            return Err(error(
                "Invalid natural voice initial latent dimensions or non-finite value",
            ));
        }
        let total = Tensor::from_array(([1], vec![8f32]))?;
        for step in 0..8 {
            cancelled(signal)?;
            let outputs=self.vector.run(ort::inputs![
            "noisy_latent"=>Tensor::from_array(([1,144,latent_length],noisy))?,"text_emb"=>&embedding,"style_ttl"=>&style.ttl,"text_mask"=>&mask,"latent_mask"=>&latent_mask,
            "current_step"=>Tensor::from_array(([1],vec![step as f32]))?,"total_step"=>&total
        ])?;
            cancelled(signal)?;
            let denoised = floats(&outputs, "denoised_latent", latent_size)?;
            if denoised.len() != latent_size {
                return Err(error("Invalid natural voice latent output dimensions"));
            }
            noisy = denoised.to_vec();
        }
        cancelled(signal)?;
        let outputs = self
            .vocoder
            .run(ort::inputs!["latent"=>Tensor::from_array(([1,144,latent_length],noisy))?])?;
        cancelled(signal)?;
        let audio = floats(&outputs, "wav_tts", 44100 * 30 + 3072)?;
        encode_wav(&speech_level(trim_samples(audio, duration, 44100)?), 44100)
    }
}

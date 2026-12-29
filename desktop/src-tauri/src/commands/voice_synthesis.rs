//! Host speech synthesis for the voice loop (realtime voice layer, phase 1,
//! 2026-09-06).
//!
//! WHY THE HOST AND NOT `speechSynthesis`. The page's `speechSynthesis` hands
//! the text to Windows, which renders the audio OUTSIDE the page: Chromium's
//! echo canceller never sees that signal, so the microphone hears the
//! assistant and the loop interrupts itself (VOICE-RECEIPT-20260906.md), and a
//! cancel takes as long as the OS takes to notice. Synthesising here and
//! handing the WAV back lets the page play it through WebAudio — inside the
//! canceller's reference, with a correctly known delay, stoppable within one
//! audio frame — with the same Windows voices (the natural ones included, once
//! the user installs them in Settings › Time & language › Speech).
//!
//! WHAT IS RETURNED. A complete RIFF/WAV (16-bit PCM, the engine's own sample
//! rate) as base64 in JSON, one sentence-sized chunk per call. Base64 in JSON
//! rather than a raw IPC body because the response is a few hundred kilobytes
//! at most and the page decodes it with `AudioContext.decodeAudioData` either
//! way; the JSON envelope keeps the refusal shape identical to every other
//! command (`{ ok: false, error }`).
//!
//! WHAT IS REFUSED. Anything but a Studio caller; text over `MAX_TEXT_CHARS`
//! (the page speaks in sentence chunks — a whole essay in one call would hold
//! the worker for seconds and is never what the loop wants); a rate outside
//! 0.5–2.0; an unknown key in the request. A voice id that does not exist
//! falls back to the default voice and the response says which voice spoke,
//! so the page can record the substitution rather than guess.

use codevalanche_conversations::voice::replies::{Flag, HostError, HostFailure, Invalid, InvalidCode, ListVoices, Speak};
use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use tauri::{State, WebviewWindow};

use super::validation::{exact_object, Refusal};
use super::ShellState;

pub const PATHS: &[&str] = &["voiceSynthesis.listVoices", "voiceSynthesis.speak"];
pub const WIRED_COMMANDS: &[(&str, &str)] = &[
    ("voice_synthesis_list_voices", "voiceSynthesis.listVoices"),
    ("voice_synthesis_speak", "voiceSynthesis.speak"),
];
use crate::host_bridge::authorize_studio_caller;

pub const VOICE_SYNTHESIS_COMMANDS: &[&str] =
    &["voice_synthesis_list_voices", "voice_synthesis_speak"];

const REQUEST_INVALID: &str = InvalidCode::Invalid.as_str();

/// One sentence-sized chunk. The page splits replies on sentence boundaries
/// well under this; the cap exists so a mistaken caller cannot occupy the
/// synthesis thread with a book.
pub const MAX_TEXT_CHARS: usize = 2_000;
const MAX_VOICE_ID_CHARS: usize = 512;
const RATE_MIN: f64 = 0.5;
const RATE_MAX: f64 = 2.0;

#[derive(Debug, Clone, PartialEq)]
pub struct SpeakRequest {
    pub text: String,
    pub voice_id: Option<String>,
    pub rate: f64,
}

pub fn validate_speak_request(request: &Value) -> Result<SpeakRequest, Refusal> {
    let object = exact_object(request, &["text"], &["voiceId", "rate"], REQUEST_INVALID)?;
    let text = object
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if text.is_empty() || text.chars().count() > MAX_TEXT_CHARS {
        return Err(Refusal(REQUEST_INVALID));
    }
    let voice_id = match object.get("voiceId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if !id.trim().is_empty() && id.chars().count() <= MAX_VOICE_ID_CHARS => {
            Some(id.trim().to_owned())
        }
        Some(_) => return Err(Refusal(REQUEST_INVALID)),
    };
    let rate = match object.get("rate") {
        None | Some(Value::Null) => 1.0,
        Some(value) => match value.as_f64() {
            Some(rate) if rate.is_finite() && (RATE_MIN..=RATE_MAX).contains(&rate) => rate,
            _ => return Err(Refusal(REQUEST_INVALID)),
        },
    };
    Ok(SpeakRequest {
        text: text.to_owned(),
        voice_id,
        rate,
    })
}

#[tauri::command]
pub async fn voice_synthesis_list_voices(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &shell).is_err() {
        return Ok(ListVoices::Failed(HostFailure { ok: Flag, error: HostError::Unauthorized }).wire());
    }
    Ok(tauri::async_runtime::spawn_blocking(host::list_voices)
        .await
        .unwrap_or_else(|_| ListVoices::Failed(HostFailure { ok: Flag, error: HostError::Worker }))
        .wire())
}

#[tauri::command]
pub async fn voice_synthesis_speak(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    request: Value,
) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &shell).is_err() {
        return Ok(Speak::Failed(HostFailure { ok: Flag, error: HostError::Unauthorized }).wire());
    }
    let parsed = match validate_speak_request(&request) {
        Ok(parsed) => parsed,
        Err(_) => return Ok(Speak::Invalid(Invalid { ok: Flag, error: InvalidCode::Invalid }).wire()),
    };
    Ok(tauri::async_runtime::spawn_blocking(move || host::speak(parsed))
        .await
        .unwrap_or_else(|_| Speak::Failed(HostFailure { ok: Flag, error: HostError::Worker }))
        .wire())
}

#[cfg(target_os = "windows")]
mod host {
    //! Windows: `Windows.Media.SpeechSynthesis` (WinRT). Every OneCore voice the
    //! machine has, including the natural (neural, on-device) ones the user can
    //! add in Settings, without a single byte of the text leaving the machine.

    use base64::Engine;
    use super::{Flag, ListVoices, Speak};
    use codevalanche_conversations::voice::replies::{Gender, HostUnavailable, HostVoice, Listed, Spoken, UnavailableCode};
    use windows::core::HSTRING;
    use windows::Media::SpeechSynthesis::{SpeechSynthesizer, VoiceGender, VoiceInformation};
    use windows::Storage::Streams::DataReader;
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

    /// The blocking pool's threads have no WinRT apartment of their own.
    /// Initialising MTA per call is idempotent; the "already initialised in a
    /// different mode" answer is a fact about the thread, not a failure.
    fn ensure_apartment() {
        // SAFETY: RoInitialize has no preconditions beyond being called on the
        // thread whose apartment it sets; the result is deliberately ignored.
        let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
    }

    fn describe(voice: &VoiceInformation) -> windows::core::Result<HostVoice> {
        let gender = voice.Gender()?;
        Ok(HostVoice {
            id: voice.Id()?.to_string(),
            display_name: voice.DisplayName()?.to_string(),
            language: voice.Language()?.to_string(),
            gender: if gender == VoiceGender::Female {
                Gender::Female
            } else if gender == VoiceGender::Male {
                Gender::Male
            } else {
                Gender::Unknown
            },
        })
    }

    fn failure(error: windows::core::Error) -> HostUnavailable {
        HostUnavailable { ok: Flag, error: UnavailableCode::Unavailable, detail: error.message().to_string() }
    }

    pub fn list_voices() -> ListVoices {
        ensure_apartment();
        let run = || -> windows::core::Result<ListVoices> {
            let all = SpeechSynthesizer::AllVoices()?;
            let mut voices = Vec::new();
            for index in 0..all.Size()? {
                voices.push(describe(&all.GetAt(index)?)?);
            }
            let default_voice_id = SpeechSynthesizer::DefaultVoice()?.Id()?.to_string();
            Ok(ListVoices::Listed(Listed { ok: Flag, voices, default_voice_id }))
        };
        run().unwrap_or_else(|error| ListVoices::Unavailable(failure(error)))
    }

    pub fn speak(request: super::SpeakRequest) -> Speak {
        ensure_apartment();
        let run = || -> windows::core::Result<Speak> {
            let synthesizer = SpeechSynthesizer::new()?;
            let mut voice_id = SpeechSynthesizer::DefaultVoice()?.Id()?.to_string();
            if let Some(wanted) = request.voice_id.as_deref() {
                let all = SpeechSynthesizer::AllVoices()?;
                for index in 0..all.Size()? {
                    let voice = all.GetAt(index)?;
                    if voice.Id()?.to_string() == wanted {
                        synthesizer.SetVoice(&voice)?;
                        voice_id = wanted.to_owned();
                        break;
                    }
                }
            }
            synthesizer.Options()?.SetSpeakingRate(request.rate)?;
            let stream = synthesizer
                .SynthesizeTextToStreamAsync(&HSTRING::from(request.text.as_str()))?
                .join()?;
            let size = stream.Size()?;
            let input = stream.GetInputStreamAt(0)?;
            let reader = DataReader::CreateDataReader(&input)?;
            reader.LoadAsync(size as u32)?.join()?;
            let mut bytes = vec![0u8; size as usize];
            reader.ReadBytes(&mut bytes)?;
            Ok(Speak::Spoken(Spoken {
                ok: Flag, voice_id, bytes: bytes.len(),
                wav_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            }))
        };
        run().unwrap_or_else(|error| Speak::Unavailable(failure(error)))
    }
}

#[cfg(not(target_os = "windows"))]
mod host {
    use super::{Flag, HostError, HostFailure, ListVoices, Speak};

    pub fn list_voices() -> ListVoices {
        ListVoices::Failed(HostFailure { ok: Flag, error: HostError::Unsupported })
    }

    pub fn speak(_request: super::SpeakRequest) -> Speak {
        Speak::Failed(HostFailure { ok: Flag, error: HostError::Unsupported })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_sentence_is_accepted_with_defaults() {
        let parsed = validate_speak_request(&json!({ "text": "  Salut, ce facem azi?  " })).unwrap();
        assert_eq!(
            parsed,
            SpeakRequest { text: "Salut, ce facem azi?".to_owned(), voice_id: None, rate: 1.0 }
        );
    }

    #[test]
    fn voice_and_rate_travel_when_valid() {
        let parsed = validate_speak_request(
            &json!({ "text": "Hi", "voiceId": " host-voice-1 ", "rate": 1.25 }),
        )
        .unwrap();
        assert_eq!(parsed.voice_id.as_deref(), Some("host-voice-1"));
        assert_eq!(parsed.rate, 1.25);
    }

    #[test]
    fn empty_oversized_or_widened_requests_are_refused() {
        let long = "a".repeat(MAX_TEXT_CHARS + 1);
        for request in [
            json!({ "text": "" }),
            json!({ "text": "   " }),
            json!({ "text": long }),
            json!({ "text": "Hi", "rate": 0.1 }),
            json!({ "text": "Hi", "rate": "fast" }),
            json!({ "text": "Hi", "voiceId": 7 }),
            json!({ "text": "Hi", "volume": 1 }),
            json!("Hi"),
        ] {
            assert_eq!(validate_speak_request(&request), Err(Refusal(REQUEST_INVALID)), "{request}");
        }
    }
}

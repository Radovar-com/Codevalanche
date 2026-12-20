use codevalanche_voice::{activity, audio, synthesis};
use serde_json::{json, Value};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}
fn oracle(request: Value) -> Value {
    let node = std::env::var_os("FN4A_NODE_EXE")
        .map(PathBuf::from)
        .unwrap_or_else(|| root().join("scratchpad/fn4a-tools/node-v24.18.1-win-x64/node.exe"));
    let mut process = Command::new(node)
        .arg(root().join("tests/voice/fn4a-voice-oracle.mts"))
        .current_dir(root())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    process
        .stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    let output = process.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "TS oracle failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice::<Value>(&output.stdout).unwrap()["result"].clone()
}
fn assert_float_bits(got: &[f32], want: &Value, label: &str) {
    let want: Vec<f32> = serde_json::from_value(want.clone()).unwrap();
    assert_eq!(got.len(), want.len(), "{label} length");
    for (i, (got, want)) in got.iter().zip(want).enumerate() {
        assert_eq!(
            got.to_bits(),
            want.to_bits(),
            "{label} sample {i}: {got} != {want}"
        );
    }
}

#[test]
fn normalization_matches_ts_for_unicode_punctuation_and_rejections() {
    let mut texts = vec![
        "She's speaking – clearly".to_owned(),
        "  e.g.,  it's fine!  ".into(),
        "Mâine, Ștefan și Țicu!".into(),
        "ＡＢＣ ﬃ ① e\u{301}".into(),
        "😀♥".into(),
        "a@b / c_#d\\".into(),
        "a  , b ‘yes’ \"\"".into(),
        "\u{feff} okay \u{00a0}".into(),
        "a​b".into(),
        "𐀀".into(),
        "".into(),
    ];
    texts.push("😀".repeat(151));
    let expected = oracle(json!({"op":"normalize", "texts":texts}));
    for (text, want) in texts.iter().zip(expected.as_array().unwrap()) {
        let got = synthesis::normalize_text(text);
        assert_eq!(got.is_ok(), want["ok"].as_bool().unwrap(), "{text:?}");
        if let Ok(got) = got {
            assert_eq!(got, want["value"].as_str().unwrap(), "{text:?}");
        }
    }
}

#[test]
fn pcm_wav_and_streaming_resample_match_ts_bit_for_bit() {
    let samples: Vec<f32> = (0..1007)
        .map(|i| ((i as f64 * 0.071).sin() * 1.2) as f32)
        .collect();
    for source_rate in [44100., 48000., 16000., 22050.] {
        let expected = oracle(
            json!({"op":"audio", "samples":samples,"sourceRate":source_rate,"blocks":[1,128,3,320,4]}),
        );
        assert_eq!(json!(audio::encode_pcm16(&samples)), expected["pcm"]);
        assert_float_bits(
            &audio::decode_pcm16(&audio::encode_pcm16(&samples)),
            &expected["decoded"],
            "decoded",
        );
        assert_float_bits(
            &audio::resample(&samples, source_rate, 16000.).unwrap(),
            &expected["resampled"],
            "resampled",
        );
        let mut resampler = audio::Resampler::new(source_rate, 16000.).unwrap();
        let mut streamed = vec![];
        let mut offset = 0;
        for size in [1, 128, 3, 320, 4] {
            streamed.extend(resampler.push(&samples[offset..offset + size]));
            offset += size;
        }
        streamed.extend(resampler.push(&samples[offset..]));
        streamed.extend(resampler.flush());
        assert_float_bits(&streamed, &expected["streamed"], "streamed");
    }
    let expected = oracle(json!({"op":"wav","samples":samples,"rate":44100}));
    assert_eq!(
        json!(synthesis::encode_wav(&samples, 44100).unwrap()),
        expected["value"]
    );
}

#[test]
fn activity_states_and_events_match_ts_across_speech_noise_and_neural_overrides() {
    let frames: Vec<activity::Frame> = (0..500)
        .map(|i| activity::Frame {
            samples: vec![0; 320],
            rms: match i {
                0..=9 => 0.001,
                10..=12 => 0.08,
                13..=60 => 0.015,
                _ => 0.0001,
            },
            peak: 0.,
            speech_probability: match i {
                120..=180 => Some(0.95),
                181..=240 => Some(0.1),
                _ => None,
            },
        })
        .collect();
    let expected = oracle(json!({"op":"activity","frames":frames}));
    let mut state = activity::State::default();
    for (frame, want) in frames.iter().zip(expected.as_array().unwrap()) {
        let step = activity::reduce(&state, frame, &activity::Options::default());
        let got = serde_json::to_value(&step).unwrap();
        assert_eq!(got["event"], want["event"]);
        assert_eq!(got["retain"], want["retain"]);
        for key in [
            "phase",
            "phaseFrames",
            "calibrationFrames",
            "hasDetectedSpeech",
            "silenceFramesSinceSpeech",
        ] {
            assert_eq!(got["state"][key], want["state"][key], "{key}");
        }
        assert!(
            (step.state.noise_floor - want["state"]["noiseFloor"].as_f64().unwrap()).abs() < 1e-14
        );
        state = step.state;
    }
}

#[test]
fn generated_audio_corpus_retains_the_same_frames_as_typescript() {
    let manifest: Value = serde_json::from_slice(
        &std::fs::read(root().join("scratchpad/fn4a-voice-corpus/manifest.json"))
            .expect("Generate the FN-4a test corpus first: node tests/voice/fn4a-voice-generate-corpus.mts"),
    )
    .unwrap();
    // Four deterministic clips always; two more for each Windows voice installed.
    let names: Vec<&str> = manifest.as_array().unwrap().iter().filter_map(|clip| clip["name"].as_str()).collect();
    for name in ["voiced-short", "voiced-long", "silence", "noise"] {
        assert!(names.contains(&name), "{name} missing: generate the corpus again");
    }
    for clip in manifest.as_array().unwrap() {
        let bytes = std::fs::read(clip["wav"].as_str().unwrap()).unwrap();
        let mut at = 12;
        let mut samples = vec![];
        while at + 8 <= bytes.len() {
            let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
            if &bytes[at..at + 4] == b"data" {
                samples = bytes[at + 8..at + 8 + size]
                    .chunks_exact(2)
                    .map(|b| i16::from_le_bytes(b.try_into().unwrap()) as f32 / 32768.)
                    .collect();
                break;
            }
            at += 8 + size + size % 2;
        }
        let mut assembler = audio::FrameAssembler::default();
        let mut frames = assembler.push(&samples);
        if let Some(tail) = assembler.flush() {
            frames.push(tail);
        }
        let (selected, has_speech) =
            activity::select_speech(&frames, &activity::Options::default());
        let got = json!({"hasSpeech":has_speech,"inputFrames":frames.len(),"retainedFrames":selected.len()});
        assert_eq!(
            got,
            oracle(json!({"op":"corpus","wav":clip["wav"]})),
            "{}",
            clip["name"]
        );
    }
}

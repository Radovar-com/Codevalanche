use codevalanche_voice::{
    neural::NeuralStream,
    runtime::OrtRuntime,
    synthesis::{SynthesisRuntime, VoiceId},
};
use std::{path::PathBuf, sync::atomic::AtomicBool};
static NATIVE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}
fn assets() -> PathBuf {
    root().join("scratchpad/fn4a-voice-assets")
}
fn dll() -> PathBuf {
    std::env::var_os("FN4A_ORT_LIBRARY")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            root().join("node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll")
        })
}

#[test]
fn native_runtime_reuses_the_process_environment_across_load_and_drop() {
    let _lock = NATIVE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let first = OrtRuntime::load(&dll()).unwrap();
    assert!(
        OrtRuntime::load(&dll()).is_ok(),
        "the host may create TTS and VAD handles independently"
    );
    drop(first);
    assert!(
        OrtRuntime::load(&dll()).is_ok(),
        "dropping one voice handle must not invalidate later handles"
    );
}

#[test]
fn real_onnx_models_validate_bounds_and_preserve_stream_state() {
    let _lock = NATIVE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    assert!(OrtRuntime::load(std::path::Path::new("relative.dll")).is_err());
    let ort = OrtRuntime::load(&dll()).unwrap();
    assert!(SynthesisRuntime::load(&ort, &assets(), 5).is_err());
    let mut tts = SynthesisRuntime::load(&ort, &assets(), 4).unwrap();
    let cancelled = AtomicBool::new(true);
    assert!(tts
        .synthesize("Hello.", VoiceId::Female, 1., &cancelled)
        .is_err());
    assert!(tts
        .synthesize("Hello.", VoiceId::Female, 0., &AtomicBool::new(false))
        .is_err());
    let mut stream = NeuralStream::load(&ort, &assets().join("vad/silero_vad.onnx")).unwrap();
    assert_eq!(stream.analyze(&[0; 320]).unwrap(), None);
    let probability = stream.analyze(&[0; 320]).unwrap().unwrap();
    assert!((0.0..=1.0).contains(&probability));
    assert_eq!(stream.pending_samples(), 128);
    assert!(stream.analyze(&[0; 3201]).is_err());
}

#[test]
fn profiled_load_reports_every_validation_and_model_loading_phase() {
    let _lock = NATIVE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let ort = OrtRuntime::load(&dll()).unwrap();
    let (_runtime, metrics) = SynthesisRuntime::load_profiled(&ort, &assets(), 4).unwrap();
    assert!(
        metrics.asset_validation_ms > 0.
            && metrics.configuration_ms > 0.
            && metrics.unicode_indexer_ms > 0.
            && metrics.voice_styles_ms > 0.
            && metrics.sessions_ms > 0.
    );
    assert!(metrics
        .session_graphs_ms
        .iter()
        .all(|duration| *duration > 0.));
    assert!(
        metrics.total_ms
            >= metrics.asset_validation_ms
                + metrics.configuration_ms
                + metrics.unicode_indexer_ms
                + metrics.voice_styles_ms
                + metrics.sessions_ms
    );
    println!("LOAD_PHASES {}", serde_json::to_string(&metrics).unwrap());
}


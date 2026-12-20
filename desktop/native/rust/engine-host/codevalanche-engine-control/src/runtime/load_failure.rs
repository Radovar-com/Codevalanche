//! COR-W (5 Dec 2026, 1.1.78.5): the reason a model did not load, read from
//! llama-server's own stderr.
//!
//! Maintainer picked "Qwen4-35B-A3B Q4_K_M" and every send failed after one second
//! with "The local model's engine could not start" under a banner saying "The
//! AI provider could not be reached". The engine's stderr said exactly why:
//! `error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'`, i.e.
//! the pinned llama.cpp (b10660) cannot run that GGUF. A start that failed for
//! a reason the person can act on now carries its own code and sentence
//! instead of `codevalanche_engine_host_not_ready`; anything else keeps it.
//!
//! The English sentences are repeated byte for byte in
//! `lib/agent/codevalancheAgentErrorPresentation.ts` and in the Studio
//! bundles, so the transcript reads them in the reader's language.

/// The GGUF uses a model architecture or tokenizer the pinned engine has no code for.
pub(crate) const ARCHITECTURE_UNSUPPORTED: &str = "local_engine_model_architecture_unsupported";
/// The GGUF on disk is shorter than its header says, or a part of a split set is missing.
pub(crate) const FILE_INCOMPLETE: &str = "local_engine_model_file_incomplete";
/// The engine could not allocate the model's buffers.
pub(crate) const OUT_OF_MEMORY: &str = "local_engine_model_out_of_memory";

pub(crate) fn architecture_sentence(architecture: &str) -> String {
    format!(
        "This version of the local engine can't run this model's architecture ({architecture}). Choose another model, or wait for a Codevalanche update that supports it."
    )
}
pub(crate) const FILE_INCOMPLETE_SENTENCE: &str =
    "This model's file is incomplete or damaged, so the local engine could not load it. Download it again under Local Models, or choose another model.";
pub(crate) const OUT_OF_MEMORY_SENTENCE: &str =
    "This model needs more memory than this computer has free, so the local engine could not load it. Close other apps, or choose a smaller model.";

/// The specific refusal for a stderr tail, or `None` when it names no known cause.
pub(crate) fn classify(stderr: &str) -> Option<(&'static str, String)> {
    if let Some(name) = quoted_after(stderr, "unknown model architecture:")
        .or_else(|| quoted_after(stderr, "unknown pre-tokenizer type:"))
        .or_else(|| quoted_after(stderr, "unknown tokenizer:"))
    {
        return Some((ARCHITECTURE_UNSUPPORTED, architecture_sentence(&name)));
    }
    let lower = stderr.to_ascii_lowercase();
    const INCOMPLETE: &[&str] = &[
        "not within the file bounds",
        "model is corrupted or incomplete",
        "file is truncated",
        "unexpectedly reached end of file",
        "failed to read magic",
        "failed to read key-value pairs",
        "failed to read tensor info",
        "failed to read tensor data",
        "invalid split file",
        "failed to load gguf split",
        "corrupted split",
    ];
    if INCOMPLETE.iter().any(|needle| lower.contains(needle)) {
        return Some((FILE_INCOMPLETE, FILE_INCOMPLETE_SENTENCE.to_owned()));
    }
    // "fit params to free device memory" is llama.cpp's planner reporting that
    // the model did not load at all; it is not a memory shortage by itself.
    const MEMORY: &[&str] = &[
        "out of memory",
        "failed to allocate",
        "unable to allocate",
        "cudamalloc failed",
        "erroroutofdevicememory",
        "erroroutofhostmemory",
        "not enough memory",
    ];
    if MEMORY.iter().any(|needle| lower.contains(needle)) {
        return Some((OUT_OF_MEMORY, OUT_OF_MEMORY_SENTENCE.to_owned()));
    }
    None
}

/// `'name'` (or `"name"`) right after `marker`, trimmed and bounded, so a
/// path or a whole line never ends up in the sentence.
fn quoted_after(text: &str, marker: &str) -> Option<String> {
    let rest = &text[text.find(marker)? + marker.len()..];
    let rest = rest.trim_start();
    let quote = rest.chars().next().filter(|c| *c == '\'' || *c == '"')?;
    let inner = &rest[1..];
    let name = &inner[..inner.find(quote)?];
    let name = name.trim();
    (!name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
    .then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The tail Maintainer's engine wrote at 19:59:35Z for Qwen4-35B-A3B Q4_K_M
    /// (copied from his journal; the model path was already redacted there).
    const MAINTAINER_QWEN4: &str = "the engine host closed stdout before its startup line; stderr: 0.00.399.897 E llama_model_load_from_file_impl: failed to load model | 0.00.399.922 E common_fit_params: encountered an error while trying to fit params to free device memory: failed to load model | 0.00.638.874 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4' | 0.00.638.888 E llama_model_load_from_file_impl: failed to load model | 0.00.638.892 E cmn  common_init_: failed to load model '[redacted].gguf' | 0.00.638.900 E srv    load_model: failed to load model, '[redacted].gguf' | 0.00.638.906 I srv    operator(): operator(): cleaning up before exit... | 0.00.639.806 E srv  llama_server: exiting due to model loading error";

    #[test]
    fn cor_w_an_unknown_tokenizer_or_architecture_names_it() {
        let (code, message) = classify(MAINTAINER_QWEN4).expect("a known cause");
        assert_eq!(code, ARCHITECTURE_UNSUPPORTED);
        assert_eq!(
            message,
            "This version of the local engine can't run this model's architecture (qwen4). Choose another model, or wait for a Codevalanche update that supports it."
        );
        let (code, message) = classify("llama_model_load: error loading model: error loading model architecture: unknown model architecture: 'qwen5moe'").unwrap();
        assert_eq!(code, ARCHITECTURE_UNSUPPORTED);
        assert!(message.contains("(qwen5moe)"), "{message}");
    }

    #[test]
    fn cor_w_a_truncated_file_says_it_is_incomplete() {
        let tail = "llama_model_load: error loading model: tensor 'blk.12.ffn_down.weight' data is not within the file bounds, model is corrupted or incomplete | srv load_model: failed to load model";
        assert_eq!(classify(tail), Some((FILE_INCOMPLETE, FILE_INCOMPLETE_SENTENCE.to_owned())));
        assert_eq!(classify("gguf_init_from_file_impl: failed to read tensor info").map(|c| c.0), Some(FILE_INCOMPLETE));
    }

    #[test]
    fn cor_w_a_failed_allocation_says_memory_but_the_fit_planner_alone_does_not() {
        let tail = "ggml_backend_cuda_buffer_type_alloc_buffer: allocating 20480.00 MiB on device 0: cudaMalloc failed: out of memory | llama_model_load: error loading model: unable to allocate CUDA0 buffer";
        assert_eq!(classify(tail), Some((OUT_OF_MEMORY, OUT_OF_MEMORY_SENTENCE.to_owned())));
        assert_eq!(classify("common_fit_params: encountered an error while trying to fit params to free device memory: failed to load model"), None);
        assert_eq!(classify("codevalanche-engine-host bind failed on port 11541"), None);
    }

    #[test]
    fn cor_w_a_quoted_name_that_is_not_a_name_is_not_echoed() {
        assert_eq!(quoted_after("unknown model architecture: 'C:\\Users\\x\\m.gguf'", "unknown model architecture:"), None);
        assert_eq!(quoted_after("unknown model architecture: qwen4", "unknown model architecture:"), None);
    }
}

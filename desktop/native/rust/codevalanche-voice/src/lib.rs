//! Local voice arithmetic and inference. Every asset path is supplied by the host.
pub mod activity;
pub mod audio;
pub mod dialogue;
pub mod neural;
pub mod runtime;
pub mod speaker;
pub mod numbers;
pub mod synthesis;
pub mod transcription;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceError(pub String);
impl std::fmt::Display for VoiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}
impl std::error::Error for VoiceError {}
impl<R> From<ort::Error<R>> for VoiceError {
    fn from(error: ort::Error<R>) -> Self {
        Self(error.to_string())
    }
}
impl From<std::io::Error> for VoiceError {
    fn from(error: std::io::Error) -> Self {
        Self(error.to_string())
    }
}
impl From<serde_json::Error> for VoiceError {
    fn from(error: serde_json::Error) -> Self {
        Self(error.to_string())
    }
}
pub type Result<T> = std::result::Result<T, VoiceError>;
pub(crate) fn error(message: &str) -> VoiceError {
    VoiceError(message.into())
}
pub(crate) fn js_space(c: char) -> bool {
    c.is_whitespace() && c != '\u{0085}' || c == '\u{feff}'
}

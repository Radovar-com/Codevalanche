use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::OnceLock;
pub const REVISION: &str = "aafc6e32416a594460b32413efc49d7fe4ce6d46";
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    pub relative_path: String,
    /// Where it is downloaded from; empty for a file that ships inside the installer.
    #[serde(default)]
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Variant {
    pub id: String,
    pub label: String,
    pub summary: String,
    pub repo: String,
    pub file: String,
    pub size_bytes: u64,
    pub approximate_size_label: String,
    pub sha256: Option<String>,
    pub digest_status: String,
    pub language_notes: String,
    pub speed_note: String,
    pub recommended: bool,
}
fn data() -> &'static Value {
    static DATA: OnceLock<Value> = OnceLock::new();
    DATA.get_or_init(|| {
        serde_json::from_str(include_str!("catalog.json")).expect("compiled voice catalog")
    })
}
pub fn natural_assets() -> Value {
    data()["assets"].clone()
}
pub fn variants() -> Value {
    data()["variants"].clone()
}
/// The natural voice that ships inside the installer, so that it is there from
/// the first start, with no download and no question (owner, 11 Nov 2026: "I
/// want this voice to come in the package ... natural for the user and as
/// premium as it gets"). It is the same Supertonic 3 model as the download
/// above with every number stored on 16 bits instead of 32: 203 MB instead of
/// 401 MB, and, measured on the real engine with the same noise, a sound whose
/// correlation with the original is 0.997 to 0.9996. Made by
/// `scripts/voice/make-natural-voice-bundle.py`, which gives the same bytes
/// every time; the files unchanged by it (voices, tables, licences, the VAD)
/// have the digests of the download.
///
/// Since `-2` the bundle also carries the speaker model voice mode tells the
/// person's voice from other voices with (`speaker/campplus.onnx`, 15 MB, and
/// its licence note; `voice/neural.rs`). It only ever ships: a voice folder
/// downloaded by an older version has none, and voice mode then listens to
/// every voice, as before.
pub const BUNDLE: &str = "supertonic-3-fp16-2";
/// Its folder under the app's packaged resources.
pub fn bundled_root(resources: &std::path::Path) -> std::path::PathBuf {
    resources.join("voice").join("natural").join(BUNDLE)
}
pub fn bundled_assets() -> Vec<Asset> {
    serde_json::from_value(data()["bundle"]["assets"].clone())
        .expect("compiled bundled natural voice assets")
}
pub fn assets() -> Vec<Asset> {
    serde_json::from_value(natural_assets()).expect("compiled natural voice assets")
}
pub fn models() -> Vec<Variant> {
    serde_json::from_value(variants()).expect("compiled speech models")
}
pub fn voices() -> Value {
    serde_json::json!([{"id":"local:F1","displayName":"Natural — Female","language":"en-US"},{"id":"local:M1","displayName":"Natural — Male","language":"en-US"}])
}
#[cfg(test)]
mod bundle_tests {
    use super::{assets, bundled_assets, bundled_root, data, BUNDLE};

    #[test]
    fn the_bundled_voice_is_the_downloaded_one_file_for_file_with_smaller_models() {
        assert_eq!(data()["bundle"]["id"], BUNDLE);
        let (downloaded, bundled) = (assets(), bundled_assets());
        // The download's files in the download's order, then what only ships: the speaker model and its licence.
        assert_eq!(
            bundled.iter().map(|a| a.relative_path.as_str()).collect::<Vec<_>>(),
            downloaded
                .iter()
                .map(|a| a.relative_path.as_str())
                .chain(["speaker/campplus.onnx", "SPEAKER-LICENSE.txt"])
                .collect::<Vec<_>>()
        );
        assert_eq!(
            bundled[downloaded.len()].relative_path,
            super::super::neural::SPEAKER_MODEL,
            "the listener looks for the speaker model where the bundle puts it"
        );
        for only_shipped in &bundled[downloaded.len()..] {
            assert!(only_shipped.url.is_empty() && only_shipped.sha256.len() == 64);
        }
        for (was, is) in downloaded.iter().zip(&bundled) {
            assert_eq!(is.sha256.len(), 64, "{}", is.relative_path);
            assert!(is.url.is_empty(), "a bundled file is not downloaded");
            if was.relative_path.starts_with("onnx/") && was.relative_path.ends_with(".onnx") {
                assert!(
                    is.bytes < was.bytes && is.bytes * 2 > was.bytes,
                    "{}: about half",
                    is.relative_path
                );
                assert_ne!(is.sha256, was.sha256);
            } else {
                assert_eq!(
                    (is.bytes, &is.sha256),
                    (was.bytes, &was.sha256),
                    "{}",
                    is.relative_path
                );
            }
        }
        let total: u64 = bundled.iter().map(|a| a.bytes).sum();
        assert!(total < 225_000_000, "the bundle stays near 218 MB: {total}");
    }

    #[test]
    fn the_bundle_lives_under_the_packaged_resources() {
        let root = bundled_root(std::path::Path::new("resources"));
        assert_eq!(
            root,
            std::path::Path::new("resources")
                .join("voice")
                .join("natural")
                .join(BUNDLE)
        );
    }
}

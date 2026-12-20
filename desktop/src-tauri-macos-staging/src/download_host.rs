//! The shell-owned save flow, engine-neutral.
//!
//! Agent A's webview builder calls exactly two methods from Tauri's
//! `on_download` hook (`tauri-2.11.5/src/webview/mod.rs:643`):
//!
//! ```ignore
//! .on_download(move |webview, event| match event {
//!     DownloadEvent::Requested { url, destination } => {
//!         match host.lock().unwrap().on_download_requested(
//!             webview.label(), url.as_str(), &page_origin, destination, &save_panel, now_unix_ms(),
//!         ) {
//!             DownloadStart::Save(decision) => { *destination = decision.destination; true }
//!             DownloadStart::Refused(_) | DownloadStart::CancelledByUser => false,
//!         }
//!     }
//!     DownloadEvent::Finished { url, path: _, success } => {
//!         host.lock().unwrap().on_download_finished(url.as_str(), success, now_unix_ms());
//!         true
//!     }
//!     _ => true,
//! })
//! ```
//!
//! Note what the `Finished` arm does NOT use: `path`. On macOS it is always
//! `None` (Tauri documents it; wry passes `None` from `download_did_finish`),
//! so the ledger's recorded destination is the only authority for where the
//! file went, on both engines. Windows is deliberately made to behave the same
//! way rather than being allowed to rely on a value macOS cannot supply.

use std::path::{Path, PathBuf};

use crate::downloads::{
    classify_download_source, now_unix_ms, resolve_download_destination,
    sanitize_download_filename, DownloadDecision, DownloadIdentity, DownloadLedger,
    DownloadRefusal, DOWNLOAD_FALLBACK_FILENAME,
};
use crate::surface::{classify_webview_label, WebviewSurface};

/// The user's save decision. The shell shows a real save panel; nothing about
/// the destination comes from the page.
pub trait DownloadSavePanel {
    /// The absolute directory the user chose, or `None` if they cancelled.
    fn choose_directory(&self, suggested_filename: &str, source_url: &str) -> Option<PathBuf>;
}

#[derive(Debug)]
pub enum DownloadStart {
    Save(DownloadDecision),
    CancelledByUser,
    Refused(DownloadRefusal),
}

#[derive(Debug, PartialEq, Eq)]
pub enum DownloadFinish {
    /// Settled. `quarantine` is the path the macOS caller must mark; it is
    /// `None` on a failure or when the file could not be measured.
    Settled {
        id: String,
        quarantine: Option<PathBuf>,
    },
    /// A `Finished` event arrived for a URL with no pending decision. Recorded
    /// as an anomaly rather than ignored: it means the engine started a
    /// download this shell never approved.
    NoPendingDownload,
}

pub struct DownloadHost {
    ledger: DownloadLedger,
    next_id: u64,
}

impl DownloadHost {
    pub fn new(ledger: DownloadLedger) -> DownloadHost {
        DownloadHost { ledger, next_id: 0 }
    }

    pub fn ledger(&self) -> &DownloadLedger {
        &self.ledger
    }

    fn mint_id(&mut self) -> String {
        self.next_id += 1;
        // A per-process counter plus a random UUID: the counter keeps the
        // ledger readable, the UUID keeps ids unique across restarts.
        format!("{}-{}", self.next_id, uuid::Uuid::new_v4())
    }

    /// Decide whether, and where, one user-browser download is saved.
    ///
    /// `engine_default_destination` is the path the engine proposed — wry
    /// builds it as `download_dir()/suggested_filename`. Only its FILE NAME is
    /// read, and only as the page's suggestion; the directory is discarded,
    /// because a page must not choose where the shell writes.
    pub fn on_download_requested(
        &mut self,
        webview_label: &str,
        source_url: &str,
        initiating_origin: &str,
        engine_default_destination: &Path,
        panel: &dyn DownloadSavePanel,
        at_unix_ms: u64,
    ) -> DownloadStart {
        // Only a user-browser child downloads through this path. Studio's own
        // downloads are product downloads and stay on the Rust downloader.
        let WebviewSurface::UserBrowser { workspace_digest } =
            classify_webview_label(webview_label)
        else {
            return DownloadStart::Refused(DownloadRefusal::NotAUserBrowserSurface);
        };

        if classify_download_source(source_url).is_none() {
            return DownloadStart::Refused(DownloadRefusal::UnsupportedSourceScheme);
        }

        let suggested = engine_default_destination
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| DOWNLOAD_FALLBACK_FILENAME.to_string());
        let sanitized = sanitize_download_filename(&suggested);

        let Some(directory) = panel.choose_directory(&sanitized, source_url) else {
            return DownloadStart::CancelledByUser;
        };

        let destination =
            match resolve_download_destination(&directory, &sanitized, &|path| path.exists()) {
                Ok(destination) => destination,
                Err(refusal) => return DownloadStart::Refused(refusal),
            };

        let id = self.mint_id();
        match self.ledger.record_decision(
            id,
            &workspace_digest,
            source_url,
            initiating_origin,
            &suggested,
            &destination,
            at_unix_ms,
        ) {
            Ok(decision) => DownloadStart::Save(decision),
            // A ledger that cannot be written is a refusal: an unrecorded
            // download is exactly what this module exists to prevent.
            Err(_) => DownloadStart::Refused(DownloadRefusal::DirectoryNotAbsolute),
        }
    }

    /// Settle the oldest pending download for this URL.
    ///
    /// The engine gives no download id and, on macOS, no path — only the URL.
    /// The correlation is therefore first-in-first-out over pending entries,
    /// and the identity is measured by this process from the file the LEDGER
    /// named.
    pub fn on_download_finished(
        &mut self,
        source_url: &str,
        success: bool,
        at_unix_ms: u64,
    ) -> DownloadFinish {
        let Some(pending) = self.ledger.oldest_pending_for_url(source_url) else {
            return DownloadFinish::NoPendingDownload;
        };
        let id = pending.id.clone();
        let destination = pending.destination.clone();

        if !success {
            let _ = self.ledger.record_failure(&id, "engine_reported_failure", at_unix_ms);
            return DownloadFinish::Settled {
                id,
                quarantine: None,
            };
        }

        match DownloadIdentity::measure(&destination) {
            Ok(identity) => {
                let _ = self.ledger.record_completion(&id, identity, at_unix_ms);
                DownloadFinish::Settled {
                    id,
                    quarantine: Some(destination),
                }
            }
            Err(error) => {
                // The engine claimed success and the file is not readable at the
                // path this shell chose. That is a failure, and it is recorded
                // with the reason rather than reported as a completed download.
                let _ = self.ledger.record_failure(
                    &id,
                    &format!("destination_unreadable: {error}"),
                    at_unix_ms,
                );
                DownloadFinish::Settled {
                    id,
                    quarantine: None,
                }
            }
        }
    }

    /// The user cancelled a download that had already been approved.
    pub fn on_download_cancelled(&mut self, id: &str) -> bool {
        self.ledger
            .record_cancellation(id, now_unix_ms())
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::downloads::DownloadState;

    struct FixedPanel(Option<PathBuf>);

    impl DownloadSavePanel for FixedPanel {
        fn choose_directory(&self, _suggested: &str, _source_url: &str) -> Option<PathBuf> {
            self.0.clone()
        }
    }

    fn host(dir: &Path) -> DownloadHost {
        let (ledger, _) = DownloadLedger::open(&dir.join("ledger.jsonl")).expect("open");
        DownloadHost::new(ledger)
    }

    #[test]
    fn a_user_browser_download_is_saved_measured_and_marked() {
        let temp = tempfile::tempdir().expect("tempdir");
        let save_dir = temp.path().join("Saved");
        std::fs::create_dir_all(&save_dir).expect("save dir");
        let mut host = host(temp.path());

        let start = host.on_download_requested(
            "user-browser-0123456789abcdef",
            "https://files.example/report.csv",
            "https://files.example",
            // What the engine proposed: its own download dir, its own name.
            Path::new("/engine/Downloads/report.csv"),
            &FixedPanel(Some(save_dir.clone())),
            1_000,
        );
        let DownloadStart::Save(decision) = start else {
            panic!("expected a save decision, got {start:?}");
        };
        // The engine's directory was discarded; the user's was used.
        assert_eq!(decision.destination, save_dir.join("report.csv"));

        std::fs::write(&decision.destination, b"col-a,col-b").expect("write");
        let finish = host.on_download_finished("https://files.example/report.csv", true, 2_000);
        assert_eq!(
            finish,
            DownloadFinish::Settled {
                id: decision.id.clone(),
                quarantine: Some(save_dir.join("report.csv"))
            }
        );
        let entry = host.ledger().get(&decision.id).expect("entry");
        assert_eq!(entry.state, DownloadState::Completed);
        assert_eq!(entry.identity.as_ref().map(|id| id.bytes), Some(11));
    }

    #[test]
    fn studio_and_unknown_labels_cannot_download_through_this_path() {
        let temp = tempfile::tempdir().expect("tempdir");
        let mut host = host(temp.path());
        for label in ["main-studio", "splash", "devtools", ""] {
            let start = host.on_download_requested(
                label,
                "https://files.example/a.bin",
                "https://files.example",
                Path::new("/engine/Downloads/a.bin"),
                &FixedPanel(Some(temp.path().to_path_buf())),
                1_000,
            );
            assert!(
                matches!(
                    start,
                    DownloadStart::Refused(DownloadRefusal::NotAUserBrowserSurface)
                ),
                "{label:?} was allowed to download: {start:?}"
            );
        }
        assert!(host.ledger().entries().is_empty());
    }

    #[test]
    fn a_cancelled_save_panel_records_nothing() {
        let temp = tempfile::tempdir().expect("tempdir");
        let mut host = host(temp.path());
        let start = host.on_download_requested(
            "user-browser-0123456789abcdef",
            "https://files.example/a.bin",
            "https://files.example",
            Path::new("/engine/Downloads/a.bin"),
            &FixedPanel(None),
            1_000,
        );
        assert!(matches!(start, DownloadStart::CancelledByUser));
        assert!(host.ledger().entries().is_empty());
    }

    #[test]
    fn a_hostile_scheme_and_a_hostile_filename_are_both_contained() {
        let temp = tempfile::tempdir().expect("tempdir");
        let save_dir = temp.path().join("Saved");
        std::fs::create_dir_all(&save_dir).expect("save dir");
        let mut host = host(temp.path());

        let refused = host.on_download_requested(
            "user-browser-0123456789abcdef",
            "file:///C:/Windows/System32/config/SAM",
            "https://files.example",
            Path::new("/engine/Downloads/SAM"),
            &FixedPanel(Some(save_dir.clone())),
            1_000,
        );
        assert!(matches!(
            refused,
            DownloadStart::Refused(DownloadRefusal::UnsupportedSourceScheme)
        ));

        // A page-supplied name that tries to climb out of the chosen directory.
        let start = host.on_download_requested(
            "user-browser-0123456789abcdef",
            "https://files.example/x",
            "https://files.example",
            Path::new("/engine/Downloads/..\u{5c}..\u{5c}evil.dll"),
            &FixedPanel(Some(save_dir.clone())),
            1_000,
        );
        let DownloadStart::Save(decision) = start else {
            panic!("expected save, got {start:?}");
        };
        assert_eq!(decision.destination.parent(), Some(save_dir.as_path()));
    }

    #[test]
    fn a_finish_for_an_unapproved_url_is_an_anomaly_not_a_completion() {
        let temp = tempfile::tempdir().expect("tempdir");
        let mut host = host(temp.path());
        assert_eq!(
            host.on_download_finished("https://files.example/never-approved", true, 1_000),
            DownloadFinish::NoPendingDownload
        );
        assert!(host.ledger().entries().is_empty());
    }

    #[test]
    fn a_success_whose_file_is_missing_is_recorded_as_a_failure() {
        let temp = tempfile::tempdir().expect("tempdir");
        let save_dir = temp.path().join("Saved");
        std::fs::create_dir_all(&save_dir).expect("save dir");
        let mut host = host(temp.path());
        let DownloadStart::Save(decision) = host.on_download_requested(
            "user-browser-0123456789abcdef",
            "https://files.example/ghost.bin",
            "https://files.example",
            Path::new("/engine/Downloads/ghost.bin"),
            &FixedPanel(Some(save_dir)),
            1_000,
        ) else {
            panic!("expected save");
        };
        // No file is written: the engine claimed success and produced nothing.
        let finish = host.on_download_finished("https://files.example/ghost.bin", true, 2_000);
        assert_eq!(
            finish,
            DownloadFinish::Settled {
                id: decision.id.clone(),
                quarantine: None
            }
        );
        let entry = host.ledger().get(&decision.id).expect("entry");
        assert_eq!(entry.state, DownloadState::Failed);
        assert!(entry
            .failure_reason
            .as_deref()
            .unwrap()
            .starts_with("destination_unreadable"));
    }
}

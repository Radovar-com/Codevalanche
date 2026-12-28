//! A background close keeps the same Studio, its WebView and the event loop.
//! The existing power observer can redraw an idle icon without closing anything.
use super::{feature_disabled, languages::Language, tray, FEATURE_TRAY_ICON};
use crate::commands::{
    authorities::{app_shell, RegisteredAuthorities},
    ShellState,
};
use crate::window::{close_gate::StudioCloseGate, teardown};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::{AppHandle, Manager, Runtime, Window};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

/// A local tap destination, never passed to Studio as a URL.
pub(crate) const BACKGROUND_NOTICE: &str = "show-background-studio";

pub(crate) struct Background {
    pub(crate) hidden: Arc<AtomicBool>,
    started_at: i64,
    settings: PathBuf,
    present: app_shell::NotificationPresenter,
}

impl Background {
    pub(crate) fn new(settings: PathBuf, present: app_shell::NotificationPresenter) -> Self {
        Self {
            hidden: Arc::new(AtomicBool::new(false)),
            started_at: OffsetDateTime::now_utc().unix_timestamp(),
            settings,
            present,
        }
    }

    fn announce_once(&self, profile: &Path) {
        let marker = profile.join("tray-background-notice-v1");
        if marker.exists() || !self.hidden.load(Ordering::Acquire) {
            return;
        }
        let prefs = app_shell::read_notification_settings(&self.settings);
        if !prefs.enabled || !prefs.system_notifications {
            return;
        }
        let words = app_shell::read_ui_locale(&self.settings)
            .as_deref()
            .and_then(Language::read)
            .map_or_else(super::words::system_tray_words, Language::tray);
        if self.hidden.load(Ordering::Acquire)
            && codevalanche_fs_journal::atomic::create_new_file(&marker, b"").is_ok()
        {
            let _ = (self.present)("Codevalanche", words.background, Some(BACKGROUND_NOTICE));
        }
    }
}

fn reachable<R: Runtime>(app: &AppHandle<R>, profile: &Path) -> bool {
    // AppIndicator creation succeeds even on Linux desktops with no tray host.
    !cfg!(target_os = "linux")
        && app
            .try_state::<tray::TrayActivity>()
            .is_some_and(|tray| tray.has_icon())
        && app.tray_by_id(tray::TRAY_ID).is_some()
        && !feature_disabled(profile, FEATURE_TRAY_ICON)
}

fn waiting(status: &str) -> bool {
    matches!(
        status,
        "waiting_approval" | "waiting_remote_approval" | "waiting_user_input"
    )
}

/// The first run commit can precede its power observation. Do not treat
/// unfinished history from an earlier process as evidence of a new worker.
fn journal_active(state: &serde_json::Value, started_at: i64) -> bool {
    let Some(status) = state["status"].as_str() else {
        return false;
    };
    waiting(status)
        || (matches!(status, "running" | "running_external_agent")
            && state["startedAt"]
                .as_str()
                .and_then(|date| OffsetDateTime::parse(date, &Rfc3339).ok())
                .is_some_and(|date| date.unix_timestamp() >= started_at))
}

/// A pending request can outlive the renderer's power lease. Read only the
/// in-memory status headers when the power snapshot would otherwise be idle.
fn journal_agents(started_at: i64) -> usize {
    let Some(journal) = crate::native_composition::agents::composed_journal() else {
        return 0;
    };
    let mut count = 0;
    let read = journal.for_each_listed_run_header(|state| {
        if journal_active(state, started_at) {
            count += 1;
        }
    });
    if read.is_ok() {
        count
    } else {
        0
    }
}

/// Called after hide_and_confirm, before the close gate sends a question.
pub(crate) fn hold<R: Runtime>(window: &Window<R>) -> bool {
    let app = window.app_handle();
    let (Some(gate), Some(host), Some(shell)) = (
        app.try_state::<StudioCloseGate>(),
        app.try_state::<RegisteredAuthorities>(),
        app.try_state::<ShellState>(),
    ) else {
        return false;
    };
    let available = reachable(app, &shell.user_data_path);
    let active = match host.observed_agents() {
        0 if available => journal_agents(host.background.started_at),
        count => count,
    };
    let hide = gate.close_to_tray(active, available, teardown::session_is_ending());
    host.background.hidden.store(hide, Ordering::Release);
    if hide {
        let background = host.background.clone();
        let profile = shell.user_data_path.clone();
        tauri::async_runtime::spawn_blocking(move || background.announce_once(&profile));
    }
    hide
}

pub(crate) fn returned<R: Runtime>(app: &AppHandle<R>) {
    if let Some(host) = app.try_state::<RegisteredAuthorities>() {
        host.background.hidden.store(false, Ordering::Release);
    }
}

/// A disabled or lost tray cannot strand the live Studio off screen. This
/// runs on the existing reconciliation callback, including on an idle count.
pub(super) fn check_reachable<R: Runtime>(app: &AppHandle<R>) {
    if app
        .try_state::<RegisteredAuthorities>()
        .is_some_and(|host| host.background.hidden.load(Ordering::Acquire))
        && !app
            .try_state::<ShellState>()
            .is_some_and(|shell| reachable(app, &shell.user_data_path))
        && !teardown::session_is_ending()
    {
        super::show_studio(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn background_waiting_counts_attention_but_never_a_terminal_status() {
        for status in [
            "waiting_approval",
            "waiting_remote_approval",
            "waiting_user_input",
        ] {
            assert!(waiting(status));
        }
        for status in ["finished", "failed", "cancelled", "interrupted", ""] {
            assert!(!waiting(status));
        }
    }

    #[test]
    fn background_before_the_first_power_observation_excludes_old_runs() {
        let header =
            |status| serde_json::json!({"status":status, "startedAt":"2026-12-27T01:02:03.456Z"});
        let start = OffsetDateTime::parse("2026-12-27T01:02:03Z", &Rfc3339)
            .unwrap()
            .unix_timestamp();
        assert!(journal_active(&header("running"), start));
        assert!(!journal_active(&header("running"), start + 1));
        assert!(!journal_active(&header("finished"), start));
        assert!(journal_active(&header("waiting_user_input"), start + 1));
    }

    #[test]
    fn background_notice_is_once_per_profile_even_across_restarts_and_respects_mute() {
        let profile = tempfile::tempdir().unwrap();
        let settings = profile.path().join("settings.json");
        let count = Arc::new(AtomicUsize::new(0));
        let shown = count.clone();
        let present: app_shell::NotificationPresenter = Arc::new(move |_, body, target| {
            assert_eq!(target, Some(BACKGROUND_NOTICE));
            assert!(!body.trim().is_empty());
            shown.fetch_add(1, Ordering::Relaxed);
            Ok(())
        });
        let hide = || {
            let background = Background::new(settings.clone(), present.clone());
            background.announce_once(profile.path());
            background.hidden.store(true, Ordering::Release);
            background.announce_once(profile.path());
            background.announce_once(profile.path());
        };
        std::fs::write(&settings, r#"{"notifications":{"enabled":false}}"#).unwrap();
        hide();
        assert_eq!(count.load(Ordering::Relaxed), 0);
        std::fs::write(&settings, "{}").unwrap();
        hide();
        hide();
        assert_eq!(count.load(Ordering::Relaxed), 1);
    }
}

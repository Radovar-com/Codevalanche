//! The desktop HTTP route domains. The native host answers them through its
//! kernel session; the desktop shell calls the same functions in-process after
//! its own session and route checks. Every function returns the host frame.

pub mod containment;
pub mod desktop_health;
pub mod desktop_third_party_notices;
pub mod desktop_visual_frame;
pub mod feature_flags;
pub mod studio_app_ui_state;

use serde_json::Value;
use std::path::Path;

pub fn visual_frame() -> Value {
    desktop_visual_frame::handle()
}

pub fn page_frame() -> Value {
    desktop_visual_frame::frame_response(include_str!("desktop_page_frame.html"))
}

pub fn health(now: &str, journal: &str) -> Value {
    desktop_health::handle(now, journal)
}

pub fn third_party_notices(cwd: &Path, res: Option<&str>) -> Value {
    desktop_third_party_notices::read(cwd, res)
}

pub fn feature_flags_get(
    path: Option<&Path>,
    env_override: Option<&str>,
    remote_disabled: bool,
) -> Value {
    feature_flags::handle(path, env_override, remote_disabled, "GET", "")
}

/// The tenant and user are the UTF-16 units of the signed claims strings.
pub fn studio_app_ui_state_get(root: &Path, tenant: &[u16], user: &[u16], now: &str) -> Value {
    studio_app_ui_state::handle(
        root,
        tenant,
        user,
        "GET",
        "",
        now,
        studio_app_ui_state::WritePathState::default(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("route-domains-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn visual_frame_is_the_fixed_document_with_its_own_policy() {
        let frame = visual_frame();
        assert_eq!(frame, desktop_visual_frame::handle());
        assert!(frame["body"]
            .as_str()
            .unwrap()
            .starts_with("<!doctype html>"));
        assert_eq!(frame["headers"]["Content-Type"], "text/html; charset=utf-8");
        assert!(frame["headers"]["Content-Security-Policy"]
            .as_str()
            .unwrap()
            .contains("sandbox allow-scripts"));
    }

    #[test]
    fn health_embeds_time_and_journal_as_json_strings() {
        let frame = health("2026-10-28T09:00:00.000Z", "not_configured");
        let body: Value = serde_json::from_str(frame["bodyJson"].as_str().unwrap()).unwrap();
        assert_eq!(
            body,
            json!({"ok":true,"status":"pass","timestamp":"2026-10-28T09:00:00.000Z","readiness":{"agentJournal":"not_configured"},"checks":[{"name":"process","status":"pass"}]})
        );
    }

    #[test]
    fn third_party_notices_reads_the_build_info_or_packaged_copy_or_answers_404() {
        let scratch = Scratch::new("notices");
        let missing = json!({"status":404,"error":"third_party_notices_unavailable"});
        assert_eq!(third_party_notices(&scratch.0, None), missing);
        let build_info = scratch.0.join("desktop/src-tauri/build-info");
        fs::create_dir_all(&build_info).unwrap();
        fs::write(build_info.join("THIRD-PARTY-NOTICES.txt"), b"notice\n").unwrap();
        assert_eq!(
            third_party_notices(&scratch.0, None),
            json!({"status":200,"bodyBase64":"bm90aWNlCg=="})
        );
        // A packaged resources path is the only candidate once it is set.
        assert_eq!(
            third_party_notices(&scratch.0, Some("installed/resources")),
            missing
        );
        fs::create_dir_all(scratch.0.join("installed")).unwrap();
        fs::write(
            scratch.0.join("installed/THIRD-PARTY-NOTICES.txt"),
            b"packaged",
        )
        .unwrap();
        assert_eq!(
            third_party_notices(&scratch.0, Some("installed/resources")),
            json!({"status":200,"bodyBase64":"cGFja2FnZWQ="})
        );
    }

    #[test]
    fn feature_flags_get_uses_the_compiled_defaults_without_a_document() {
        let frame = feature_flags_get(None, None, false);
        assert_eq!(frame, feature_flags::handle(None, None, false, "GET", ""));
        assert_eq!(frame["status"], 200);
        let enabled: Value =
            serde_json::from_str(frame["remoteEnabledBodyJson"].as_str().unwrap()).unwrap();
        let disabled: Value =
            serde_json::from_str(frame["remoteDisabledBodyJson"].as_str().unwrap()).unwrap();
        assert_eq!(enabled["ok"], true);
        assert_ne!(enabled, disabled);
    }

    #[test]
    fn studio_app_ui_state_get_answers_defaults_without_creating_storage() {
        let scratch = Scratch::new("studio");
        let tenant: Vec<u16> = "tenant".encode_utf16().collect();
        let user: Vec<u16> = "user".encode_utf16().collect();
        let frame = studio_app_ui_state_get(&scratch.0, &tenant, &user, "2026-10-28T09:00:00.000Z");
        assert_eq!(frame["status"], 200);
        assert_eq!(frame["noStore"], true);
        let body: Value = serde_json::from_str(frame["bodyJson"].as_str().unwrap()).unwrap();
        assert_eq!(body["studioUiState"]["tenantId"], "tenant");
        assert_eq!(
            body["studioUiState"]["updatedAt"],
            "2026-10-28T09:00:00.000Z"
        );
        assert!(!scratch.0.join(".creator-private").exists());
    }

    #[test]
    fn containment_refusal_keeps_the_host_wire_spelling() {
        let refusal = codevalanche_contained_fs::Refusal::PathEscapesRoot {
            resolved: "/outside".into(),
        };
        let error = containment::fs_error("a/b", &refusal);
        assert_eq!(error.path.as_deref(), Some("a/b"));
        assert_eq!(
            containment::format_atomic_containment_refusal("a/b", &refusal),
            format!("fs/{}: {}", error.code.as_str(), error.detail)
        );
        assert!(error
            .detail
            .starts_with("`a/b` is not contained by the session root: "));
    }
}

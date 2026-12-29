//! Tauri command adapters for the four platform methods: `appIcon.set`,
//! `computerUsePip`, `getBuildInfo` and `windowMaterial.set`.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostPlatformSchemas.ts`.
//!
//! Three of the four delegate to an injected authority. The fourth — the app
//! icon PREFERENCE — is pure persistence: a two-field JSON file under the user
//! data root, written tmp-then-rename. That is small enough to own in Rust, and
//! `AppIconStore` below is that reimplementation. Its on-disk shape is
//! byte-identical to `writeCodevalancheDesktopAppIconPreference` in
//! `app-icon.cjs` — two-space JSON, trailing newline — and the round-trip is
//! proven in `tests/app_icon_store_roundtrip.rs` against a fixture the CURRENT
//! `.cjs` implementation produced, not against a fixture this file wrote.
//!
//! Applying the icon (nativeImage, the Windows AppUserModelID, shortcut
//! reconciliation) stays with the shell authority. Only the preference moves.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::validation::{empty_request, enum_field, exact_object, Checked, Refusal};

pub const PATHS: &[&str] = &[
    "appIcon.get",
    "appIcon.set",
    "appIcon.setBadge",
    "computerUsePip",
    "getBuildInfo",
    "windowMaterial.set",
];

pub(super) const REQUEST_INVALID: &str = "platform_request_invalid";
pub(super) const MAX_BADGE: u64 = 1_000_000;
const PIP_REQUEST_INVALID: &str = "computer_use_pip_request_invalid";
pub(super) const RESULT_INVALID: &str = "platform_result_invalid";

pub const APP_ICON_IDS: &[&str] = &["default", "light", "blue", "midnight"];
/// Every native surface an icon apply may name. Names only — a path here would
/// leak where the icons live, which is what the `iconPath` ban exists for.
pub const ICON_SURFACES: &[&str] = &["window", "taskbar", "shortcut", "dock"];
pub(super) const MAX_ICON_SURFACES: usize = 8;
const PIP_ACTIONS: &[&str] = &["show", "hide", "focus"];
const MATERIALS: &[&str] = &["opaque", "translucent"];
const MAX_WORKSPACE_ID: usize = 160;
const MAX_SESSION_ID: usize = 240;
const MAX_PIP_URL: usize = 2_048;

pub trait PlatformAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

fn is_identifier(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

/// The PiP url must be the local loopback surface and nothing else. A remote
/// origin here would put an attacker-chosen page inside a Codevalanche window.
fn is_loopback_http_url(value: &str) -> bool {
    if value.len() > MAX_PIP_URL || value.contains('#') || value.contains('@') {
        return false;
    }
    value.starts_with("http://127.0.0.1")
        || value.starts_with("http://localhost:")
        || value == "http://localhost"
}

fn is_lower_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value[1..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "appIcon.setBadge" => {
            let object = exact_object(request, &["count"], &[], REQUEST_INVALID)?;
            match object.get("count").and_then(Value::as_u64) {
                Some(count) if count <= MAX_BADGE => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        "appIcon.get" | "getBuildInfo" => empty_request(request, REQUEST_INVALID),
        "appIcon.set" => {
            let object = exact_object(request, &["iconId"], &[], REQUEST_INVALID)?;
            enum_field(object, "iconId", APP_ICON_IDS, REQUEST_INVALID)?;
            // A PATH never crosses this bridge: main resolves the icon file
            // itself, so a compromised renderer cannot aim `nativeImage` at an
            // arbitrary location on disk.
            if object.contains_key("iconPath") || object.contains_key("path") {
                return Err(Refusal(REQUEST_INVALID));
            }
            Ok(())
        }
        "windowMaterial.set" => {
            let object = exact_object(
                request,
                &["material", "backgroundColor"],
                &[],
                REQUEST_INVALID,
            )?;
            enum_field(object, "material", MATERIALS, REQUEST_INVALID)?;
            match object.get("backgroundColor").and_then(Value::as_str) {
                Some(color) if is_lower_hex_color(color) => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        "computerUsePip" => {
            let object = exact_object(
                request,
                &["workspaceId", "action", "url", "sessionId", "updatedAt"],
                &[],
                PIP_REQUEST_INVALID,
            )?;
            match object.get("workspaceId").and_then(Value::as_str) {
                Some(workspace) if is_identifier(workspace, MAX_WORKSPACE_ID) => {}
                _ => return Err(Refusal(PIP_REQUEST_INVALID)),
            }
            enum_field(object, "action", PIP_ACTIONS, PIP_REQUEST_INVALID)?;
            match object.get("url").and_then(Value::as_str) {
                Some(url) if is_loopback_http_url(url) => {}
                _ => return Err(Refusal(PIP_REQUEST_INVALID)),
            }
            match object.get("sessionId").and_then(Value::as_str) {
                Some(session) if is_identifier(session, MAX_SESSION_ID) => {}
                _ => return Err(Refusal(PIP_REQUEST_INVALID)),
            }
            match object.get("updatedAt").and_then(Value::as_str) {
                Some(stamp) if super::validation::is_exact_utc_timestamp(stamp) => Ok(()),
                _ => Err(Refusal(PIP_REQUEST_INVALID)),
            }
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    match path {
        "appIcon.setBadge" => {
            if object.get("ok").and_then(Value::as_bool) == Some(false) {
                exact_object(response, &["ok", "error"], &[], RESULT_INVALID)?;
                return if object.get("error").and_then(Value::as_str).is_some() { Ok(()) } else { Err(Refusal(RESULT_INVALID)) };
            }
            exact_object(response, &["ok", "count", "applied"], &[], RESULT_INVALID)?;
            if object.get("ok").and_then(Value::as_bool) == Some(true)
                && object.get("applied").and_then(Value::as_bool) == Some(true)
                && object.get("count").and_then(Value::as_u64).is_some_and(|count| count <= MAX_BADGE) { Ok(()) }
            else { Err(Refusal(RESULT_INVALID)) }
        }
        "appIcon.get" | "appIcon.set" => {
            match object.get("iconId").and_then(Value::as_str) {
                Some(icon_id) if APP_ICON_IDS.contains(&icon_id) => {}
                _ => return Err(Refusal(RESULT_INVALID)),
            }
            // The answer states an id, never a resolved file path: a path here
            // would tell a renderer where the icons live.
            if object.contains_key("iconPath") || object.contains_key("path") {
                return Err(Refusal(RESULT_INVALID));
            }
            if path == "appIcon.get" {
                return Ok(());
            }
            // `appIcon.set` has a SHAPE, and the renderer's own guard
            // (`isCodevalancheDesktopHostAppIconSetResult`) rejects anything
            // else outright. Before item 19 this authority answered
            // `{ ok, iconId }`, which that guard refuses — so even a
            // successful save read as a failed one. Checked here so the two
            // sides cannot drift again.
            //
            // A surface list is names only: `["window", "taskbar"]`. A path in
            // one of these would leak the same thing `iconPath` would.
            let surfaces = |key: &str| -> Checked<()> {
                let entries = object
                    .get(key)
                    .and_then(Value::as_array)
                    .ok_or(Refusal(RESULT_INVALID))?;
                if entries.len() > MAX_ICON_SURFACES {
                    return Err(Refusal(RESULT_INVALID));
                }
                for entry in entries {
                    match entry.as_str() {
                        Some(name) if ICON_SURFACES.contains(&name) => {}
                        _ => return Err(Refusal(RESULT_INVALID)),
                    }
                }
                Ok(())
            };
            match object.get("ok").and_then(Value::as_bool) {
                Some(true) => {
                    exact_object(
                        response,
                        &["ok", "iconId", "persisted", "applied", "skipped"],
                        &[],
                        RESULT_INVALID,
                    )?;
                    // A success that did not persist is not a success: the next
                    // launch would forget the selection the user just made.
                    if object.get("persisted").and_then(Value::as_bool) != Some(true) {
                        return Err(Refusal(RESULT_INVALID));
                    }
                    surfaces("applied")?;
                    surfaces("skipped")
                }
                Some(false) => {
                    match object.get("error").and_then(Value::as_str) {
                        Some("unauthorized_sender") => {
                            exact_object(response, &["ok", "iconId", "error"], &[], RESULT_INVALID)?;
                            // The refusal carries no state at all, so a rejected
                            // caller learns nothing about the current icon.
                            if object.get("iconId").and_then(Value::as_str) != Some("default") {
                                return Err(Refusal(RESULT_INVALID));
                            }
                            Ok(())
                        }
                        Some("app_icon_persistence_failed") => {
                            exact_object(
                                response,
                                &["ok", "iconId", "persisted", "applied", "skipped", "error"],
                                &[],
                                RESULT_INVALID,
                            )?;
                            if object.get("persisted").and_then(Value::as_bool) != Some(false) {
                                return Err(Refusal(RESULT_INVALID));
                            }
                            surfaces("applied")?;
                            surfaces("skipped")
                        }
                        Some("app_icon_apply_failed") => {
                            exact_object(
                                response,
                                &[
                                    "ok",
                                    "iconId",
                                    "persisted",
                                    "applied",
                                    "skipped",
                                    "error",
                                    "rollback",
                                ],
                                &[],
                                RESULT_INVALID,
                            )?;
                            surfaces("applied")?;
                            surfaces("skipped")?;
                            let rollback = object
                                .get("rollback")
                                .and_then(Value::as_object)
                                .ok_or(Refusal(RESULT_INVALID))?;
                            // Both halves stated, so the renderer can say what
                            // the running app is actually wearing.
                            if rollback.len() != 2
                                || !rollback.get("persisted").is_some_and(Value::is_boolean)
                                || !rollback.get("applied").is_some_and(Value::is_boolean)
                            {
                                return Err(Refusal(RESULT_INVALID));
                            }
                            Ok(())
                        }
                        _ => Err(Refusal(RESULT_INVALID)),
                    }
                }
                None => Err(Refusal(RESULT_INVALID)),
            }
        }
        "getBuildInfo" => {
            if object.contains_key("ok") {
                return Ok(());
            }
            for key in [
                "appName",
                "version",
                "commit",
                "buildLabel",
                "channel",
                "generatedAt",
            ] {
                if !object.get(key).is_some_and(Value::is_string) {
                    return Err(Refusal(RESULT_INVALID));
                }
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub fn dispatch<A: PlatformAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refusal.to_value();
    }
    let response = authority.invoke(path, request);
    match validate_response(path, &response) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

/// The app-icon preference file, reimplemented in Rust with the same on-disk
/// shape `app-icon.cjs` writes.
///
/// A missing, unreadable or corrupt file is deliberately NOT an error surface:
/// the icon is cosmetic, and refusing to launch over a truncated preference
/// would be worse than quietly wearing the shipped tile. That is the `.cjs`
/// behaviour and it is preserved exactly.
pub struct AppIconStore {
    user_data_path: PathBuf,
}

impl AppIconStore {
    pub fn new(user_data_path: impl Into<PathBuf>) -> Self {
        Self {
            user_data_path: user_data_path.into(),
        }
    }

    /// `<userData>/appearance/app-icon.json`.
    pub fn store_path(&self) -> PathBuf {
        self.user_data_path.join("appearance").join("app-icon.json")
    }

    pub fn read(&self) -> &'static str {
        let Ok(raw) = fs::read_to_string(self.store_path()) else {
            return "default";
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            return "default";
        };
        normalize_icon_id(parsed.get("iconId").and_then(Value::as_str))
    }

    /// tmp-then-rename, exactly like the `.cjs` writer: a reader sees the
    /// previous preference or the new one, never a truncated file.
    pub fn write(&self, icon_id: &str) -> io::Result<&'static str> {
        let normalized = normalize_icon_id(Some(icon_id));
        let target = self.store_path();
        // Two-space JSON with a trailing newline: byte-identical to
        // `JSON.stringify({ iconId }, null, 2)` plus a newline.
        let body = format!("{{\n  \"iconId\": \"{normalized}\"\n}}\n");
        codevalanche_fs_journal::atomic::replace_file(&target, body.as_bytes()).map_err(io::Error::other)?;
        Ok(normalized)
    }
}

/// The `.cjs` normalizer: anything outside the catalog is the shipped tile.
pub fn normalize_icon_id(value: Option<&str>) -> &'static str {
    match value {
        Some("light") => "light",
        Some("blue") => "blue",
        Some("midnight") => "midnight",
        _ => "default",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    struct StubAuthority(Value);

    impl PlatformAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    #[test]
    fn the_adapter_covers_every_platform_method() {
        assert_eq!(PATHS.len(), 6);
    }

    #[test]
    fn an_icon_id_crosses_the_bridge_and_a_path_never_does() {
        assert!(validate_request("appIcon.set", &json!({ "iconId": "midnight" })).is_ok());
        for hostile in [
            json!({ "iconId": "custom" }),
            json!({ "iconId": "default", "iconPath": "C:\\evil.ico" }),
            json!({ "iconId": "default", "path": "C:\\evil.ico" }),
            json!({}),
        ] {
            assert!(
                validate_request("appIcon.set", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
        let leaking =
            json!({ "ok": true, "iconId": "light", "iconPath": "C:\\app\\icons\\light.ico" });
        assert_eq!(
            dispatch(
                &StubAuthority(leaking),
                "appIcon.set",
                &json!({ "iconId": "light" })
            )["ok"],
            json!(false)
        );
    }

    #[test]
    fn the_pip_window_can_only_be_pointed_at_loopback() {
        let honest = json!({
            "workspaceId": "ws_1", "action": "show",
            "url": "http://127.0.0.1:11500/computer-use",
            "sessionId": "sess_1", "updatedAt": "2026-08-30T09:00:00.000Z"
        });
        assert!(validate_request("computerUsePip", &honest).is_ok());
        for key_value in [
            ("url", json!("https://evil.example/page")),
            ("url", json!("http://127.0.0.1@evil.example/")),
            ("url", json!("file:///C:/Windows")),
            ("action", json!("navigate")),
            ("workspaceId", json!("ws/1")),
            ("updatedAt", json!("2026-08-30 09:00:00")),
        ] {
            let mut hostile = honest.clone();
            hostile[key_value.0] = key_value.1.clone();
            assert!(
                validate_request("computerUsePip", &hostile).is_err(),
                "accepted {} = {}",
                key_value.0,
                key_value.1
            );
        }
    }

    #[test]
    fn window_material_takes_a_closed_pair() {
        assert!(validate_request(
            "windowMaterial.set",
            &json!({ "material": "translucent", "backgroundColor": "#101014" })
        )
        .is_ok());
        for hostile in [
            json!({ "material": "acrylic", "backgroundColor": "#101014" }),
            json!({ "material": "opaque", "backgroundColor": "#101014AA" }),
            // Uppercase hex: the store and the titlebar compare these as text.
            json!({ "material": "opaque", "backgroundColor": "#10A0F4" }),
            json!({ "material": "opaque" }),
        ] {
            assert!(
                validate_request("windowMaterial.set", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn build_info_takes_no_argument_and_answers_with_strings() {
        assert!(validate_request("getBuildInfo", &Value::Null).is_ok());
        assert!(validate_request("getBuildInfo", &json!({})).is_err());
        let honest = json!({
            "appName": "Codevalanche", "version": "0.1.39", "commit": "5489089e5",
            "buildLabel": "local", "channel": "public", "generatedAt": "2026-08-30"
        });
        assert_eq!(
            dispatch(&StubAuthority(honest.clone()), "getBuildInfo", &Value::Null),
            honest
        );
        let mut incomplete = honest.clone();
        incomplete["version"] = Value::Null;
        assert_eq!(
            dispatch(&StubAuthority(incomplete), "getBuildInfo", &Value::Null)["ok"],
            json!(false)
        );
    }

    /// Fixtures written by the PRODUCTION `.cjs` writer.
    ///
    /// Regenerate with
    /// `node scratchpad/claude-fleet-20260830/agent-b/generate-app-icon-fixtures.mjs`.
    /// A fixture this test wrote itself would prove nothing: the claim is that
    /// the Rust store agrees with what Electron actually put on a user's disk.
    fn fixture_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("src")
            .join("commands")
            .join("fixtures")
            .join("app-icon")
    }

    #[test]
    fn the_rust_store_reads_what_the_cjs_writer_produced() {
        let cases = [
            ("default", "default"),
            ("light", "light"),
            ("midnight", "midnight"),
            // Anything outside the catalog is the shipped tile, on both sides.
            ("unknown-id", "default"),
        ];
        for (requested, expected) in cases {
            let store = AppIconStore::new(fixture_root().join(requested));
            assert_eq!(
                store.read(),
                expected,
                "rust reader disagreed with the .cjs fixture for {requested}"
            );
        }
    }

    #[test]
    fn the_rust_writer_reproduces_the_cjs_bytes_exactly() {
        let directory = tempdir().expect("tempdir");
        for requested in ["default", "light", "midnight", "unknown-id"] {
            let expected_path = fixture_root()
                .join(requested)
                .join("appearance")
                .join("app-icon.json");
            let expected = fs::read_to_string(&expected_path)
                .unwrap_or_else(|error| panic!("fixture unreadable at {expected_path:?}: {error}"));

            let target = directory.path().join(requested);
            let store = AppIconStore::new(&target);
            store.write(requested).expect("write");
            let observed = fs::read_to_string(store.store_path()).expect("read back");

            // Byte-for-byte, including the two-space indent and the trailing
            // newline: an installed profile written by Electron and one written
            // by the Tauri shell must be the same file.
            assert_eq!(observed, expected, "byte drift for {requested}");
        }
    }

    #[test]
    fn the_icon_preference_round_trips_and_survives_a_corrupt_file() {
        let directory = tempdir().expect("tempdir");
        let store = AppIconStore::new(directory.path());
        // No file yet: the shipped tile, not an error.
        assert_eq!(store.read(), "default");

        assert_eq!(store.write("midnight").expect("write"), "midnight");
        assert_eq!(store.read(), "midnight");

        // The exact bytes the .cjs writer produces.
        let raw = fs::read_to_string(store.store_path()).expect("read");
        assert_eq!(raw, "{\n  \"iconId\": \"midnight\"\n}\n");

        // Anything outside the catalog is the shipped tile.
        assert_eq!(store.write("custom").expect("write"), "default");
        assert_eq!(store.read(), "default");

        // A truncated preference is cosmetic, never fatal.
        fs::write(store.store_path(), "{\"iconId\":").expect("corrupt");
        assert_eq!(store.read(), "default");

        // And no temporary file is left behind.
        let appearance = directory.path().join("appearance");
        let leftovers: Vec<_> = fs::read_dir(&appearance)
            .expect("read_dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temporary files left behind");
    }
}

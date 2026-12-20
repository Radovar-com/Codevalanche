//! The `securityState` group authority: safe reset, secrets and sidecar state.
//!
//! One `HostGroup` covers three unrelated surfaces, so this is a composite that
//! routes each path to the thing that already implements it rather than a fourth
//! implementation of anything:
//!
//! | path | delegate |
//! |---|---|
//! | `safeReset.*` | [`super::safe_reset::SafeResetAuthorityImpl`] |
//! | `secrets.list` | [`super::secrets_store`] — metadata, read-only |
//! | `secrets.set` / `secrets.delete` | typed refusal, see below |
//! | `sidecar.*` | the shell's own sidecar state, injected |
//!
//! ## The secret writes, and the two guarantees they compose
//!
//! A saved key has to be BOTH encrypted and unreadable by anyone else, and the
//! two are independent:
//!
//! * **custody** ([`super::secrets_custody`]) encrypts the value with the
//!   profile's OSCrypt key, so the bytes on disk are not the key; and
//! * **permissions** ([`super::private_acl`]) make the `auth` directory and the
//!   store file owner-only, so the ciphertext is not even readable.
//!
//! Neither substitutes for the other: encryption without permissions hands an
//! attacker the ciphertext and the DPAPI-wrapped key together, and permissions
//! without encryption is one backup away from plaintext. `write_store` performs
//! the permission half and REFUSES the write if it cannot read the ACL back —
//! a store written without confirmed permissions is the silent downgrade this
//! path exists to prevent.
//!
//! ## The sidecar state is READ from the shell, not modelled here
//!
//! The Tauri shell starts exactly one sidecar and never restarts it, so
//! `restartAttempt` and `maxRestarts` are both 0 — reported as the facts they
//! are rather than copied from Electron's supervisor, which is a different
//! program with a restart policy this shell does not have. Liveness comes from
//! the contained child the shell already holds; nothing here opens a second
//! source, and nothing polls a PID (a recycled PID would read as "healthy").

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::safe_reset::SafeResetAuthorityImpl;
use super::secrets_custody::OsCryptCustody;
use super::secrets_store::{self, StoredSecret};

mod sidecar_state;
pub use sidecar_state::{sidecar_diagnostic_frame, sidecar_frame, supervised_sidecar_frame};

pub const PATHS: &[&str] = &[
    "safeReset.apply",
    "safeReset.preview",
    "secrets.connectionActivate",
    "secrets.connectionCreate",
    "secrets.connectionDelete",
    "secrets.connectionDiscard",
    "secrets.connectionPrepare",
    "secrets.connectionsList",
    "secrets.delete",
    "secrets.list",
    "secrets.set",
    "sidecar.getState",
    "sidecar.onEvent",
];

const ENCRYPTION_UNAVAILABLE: &str = "encryption_unavailable";
const ENCRYPTION_FAILED: &str = "encryption_failed";
const UNKNOWN_PROVIDER: &str = "unknown_provider";

/// Tells the running sidecar a provider's key changed, so it can pick the value
/// up without a restart. Injected, exactly as `deps.onSecretsChanged` is.
pub type SecretsReloader = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;

/// No reload seam wired: the key IS saved, and the honest report is that the
/// running process has not picked it up. That is the `.cjs`'s own answer when
/// the callback is absent, not a failure.
pub fn restart_required_reloader() -> SecretsReloader {
    Arc::new(|_kind: &str, _provider_id: &str| false)
}

/// The sidecar route that sets or clears ONE provider credential in the running
/// process. Shell-only: the gate in `proxy.ts` demands the launch token and the
/// handler additionally demands the admission secret, which the renderer-facing
/// proxy strips from every caller-supplied header and never authors itself.
pub const SECRET_RELOAD_ROUTE: &str = "/api/codevalanche-desktop/secrets/reload";

pub struct SidecarSecretsReloaderConfig {
    /// The profile whose store was just written; the value is resolved from it
    /// rather than carried here, so no plaintext is ever held by this config.
    pub user_data_path: PathBuf,
    /// The PRIVATE sidecar origin, not the renderer-facing proxy: this request
    /// carries both shell-held factors, and the proxy exists to author exactly
    /// one of them for a caller that holds neither.
    pub sidecar_origin: String,
    pub launch_token: String,
    pub admission_secret: String,
    pub timeout: std::time::Duration,
}

/// THE REAL RELOAD SEAM. After the encrypted write has already succeeded, this
/// tells the RUNNING sidecar the one variable that changed, so a saved key
/// works without a restart.
///
/// WHY IT RESOLVES THE VALUE HERE rather than taking it from the caller: the
/// authority's write path never holds the plaintext after encrypting it, and a
/// reloader that took a value could be handed one that was never stored. Going
/// back through `resolve_secret_environment` means the sidecar is told exactly
/// what the store now decrypts to — the same function the boot injection uses,
/// so a reloaded process and a restarted one see the same environment.
///
/// THE PLAINTEXT. It exists in this call's request body, on a loopback socket
/// to the shell's own child, and nowhere else: it is not logged, not returned,
/// and not written. Every refusal below is a bare `false`, which leaves the
/// honest `restart_required` report in place. Readiness is never claimed for a
/// reload that was not confirmed.
pub fn sidecar_secrets_reloader(config: SidecarSecretsReloaderConfig) -> SecretsReloader {
    Arc::new(move |kind: &str, provider_id: &str| {
        // A provider with no variable has nothing to reload, and an unknown
        // mutation kind is a request this seam does not know how to answer.
        let Some(env_var) = secrets_store::env_var_for(provider_id) else {
            return false;
        };
        let value = match kind {
            // The caller asked for the key to be gone; an empty value is how
            // `resolve_secret_environment` already reports "not a key".
            "delete" => String::new(),
            "set" => {
                let Ok(custody) = OsCryptCustody::open(&config.user_data_path) else {
                    return false;
                };
                let Ok(stored) = secrets_store::read_store(&config.user_data_path) else {
                    return false;
                };
                let resolved = secrets_store::resolve_secret_environment(&stored, &custody);
                let Some(value) = resolved.env.get(env_var) else {
                    return false;
                };
                value.clone()
            }
            _ => return false,
        };

        let Ok(response) = super::sidecar_http::request_private_json(
            &config.sidecar_origin,
            SECRET_RELOAD_ROUTE,
            &json!({ "providerId": provider_id, "value": value }),
            &config.launch_token,
            &config.admission_secret,
            None,
            Some(config.timeout),
        ) else {
            return false;
        };
        if !(200..300).contains(&response.status) {
            return false;
        }
        // A 2xx is not enough: the answer has to name the provider it reloaded,
        // so a route that answered about something else cannot be read as this
        // provider being live.
        let Some(body) = response.body else {
            return false;
        };
        body.get("ok") == Some(&json!(true))
            && body.get("providerId").and_then(Value::as_str) == Some(provider_id)
    })
}

/// `new Date().toISOString()` — millisecond precision, matching the writer
/// Electron uses, because both shells read this same field.
fn iso_now() -> Option<String> {
    let format = time::format_description::parse_borrowed::<2>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
    )
    .ok()?;
    time::OffsetDateTime::now_utc().format(&format).ok()
}

/// Reports the sidecar's real state. Supplied by the shell, which owns the
/// child process.
pub type SidecarStateReader = Arc<dyn Fn() -> Value + Send + Sync>;

/// The honest answer before the shell wires its own reader: nothing is known,
/// so nothing is claimed.
pub fn unknown_sidecar_state() -> SidecarStateReader {
    Arc::new(|| json!({ "ok": false, "error": "sidecar_state_unavailable" }))
}

/// Copies the runtime report's fields onto an answer, without letting it
/// replace anything already there.
fn merge(answer: &mut Value, extra: Value) {
    if let (Some(target), Some(source)) = (answer.as_object_mut(), extra.as_object()) {
        for (key, value) in source {
            target.entry(key.clone()).or_insert(value.clone());
        }
    }
}

pub struct SecurityStateConfig {
    pub user_data_path: PathBuf,
    pub safe_reset: Arc<SafeResetAuthorityImpl>,
    pub sidecar_state: SidecarStateReader,
    pub reload_secrets: SecretsReloader,
}

pub struct SecurityStateAuthorityImpl {
    pub(super) config: SecurityStateConfig,
    pub(super) connections_transport: Option<super::connections_publication::ConnectionsTransport>,
    /// `enqueueMutation`: one writer at a time. Two concurrent writes over one
    /// store is a lost key, and the loser would still report success.
    pub(super) mutations: Mutex<()>,
}

impl SecurityStateAuthorityImpl {
    pub fn new(config: SecurityStateConfig) -> Self {
        Self {
            config,
            connections_transport: None,
            mutations: Mutex::new(()),
        }
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        match path {
            "safeReset.preview" | "safeReset.apply" => self.config.safe_reset.invoke(path, request),
            "secrets.list" => self.list_secrets(),
            "secrets.set" => self.set_secret(request),
            "secrets.delete" => self.delete_secret(request),
            "secrets.connectionsList" | "secrets.connectionCreate" | "secrets.connectionPrepare" | "secrets.connectionActivate" | "secrets.connectionDiscard" | "secrets.connectionDelete" => self.connection_command(path,request),
            "sidecar.getState" => (self.config.sidecar_state)(),
            // Subscription ack; frames travel on the shell's event channel.
            "sidecar.onEvent" => json!({ "ok": true }),
            _ => json!({ "ok": false, "error": "security_state_request_invalid" }),
        }
    }

    /// The report the `.cjs` appends to every successful mutation.
    pub(super) fn runtime_report(&self, kind: &str, provider_id: &str) -> Value {
        if (self.config.reload_secrets)(kind, provider_id) {
            json!({ "runtimeState": "ready" })
        } else {
            // Saved, but the running process is still using the old value. Said
            // plainly rather than implied by a bare `ok`.
            json!({
                "runtimeState": "restart_required",
                "warning": "secret_runtime_reload_failed",
            })
        }
    }

    fn set_secret(&self, request: &Value) -> Value {
        if self.connections_transport.is_some() || super::connections_store::is_v2_store(&self.config.user_data_path) { return self.mutate_legacy_connection(request,false); }
        let provider_id = request
            .get("providerId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let value = request.get("value").and_then(Value::as_str).unwrap_or("");
        if let Err(code) = secrets_store::validate_set(provider_id, value) {
            return json!({ "ok": false, "error": code });
        }

        let _serialized = self
            .mutations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        // ENCRYPTION FIRST. If custody cannot open, nothing is written at all —
        // a store entry whose ciphertext this profile cannot produce is a key
        // the user would have to enter again without being told.
        //
        // `open_or_mint`: a profile Electron never ran has no OSCrypt key, and
        // Chromium mints one on first use. Doing the same here is what makes a
        // fresh Tauri-only install behave like every upgraded one. An existing
        // key is opened, never replaced.
        let Ok(custody) = OsCryptCustody::open_or_mint(&self.config.user_data_path) else {
            return json!({ "ok": false, "error": ENCRYPTION_UNAVAILABLE });
        };
        let Ok(encrypted) = custody.encrypt_value(value) else {
            return json!({ "ok": false, "error": ENCRYPTION_FAILED });
        };

        let Ok(existing) = secrets_store::read_store(&self.config.user_data_path) else {
            // A corrupt store is not overwritten: doing so would delete every
            // other provider's key to save this one.
            return json!({ "ok": false, "error": "secret_store_invalid_shape" });
        };
        let mut entries: Vec<StoredSecret> = existing
            .into_iter()
            .filter(|entry| entry.provider_id != provider_id)
            .collect();
        entries.push(StoredSecret::new(
            provider_id.to_owned(),
            encrypted,
            iso_now(),
        ));
        entries.sort_by(|left, right| left.provider_id.cmp(&right.provider_id));

        // The permission half. Refuses rather than writing a loose file.
        if let Err(error) = secrets_store::write_store(&self.config.user_data_path, &entries) {
            return json!({ "ok": false, "error": error.code() });
        }

        let mut answer = json!({
            "ok": true,
            // Metadata, never the value: the bridge is write-only.
            "ref": {
                "uri": format!("codevalanche-secret://{provider_id}"),
                "backend": "encrypted_local",
            },
        });
        merge(&mut answer, self.runtime_report("set", provider_id));
        answer
    }

    /// Deletion is idempotent: the caller asked for the key to be gone, and
    /// after a no-op it is gone. An unknown provider stays an error, because
    /// that is a malformed request rather than a state the store can satisfy.
    fn delete_secret(&self, request: &Value) -> Value {
        if self.connections_transport.is_some() || super::connections_store::is_v2_store(&self.config.user_data_path) { return self.mutate_legacy_connection(request,true); }
        // The preload sends the provider id BARE on this channel.
        let provider_id = request.as_str().unwrap_or_default();
        if !secrets_store::is_provider_id(provider_id) {
            return json!({ "ok": false, "error": UNKNOWN_PROVIDER });
        }

        let _serialized = self
            .mutations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        let Ok(existing) = secrets_store::read_store(&self.config.user_data_path) else {
            return json!({ "ok": false, "error": "secret_store_invalid_shape" });
        };
        let entries: Vec<StoredSecret> = existing
            .into_iter()
            .filter(|entry| entry.provider_id != provider_id)
            .collect();
        // Written even when nothing changed, as the `.cjs` does — which also
        // re-applies the permissions to a store that may have been loosened.
        if let Err(error) = secrets_store::write_store(&self.config.user_data_path, &entries) {
            return json!({ "ok": false, "error": error.code() });
        }
        let mut answer = json!({ "ok": true });
        merge(&mut answer, self.runtime_report("delete", provider_id));
        answer
    }

    /// Metadata for every stored provider. A missing store is an EMPTY list, not
    /// a failure — that is the state of every install that never saved a key.
    fn list_secrets(&self) -> Value {
        match secrets_store::read_store(&self.config.user_data_path) {
            Ok(stored) => secrets_store::list_metadata(&stored),
            Err(error) => json!({ "ok": false, "error": error.code() }),
        }
    }
}

#[cfg(test)]
#[path="connections_authority_tests.rs"]
mod connections_tests;

#[cfg(test)]
mod tests {
    use super::super::safe_reset::{SafeResetConfig, SafeResetRoots};
    use super::*;
    use tempfile::tempdir;

    fn roots(user_data: &std::path::Path) -> SafeResetRoots {
        SafeResetRoots {
            state_root: user_data.to_path_buf(),
            workspace_storage_root: user_data.join(".creator-workspaces"),
            allowed_external_roots: vec![user_data.to_path_buf()],
            legacy_settings: None,
        }
    }

    fn authority(user_data: &std::path::Path) -> SecurityStateAuthorityImpl {
        authority_with(user_data, restart_required_reloader())
    }

    fn authority_with(
        user_data: &std::path::Path,
        reload_secrets: SecretsReloader,
    ) -> SecurityStateAuthorityImpl {
        SecurityStateAuthorityImpl::new(SecurityStateConfig {
            user_data_path: user_data.to_path_buf(),
            safe_reset: Arc::new(SafeResetAuthorityImpl::new(SafeResetConfig::unavailable(
                roots(user_data),
            ))),
            sidecar_state: Arc::new(|| sidecar_frame(true, None)),
            reload_secrets,
        })
    }

    /// Records every `(kind, providerId)` the authority asks for, and answers
    /// with the verdict the case is about.
    fn recording_reloader(
        confirmed: bool,
    ) -> (SecretsReloader, Arc<Mutex<Vec<(String, String)>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let reloader: SecretsReloader = Arc::new(move |kind: &str, provider_id: &str| {
            recorded
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push((kind.to_owned(), provider_id.to_owned()));
            confirmed
        });
        (reloader, calls)
    }

    #[test]
    fn the_composite_covers_every_security_state_path() {
        // The adapter is the contract; this composite must answer all of it, or
        // a path would reach `invoke` and fall through to a generic refusal.
        assert_eq!(PATHS, crate::commands::security_state::PATHS);
    }

    #[test]
    fn an_install_that_never_saved_a_key_lists_nothing_rather_than_failing() {
        let directory = tempdir().expect("tempdir");
        let answer = authority(directory.path()).invoke("secrets.list", &Value::Null);
        assert_eq!(answer["ok"], json!(true));
        assert_eq!(answer["secrets"], json!([]));
    }

    #[test]
    fn a_stored_key_lists_its_metadata_and_never_its_value() {
        let directory = tempdir().expect("tempdir");
        let auth_dir = directory.path().join("auth");
        std::fs::create_dir_all(&auth_dir).expect("auth dir");
        std::fs::write(
            auth_dir.join("creator-desktop-secrets.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "secrets": {
                    "anthropic": {
                        "encryptedBase64": "djEwc2VjcmV0LWNpcGhlcnRleHQ=",
                        "createdAt": "2026-08-30T00:00:00.000Z",
                    }
                }
            }))
            .expect("json"),
        )
        .expect("write store");

        let answer = authority(directory.path()).invoke("secrets.list", &Value::Null);
        assert_eq!(answer["ok"], json!(true));
        assert_eq!(answer["secrets"][0]["providerId"], json!("anthropic"));
        assert_eq!(answer["secrets"][0]["envVar"], json!("ANTHROPIC_API_KEY"));
        assert_eq!(
            answer["secrets"][0]["ref"]["uri"],
            json!("codevalanche-secret://anthropic")
        );
        // The ciphertext is in the file this test wrote; it must not be in the
        // answer, in any encoding.
        let rendered = answer.to_string();
        assert!(!rendered.contains("djEwc2VjcmV0"));
        assert!(!rendered.contains("value"));
    }

    #[test]
    fn a_malformed_set_is_refused_before_anything_is_encrypted_or_written() {
        let directory = tempdir().expect("tempdir");
        let authority = authority(directory.path());
        for (request, expected) in [
            (
                json!({ "providerId": "nope", "value": "x" }),
                "unknown_provider",
            ),
            (
                json!({ "providerId": "anthropic", "value": "" }),
                "empty_secret",
            ),
            (
                json!({ "providerId": "anthropic", "value": "x".repeat(8_193) }),
                "secret_too_large",
            ),
        ] {
            let answer = authority.invoke("secrets.set", &request);
            assert_eq!(answer["ok"], json!(false), "{request} was accepted");
            assert_eq!(answer["error"], json!(expected));
        }
        // Nothing reached the disk: a refused request leaves no store behind.
        assert!(!directory.path().join("auth").exists());
    }

    #[test]
    fn deleting_an_unknown_provider_is_an_error_and_writes_nothing() {
        let directory = tempdir().expect("tempdir");
        let authority = authority(directory.path());
        let answer = authority.invoke("secrets.delete", &json!("nope"));
        assert_eq!(answer["error"], json!(UNKNOWN_PROVIDER));
        assert!(!directory.path().join("auth").exists());
    }

    /// The full write, on Windows, where custody and the ACL are both real.
    #[cfg(windows)]
    #[test]
    fn a_saved_key_is_encrypted_on_disk_and_readable_only_by_its_owner() {
        use super::super::private_acl::{inspect_path, is_owner_only, CurrentUserSid};

        let directory = tempdir().expect("tempdir");
        // A real profile, so this exercises the ENCRYPTION path rather than
        // skipping itself when there is no Local State to open.
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("a test profile this user can unwrap");

        let authority = authority(directory.path());
        let saved = authority.invoke(
            "secrets.set",
            &json!({ "providerId": "anthropic", "value": "sk-live-value" }),
        );
        assert_eq!(saved["ok"], json!(true), "{saved}");
        assert_eq!(
            saved["ref"]["uri"],
            json!("codevalanche-secret://anthropic")
        );
        // Saved, and honest that the running process has not reloaded it.
        assert_eq!(saved["runtimeState"], json!("restart_required"));
        // The value is never echoed back, in any field.
        assert!(!saved.to_string().contains("sk-live-value"));

        // ── the file itself ────────────────────────────────────────────────
        let store = secrets_store::store_path(directory.path());
        let raw = std::fs::read_to_string(&store).expect("store");
        // ENCRYPTED: the plaintext is not in the file, and the blob carries the
        // OSCrypt version prefix rather than being some other format.
        assert!(
            !raw.contains("sk-live-value"),
            "the value was stored in clear"
        );
        let stored = secrets_store::read_store(directory.path()).expect("read back");
        assert_eq!(stored.len(), 1);
        assert!(stored[0].is_oscrypt_v10(), "not an OSCrypt v10 blob");
        // And it decrypts back to exactly what was sent — the round trip, not
        // just "some bytes changed".
        let custody = OsCryptCustody::open(directory.path()).expect("custody");
        assert_eq!(
            custody
                .decrypt_blob(stored[0].ciphertext())
                .expect("decrypt"),
            "sk-live-value"
        );

        // OWNER-ONLY: asserted on the DACL contents, not on the absence of an
        // error. Read with `inspect_path`, which only READS — verifying with
        // `secure_private_path` would apply the ACL and so pass even for a
        // writer that never secured anything.
        let sid = CurrentUserSid::open().expect("sid");
        for (path, is_directory) in [
            (store.clone(), false),
            (store.parent().unwrap().to_path_buf(), true),
        ] {
            let inspection = inspect_path(&path).expect("inspect");
            assert!(
                is_owner_only(&inspection, &sid.text, is_directory),
                "{} is not owner-only: {inspection:?}",
                path.display()
            );
            assert_eq!(inspection.rules.len(), 1);
            assert_eq!(inspection.rules[0].sid, sid.text);
            assert!(!inspection.rules[0].inherited);
            // The entries an inherited ACL would have brought are gone.
            for foreign in ["S-1-5-32-544", "S-1-5-18"] {
                assert!(!inspection.rules.iter().any(|rule| rule.sid == foreign));
            }
        }

        // No temporary file survived the write.
        let leftovers: Vec<_> = std::fs::read_dir(store.parent().unwrap())
            .expect("auth dir")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temporary files left behind: {leftovers:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_second_key_does_not_disturb_the_first_and_delete_removes_only_its_own() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("test profile");
        let authority = authority(directory.path());
        assert_eq!(
            authority.invoke(
                "secrets.set",
                &json!({ "providerId": "anthropic", "value": "sk-anthropic" })
            )["ok"],
            json!(true)
        );
        assert_eq!(
            authority.invoke(
                "secrets.set",
                &json!({ "providerId": "openai", "value": "sk-openai" })
            )["ok"],
            json!(true)
        );
        let listed = authority.invoke("secrets.list", &Value::Null);
        assert_eq!(listed["secrets"].as_array().expect("secrets").len(), 2);

        // Overwriting one provider replaces only that entry.
        assert_eq!(
            authority.invoke(
                "secrets.set",
                &json!({ "providerId": "anthropic", "value": "sk-anthropic-2" })
            )["ok"],
            json!(true)
        );
        let custody = OsCryptCustody::open(directory.path()).expect("custody");
        let stored = secrets_store::read_store(directory.path()).expect("store");
        assert_eq!(stored.len(), 2);
        for entry in &stored {
            let expected = match entry.provider_id.as_str() {
                "anthropic" => "sk-anthropic-2",
                _ => "sk-openai",
            };
            assert_eq!(
                custody.decrypt_blob(entry.ciphertext()).expect("decrypt"),
                expected
            );
        }

        // Delete is idempotent and leaves the other provider alone.
        assert_eq!(
            authority.invoke("secrets.delete", &json!("anthropic"))["ok"],
            json!(true)
        );
        assert_eq!(
            authority.invoke("secrets.delete", &json!("anthropic"))["ok"],
            json!(true)
        );
        let remaining = secrets_store::read_store(directory.path()).expect("store");
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].provider_id, "openai");
    }

    /// The parity property: a profile Electron never ran can still save a key.
    #[cfg(windows)]
    #[test]
    fn a_profile_that_electron_never_ran_mints_its_own_key_and_saves() {
        use super::super::secrets_custody::mint_local_state;

        let directory = tempdir().expect("tempdir");
        let local_state = directory.path().join("Local State");
        assert!(!local_state.exists(), "the fixture is not clean");

        // Before unit 10 this was `encryption_unavailable` — the dead end a
        // fresh install hit.
        let authority = authority(directory.path());
        let saved = authority.invoke(
            "secrets.set",
            &json!({ "providerId": "anthropic", "value": "sk-fresh-install" }),
        );
        assert_eq!(saved["ok"], json!(true), "{saved}");
        assert!(local_state.is_file(), "no key was minted");

        // The minted key is the one the value was encrypted under.
        let custody = OsCryptCustody::open(directory.path()).expect("custody opens");
        let stored = secrets_store::read_store(directory.path()).expect("store");
        assert_eq!(
            custody
                .decrypt_blob(stored[0].ciphertext())
                .expect("decrypt"),
            "sk-fresh-install"
        );

        // Minting is once. A second save reuses the key rather than replacing
        // it — replacing would orphan the secret just written.
        let before = std::fs::read(&local_state).expect("local state");
        assert!(
            !mint_local_state(directory.path()).expect("second mint"),
            "an existing key was re-minted"
        );
        assert_eq!(
            authority.invoke(
                "secrets.set",
                &json!({ "providerId": "openai", "value": "sk-second" })
            )["ok"],
            json!(true)
        );
        assert_eq!(
            std::fs::read(&local_state).expect("local state"),
            before,
            "the key file changed under a second save"
        );
        // And the FIRST secret is still readable, which is what re-minting
        // would have destroyed.
        let custody = OsCryptCustody::open(directory.path()).expect("custody");
        for entry in secrets_store::read_store(directory.path()).expect("store") {
            let expected = match entry.provider_id.as_str() {
                "anthropic" => "sk-fresh-install",
                _ => "sk-second",
            };
            assert_eq!(
                custody.decrypt_blob(entry.ciphertext()).expect("decrypt"),
                expected
            );
        }
    }

    /// A key that exists but will not unwrap is a state to report, not to
    /// overwrite: replacing it would orphan every secret already under it.
    #[cfg(windows)]
    #[test]
    fn an_unreadable_existing_key_is_never_replaced_by_a_fresh_one() {
        let directory = tempdir().expect("tempdir");
        let local_state = directory.path().join("Local State");
        // Well-formed JSON, correctly prefixed, but not DPAPI data this user can
        // unwrap — the shape another user's profile would have.
        std::fs::write(
            &local_state,
            br#"{"os_crypt":{"encrypted_key":"RFBBUEkAAAAAbm90LXJlYWwtZHBhcGktYmxvYg=="}}"#,
        )
        .expect("write");
        let before = std::fs::read(&local_state).expect("local state");

        let answer = authority(directory.path()).invoke(
            "secrets.set",
            &json!({ "providerId": "anthropic", "value": "sk-live" }),
        );
        assert_eq!(answer["ok"], json!(false), "{answer}");
        assert_eq!(answer["error"], json!(ENCRYPTION_UNAVAILABLE));
        assert_eq!(
            std::fs::read(&local_state).expect("local state"),
            before,
            "an unreadable key was overwritten"
        );
        assert!(!directory.path().join("auth").exists());
    }

    #[cfg(windows)]
    #[test]
    fn the_minted_key_file_is_owner_only_and_carries_the_chromium_shape() {
        use super::super::private_acl::{inspect_path, is_owner_only, CurrentUserSid};
        use super::super::secrets_custody::mint_local_state;

        let directory = tempdir().expect("tempdir");
        assert!(mint_local_state(directory.path()).expect("mint"));
        let local_state = directory.path().join("Local State");

        // The shape Chromium reads: base64("DPAPI" ++ wrapped).
        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&local_state).expect("read"))
                .expect("valid json");
        let encoded = parsed["os_crypt"]["encrypted_key"]
            .as_str()
            .expect("encrypted_key");
        use base64::Engine as _;
        let raw = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .expect("base64");
        assert!(raw.starts_with(b"DPAPI"), "missing the DPAPI prefix");
        // A DPAPI blob is substantially longer than the 32 bytes it wraps.
        assert!(raw.len() > 5 + 32, "the wrapped key is too short");
        // `audit_enabled` is deliberately absent — see `mint_local_state`.
        assert!(parsed["os_crypt"].get("audit_enabled").is_none());

        // Key material is written owner-only, read back rather than re-applied.
        let sid = CurrentUserSid::open().expect("sid");
        let inspection = inspect_path(&local_state).expect("inspect");
        assert!(
            is_owner_only(&inspection, &sid.text, false),
            "the minted key is not owner-only: {inspection:?}"
        );
        // No temporary file survived.
        let leftovers: Vec<_> = std::fs::read_dir(directory.path())
            .expect("dir")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "left behind {leftovers:?}");
    }

    /// The environment a saved key has to reach the sidecar through.
    #[cfg(windows)]
    #[test]
    fn a_saved_key_resolves_into_the_provider_environment_variable() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("test profile");
        let authority = authority(directory.path());
        for (provider, value) in [("anthropic", "sk-ant"), ("openai", "sk-oai")] {
            assert_eq!(
                authority.invoke(
                    "secrets.set",
                    &json!({ "providerId": provider, "value": value })
                )["ok"],
                json!(true)
            );
        }

        let custody = OsCryptCustody::open(directory.path()).expect("custody");
        let stored = secrets_store::read_store(directory.path()).expect("store");
        let resolved = secrets_store::resolve_secret_environment(&stored, &custody);

        // The names the sidecar actually reads.
        assert_eq!(
            resolved.env.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("sk-ant")
        );
        assert_eq!(
            resolved.env.get("OPENAI_API_KEY").map(String::as_str),
            Some("sk-oai")
        );
        assert_eq!(resolved.providers, vec!["anthropic", "openai"]);
        assert!(resolved.errors.is_empty());
        // Ids are reportable; values are not. The boot log prints `providers`.
        assert!(!format!("{:?}", resolved.providers).contains("sk-"));
    }

    /// An entry that will not decrypt is REPORTED, so a caller can refuse the
    /// whole reload rather than starting a sidecar where one provider silently
    /// has no key.
    #[cfg(windows)]
    #[test]
    fn an_entry_that_will_not_decrypt_is_reported_not_skipped() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("test profile");
        let authority = authority(directory.path());
        assert_eq!(
            authority.invoke(
                "secrets.set",
                &json!({ "providerId": "anthropic", "value": "sk-ant" })
            )["ok"],
            json!(true)
        );

        // A second entry whose ciphertext is not this profile's.
        let store = secrets_store::store_path(directory.path());
        let mut document: Value =
            serde_json::from_str(&std::fs::read_to_string(&store).expect("store")).expect("json");
        document["secrets"]["openai"] = json!({ "encryptedBase64": "djEwbm90LXJlYWwtY2lwaGVy" });
        std::fs::write(&store, serde_json::to_vec_pretty(&document).expect("bytes"))
            .expect("write");

        let custody = OsCryptCustody::open(directory.path()).expect("custody");
        let stored = secrets_store::read_store(directory.path()).expect("store");
        let resolved = secrets_store::resolve_secret_environment(&stored, &custody);

        assert_eq!(resolved.providers, vec!["anthropic"]);
        assert_eq!(resolved.errors, vec!["decrypt_failed:openai"]);
        // The readable one still resolved — one bad entry does not cost the
        // others their key — but the error is visible so the caller can refuse.
        assert!(resolved.env.contains_key("ANTHROPIC_API_KEY"));
        assert!(!resolved.env.contains_key("OPENAI_API_KEY"));
    }

    #[cfg(windows)]
    #[test]
    fn the_written_file_is_the_shape_electrons_reader_requires() {
        // Both shells read this one file across an upgrade, so the shape is
        // pinned even though the key ORDER is serde's rather than
        // `JSON.stringify`'s (see `render_store`).
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("test profile");
        let authority = authority(directory.path());
        assert_eq!(
            authority.invoke(
                "secrets.set",
                &json!({ "providerId": "anthropic", "value": "sk-live" })
            )["ok"],
            json!(true)
        );

        let raw =
            std::fs::read_to_string(secrets_store::store_path(directory.path())).expect("store");
        let parsed: Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(parsed["version"], json!(1));
        let entry = parsed["secrets"]["anthropic"].as_object().expect("entry");
        // Exactly the two keys the `.cjs` reader accepts; a third makes the
        // whole store unreadable to Electron.
        let mut keys: Vec<&str> = entry.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["createdAt", "encryptedBase64"]);
        // `createdAt` is an ISO instant with millisecond precision, as the
        // `.cjs` writes it.
        let created = entry["createdAt"].as_str().expect("createdAt");
        assert_eq!(created.len(), 24, "unexpected timestamp {created}");
        assert!(created.ends_with('Z') && created.contains('T'));
        // Two-space indent, as `JSON.stringify(_, null, 2)` produces.
        assert!(raw.contains("\n  \""), "not pretty-printed: {raw}");
    }

    #[cfg(windows)]
    #[test]
    fn a_corrupt_store_is_never_overwritten_by_a_save() {
        // Overwriting it would delete every other provider's key to save one.
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("test profile");
        let auth_dir = directory.path().join("auth");
        std::fs::create_dir_all(&auth_dir).expect("auth");
        let store = auth_dir.join("creator-desktop-secrets.json");
        std::fs::write(&store, b"{\"version\":7,\"secrets\":{}}").expect("write");

        let answer = authority(directory.path()).invoke(
            "secrets.set",
            &json!({ "providerId": "anthropic", "value": "sk-live" }),
        );
        assert_eq!(answer["ok"], json!(false), "{answer}");
        assert_eq!(
            std::fs::read_to_string(&store).expect("store"),
            "{\"version\":7,\"secrets\":{}}",
            "the corrupt store was rewritten"
        );
    }

    #[test]
    fn safe_reset_reaches_its_own_authority_with_its_own_refusals() {
        let directory = tempdir().expect("tempdir");
        let authority = authority(directory.path());
        // The safe-reset authority's vocabulary, not this composite's.
        assert_eq!(
            authority.invoke(
                "safeReset.preview",
                &json!({ "selectedProjectPaths": ["nope"] })
            )["error"],
            json!("invalid_selected_projects")
        );
        assert_eq!(
            authority.invoke("safeReset.apply", &json!({ "selectedProjectPaths": [] }))["error"],
            json!("invalid_reset_confirmation")
        );
    }

    #[test]
    fn the_sidecar_frame_reports_what_the_shell_observed() {
        let running = sidecar_frame(true, None);
        assert_eq!(running["status"], json!("healthy"));
        assert_eq!(running["restartAttempt"], json!(0));
        assert_eq!(running["maxRestarts"], json!(0));
        assert_eq!(running["reason"], json!("ready"));
        assert_eq!(running["proxyState"], json!("unknown"));

        // A sidecar that exited is dead, not restarting: this shell has no
        // restart policy and must not imply one.
        assert_eq!(sidecar_frame(true, Some(1))["status"], json!("dead"));
        assert_eq!(sidecar_frame(false, None)["status"], json!("stopped"));

        // Every frame satisfies the adapter's own invariant.
        for frame in [
            sidecar_frame(true, None),
            sidecar_frame(true, Some(1)),
            sidecar_frame(false, None),
        ] {
            let attempt = frame["restartAttempt"].as_i64().expect("attempt");
            let maximum = frame["maxRestarts"].as_i64().expect("maximum");
            assert!(attempt >= 0 && attempt <= maximum);
        }
    }

    #[test]
    fn native_proxy_and_identity_state_cross_as_enums_only() {
        let frame = sidecar_diagnostic_frame(true, None, "authenticated", "accounts", "present");
        assert_eq!(frame["proxyState"], json!("authenticated"));
        assert_eq!(frame["identityMode"], json!("accounts"));
        assert_eq!(frame["sessionState"], json!("present"));
        let encoded = frame.to_string();
        for forbidden in ["origin", "cookie", "token", "capability", "expires"] {
            assert!(!encoded.to_lowercase().contains(forbidden), "{encoded}");
        }
    }

    #[test]
    fn an_unwired_sidecar_reader_refuses_rather_than_claiming_health() {
        let directory = tempdir().expect("tempdir");
        let authority = SecurityStateAuthorityImpl::new(SecurityStateConfig {
            user_data_path: directory.path().to_path_buf(),
            safe_reset: Arc::new(SafeResetAuthorityImpl::new(SafeResetConfig::unavailable(
                roots(directory.path()),
            ))),
            sidecar_state: unknown_sidecar_state(),
            reload_secrets: restart_required_reloader(),
        });
        let answer = authority.invoke("sidecar.getState", &Value::Null);
        assert_eq!(answer["ok"], json!(false));
        assert_eq!(answer["error"], json!("sidecar_state_unavailable"));
    }

    // ── the reload seam ────────────────────────────────────────────────────

    /// A one-shot loopback listener standing in for the sidecar. Hands back the
    /// whole request it read so a test can assert what was actually sent.
    pub(super) fn serve_once(response: &'static str) -> (String, std::thread::JoinHandle<String>) {
        use std::io::{Read as _, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let handle = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("accept");
            let mut buffer = [0u8; 8192];
            let read = socket.read(&mut buffer).unwrap_or(0);
            let request = String::from_utf8_lossy(&buffer[..read]).into_owned();
            let _ = socket.write_all(response.as_bytes());
            let _ = socket.flush();
            request
        });
        (origin, handle)
    }

    pub(super) fn reloader_for(origin: &str, user_data: &std::path::Path) -> SecretsReloader {
        sidecar_secrets_reloader(SidecarSecretsReloaderConfig {
            user_data_path: user_data.to_path_buf(),
            sidecar_origin: origin.to_owned(),
            launch_token: "launch-token-for-this-launch".to_owned(),
            admission_secret: "admission-secret-for-this-launch".to_owned(),
            timeout: std::time::Duration::from_secs(5),
        })
    }

    /// THE DEFECT. Every save reported `restart_required` because the shell
    /// wired a reloader that always answered false. With a reload the sidecar
    /// confirms, the honest report is `ready` — and `ready` carries NO warning,
    /// because the host contract accepts exactly one of the two shapes.
    #[cfg(windows)]
    #[test]
    fn a_confirmed_reload_reports_ready_rather_than_restart_required() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("a test profile this user can unwrap");
        let (reloader, calls) = recording_reloader(true);
        let authority = authority_with(directory.path(), reloader);

        let saved = authority.invoke(
            "secrets.set",
            &json!({ "providerId": "openai", "value": "sk-live-value" }),
        );
        assert_eq!(saved["ok"], json!(true), "{saved}");
        assert_eq!(saved["runtimeState"], json!("ready"));
        assert!(saved.get("warning").is_none(), "{saved}");
        assert!(!saved.to_string().contains("sk-live-value"));

        let removed = authority.invoke("secrets.delete", &json!("openai"));
        assert_eq!(removed["ok"], json!(true), "{removed}");
        assert_eq!(removed["runtimeState"], json!("ready"));
        assert!(removed.get("warning").is_none(), "{removed}");

        // The seam is told WHICH provider changed and HOW, so the sidecar can
        // set one variable rather than re-reading the whole store.
        assert_eq!(
            calls
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone(),
            vec![
                ("set".to_owned(), "openai".to_owned()),
                ("delete".to_owned(), "openai".to_owned()),
            ]
        );
    }

    /// A reloader that could not reach the running process keeps the honest
    /// report. Readiness is never faked over a failed reload.
    #[cfg(windows)]
    #[test]
    fn an_unconfirmed_reload_keeps_the_honest_restart_required_report() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("a test profile this user can unwrap");
        let (reloader, _calls) = recording_reloader(false);
        let authority = authority_with(directory.path(), reloader);

        let saved = authority.invoke(
            "secrets.set",
            &json!({ "providerId": "openai", "value": "sk-live-value" }),
        );
        assert_eq!(saved["runtimeState"], json!("restart_required"));
        assert_eq!(saved["warning"], json!("secret_runtime_reload_failed"));
    }

    /// What the production reloader actually sends: BOTH shell-held factors,
    /// the provider id, and the value as the store decrypts it. The renderer
    /// holds neither factor and the sidecar origin is not reachable from it.
    #[cfg(windows)]
    #[test]
    fn the_sidecar_reloader_posts_the_decrypted_value_with_both_shell_factors() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("a test profile this user can unwrap");
        let stored = authority(directory.path());
        assert_eq!(
            stored.invoke(
                "secrets.set",
                &json!({ "providerId": "deepseek", "value": "sk-deepseek-live" })
            )["ok"],
            json!(true)
        );

        let (origin, server) = serve_once(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 36\r\n\r\n{\"ok\":true,\"providerId\":\"deepseek\"}",
        );
        let reloader = reloader_for(&origin, directory.path());
        assert!(reloader("set", "deepseek"), "a confirmed reload is true");
        let request = server.join().expect("server");
        let lowered = request.to_ascii_lowercase();
        assert!(lowered.starts_with(&format!(
            "post {} http/1.1",
            SECRET_RELOAD_ROUTE
        )));
        assert!(
            lowered.contains("x-codevalanche-desktop-launch-token: launch-token-for-this-launch")
        );
        assert!(
            lowered.contains("x-codevalanche-desktop-admission: admission-secret-for-this-launch")
        );
        assert!(request.contains("\"providerId\":\"deepseek\""));
        // The value the sidecar has to set, decrypted from the store it was
        // just written to.
        assert!(request.contains("\"value\":\"sk-deepseek-live\""));
    }

    /// A delete clears the variable rather than leaving the old key live.
    #[cfg(windows)]
    #[test]
    fn a_delete_asks_the_sidecar_to_clear_the_variable() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("a test profile this user can unwrap");
        let (origin, server) = serve_once(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 34\r\n\r\n{\"ok\":true,\"providerId\":\"openai\"}",
        );
        let reloader = reloader_for(&origin, directory.path());
        assert!(reloader("delete", "openai"));
        let request = server.join().expect("server");
        assert!(request.contains("\"providerId\":\"openai\""));
        assert!(request.contains("\"value\":\"\""));
    }

    /// Three ways a reload is NOT confirmed, and all three stay false so the
    /// row keeps saying `restart_required`.
    #[cfg(windows)]
    #[test]
    fn an_unconfirmed_sidecar_answer_is_never_read_as_ready() {
        let directory = tempdir().expect("tempdir");
        super::super::secrets_custody::write_test_local_state(directory.path())
            .expect("a test profile this user can unwrap");

        // 1. A 2xx that names a DIFFERENT provider is not confirmation.
        let (origin, server) = serve_once(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 34\r\n\r\n{\"ok\":true,\"providerId\":\"gemini\"}",
        );
        assert!(!reloader_for(&origin, directory.path())("delete", "openai"));
        let _ = server.join();

        // 2. A refusal.
        let (origin, server) = serve_once(
            "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: 34\r\n\r\n{\"ok\":false,\"reason\":\"rejected\"}",
        );
        assert!(!reloader_for(&origin, directory.path())("delete", "openai"));
        let _ = server.join();

        // 3. No sidecar listening at all — the packaged app before the sidecar
        //    is up, or after it died.
        assert!(!reloader_for("http://127.0.0.1:1", directory.path())(
            "delete", "openai"
        ));
    }

    /// An unknown provider never becomes a request: there is no variable to
    /// set, and a reload nobody can name is not one to attempt.
    #[test]
    fn an_unknown_provider_is_never_posted_to_the_sidecar() {
        let directory = tempdir().expect("tempdir");
        // Port 1 would be a transport failure; the point is that the reloader
        // refuses BEFORE any socket is opened, so either way it is false.
        let reloader = reloader_for("http://127.0.0.1:1", directory.path());
        assert!(!reloader("set", "nope"));
        assert!(!reloader("delete", "nope"));
        // An unknown MUTATION kind is refused the same way.
        assert!(!reloader("rotate", "openai"));
    }
}

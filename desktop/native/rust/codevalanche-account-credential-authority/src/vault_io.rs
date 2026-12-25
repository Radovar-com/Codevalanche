use serde_json::{json, Value};
use std::path::{Path, PathBuf};

use codevalanche_fs_atomic::atomic::move_entry;

pub(super) fn read_vault_bytes(
    read: impl FnOnce() -> std::io::Result<Vec<u8>>,
) -> Result<Vec<u8>, String> {
    read().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "missing".into()
        } else {
            "token_store_read_failed".into()
        }
    })
}

/// The refusals that say this file will never open again: damaged, sealed by a
/// key this machine no longer has, or written by another install. The others (a
/// denied read, a wrong clock, a migration that could not be written) can clear
/// on a retry and never lose the saved accounts.
pub(super) fn unreadable_for_good(error: &str) -> bool {
    matches!(
        error,
        "corrupted" | "decrypt_failed" | "envelope_binding_mismatch"
    )
}

fn set_aside_path(vault: &Path) -> PathBuf {
    vault.with_extension("unreadable.json")
}

/// Runs `save` over the accounts already stored.
///
/// A sign-in that just succeeded must not be refused because an OLD vault can
/// no longer be opened: before, that person could never sign in again on that
/// computer. The unreadable file is set aside (not deleted) and the new account
/// starts a fresh vault; when the write fails the file goes back to its place.
pub(super) fn with_vault_for_save<T>(
    previous: Result<(Value, bool), String>,
    vault: &Path,
    save: impl FnOnce(Value) -> Result<T, String>,
) -> Result<T, String> {
    match previous {
        Ok((value, _)) => save(value),
        Err(error) if error == "missing" => save(json!({ "accounts": [] })),
        Err(error) if unreadable_for_good(&error) => {
            let aside = set_aside_path(vault);
            move_entry(vault, &aside).map_err(|_| "token_store_write_failed")?;
            save(json!({ "accounts": [] })).inspect_err(|_| {
                let _ = move_entry(&aside, vault);
            })
        }
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Error, ErrorKind};

    #[test]
    fn a_denied_read_never_reaches_the_vault_writer() {
        let original = br#"{"accounts":[{"accountRef":"account-a"},{"accountRef":"account-b"}]}"#;
        let mut persisted = original.to_vec();
        let previous = read_vault_bytes(|| Err(Error::from(ErrorKind::PermissionDenied)))
            .map(|bytes| (serde_json::from_slice(&bytes).unwrap(), false));
        let result = with_vault_for_save(previous, Path::new("unused"), |mut vault| {
            vault["accounts"].as_array_mut().unwrap().push(json!({"accountRef":"account-c"}));
            persisted = serde_json::to_vec(&vault).unwrap();
            Ok(())
        });
        assert_eq!(persisted, original, "a read refusal must preserve every saved account");
        assert_eq!(result, Err("token_store_read_failed".into()));
    }

    #[test]
    fn only_not_found_allows_creating_an_empty_vault() {
        let previous = read_vault_bytes(|| Err(Error::from(ErrorKind::NotFound)))
            .map(|bytes| (serde_json::from_slice(&bytes).unwrap(), false));
        let result = with_vault_for_save(previous, Path::new("unused"), |vault| Ok(vault));
        assert_eq!(result.unwrap(), json!({"accounts":[]}));
        for kind in [ErrorKind::PermissionDenied, ErrorKind::Interrupted, ErrorKind::Other] {
            assert_eq!(read_vault_bytes(|| Err(Error::from(kind))), Err("token_store_read_failed".into()));
        }
    }

    #[test]
    fn a_successful_retry_preserves_existing_accounts() {
        let bytes = br#"{"accounts":[{"accountRef":"account-a"},{"accountRef":"account-b"}]}"#;
        let previous = read_vault_bytes(|| Ok(bytes.to_vec()))
            .map(|bytes| (serde_json::from_slice(&bytes).unwrap(), false));
        let saved = with_vault_for_save(previous, Path::new("unused"), |mut vault| {
            vault["accounts"].as_array_mut().unwrap().push(json!({"accountRef":"account-c"}));
            Ok(vault)
        }).unwrap();
        assert_eq!(saved, json!({"accounts":[{"accountRef":"account-a"},{"accountRef":"account-b"},{"accountRef":"account-c"}]}));
    }
}

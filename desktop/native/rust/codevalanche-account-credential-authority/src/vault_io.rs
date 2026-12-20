use serde_json::{json, Value};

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

pub(super) fn with_vault_for_save<T>(
    previous: Result<(Value, bool), String>,
    save: impl FnOnce(Value) -> Result<T, String>,
) -> Result<T, String> {
    let previous = match previous {
        Ok((value, _)) => value,
        Err(error) if error == "missing" => json!({ "accounts": [] }),
        Err(error) => {
            return Err(if error == "migration_failed" || error == "token_store_read_failed" {
                error
            } else {
                "token_store_corrupted".into()
            });
        }
    };
    save(previous)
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
        let result = with_vault_for_save(previous, |mut vault| {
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
        let result = with_vault_for_save(previous, |vault| Ok(vault));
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
        let saved = with_vault_for_save(previous, |mut vault| {
            vault["accounts"].as_array_mut().unwrap().push(json!({"accountRef":"account-c"}));
            Ok(vault)
        }).unwrap();
        assert_eq!(saved, json!({"accounts":[{"accountRef":"account-a"},{"accountRef":"account-b"},{"accountRef":"account-c"}]}));
    }
}

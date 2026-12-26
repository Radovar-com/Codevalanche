//! Reuse successful responses for identical files or proven scalar/clock edits.
//! Always read the file first: timestamps, inode identities and file sizes cannot
//! prove that an external writer or an in-process Node rollback left it intact.

use super::*;

mod template;

const LARGE_DOCUMENT_BYTES: usize = 1024 * 1024;
static LAST_VALID: OnceLock<Remembered> = OnceLock::new();

/// What this process keeps in memory about the settings files: the last answer read
/// from one, and the newest change applied to each value (`write_order.rs`).
#[derive(Default)]
struct Remembered {
    answer: Mutex<Option<Entry>>,
    applied: Mutex<write_order::Applied>,
}

pub(super) fn applied() -> &'static Mutex<write_order::Applied> {
    &LAST_VALID.get_or_init(Default::default).applied
}

struct Entry {
    source: Vec<u8>,
    tenant: JsString,
    user: JsString,
    response: Value,
    template: Option<template::Template>,
}

pub(super) fn read(root: &Path, tenant: &[u16], user: &[u16], now: &str) -> Result<Value, String> {
    let source = match read_source(&root.join(PRIVATE_DIRECTORY).join(FILE_NAME))? {
        Source::Missing => read_source(&root.join(FILE_NAME))?,
        present => present,
    };
    let Source::Present(Some(bytes)) = source else {
        return Ok(response(200, true, ok(empty(tenant, user, now))));
    };
    // One entry per helper, never one entry per tenant. Small/invalid/missing
    // documents are not retained and their fallback clock is never cached.
    let cache = &LAST_VALID.get_or_init(Default::default).answer;
    let cacheable =
        bytes.len() > LARGE_DOCUMENT_BYTES && bytes.len() <= MAX_DOCUMENT_BYTES as usize;
    if cacheable {
        let cached = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = cached
            .as_ref()
            .filter(|entry| entry.tenant == tenant && entry.user == user)
        {
            if entry.source == bytes {
                return Ok(entry.response.clone());
            }
            if let Some(body) = entry.template.as_ref().and_then(|template| {
                template.rewrite(&entry.source, &bytes, entry.response["bodyJson"].as_str()?)
            }) {
                let mut result = Value::Object(
                    entry
                        .response
                        .as_object()
                        .expect("cached response frame")
                        .iter()
                        .filter(|(key, _)| key.as_str() != "bodyJson")
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect(),
                );
                result["bodyJson"] = Value::String(body);
                return Ok(result);
            }
        }
    }
    let document = js_json::parse(&String::from_utf8_lossy(&bytes))
        .ok()
        .map(|raw| normalize(&js_json::JsValueGuard::new(raw)))
        .transpose()?
        .flatten();
    let document = for_subject(document, tenant, user);
    let valid = document.is_some();
    let canonical = document
        .as_ref()
        .filter(|_| cacheable)
        .and_then(|document| template::Canonical::new(&bytes, document));
    let result = response(
        200,
        true,
        ok(document.unwrap_or_else(|| empty(tenant, user, now))),
    );
    if valid && cacheable {
        let template =
            canonical.and_then(|canonical| canonical.bind(&bytes, result["bodyJson"].as_str()?));
        *cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Entry {
            source: bytes,
            tenant: tenant.to_vec(),
            user: user.to_vec(),
            response: result.clone(),
            template,
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    const NOW: &str = "2026-10-27T12:00:00.000Z";
    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "astra124-read-cache-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(root.join(PRIVATE_DIRECTORY)).unwrap();
            Self(root)
        }
        fn current(&self) -> PathBuf {
            self.0.join(RELATIVE_FILE)
        }
        fn seed(&self, document: &J) {
            fs::write(
                self.current(),
                format!("{}\n", js_json::stringify(document, true)),
            )
            .unwrap();
        }
        fn get(&self, tenant: &str, user: &str, now: &str) -> Value {
            super::super::handle(
                &self.0,
                &units(tenant),
                &units(user),
                "GET",
                "",
                now,
                WritePathState::default(),
            )
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn large_document() -> J {
        let mut doc = empty(&units("tenant"), &units("user"), NOW);
        let preferences = (0..40)
            .map(|index| {
                (
                    units(&format!("codevalanche-studio:pane-layout:v2:ws:c{index}")),
                    string(&"x".repeat(30000)),
                )
            })
            .collect();
        set(&mut doc, "rendererPreferences", J::Object(preferences));
        doc
    }
    fn expected(document: J) -> Value {
        response(200, true, ok(document))
    }

    #[test]
    fn warm_large_cache_preserves_identity_and_fresh_invalid_fallback_clocks() {
        let fixture = Fixture::new();
        let doc = large_document();
        fixture.seed(&doc);
        assert!(fs::metadata(fixture.current()).unwrap().len() > LARGE_DOCUMENT_BYTES as u64);
        assert_eq!(fixture.get("tenant", "user", NOW), expected(doc.clone()));
        for (tenant, user) in [("other", "user"), ("tenant", "other")] {
            assert_eq!(
                fixture.get(tenant, user, NOW),
                expected(empty(&units(tenant), &units(user), NOW))
            );
        }
        assert_eq!(fixture.get("tenant", "user", NOW), expected(doc));
        fs::write(fixture.current(), "{").unwrap();
        for now in [NOW, "2026-10-27T12:00:01.000Z"] {
            assert_eq!(
                fixture.get("tenant", "user", now),
                expected(empty(&units("tenant"), &units("user"), now))
            );
        }
    }

    #[test]
    fn warm_large_cache_preserves_missing_legacy_oversized_and_directory_results() {
        let fixture = Fixture::new();
        let doc = large_document();
        fixture.seed(&doc);
        assert_eq!(fixture.get("tenant", "user", NOW), expected(doc.clone()));
        fs::write(
            fixture.0.join(FILE_NAME),
            format!("{}\n", js_json::stringify(&doc, true)),
        )
        .unwrap();
        fs::remove_file(fixture.current()).unwrap();
        assert_eq!(fixture.get("tenant", "user", NOW), expected(doc.clone()));
        fs::write(
            fixture.current(),
            " ".repeat(MAX_DOCUMENT_BYTES as usize + 1),
        )
        .unwrap();
        assert_eq!(
            fixture.get("tenant", "user", NOW),
            expected(empty(&units("tenant"), &units("user"), NOW))
        );
        fs::remove_file(fixture.current()).unwrap();
        fs::create_dir(fixture.current()).unwrap();
        assert_eq!(
            fixture.get("tenant", "user", NOW),
            response(
                500,
                true,
                error("EISDIR: illegal operation on a directory, read")
            )
        );
        fs::remove_dir(fixture.current()).unwrap();
        fs::remove_file(fixture.0.join(FILE_NAME)).unwrap();
        assert_eq!(
            fixture.get("tenant", "user", NOW),
            expected(empty(&units("tenant"), &units("user"), NOW))
        );
    }

    #[test]
    fn warm_large_cache_preserves_stored_schema_exception() {
        let fixture = Fixture::new();
        let mut doc = large_document();
        fixture.seed(&doc);
        assert_eq!(fixture.get("tenant", "user", NOW), expected(doc.clone()));
        set(
            &mut doc,
            "tenantId",
            object(vec![("length", object(vec![("toString", J::Null)]))]),
        );
        fixture.seed(&doc);
        assert_eq!(
            fixture.get("tenant", "user", NOW),
            response(500, true, error(SCHEMA_TYPE_ERROR))
        );
    }
}

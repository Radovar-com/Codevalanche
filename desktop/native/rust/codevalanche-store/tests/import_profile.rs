//! BD-2: importing old app-data profiles. Synthetic profile with every
//! cataloged format (corrupt lines, a secret that must be skipped), and a
//! 1.0.1-shaped profile. Double run = same database; the old folder is
//! byte-identical afterwards.

mod support;

use std::collections::BTreeMap;
use std::path::Path;

use codevalanche_store::import::{
    catalog, import_profile, keys, FormatClass, ImportOptions, Outcome,
};
use codevalanche_store::{Store, StoreOptions};
use support::profile_fixture::{
    build_profile_101, build_synthetic_profile, snapshot, write, SECRET_MARKER,
};

fn open(dir: &Path) -> Store {
    Store::open(
        dir.join("store.sqlite"),
        StoreOptions {
            backup_interval: None,
            ..StoreOptions::default()
        },
    )
    .unwrap()
    .0
}

/// Every row of every table, as text, in a stable order.
fn dump(store: &Store) -> Vec<String> {
    store
        .read(|v| {
            let c = v.connection();
            let mut out = Vec::new();
            for (table, order) in [
                ("documents", "domain, key"),
                ("events", "seq"),
                ("import_files", "source_path, content_hash"),
                ("import_event_origins", "origin"),
            ] {
                let mut stmt = c.prepare(&format!("SELECT * FROM {table} ORDER BY {order}"))?;
                let cols = stmt.column_count();
                let rows = stmt.query_map([], |r| {
                    let mut cells = Vec::with_capacity(cols);
                    for i in 0..cols {
                        let v: rusqlite::types::Value = r.get(i)?;
                        cells.push(format!("{v:?}"));
                    }
                    Ok(format!("{table}|{}", cells.join("|")))
                })?;
                for row in rows {
                    out.push(row?);
                }
            }
            Ok(out)
        })
        .unwrap()
}

#[test]
fn synthetic_profile_with_every_format_imports_once_and_leaves_the_folder_untouched() {
    let profile = tempfile::tempdir().unwrap();
    let db = tempfile::tempdir().unwrap();
    let expected = build_synthetic_profile(profile.path());
    let before = snapshot(profile.path());
    let store = open(db.path());

    let report = import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();

    // Every catalog format is present in the fixture and handled by its class.
    for rule in catalog() {
        let files: Vec<_> = report
            .files
            .iter()
            .filter(|f| f.format == Some(rule.id))
            .collect();
        assert!(
            !files.is_empty(),
            "format {} missing from the fixture",
            rule.id
        );
        for f in files {
            let want = match rule.class {
                FormatClass::Secret => keys::SKIP_SECRET,
                FormatClass::Ephemeral => keys::SKIP_EPHEMERAL,
                FormatClass::Binary => keys::SKIP_BINARY,
                _ => f.reason, // checked per file below
            };
            assert_eq!(f.reason, want, "{} ({})", f.path, rule.id);
        }
    }

    for (rel, exp) in &expected {
        let f = report
            .file(rel)
            .unwrap_or_else(|| panic!("{rel} not in report"));
        if matches!(rel.as_str(), "harness-choices.json" | "feature-flags.json") {
            continue;
        }
        assert_eq!(f.outcome, Outcome::Imported, "{rel}: {f:?}");
        let class = codevalanche_store::import::classify(rel).unwrap().class;
        if class == FormatClass::Document {
            assert_eq!(f.items_written, 1, "{rel}");
        } else {
            assert_eq!(f.items_written, exp.valid_lines, "{rel}");
            let got: Vec<(u64, &str)> =
                f.skipped_lines.iter().map(|s| (s.line, s.reason)).collect();
            assert_eq!(got, exp.skipped_lines, "{rel}");
        }
    }

    // Edge files.
    assert_eq!(
        report.file("mystery-folder/thing.dat").unwrap().reason,
        keys::SKIP_UNKNOWN
    );
    assert_eq!(
        report.file("feature-flags.json").unwrap().reason,
        keys::SKIP_INVALID_DOCUMENT
    );
    assert_eq!(
        report.file("harness-choices.json").unwrap().reason,
        keys::SKIP_EMPTY
    );
    let unlisted = report.file("new-integration/oauth-token.json").unwrap();
    assert_eq!(
        (unlisted.reason, unlisted.format),
        (keys::SKIP_SECRET, Some("secret-by-name"))
    );

    // Real shapes landed as documents and events.
    let settings = store
        .get_document("legacy.settings", "settings.json")
        .unwrap()
        .unwrap();
    assert_eq!(
        settings.body["profile"]["displayName"], "Ana Ș.",
        "BOM stripped, UTF-8 kept"
    );
    assert_eq!(settings.kind, "settings.legacy");
    let v2 = store
        .read(|v| v.events("legacy/agent-events-v2/events.jsonl", 0, 10))
        .unwrap();
    assert_eq!(
        v2.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(),
        ["run.started", "message.delta"]
    );
    assert_eq!(v2[1].body["payload"]["text"], "Bună");
    let dup = store
        .read(|v| v.count_events("legacy/mobile-live-agent-events/dup.jsonl"))
        .unwrap();
    assert_eq!(dup, 2, "identical lines are distinct events");

    // No secret content anywhere in the database.
    assert!(
        dump(&store).iter().all(|row| !row.contains(SECRET_MARKER)),
        "a secret leaked into the database"
    );
    assert!(
        report.totals.secrets_skipped
            >= catalog()
                .iter()
                .filter(|r| r.class == FormatClass::Secret)
                .count() as u64
    );

    // Second run: nothing new, same database.
    let first = dump(&store);
    let again = import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();
    assert_eq!(
        dump(&store),
        first,
        "double run must not change the database"
    );
    assert_eq!(
        again.totals.documents_written + again.totals.events_written,
        0
    );
    assert_eq!(again.totals.files_imported, 0);
    assert_eq!(
        again.totals.files_already_imported,
        report.totals.files_imported
    );

    // The old folder is byte-identical, with no file or folder added.
    assert_eq!(snapshot(profile.path()), before);

    // The report is serialisable for the UI (keys only, no prose).
    let json = serde_json::to_string(&report).unwrap();
    assert!(json.contains("\"import.skip.secret\""));
}

#[test]
fn old_101_profile_imports_its_formats_and_skips_secrets() {
    let profile = tempfile::tempdir().unwrap();
    let db = tempfile::tempdir().unwrap();
    build_profile_101(profile.path());
    let before = snapshot(profile.path());
    let store = open(db.path());
    let report = import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();

    let reason = |p: &str| report.file(p).unwrap_or_else(|| panic!("{p}")).reason;
    for p in [
        "settings.json",
        "codex-threads.json",
        "claude-threads.json",
        "harness-choices.json",
        "plugins-registry.json",
        "browser-history.json",
        "appearance/menu-keymap.json",
        "session-recovery/session/current.json",
        "agent-events-v2/manifest.json",
        "updates/installation-id.json",
        ".creator-workspaces/tenant-guest/cws_8f2a/.creator/workspace.json",
        ".creator-workspaces/tenant-guest/cws_8f2a/.creator/conversations.json",
        ".creator-workspaces/tenant-guest/cws_8f2a/.creator/conversation-messages.json",
        "agent-events/events.jsonl",
        "mobile-live-agent-events/2026-10.jsonl",
        "agent-events-v2/events.jsonl",
        "agent-events-v2/events.audit.jsonl",
        "context-os/conversation-turn-ledgers-v1/a/b/c/turns.jsonl",
        "ai-usage-ledger/tenants/guest/ai-usage-2026-10.jsonl",
        "updates/update-audit.jsonl",
    ] {
        assert_eq!(reason(p), keys::FILE_IMPORTED, "{p}");
    }
    for p in [
        "auth/creator-desktop-secrets.json",
        "auth/creator-session-secret",
        "codex-account-profiles/p1/auth.json",
        "Local State",
        "agent-events/events.audit.key",
        "agent-events-v2/events.audit.key",
    ] {
        assert_eq!(reason(p), keys::SKIP_SECRET, "{p}");
    }
    for p in [
        "agent-events-dev/events.jsonl",
        "dev-agent-events/run.jsonl",
        "agent-events-v2/events.head.json",
        "agent-events-v2/events.append.lock",
        "agent-events-v2/leases/r1.lease.json",
        "appearance/window-state.json",
        "session-recovery/session/.session.lock",
        "context-os/conversation-turn-ledgers-v1/a/b/c/turns.jsonl.lock",
        ".creator-workspaces/tenant-guest/cws_8f2a/.creator/workspace.lease.json",
        "logs/main.log",
        "codevalanche-engine/engine.lock",
    ] {
        assert_eq!(reason(p), keys::SKIP_EPHEMERAL, "{p}");
    }
    for p in [
        "Cache/data_0",
        ".creator-workspaces/tenant-guest/cws_8f2a/.creator/chat-attachments/img.png",
        ".creator-workspaces/tenant-guest/cws_8f2a/index.html",
    ] {
        assert_eq!(reason(p), keys::SKIP_BINARY, "{p}");
    }
    let mobile = report
        .file("mobile-live-agent-events/2026-10.jsonl")
        .unwrap();
    assert_eq!(mobile.items_written, 1);
    assert_eq!(mobile.skipped_lines[0].reason, keys::LINE_TRUNCATED_TAIL);
    let threads = store
        .get_document("legacy.codex-threads", "codex-threads.json")
        .unwrap()
        .unwrap();
    assert_eq!(threads.body["format"], "creator.desktop.codex_threads.v1");
    let old_events = store
        .read(|v| v.events("legacy/agent-events/events.jsonl", 0, 10))
        .unwrap();
    assert_eq!(
        old_events
            .iter()
            .map(|e| e.kind.as_str())
            .collect::<Vec<_>>(),
        ["started", "finished"]
    );

    assert!(dump(&store).iter().all(|r| !r.contains(SECRET_MARKER)));
    let first = dump(&store);
    import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();
    assert_eq!(dump(&store), first);
    assert_eq!(snapshot(profile.path()), before);
}

#[test]
fn grown_logs_add_only_new_lines_and_changed_documents_update() {
    let profile = tempfile::tempdir().unwrap();
    let db = tempfile::tempdir().unwrap();
    let store = open(db.path());
    let log = "agent-events-v2/events.jsonl";
    write(profile.path(), log, b"{\"seq\":1}\n{\"seq\":2}\n");
    write(profile.path(), "settings.json", br#"{"a":1}"#);
    import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();

    write(
        profile.path(),
        log,
        b"{\"seq\":1}\n{\"seq\":2}\n{\"seq\":3}\n",
    );
    write(profile.path(), "settings.json", br#"{"a":2}"#);
    let r = import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();
    let f = r.file(log).unwrap();
    assert_eq!(
        (f.outcome, f.items_written, f.items_already_present),
        (Outcome::Updated, 1, 2)
    );
    assert_eq!(
        store
            .read(|v| v.count_events(&format!("legacy/{log}")))
            .unwrap(),
        3
    );
    let s = store
        .get_document("legacy.settings", "settings.json")
        .unwrap()
        .unwrap();
    assert_eq!((s.revision, s.body["a"].as_i64()), (2, Some(2)));
    assert_eq!(r.file("settings.json").unwrap().outcome, Outcome::Updated);

    // Whitespace-only change: new hash, same body → no new revision.
    write(profile.path(), "settings.json", b"{ \"a\" : 2 }\n");
    import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();
    assert_eq!(
        store
            .get_document("legacy.settings", "settings.json")
            .unwrap()
            .unwrap()
            .revision,
        2
    );
}

#[test]
fn small_transactions_give_the_same_result() {
    let profile = tempfile::tempdir().unwrap();
    build_synthetic_profile(profile.path());
    let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (sa, sb) = (open(a.path()), open(b.path()));
    import_profile(&sa, profile.path(), &ImportOptions::default()).unwrap();
    import_profile(
        &sb,
        profile.path(),
        &ImportOptions {
            lines_per_transaction: 1,
            ..ImportOptions::default()
        },
    )
    .unwrap();
    let strip = |rows: Vec<String>| -> BTreeMap<String, usize> {
        // Timestamps differ between the two stores; compare counts per table.
        let mut m = BTreeMap::new();
        for r in rows {
            *m.entry(r.split('|').next().unwrap().to_owned())
                .or_insert(0) += 1;
        }
        m
    };
    assert_eq!(strip(dump(&sa)), strip(dump(&sb)));
}

#[cfg(unix)]
#[test]
fn symlinks_are_not_followed() {
    let profile = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    write(outside.path(), "settings.json", br#"{"outside":true}"#);
    std::os::unix::fs::symlink(
        outside.path().join("settings.json"),
        profile.path().join("settings.json"),
    )
    .unwrap();
    let db = tempfile::tempdir().unwrap();
    let store = open(db.path());
    let r = import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();
    assert_eq!(r.file("settings.json").unwrap().reason, keys::SKIP_LINK);
}

#[cfg(windows)]
#[test]
fn junctions_are_not_followed() {
    let profile = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    write(outside.path(), "settings.json", br#"{"outside":true}"#);
    let link = profile.path().join("linked");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(outside.path())
        .output()
        .unwrap();
    assert!(status.status.success(), "mklink /J failed: {status:?}");
    let db = tempfile::tempdir().unwrap();
    let store = open(db.path());
    let r = import_profile(&store, profile.path(), &ImportOptions::default()).unwrap();
    assert_eq!(r.file("linked").unwrap().reason, keys::SKIP_LINK);
    assert!(r.file("linked/settings.json").is_none());
    // Remove the junction itself (not its target) before the temp dirs clean up.
    std::fs::remove_dir(&link).unwrap();
}

//! Explicit-fixture tests of the production release-history continuation and
//! real native host. Only the helper executable is borrowed from the caller;
//! changelog, audit chains, profile, homes and child temp files are test-owned.
use super::*;
use crate::{native_live_state::Sources, proxy::http_ingress::session::SessionSource};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const VERSION: &str = "1.1.25";
const MILLISECONDS: &str = "2026-11-05T09:10:11.123Z";
const MICROSECONDS: &str = "2026-11-05T09:10:11.123456Z";
const SEVEN_FRACTIONS: &str = "2026-11-05T09:10:11.1234567Z";

fn chain(dates: &[&str], checks: bool) -> String {
    let schema = if checks {
        "codevalanche-desktop-update-check-audit-v1"
    } else {
        "codevalanche-desktop-update-audit-v1"
    };
    let mut previous = Value::Null;
    let mut lines = String::new();
    for (index, date) in dates.iter().enumerate() {
        // Hash the precise UTF-8 JSON that is written. Install audit verification
        // hashes the raw unsigned prefix; check verification preserves key order.
        let tail = if checks {
            r#""event":"update_check_succeeded","outcome":"up_to_date","fromVersion":"1.1.25","toVersion":"","rolloutStage":"general","reason":"""#
        } else {
            r#""event":"installer_launch_authorized","fromVersion":"1.1.24","toVersion":"1.1.25","rolloutStage":"general","reason":"fixture","installerPath":"","updaterVerification":null"#
        };
        let unsigned = format!(
            "{{\"schema\":\"{schema}\",\"sequence\":{},\"previousHash\":{previous},\"occurredAt\":{},{tail}}}",
            index + 1, serde_json::to_string(date).unwrap(),
        );
        let digest = format!("{:x}", Sha256::digest(unsigned.as_bytes()));
        lines.push_str(&format!(
            "{},\"hash\":\"{digest}\"}}\n",
            &unsigned[..unsigned.len() - 1]
        ));
        previous = json!(digest);
    }
    lines
}

struct Fixture {
    _temp: tempfile::TempDir,
    config: KernelConfig,
    live: LiveStateRegister,
}
impl Fixture {
    fn new(install: &[&str], checks: &[&str]) -> Self {
        let host = PathBuf::from(
            std::env::var_os("CODEVALANCHE_TEST_NATIVE_HOST")
                .or_else(|| std::env::var_os(KERNEL_HOST_PATH))
                .expect("supply CODEVALANCHE_TEST_NATIVE_HOST or the prepared native kernel host"),
        );
        assert!(
            host.is_absolute() && host.is_file(),
            "explicit native-host fixture must be an existing absolute file"
        );
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let profile = root.join("profile");
        for path in [profile.join("updates"), root.join("home"), root.join("tmp")] {
            fs::create_dir_all(path).unwrap();
        }
        fs::write(root.join("CHANGELOG.md"),
            "# Changelog\n## v1.1.25 — 2026-11-05\n### Bug Fixes\n- Release history fixture\n## v1.1.24 — 2026-11-04\n- Previous fixture entry\n").unwrap();
        fs::write(
            profile.join("updates/update-audit.jsonl"),
            chain(install, false),
        )
        .unwrap();
        fs::write(
            profile.join("updates/update-check-audit.jsonl"),
            chain(checks, true),
        )
        .unwrap();
        let mut env = BTreeMap::from([
            ("NODE_ENV".into(), "production".into()),
            (KERNEL_HOST_PATH.into(), host.to_str().unwrap().to_owned()),
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                profile.to_str().unwrap().to_owned(),
            ),
            (
                "CODEVALANCHE_DESKTOP_CURRENT_VERSION".into(),
                VERSION.into(),
            ),
            (
                "HOME".into(),
                root.join("home").to_str().unwrap().to_owned(),
            ),
            ("TEMP".into(), root.join("tmp").to_str().unwrap().to_owned()),
            ("TMP".into(), root.join("tmp").to_str().unwrap().to_owned()),
        ]);
        // Only the production child's OS plumbing, never user credentials or
        // profile paths. KernelConfig applies its own CHILD_ENV whitelist again.
        for name in ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"] {
            if let Ok(value) = std::env::var(name) {
                env.insert(name.into(), value);
            }
        }
        let profile = Sources::new(env.clone(), root)
            .with_zone(Some("Europe/Helsinki"))
            .icu_profile()
            .unwrap();
        assert_eq!(
            profile["releaseHistory"]["datePresentation"]["timeZone"],
            "Europe/Helsinki"
        );
        let config = KernelConfig::from_values(
            &env.iter()
                .map(|(key, value)| (key.as_str(), value.as_str()))
                .collect(),
        );
        let live = LiveStateRegister::default();
        let now = Instant::now();
        let generation = "owned-release-history-test";
        live.begin_generation_at(generation, now);
        assert_eq!(live.apply(&json!({"kind":"liveStateFence","protocolVersion":1,"generation":generation,"pid":4343,"key":"icuProfile","seq":1}), now).0, 200);
        assert_eq!(live.apply(&json!({"kind":"liveStateSettle","protocolVersion":1,"generation":generation,"pid":4343,"key":"icuProfile","seq":1,"value":profile,"sentAtMs":0}), now).0, 200);
        Self {
            _temp: temp,
            config,
            live,
        }
    }

    fn release_history(&self) -> Value {
        let session = AdmittedSession {
            tenant_id: "local-dev".into(),
            user_id: "local-user".into(),
            provider: "codevalanche-desktop".into(),
            source: SessionSource::LocalDev,
            jti: "owned-release-history-test".into(),
            issued_at_ms: 0,
            expires_at_ms: i64::MAX,
            source_version: None,
        };
        let matched = RouteMatch {
            route: NativeRoute::ReleaseHistory,
            legacy_prefix: None,
        };
        let (response, leases) = serve(
            &matched,
            &session,
            &NativeRoute::ReleaseHistory.path().parse().unwrap(),
            &self.config,
            &self.live,
            SystemTime::now(),
        )
        .expect("the actual ReleaseHistory route must answer instead of icu_out_of_subset");
        assert_eq!(response.status, 200);
        assert_eq!(leases, vec![(LiveKey::IcuProfile, 1)]);
        let body: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["currentVersion"], VERSION);
        assert_eq!(body["entries"].as_array().unwrap().len(), 2);
        assert_eq!(body["entries"][0]["version"], VERSION);
        assert_eq!(body["entries"][0]["dateLabel"], "November 5, 2026");
        assert_eq!(
            body["entries"][0]["sections"][0]["items"][0]["text"],
            "Release history fixture"
        );
        body
    }

    fn profile(&self, zone: &str) -> (u16, Value) {
        let session = AdmittedSession {
            tenant_id: "local-dev".into(), user_id: "local-user".into(),
            provider: "codevalanche-desktop".into(), source: SessionSource::LocalDev,
            jti: "owned-profile-calendar-test".into(), issued_at_ms: 0,
            expires_at_ms: i64::MAX, source_version: None,
        };
        let matched = RouteMatch { route: NativeRoute::Profile, legacy_prefix: None };
        let uri = format!("{}?timeZone={}", NativeRoute::Profile.path(), zone.replace('/', "%2F")).parse().unwrap();
        let (response, _) = serve(&matched, &session, &uri, &self.config, &self.live, SystemTime::now())
            .expect("Profile must project native calendar zones without ICU refusal");
        (response.status, serde_json::from_slice(&response.body).unwrap())
    }
}

#[test]
fn real_profile_accepts_helsinki_iana_zone() {
    let fixture = Fixture::new(&[], &[]);
    assert_eq!(fixture.profile("UTC").0, 200, "unpressured fixture baseline");
    let (status, body) = fixture.profile("Europe/Helsinki");
    assert_eq!(status, 200);
    assert_eq!(body["ok"], true);
    assert_eq!(body["profile"]["snapshot"]["kind"], "ready");
}

#[test]
fn real_profile_rejects_bad_zone_as_client_input_not_backend_failure() {
    let (status, body) = Fixture::new(&[], &[]).profile("Invalid/NotAZone");
    assert_eq!(status, 400);
    assert_eq!(body["ok"], false);
}

#[test]
fn real_release_history_keeps_six_and_seven_fraction_audit_dates() {
    let dates = [MILLISECONDS, MICROSECONDS, SEVEN_FRACTIONS];
    assert_eq!(dates.map(str::len), [24, 27, 28]);
    let body = Fixture::new(&dates, &dates).release_history();
    for (state, rows) in [
        ("updateAuditState", "updateAudit"),
        ("updateChecksState", "updateChecks"),
    ] {
        assert_eq!(body[state], "ready");
        assert_eq!(body[rows].as_array().unwrap().len(), dates.len());
        for (row, date) in body[rows]
            .as_array()
            .unwrap()
            .iter()
            .zip(dates.iter().rev())
        {
            assert_eq!(row["occurredAt"], *date);
        }
    }
    assert_eq!(body["updateAuditRetention"]["firstSequence"], 1);
    assert_eq!(body["updateAuditRetention"]["lastSequence"], 3);
}

#[test]
fn real_release_history_marks_bad_date_collection_invalid_and_keeps_release_entries() {
    for bad_install in [true, false] {
        let bad = [MILLISECONDS, "not-an-iso-date"];
        let good = [MILLISECONDS];
        let (install, checks): (&[&str], &[&str]) = if bad_install {
            (&bad, &good)
        } else {
            (&good, &bad)
        };
        let body = Fixture::new(install, checks).release_history();
        let (bad_rows, bad_state, good_rows, good_state) = if bad_install {
            (
                "updateAudit",
                "updateAuditState",
                "updateChecks",
                "updateChecksState",
            )
        } else {
            (
                "updateChecks",
                "updateChecksState",
                "updateAudit",
                "updateAuditState",
            )
        };
        assert_eq!(body[bad_state], "invalid");
        assert_eq!(body[bad_rows], json!([]));
        assert_eq!(body[good_state], "ready");
        assert_eq!(body[good_rows].as_array().unwrap().len(), 1);
        if bad_install {
            assert!(body.get("updateAuditRetention").is_none());
        }
    }
}

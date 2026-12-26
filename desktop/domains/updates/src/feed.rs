use crate::{
    service::{FeedAuthority, HttpRequest, HttpTransport},
    storage, verify_feed,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read, path::Path};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    pub version: String,
    pub channel: String,
    pub commit: String,
    pub artifact_url: String,
    pub file_name: String,
    pub expected_total_bytes: u64,
    pub sha512: String,
    pub from_version: String,
    pub rollout_stage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signer_pins: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_policy: Option<String>,
    #[serde(skip)]
    pub installer_files_feed: Option<Value>,
}
pub(crate) struct VerifiedFeed {
    pub body: Value,
    pub document: Value,
}
impl std::ops::Deref for VerifiedFeed {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.body
    }
}
pub(crate) fn safe_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.bytes().next().unwrap().is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+_-".contains(&b))
        && value != "."
        && value != ".."
}
pub(crate) fn safe_file(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.ends_with(".exe")
        && value.bytes().next().unwrap().is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b". _()+-".contains(&b))
}
fn hex(value: &str, min: usize, max: usize) -> bool {
    value.len() >= min
        && value.len() <= max
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub(crate) fn timestamp(value: &str) -> Option<i64> {
    if !value.ends_with('Z') || value.len() < 20 || value.len() > 24 {
        return None;
    }
    if value.as_bytes().get(10) != Some(&b'T')
        || value
            .as_bytes()
            .get(19)
            .is_some_and(|b| *b != b'Z' && *b != b'.')
    {
        return None;
    }
    let parsed = DateTime::parse_from_rfc3339(value).ok()?;
    if parsed.format("%Y-%m-%dT%H:%M:%S").to_string() != value[..19] {
        return None;
    }
    Some(parsed.timestamp_millis())
}
/// Same ordering as the established desktop label contract, including two
/// numeric dev stamp groups: `1.0.0-stable-abcdef` equals `1.0.0`, and a later
/// `-dev.<date>-<time>` stamp is newer.
///
/// A SemVer pre-release (`-alpha`, `-beta`, `-rc`, `-pre`, `-preview`, with or
/// without a number) is OLDER than its release and than any label build of the
/// same version, and alpha < beta < rc. Before this rule `1.2.0-beta.1`
/// counted as newer than `1.2.0` (the `.1` was read as a fourth part), so a
/// person on a beta would never have been offered the final release.
pub fn compare_versions(current: &str, latest: &str) -> i8 {
    fn parts(v: &str) -> Vec<u128> {
        v.trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .map(|p| {
                let groups: Vec<_> = p
                    .split('-')
                    .take(2)
                    .take_while(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
                    .collect();
                let s = if groups.is_empty() {
                    p.chars()
                        .take_while(char::is_ascii_digit)
                        .collect::<String>()
                } else {
                    groups.join("")
                };
                s.parse().unwrap_or(0)
            })
            .collect()
    }
    let a = parts(current);
    let b = parts(latest);
    let base = |v: &[u128], i: usize| *v.get(i).unwrap_or(&0);
    for i in 0..3 {
        match base(&b, i).cmp(&base(&a, i)) {
            std::cmp::Ordering::Greater => return 1,
            std::cmp::Ordering::Less => return -1,
            _ => {}
        }
    }
    match (prerelease_rank(current), prerelease_rank(latest)) {
        (None, Some(_)) => return -1,
        (Some(_), None) => return 1,
        (Some(x), Some(y)) if x != y => return if y > x { 1 } else { -1 },
        _ => {}
    }
    for i in 3..a.len().max(b.len()) {
        match base(&b, i).cmp(&base(&a, i)) {
            std::cmp::Ordering::Greater => return 1,
            std::cmp::Ordering::Less => return -1,
            _ => {}
        }
    }
    0
}
/// The rank of a SemVer pre-release tag right after the `major.minor.patch`
/// core (`alpha` 0, `beta` 1, `rc`/`pre`/`preview` 2), or `None` for a release
/// or a label build (`-stable-...`, `-dev...`, a numeric stamp).
fn prerelease_rank(version: &str) -> Option<u8> {
    let v = version.trim().trim_start_matches(['v', 'V']);
    let suffix = &v[v.find(['-', '+'])?..];
    if !suffix.starts_with('-') {
        return None;
    }
    let tag: String = suffix[1..]
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_ascii_lowercase();
    match tag.as_str() {
        "alpha" | "a" => Some(0),
        "beta" | "b" => Some(1),
        "rc" | "pre" | "preview" => Some(2),
        _ => None,
    }
}
fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}
fn pin_valid(pins: &Value) -> bool {
    hex(string(pins, "subjectSha256"), 64, 64) && hex(string(pins, "thumbprintSha256"), 64, 64)
}
fn floor_valid(version: &str) -> bool {
    let split = version.find(['-', '+']);
    let base = split.map(|i| &version[..i]).unwrap_or(version);
    let parts: Vec<_> = base.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && split.is_none_or(|i| {
            let suffix = &version[i + 1..];
            !suffix.is_empty()
                && suffix.len() <= 96
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
        })
}

// Older Windows feeds predate the arch field and were exclusively x64.
// Check the signed body before it can advance the high-water mark, even
// when a publisher accidentally places a valid feed on the wrong channel URL.
use codevalanche_platform_core::WINDOWS_PACKAGE_ARCH as WINDOWS_ARCH;

fn check_arch(body: &Value, expected: &str) -> Result<(), String> {
    let arch = body.get("arch").map_or(Some("x64"), Value::as_str);
    if arch != Some(expected) {
        return Err("update_arch_mismatch".into());
    }
    let installer = body.get("installer").filter(|v| v.is_object()).or_else(|| {
        body["files"]
            .as_array()
            .and_then(|files| files.iter().find(|file| file.is_object()))
    });
    if let Some(installer) = installer {
        let url = installer.get("url").or_else(|| installer.get("path"));
        for field in [installer.get("fileName"), url].into_iter().flatten() {
            if let Some(value) = field.as_str() {
                let name = value.split(['?', '#']).next().unwrap_or_default();
                if name.to_ascii_lowercase().ends_with("-arm64.exe") != (expected == "arm64") {
                    return Err("update_arch_mismatch".into());
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn read_verified_feed(
    transport: &dyn HttpTransport,
    authority: &FeedAuthority,
    root: &Path,
    keys: &[String],
    now: i64,
) -> Result<VerifiedFeed, String> {
    if !matches!(
        authority.channel.as_str(),
        "dev" | "alpha" | "beta" | "latest" | "stable"
    ) {
        return Err("update_delivery_not_configured".into());
    }
    if let Some(pins) = &authority.signer_pins {
        if !pin_valid(pins) {
            return Err("update_publisher_pins_invalid".into());
        }
    } else if !matches!(authority.channel.as_str(), "dev" | "stable") {
        return Err("update_publisher_pins_required".into());
    }
    if !matches!(authority.cohort.as_str(), "canary" | "staged" | "general") {
        return Err("update_delivery_not_configured".into());
    }
    let mut headers = BTreeMap::new();
    if let Some(auth) = &authority.authorization {
        if !auth.starts_with("Bearer ") || auth.len() <= 7 || auth.contains(['\r', '\n']) {
            return Err("update_delivery_not_configured".into());
        }
        headers.insert("Authorization".into(), auth.clone());
    }
    let response = transport
        .get(HttpRequest {
            url: authority.feed_url.clone(),
            headers,
        })
        .map_err(|_| "update_feed_unreachable".to_string())?;
    if response.status == 404 {
        return Err("update_feed_not_published".into());
    }
    if response.status != 200 {
        return Err("update_feed_unreachable".into());
    }
    if response
        .headers
        .get("content-length")
        .and_then(|s| s.parse::<u64>().ok())
        .is_some_and(|n| n > 262144)
    {
        return Err("update_feed_too_large".into());
    }
    let mut bytes = Vec::new();
    response
        .body
        .take(262145)
        .read_to_end(&mut bytes)
        .map_err(|_| "update_feed_unreachable".to_string())?;
    if bytes.len() > 262144 {
        return Err("update_feed_too_large".into());
    }
    let document: Value =
        serde_json::from_slice(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))
            .map_err(|_| "update_feed_invalid".to_string())?;
    let body = verify_feed(&document, keys)?;
    let channel = string(&body, "channel");
    let commit = string(&body, "commit");
    if channel != authority.channel {
        return Err("update_channel_mismatch".into());
    }
    if !hex(commit, 7, 64) {
        return Err("update_feed_invalid".into());
    }
    if let Some(pins) = &authority.signer_pins {
        if string(&body, "signerSubjectSha256") != string(pins, "subjectSha256")
            || string(&body, "signerThumbprintSha256") != string(pins, "thumbprintSha256")
        {
            return Err("update_signer_identity_mismatch".into());
        }
    }
    // Optional signed expiry: a publisher that adds `expiresAt` to the signed
    // body makes an old feed useless once that time passed (a replayed,
    // outdated feed cannot keep people on an old version). Feeds without it
    // behave exactly as before.
    if let Some(expires) = body.get("expiresAt") {
        let expires = expires
            .as_str()
            .and_then(timestamp)
            .ok_or("update_feed_invalid")?;
        if now > expires {
            return Err("update_feed_expired".into());
        }
    }
    check_arch(&body, WINDOWS_ARCH)?;
    advance_highwater(root, &body, now)?;
    Ok(VerifiedFeed { body, document })
}

pub(crate) fn select(
    verified: &VerifiedFeed,
    authority: &FeedAuthority,
    current: &str,
    root: &Path,
    now: i64,
) -> Result<Option<Candidate>, String> {
    let body = &verified.body;
    check_arch(body, WINDOWS_ARCH)?;
    let channel = string(body, "channel");
    let commit = string(body, "commit");
    if body.get("updatesHalted").is_some_and(|v| !v.is_boolean()) {
        return Err("update_feed_invalid".into());
    }
    if body["updatesHalted"] == true {
        return Err("update_halted_by_publisher".into());
    }
    if current.is_empty() {
        return Err("update_current_version_unknown".into());
    }
    let version = string(body, "version")
        .trim()
        .trim_start_matches(['v', 'V']);
    if !safe_version(version) {
        return Err("update_feed_invalid".into());
    }
    if body
        .get("minimumVersion")
        .is_some_and(|v| v.as_str().is_none_or(|s| !floor_valid(s)))
    {
        return Err("update_feed_invalid".into());
    }
    let rollout = rollout_percent(body.get("rollout"), now)?;
    if compare_versions(current, version) <= 0 {
        return Ok(None);
    }
    let required = body["minimumVersion"]
        .as_str()
        .is_some_and(|s| compare_versions(current, s) > 0);
    let installer = body
        .get("installer")
        .filter(|v| v.is_object())
        .or_else(|| {
            body["files"]
                .as_array()
                .and_then(|v| v.iter().find(|v| v.is_object()))
        })
        .ok_or("update_feed_invalid")?;
    let url = installer
        .get("url")
        .or_else(|| installer.get("path"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let parsed = url::Url::parse(url).map_err(|_| "update_artifact_url_invalid")?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host_str().is_none()
    {
        return Err("update_artifact_url_invalid".into());
    }
    let file = installer
        .get("fileName")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            parsed
                .path_segments()
                .and_then(|mut p| p.next_back())
                .unwrap_or("")
        });
    let size = installer["sizeBytes"]
        .as_u64()
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .ok_or("update_feed_invalid")?;
    let sha = string(installer, "sha512");
    if !safe_file(file)
        || STANDARD.decode(sha).is_err_and(|_| true)
        || STANDARD
            .decode(sha)
            .is_ok_and(|b| b.len() != 64 || STANDARD.encode(b) != sha)
    {
        return Err("update_feed_invalid".into());
    }
    if body["autoUpdateReady"] != true {
        return Err("update_feed_not_ready".into());
    }
    let stage = body
        .get("rolloutStage")
        .and_then(Value::as_str)
        .unwrap_or("general");
    let rank = |s: &str| match s {
        "canary" => Some(0),
        "staged" => Some(1),
        "general" => Some(2),
        _ => None,
    };
    let stage_rank = rank(stage).ok_or("update_feed_invalid")?;
    if !required && stage_rank < rank(&authority.cohort).unwrap() {
        return Err("update_rollout_not_eligible".into());
    }
    if let Some(percent) = rollout {
        if !required && body["remoteFeatures"]["gradualRollout"] != "disabled" && percent < 100.0 {
            let id = installation_id(root);
            if percent <= 0.0 || rollout_bucket(&id, version) >= percent {
                return Ok(None);
            }
        }
    }
    let restart = if body["remoteFeatures"]["installOnClose"] == "disabled" {
        Some("when-idle".into())
    } else {
        None
    };
    Ok(Some(Candidate {
        version: version.into(),
        channel: channel.into(),
        commit: commit.into(),
        artifact_url: url.into(),
        file_name: file.into(),
        expected_total_bytes: size,
        sha512: sha.into(),
        from_version: current.into(),
        rollout_stage: stage.into(),
        signer_pins: authority.signer_pins.clone(),
        update_required: required.then_some(true),
        restart_policy: restart,
        installer_files_feed: body
            .get("installerFiles")
            .map(|_| verified.document.clone()),
    }))
}

/// The badge historically reports a signed release even when it is not admitted
/// as an automatic download (for example a same-version, different-commit build).
pub(crate) fn status_feed(
    body: &Value,
    current: &str,
    root: &Path,
    now: i64,
) -> Result<Option<Value>, String> {
    check_arch(body, WINDOWS_ARCH)?;
    if body["updatesHalted"] == true {
        return Ok(None);
    }
    let version = string(body, "version")
        .trim()
        .trim_start_matches(['v', 'V']);
    if version.is_empty() {
        return Ok(None);
    }
    let required = body["minimumVersion"]
        .as_str()
        .is_some_and(|s| floor_valid(s) && !current.is_empty() && compare_versions(current, s) > 0);
    if body["remoteFeatures"]["gradualRollout"] != "disabled" {
        if let Some(percent) = rollout_percent(body.get("rollout"), now)? {
            if !required && percent < 100.0 {
                let id = installation_id(root);
                if percent <= 0.0 || rollout_bucket(&id, version) >= percent {
                    return Ok(None);
                }
            }
        }
    }
    let installer = body.get("installer").filter(|v| v.is_object()).or_else(|| {
        body["files"]
            .as_array()
            .and_then(|v| v.iter().find(|v| v.is_object()))
    });
    let url = installer
        .and_then(|v| v.get("url").or_else(|| v.get("path")))
        .and_then(Value::as_str)
        .or_else(|| body["releasesUrl"].as_str())
        .unwrap_or("");
    if !status_url(url) {
        return Ok(None);
    }
    let stage = body
        .get("rolloutStage")
        .and_then(Value::as_str)
        .unwrap_or("general");
    if !matches!(stage, "canary" | "staged" | "general") {
        return Ok(None);
    }
    let releases = body["releasesUrl"]
        .as_str()
        .filter(|s| status_url(s))
        .unwrap_or(url);
    Ok(Some(
        json!({"appName":body["appName"].as_str().unwrap_or("Codevalanche"),"latestVersion":version,"latestCommit":string(body,"commit"),"updateSource":body["updateSource"].as_str().unwrap_or("update-feed"),"releasesUrl":releases,"downloadUrl":url}),
    ))
}
fn status_url(value: &str) -> bool {
    url::Url::parse(value.trim()).is_ok_and(|url| matches!(url.scheme(), "https" | "http" | "file"))
        || (value.len() > 3
            && value.as_bytes()[0].is_ascii_alphabetic()
            && value.as_bytes()[1] == b':'
            && matches!(value.as_bytes()[2], b'/' | b'\\'))
}
/// How far ahead of this computer's clock a feed's `issuedAt` may be and still
/// raise the replay floor. A feed signed on a machine whose clock was wrong
/// (or a person whose clock is behind) must not raise the floor into the
/// future: every honest feed after it would look "older" and be refused.
pub(crate) const FEED_FUTURE_SKEW_MS: i64 = 24 * 60 * 60 * 1000;
fn advance_highwater(root: &Path, body: &Value, now: i64) -> Result<(), String> {
    let issued = body.get("issuedAt");
    let issued_ms = match issued {
        Some(v) => {
            Some(timestamp(v.as_str().ok_or("update_feed_invalid")?).ok_or("update_feed_invalid")?)
        }
        None => None,
    };
    let path = root.join("feed-high-water.json");
    // The floor is a convenience file in the person's profile: anyone able to
    // damage it could just as well delete it, which starts a new floor. So a
    // floor whose bytes no longer parse, or that holds no valid `issuedAt` (a
    // torn write after a power cut, a disk error), counts as no floor and is
    // rewritten from this verified feed below. Refusing it instead failed
    // every check for good and the person never received another update. A
    // floor that cannot be READ at all (not a file, I/O error) still refuses.
    let previous = match storage::read_json(&path) {
        Ok(value) => value.and_then(|v| timestamp(string(&v, "issuedAt"))),
        Err(error) if error == "update_feed_invalid" => None,
        Err(_) => return Err("update_feed_invalid".into()),
    };
    // A floor further in the future than the skew allows was raised by a feed
    // whose clock was wrong (or by this computer's clock jumping back): it
    // would refuse every honest feed until that date. It counts as no floor
    // and is rebuilt from this verified feed.
    let previous = previous.filter(|old| *old <= now.saturating_add(FEED_FUTURE_SKEW_MS));
    if previous.is_some_and(|old| issued_ms.is_none_or(|new| new < old)) {
        return Err("update_feed_invalid".into());
    }
    let issued_in_future = issued_ms.is_some_and(|new| new > now.saturating_add(FEED_FUTURE_SKEW_MS));
    if !issued_in_future && issued_ms.is_some_and(|new| previous.is_none_or(|old| new > old)) {
        storage::write_json(&path, &json!({"issuedAt":issued.unwrap()}))
            .map_err(|_| "update_check_failed")?;
    }
    Ok(())
}
fn rollout_percent(value: Option<&Value>, now: i64) -> Result<Option<f64>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let obj = value.as_object().ok_or("update_feed_invalid")?;
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "percent" | "schedule"))
    {
        return Err("update_feed_invalid".into());
    }
    let percent = |v: &Value| {
        v.as_f64()
            .filter(|n| (0.0..=100.0).contains(n))
            .ok_or("update_feed_invalid")
    };
    let mut current = percent(&value["percent"])?;
    let empty = vec![];
    let schedule = match value.get("schedule") {
        None | Some(Value::Null) => &empty,
        Some(v) => v.as_array().ok_or("update_feed_invalid")?,
    };
    if schedule.len() > 32 {
        return Err("update_feed_invalid".into());
    }
    let mut last = i64::MIN;
    for step in schedule {
        let obj = step.as_object().ok_or("update_feed_invalid")?;
        if obj.keys().any(|k| !matches!(k.as_str(), "at" | "percent")) {
            return Err("update_feed_invalid".into());
        }
        let at = timestamp(string(step, "at")).ok_or("update_feed_invalid")?;
        let p = percent(&step["percent"])?;
        if at <= last {
            return Err("update_feed_invalid".into());
        }
        last = at;
        if at <= now {
            current = p;
        }
    }
    Ok(Some(current))
}
pub fn rollout_bucket(id: &str, version: &str) -> f64 {
    let digest = Sha256::digest(
        format!("codevalanche.desktop-update-rollout@1\n{id}\n{version}").as_bytes(),
    );
    f64::from(u32::from_be_bytes(digest[..4].try_into().unwrap())) / 4_294_967_296.0 * 100.0
}
fn installation_id(root: &Path) -> String {
    use std::{
        collections::HashMap,
        path::PathBuf,
        sync::{Mutex, OnceLock},
    };
    static IDS: OnceLock<Mutex<HashMap<PathBuf, String>>> = OnceLock::new();
    let mut cache = IDS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(id) = cache.get(root) {
        return id.clone();
    }
    let path = root.join("installation-id.json");
    if let Ok(Some(v)) = storage::read_json(&path) {
        if v["schema"] == "codevalanche.desktop-update-installation-id@1" {
            if let Some(id) = v["id"].as_str() {
                if uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
                    cache.insert(root.to_path_buf(), id.into());
                    return id.into();
                }
            }
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    cache.insert(root.to_path_buf(), id.clone());
    let _ = storage::write_json(
        &path,
        &json!({"schema":"codevalanche.desktop-update-installation-id@1","id":id}),
    );
    id
}

#[test]
fn status_rejects_an_installer_for_the_other_windows_architecture() {
    let foreign = if WINDOWS_ARCH == "arm64" { "x64" } else { "arm64" };
    let body = json!({
        "version": "2.0.0",
        "arch": foreign,
        "installer": {
            "url": format!("https://example.org/Setup-{foreign}.exe"),
            "fileName": format!("Setup-{foreign}.exe")
        }
    });
    assert!(matches!(
        status_feed(&body, "1.0.0", Path::new("."), 0),
        Err(code) if code == "update_arch_mismatch"
    ));
}

#[test]
fn signed_windows_target_and_installer_must_agree() {
    let legacy = json!({"installer":{"url":"https://example.org/setup.exe"}});
    assert!(check_arch(&legacy, "x64").is_ok());
    assert!(check_arch(&legacy, "arm64").is_err());
    let mut arm = json!({"arch":"arm64","installer":{
        "fileName":"setup-arm64.exe","url":"https://example.org/setup-arm64.exe"
    }});
    assert!(check_arch(&arm, "arm64").is_ok());
    assert!(check_arch(&arm, "x64").is_err());
    arm["installer"]["url"] = json!("https://example.org/setup.exe");
    assert!(check_arch(&arm, "arm64").is_err());
    arm["arch"] = json!("x64");
    assert!(check_arch(&arm, "x64").is_err());
    assert!(check_arch(&json!({"arch":null}), "x64").is_err());
}

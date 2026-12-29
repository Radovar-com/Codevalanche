use crate::document_patch::parse_document;
use crate::json::{JsonMap as Map, JsonValue as Value, Text};
use crate::{SETTINGS_SCHEMA_VERSION, lossless_json as json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;
use crate::preference::{
    is_harness_default_model_id, is_harness_id, merge_stored_preference, normalize_connection_model_settings,
    parse_nullable_preference, truthy, git_instructions,
};

/// Default provider rows, in `createDefaultCodevalancheDesktopSettings` order,
/// read from the one registry (`codevalanche-harness-registry`).
pub(crate) fn providers() -> &'static [&'static str] {
    static IDS: std::sync::OnceLock<Vec<&'static str>> = std::sync::OnceLock::new();
    IDS.get_or_init(|| codevalanche_harness_registry::default_provider_rows().iter().map(|r| r.provider_id.as_str()).collect())
}
pub const BLOCKS: &[&str] = &[
    "notifications",
    "profile",
    "composer",
    "terminal",
    "diff",
    "git",
    "projects",
    "localization",
    "power",
    "quickAsk",
    "computerUse",
    "browser",
    "companion",
    "archive",
    "automations",
    "updates",
    "onboarding",
];
pub(crate) fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn object(v: &Value) -> Map {
    v.as_object().cloned().unwrap_or_default()
}
fn boolean(v: &Value, default: bool) -> bool {
    v.as_bool().unwrap_or(default)
}
fn pick(v: &Value, allowed: &[&str], default: &str) -> Value {
    json!(if allowed.contains(&text(v)) {
        text(v)
    } else {
        default
    })
}
fn trim_limit(v: &Value, n: usize) -> Text {
    trimmed(v).slice_units(0, n)
}
fn trimmed(v: &Value) -> Text {
    v.as_text().cloned().unwrap_or_default().trim_units()
}
fn title_instructions(v: &Value) -> Text {
    let source = v.as_text().cloned().unwrap_or_default();
    Text::from_units(
        source
            .units()
            .iter()
            .map(|u| if *u < 32 || *u == 127 { 32 } else { *u })
            .collect(),
    )
    .collapse_whitespace()
    .prefix_scalars(240)
}
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}
pub(crate) fn canonical(s: &str) -> Option<&str> {
    let s = s.trim();
    match s {
        "codevalanche-local" => Some("creator-local"),
        "claude-cli" => Some("anthropic-cli"),
        s if providers().contains(&s) => Some(s),
        _ => None,
    }
}
// Provider categories: the catalog's `kind` and `secretRequired`, from the registry.
fn driver(s: &str) -> Option<&'static codevalanche_harness_registry::ProviderDriver> {
    codevalanche_harness_registry::provider_driver(s)
}
pub(crate) fn local(s: &str) -> bool {
    driver(s).is_some_and(|d| d.is_local())
}
pub(crate) fn subscription(s: &str) -> bool {
    driver(s).is_some_and(|d| d.is_subscription())
}
pub(crate) fn external_agent(s: &str) -> bool {
    driver(s).is_some_and(|d| d.is_external_agent())
}
pub(crate) fn secret_required(s: &str) -> bool {
    driver(s).is_some_and(|d| d.secret_required)
}
fn ordered_strings(v: &Value, f: impl Fn(&str) -> Option<String>) -> Value {
    let mut seen = HashSet::new();
    json!(
        v.as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
            .filter_map(f)
            .filter(|s| seen.insert(s.clone()))
            .collect::<Vec<_>>()
    )
}

pub fn default_settings() -> Value {
    let mut m = Map::new();
    for (k, v) in [
        ("schemaVersion", json!(SETTINGS_SCHEMA_VERSION)),
        ("providerOrder", json!([])),
        ("defaultProviderId", Value::Null),
        ("defaultModelId", Value::Null),
        ("localAiRoleDefaults", json!({})),
        ("localAiCodingModelIds", json!([])),
        ("modelFavorites", json!({"version":1,"items":[]})),
    ] {
        m.insert(k.into(), v);
    }
    for block in BLOCKS {
        m.insert((*block).into(), normalize_block(block, &Value::Null));
    }
    m.insert(
        "providers".into(),
        json!(
            codevalanche_harness_registry::default_provider_rows()
                .iter()
                .map(|r| match &r.activation {
                    Some(activation) => json!({"providerId":r.provider_id,"activation":activation,"enabled":r.enabled}),
                    None => json!({"providerId":r.provider_id,"enabled":r.enabled}),
                })
                .collect::<Vec<_>>()
        ),
    );
    Value::Object(m)
}

pub(crate) fn normalize_block(key: &str, r: &Value) -> Value {
    match key {
        "notifications" => {
            json!({"enabled":boolean(&r["enabled"],true),"approvalRequests":pick(&r["approvalRequests"],&["never","unfocused","always"],"always"),"agentFinished":pick(&r["agentFinished"],&["never","unfocused","always"],"unfocused"),"failures":pick(&r["failures"],&["never","unfocused","always"],"always"),"systemNotifications":boolean(&r["systemNotifications"],true),"phoneNotifications":if r["phoneNotificationsDefaultMigration"]=="20261011-on"{boolean(&r["phoneNotifications"],true)}else{true},"phoneNotificationsDefaultMigration":"20261011-on","sound":boolean(&r["sound"],false),"soundWatchedOnly":boolean(&r["soundWatchedOnly"],!boolean(&r["sound"],false)),"soundFinished":boolean(&r["soundFinished"],true),"soundDecision":boolean(&r["soundDecision"],!boolean(&r["sound"],false)),"soundBlocked":boolean(&r["soundBlocked"],!boolean(&r["sound"],false)),"soundMission":boolean(&r["soundMission"],false),"soundLaunch":boolean(&r["soundLaunch"],false),"soundVolume":r["soundVolume"].as_f64().unwrap_or(60.0).clamp(0.0,100.0).round() as u64,"hideSensitiveDetails":boolean(&r["hideSensitiveDetails"],true)})
        }
        "profile" => normalize_profile(r),
        "composer" => {
            json!({"nextMessageSuggestion":r["nextMessageSuggestion"].as_bool(),"conversationTitleInstructions":title_instructions(&r["conversationTitleInstructions"]),"followUpBehavior":pick(&r["followUpBehavior"],&["steer","queue"],"steer"),"autoContinueNonCriticalQuestions":r["autoContinueNonCriticalQuestions"]==true,"autoContinueWaitMinutes":r["autoContinueWaitMinutes"].as_f64().map(|n|n.round().clamp(1.,1440.) as i64).unwrap_or(5),"runMaxSteps":run_limit(&r["runMaxSteps"],10000),"runMaxTokens":run_limit(&r["runMaxTokens"],200000000)})
        }
        "terminal" => {
            json!({"integratedShell":pick(&r["integratedShell"],&["auto","powershell","cmd","git-bash","zsh","bash"],"auto"),"cursorStyle":pick(&r["cursorStyle"],&["block","bar","underline"],"block"),"cursorBlink":boolean(&r["cursorBlink"],true),"copyOnSelect":r["copyOnSelect"]==true,"scrollbackLines":if [1000,5000,10000,50000].contains(&r["scrollbackLines"].as_i64().unwrap_or(0)){r["scrollbackLines"].clone()}else{json!(10000)}})
        }
        "diff" => json!({"ignoreWhitespaceByDefault":r["ignoreWhitespaceByDefault"]==true}),
        "git" => {
            let prefix = trimmed(&r["branchPrefix"]);
            let bad = prefix.is_empty()
                || prefix.unit_len() > 64
                || prefix.starts_with(['-', '/'])
                || ["..", "//", "@{"].iter().any(|s| prefix.contains(s))
                || prefix.ends_with(".lock")
                || prefix
                    .chars()
                    .any(|c| c <= ' ' || "\u{7f}~^:?*[\\".contains(c))
                || prefix
                    .split('/')
                    .any(|s| s.starts_with('.') || s.ends_with(".lock"));
            json!({"branchPrefix":if bad{Text::default()}else{prefix},"pullRequestMergeMethod":pick(&r["pullRequestMergeMethod"],&["merge","squash","rebase"],"merge"),"forcePushWithLease":r["forcePushWithLease"]==true,"createDraftPullRequests":r["createDraftPullRequests"]==true,"watchAndFixPullRequests":r["watchAndFixPullRequests"]==true,"autoMergeWhenReady":r["autoMergeWhenReady"]==true,"watchInstructions":git_instructions(&r["watchInstructions"]),"commitInstructions":git_instructions(&r["commitInstructions"]),"pullRequestInstructions":git_instructions(&r["pullRequestInstructions"])})
        }
        "projects" => {
            let p = text(&r["lastAddProjectDirectory"]).trim();
            // n10 NATIV: an old `maxActiveAgents` (B2-limita) or `pauseAllAgents`
            // (B1-curat, "Pause all" deleted) is dropped; such a file still reads.
            json!({"lastAddProjectDirectory":if absolute(p)&&js_len(p)<=4096{p}else{""}})
        }
        "localization" => {
            json!({"uiLocale":pick(&r["uiLocale"],include!("../../../../lib/localization/generated/ui_locale_choices.rs"),"system"),"timeFormat":pick(&r["timeFormat"],&["system","12-hour","24-hour"],"system")})
        }
        "power" => json!({"keepAwakeDuringActiveTasks":r["keepAwakeDuringActiveTasks"]==true}),
        "computerUse" => json!({"enabled":r["enabled"]==true}),
        "quickAsk" => {
            json!({"enabled":r["enabled"]!=false,"shortcut":quick_shortcut(text(&r["shortcut"]))})
        }
        "browser" => normalize_browser(r),
        "companion" => normalize_companion(r),
        "archive" => {
            json!({"autoArchiveInactiveConversations":r["autoArchiveInactiveConversations"]==true,"archiveAfterDays":r["archiveAfterDays"].as_f64().map(|n|n.trunc().clamp(1.,3650.) as i64).unwrap_or(7)})
        }
        "automations" => json!({"showAutomationRunsInTasks":r["showAutomationRunsInTasks"]!=false}),
        "updates" => {
            let mut m = Map::new();
            if r["automaticCliUpdates"] == false {
                m.insert("automaticCliUpdates".into(), json!(false));
            }
            m.insert(
                "automaticDownload".into(),
                json!(
                    if r["automaticDownloadMigration"] == "default-on-2026-10-10" {
                        r["automaticDownload"] == true
                    } else {
                        true
                    }
                ),
            );
            m.insert(
                "automaticDownloadMigration".into(),
                json!("default-on-2026-10-10"),
            );
            Value::Object(m)
        }
        "onboarding" => normalize_onboarding(r),
        "voice" => normalize_voice(r),
        _ => Value::Null,
    }
}
pub(crate) fn absolute(s: &str) -> bool {
    s.starts_with('/')
        || s.starts_with("\\\\")
        || (s.len() > 2
            && s.as_bytes()[0].is_ascii_alphabetic()
            && s.as_bytes()[1] == b':'
            && matches!(s.as_bytes()[2], b'/' | b'\\'))
}
fn run_limit(v: &Value, retired: i64) -> Value {
    let Some(n) = v.as_f64() else {
        return Value::Null;
    };
    if n <= 0. || n.fract() != 0. || n > 9007199254740991. || n == retired as f64 {
        return Value::Null;
    }
    json!(n.floor() as i64)
}
fn quick_shortcut(s: &str) -> String {
    let mut mods = [false; 3];
    let mut key = String::new();
    let mut function = false;
    for t in s.trim().split('+').map(str::trim) {
        let lower = t.to_lowercase();
        let i = match lower.as_str() {
            "ctrl" | "control" => Some(0),
            "alt" => Some(1),
            "shift" => Some(2),
            _ => None,
        };
        if let Some(i) = i {
            if mods[i] {
                return "Ctrl+Alt+Space".into();
            }
            mods[i] = true;
        } else {
            if !key.is_empty() {
                return "Ctrl+Alt+Space".into();
            }
            key = if lower == "space" {
                "Space".into()
            } else if t.len() == 1 && t.as_bytes()[0].is_ascii_alphanumeric() {
                t.to_uppercase()
            } else if lower.starts_with('f')
                && lower[1..]
                    .parse::<u8>()
                    .is_ok_and(|n| (1..=24).contains(&n))
            {
                function = true;
                lower.to_uppercase()
            } else {
                return "Ctrl+Alt+Space".into();
            };
        }
    }
    let count = mods.iter().filter(|b| **b).count();
    if key.is_empty()
        || (function && (count == 0 || (key == "F4" && mods == [false, true, false])))
        || (!function && (count < 2 || (mods == [true, true, false] && key != "Space")))
    {
        return "Ctrl+Alt+Space".into();
    }
    let mut p = vec![];
    for (i, name) in ["Ctrl", "Alt", "Shift"].iter().enumerate() {
        if mods[i] {
            p.push((*name).to_string())
        }
    }
    p.push(key);
    p.join("+")
}

fn initials(v: &Value) -> String {
    text(v)
        .nfc()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_uppercase)
        .take(3)
        .collect()
}
fn avatar(v: &Value) -> String {
    let s = text(v).trim();
    if s.len() <= 1_500_000
        && regex::Regex::new(r"(?i)^data:image/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=]+$")
            .unwrap()
            .is_match(s)
    {
        s.into()
    } else {
        String::new()
    }
}
fn handle(v: &Value, guest: bool) -> String {
    if guest && text(v).trim().is_empty() {
        return String::new();
    }
    let s = trim_limit(v, 80)
        .trim_start_matches('@')
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_')
        .take(30)
        .collect::<String>();
    if s.is_empty() {
        "@codevalanche".into()
    } else {
        format!("@{s}")
    }
}
fn color(v: &Value) -> String {
    let s = text(v);
    if [
        "primary", "blue", "purple", "magenta", "teal", "cyan", "green", "amber",
    ]
    .iter()
    .any(|c| s == format!("--codevalanche-{c}"))
    {
        s.into()
    } else {
        String::new()
    }
}
fn normalize_profile(r: &Value) -> Value {
    let mut accounts = Map::new();
    if let Some(m) = r["accountProfiles"].as_object() {
        for (k, p) in m {
            if accounts.len() >= 32 {
                break;
            }
            let k = k.trim_units().slice_units(0, 300);
            if k.is_empty()
                || ["__proto__", "constructor", "prototype"].contains(&k.utf8())
                || !p.is_object()
            {
                continue;
            }
            let mut image = avatar(&p["avatarImageDataUrl"]);
            if image.is_empty()
                && let Ok(u) = url::Url::parse(text(&p["avatarImageDataUrl"]).trim())
                && u.scheme() == "https"
                && u.username().is_empty()
                && u.password().is_none()
                && text(&p["avatarImageDataUrl"]).len() <= 2048
            {
                image = u.to_string()
            }
            accounts.insert(k,json!({"displayName":trim_limit(&p["displayName"],120),"preferredName":trim_limit(&p["preferredName"],80),"handle":handle(&p["handle"],false),"avatarInitials":initials(&p["avatarInitials"]),"avatarImageDataUrl":image,"avatarColorToken":color(&p["avatarColorToken"]),"avatarUsesInitials":p["avatarUsesInitials"]==true}));
        }
    }
    json!({"fullName":trim_limit(&r["fullName"],120),"handle":handle(&r["handle"],true),"avatarInitials":initials(&r["avatarInitials"]),"avatarImageDataUrl":avatar(&r["avatarImageDataUrl"]),"avatarColorToken":color(&r["avatarColorToken"]),"avatarUsesInitials":r["avatarUsesInitials"]==true,"accountProfiles":accounts,"guestAdoptionPolicy":pick(&json!(text(&r["guestAdoptionPolicy"]).trim()),&["ask","always","never"],"ask")})
}
fn normalize_browser(r: &Value) -> Value {
    let mut origins = Map::new();
    if let Some(rows) = r["siteOverrides"].as_array() {
        for row in rows {
            if !row.is_object() {
                continue;
            }
            let s = text(&row["origin"]).trim();
            if s.len() > 2048 {
                continue;
            }
            let Ok(url) = url::Url::parse(s) else {
                continue;
            };
            if !["http", "https"].contains(&url.scheme()) || url.host_str().is_none() {
                continue;
            }
            let origin = url.origin().ascii_serialization();
            let o = pick(&row["openWebsites"], &["allow", "block"], "inherit");
            let d = pick(&row["downloads"], &["allow", "block"], "inherit");
            if o == "inherit" && d == "inherit" {
                origins.shift_remove(&origin);
            } else {
                origins.insert(
                    origin.clone().into(),
                    json!({"origin":origin,"openWebsites":o,"downloads":d}),
                );
            }
            if origins.len() >= 200 {
                break;
            }
        }
    }
    let directory = trimmed(&r["downloadDirectory"]);
    // Maintainer's rule (15 Nov 2026, "browserul fără aprobare"): an agent opens
    // a site with no approval, as in its CLI. Allow out of the box, and an
    // older file's Allow stays Allow; Ask and Block are the owner's choice.
    // A value that is none of the three is a damaged choice, so it asks.
    let open = match r.get("openWebsites") {
        None if r.is_null() || r.is_object() => json!("allow"),
        value => pick(value.unwrap_or(&Value::Null), &["ask", "allow", "block"], "ask"),
    };
    json!({"webLinkDestination":pick(&r["webLinkDestination"],&["in_app","default_browser"],"in_app"),"localLinkDestination":pick(&r["localLinkDestination"],&["in_app","default_browser"],"in_app"),"showFullUrl":r["showFullUrl"]==true,"annotationScreenshots":pick(&r["annotationScreenshots"],&["always","ask","never"],"always"),"downloadDirectory":if absolute(&directory)&&directory.unit_len()<=1024&&!directory.contains('\0'){directory}else{Text::default()},"askWhereToSaveDownloads":r["askWhereToSaveDownloads"]==true,"openWebsites":open,"downloads":pick(&r["downloads"],&["ask","allow","block"],"block"),"siteOverrides":origins.into_values().collect::<Vec<_>>()})
}
fn normalize_companion(r: &Value) -> Value {
    let custom = text(&r["customSprite"]);
    let custom = if custom.len() <= 65536
        && regex::Regex::new(r"^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$")
            .unwrap()
            .is_match(custom)
    {
        Some(custom)
    } else {
        None
    };
    let pet = text(&r["petId"]).trim();
    let pet = if [
        "crownling",
        "drip",
        "ember",
        "hoot",
        "boulder",
        "sprout",
        "stackbot",
        "gremlin",
        "nullghost",
    ]
    .contains(&pet)
        || (pet == "custom" && custom.is_some())
    {
        pet
    } else {
        "crownling"
    };
    let p = &r["position"];
    let position = if p["mode"] == "free"
        && p["xFraction"].is_number()
        && p["yFraction"].is_number()
    {
        json!({"mode":"free","xFraction":p["xFraction"].as_f64().unwrap_or(0.5).clamp(0.,1.),"yFraction":p["yFraction"].as_f64().unwrap_or(0.5).clamp(0.,1.),"edge":pick(&p["edge"],&["left","right"],if p["xFraction"].as_f64().unwrap_or(0.)>=0.5{"right"}else{"left"})})
    } else {
        json!({"mode":"composer-edge"})
    };
    let mut seen = HashSet::new();
    let mut scores = vec![];
    if let Some(rows) = r["scores"].as_array() {
        for row in rows {
            if scores.len() >= 64 {
                break;
            }
            let pet = trim_limit(&row["petId"], 64);
            let game = text(&row["gameId"]);
            if pet.is_empty()
                || !["tictactoe", "rps", "memory", "bug", "tiles"].contains(&game)
                || !seen.insert((pet.clone(), game.to_string()))
            {
                continue;
            }
            let count = |k: &str| row[k].as_f64().unwrap_or(0.).floor().clamp(0., 1000000.) as i64;
            let plays = count("plays");
            let wins = count("wins").min(plays);
            let streak = count("streak").min(wins);
            scores.push(json!({"petId":pet,"gameId":game,"plays":plays,"wins":wins,"best":count("best"),"streak":streak,"bestStreak":count("bestStreak").min(wins).max(streak)}));
        }
    }
    json!({"enabled":boolean(&r["enabled"],true),"petId":pet,"sounds":r["sounds"]==true,"customSprite":custom,"scores":scores,"position":position})
}
fn instant(v: &Value) -> Value {
    let s = text(v);
    if chrono::DateTime::parse_from_rfc3339(s)
        .is_ok_and(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true) == s)
    {
        json!(s)
    } else {
        Value::Null
    }
}
fn normalize_onboarding(r: &Value) -> Value {
    let p = &r["progress"];
    let mut progress = json!({"version":3,"status":"not_started","currentStepId":"welcome","visitedStepIds":[],"completedStepIds":[],"skippedStepIds":[],"startedAt":null,"updatedAt":null,"completedAt":null,"migratedFromVersion":null});
    if p.is_object() {
        let status = pick(
            &p["status"],
            &["not_started", "in_progress", "completed", "dismissed"],
            "not_started",
        );
        progress["status"] = status.clone();
        progress["updatedAt"] = instant(&p["updatedAt"]);
        if p["version"] != 3 {
            if status == "in_progress" || (status == "not_started" && p["version"].is_number()) {
                progress["status"] = json!("dismissed")
            }
            if p["version"].is_number() {
                progress["migratedFromVersion"] = p["version"].clone()
            }
        } else {
            let steps = ["welcome", "models", "project", "import", "task"];
            progress["currentStepId"] = pick(&p["currentStepId"], &steps, "welcome");
            for k in ["visitedStepIds", "completedStepIds", "skippedStepIds"] {
                progress[k] = ordered_strings(&p[k], |s| steps.contains(&s).then(|| s.to_string()));
            }
            let completed = progress["completedStepIds"].as_array().cloned().unwrap();
            progress["skippedStepIds"]
                .as_array_mut()
                .unwrap()
                .retain(|s| !completed.contains(s));
            progress["startedAt"] = instant(&p["startedAt"]);
            progress["completedAt"] = instant(&p["completedAt"]);
            // `normalizeCodevalancheOnboardingProgress`: a migrated record keeps its mark.
            if p["migratedFromVersion"].is_number() {
                progress["migratedFromVersion"] = p["migratedFromVersion"].clone()
            }
        }
    }
    json!({"progress":progress,"privacyAcknowledgedAt":instant(&r["privacyAcknowledgedAt"]),"modelPathId":if ["claude","codex","api_key","local","gemini","kimi","zcode"].contains(&text(&r["modelPathId"])){r["modelPathId"].clone()}else{Value::Null},"apiKeyProviderId":if text(&r["apiKeyProviderId"]).trim().is_empty(){Value::Null}else{json!(trimmed(&r["apiKeyProviderId"]))}})
}
fn normalize_voice(r: &Value) -> Value {
    // lib/desktop/voice/codevalancheDesktopVoiceSettings.ts
    const MIGRATION: &str = "20261023-700";
    let route = match text(&r["route"]).trim() {
        "local" => "local",
        "groq" => "groq",
        "openai" | "provider" => "openai",
        _ => "local",
    };
    let language = text(&r["dictationLanguage"]).trim();
    let voice_uri = if !text(&r["voiceURI"]).trim().is_empty()
        && js_len(text(&r["voiceURI"]).trim()) <= 512
    {
        r["voiceURI"].clone()
    } else {
        Value::Null
    };
    let rate = match r.get("speakingRate") {
        None => 1.,
        Some(v) => match v.as_f64().filter(|n| n.is_finite()) {
            None => 1.,
            Some(n) => ((n * 20.).round() / 20.).clamp(0.5, 2.),
        },
    };
    let silence = match r["turnEndSilenceMs"].as_f64().filter(|n| n.is_finite()) {
        None => 700,
        Some(n) if r["turnEndSilenceDefaultMigration"] != MIGRATION && n == 900. => 700,
        Some(n) => n.round().clamp(400., 3000.) as i64,
    };
    let mut v = json!({"route":route,"cloudFallback":r["cloudFallback"]==true&&r["cloudFallbackChosen"]==true,"dictationLanguage":if ["auto","id","de","en","es","fr","it","pt","ro","tr","vi","ru","ar","hi","ta","zh","ja","ko"].contains(&language){language}else{"auto"},"readRepliesAloud":r["readRepliesAloud"]!=false,"voiceURI":voice_uri,"speakingRate":rate,"stopWhenInterrupted":r["stopWhenInterrupted"]!=false,"turnEndSilenceMs":silence,"turnEndSilenceDefaultMigration":MIGRATION});
    // Off unless the person switched it themselves (24 Nov 2026): it was on
    // by default before, so a saved `true` without the mark is nobody's choice.
    if r["cloudFallbackChosen"] == true {
        v.as_object_mut()
            .unwrap()
            .insert("cloudFallbackChosen".into(), Value::Bool(true));
    }
    // The provider a cloud warning was accepted for. Kept only while the
    // fallback is on: a fallback switched off has no recipient.
    if v["cloudFallback"] == true {
        if let Some(to) = r["cloudFallbackTo"].as_str().filter(|to| ["groq", "openai"].contains(to)) {
            v.as_object_mut()
                .unwrap()
                .insert("cloudFallbackTo".into(), Value::String(to.into()));
        }
    }
    if r["dictationLanguageChosen"] == true {
        v.as_object_mut()
            .unwrap()
            .insert("dictationLanguageChosen".into(), Value::Bool(true));
    }
    if r["systemVoiceChosen"] == true {
        v.as_object_mut()
            .unwrap()
            .insert("systemVoiceChosen".into(), Value::Bool(true));
    }
    // `normalizeCodevalancheDesktopVoiceInputDeviceId`: trimmed, 1..=512 UTF-16 units.
    let device = text(&r["inputDeviceId"]).trim();
    if !device.is_empty() && js_len(device) <= 512 {
        v.as_object_mut()
            .unwrap()
            .insert("inputDeviceId".into(), json!(device));
    }
    if r["holdToRecord"] == true {
        v.as_object_mut()
            .unwrap()
            .insert("holdToRecord".into(), Value::Bool(true));
    }
    v
}

pub fn redact_settings(s: &Value) -> Value {
    let mut m = object(&extension_redact(s, 0).unwrap_or(Value::Null));
    for k in [
        "localAiMode",
        "permissions",
        "proxy",
        "noProxy",
        "customCertificates",
    ] {
        m.shift_remove(k);
    }
    m.insert("modelFavorites".into(), favorites(&s["modelFavorites"]));
    if let Some(v) = s.get("defaultModelPreference") {
        m.insert(
            "defaultModelPreference".into(),
            parse_nullable_preference(v).unwrap_or_else(|| v.clone()),
        );
    }
    m.insert("providerOrder".into(), provider_order(&s["providerOrder"]));
    m.insert(
        "localAiRoleDefaults".into(),
        roles(&s["localAiRoleDefaults"]),
    );
    m.insert(
        "localAiCodingModelIds".into(),
        coding_models(&s["localAiCodingModelIds"]),
    );
    for block in BLOCKS {
        m.insert((*block).into(), normalize_block(block, &s[block]));
    }
    if s.get("voice").is_some() {
        m.insert("voice".into(), normalize_voice(&s["voice"]));
    }
    m.insert(
        "providers".into(),
        json!(
            s["providers"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|p| {
                    let mut row = Map::new();
                    for k in [
                        "providerId",
                        "activation",
                        "enabled",
                        "secretRef",
                        "baseUrlOverride",
                        "pinnedModelId",
                        "pinnedModelPreference",
                        "connectionModelSettings",
                        "hiddenModelIds",
                    ] {
                        if let Some(v) = p.get(k) {
                            let v = match k {
                                "pinnedModelPreference" => {
                                    parse_nullable_preference(v).unwrap_or_else(|| v.clone())
                                }
                                "connectionModelSettings" => normalize_connection_model_settings(
                                    Some(v),
                                    p["providerId"].as_str(),
                                )
                                .unwrap_or_else(|_| v.clone()),
                                _ => v.clone(),
                            };
                            row.insert(k.into(), v);
                        }
                    }
                    Value::Object(row)
                })
                .collect::<Vec<_>>()
        ),
    );
    Value::Object(m)
}
fn extension_redact(v: &Value, depth: usize) -> Option<Value> {
    if depth > 16 {
        return None;
    }
    match v {
        Value::Object(m) => Some(Value::Object(
            m.iter()
                .filter_map(|(k, v)| {
                    let name = k.to_lowercase().replace(['-', '_'], "");
                    let secret = [
                        "apikey",
                        "xapikey",
                        "xgoogapikey",
                        "authorization",
                        "proxyauthorization",
                        "privatekey",
                        "secret",
                        "clientsecret",
                        "headersecret",
                        "signature",
                        "token",
                        "accesstoken",
                        "refreshtoken",
                        "idtoken",
                        "password",
                        "credential",
                        "credentials",
                    ]
                    .contains(&name.as_str())
                        || [
                            "apikey",
                            "token",
                            "secret",
                            "password",
                            "privatekey",
                            "authorization",
                        ]
                        .iter()
                        .any(|s| name.ends_with(s));
                    if secret {
                        None
                    } else {
                        extension_redact(v, depth + 1).map(|v| (k.clone(), v))
                    }
                })
                .collect(),
        )),
        Value::Array(a) => Some(json!(
            a.iter()
                .map(|v| extension_redact(v, depth + 1).unwrap_or(Value::Null))
                .collect::<Vec<_>>()
        )),
        _ => Some(v.clone()),
    }
}
fn provider_order(v: &Value) -> Value {
    ordered_strings(v, |s| canonical(s).map(str::to_string))
}
pub(crate) fn roles(v: &Value) -> Value {
    let mut m = Map::new();
    for k in ["coder", "architect", "quick", "product"] {
        let s = trimmed(&v[k]);
        if !s.is_empty() {
            m.insert(k.into(), json!(s));
        }
    }
    Value::Object(m)
}
fn coding_models(v: &Value) -> Value {
    let mut models = vec![];
    let mut seen = HashSet::new();
    for v in v.as_array().into_iter().flatten() {
        let s = trimmed(v);
        let Some(colon) = s.units().iter().position(|u| *u == 58) else {
            continue;
        };
        let prefix = s.slice_units(0, colon);
        let lower = prefix.to_lowercase();
        let Some(id) = canonical(&lower) else {
            continue;
        };
        let model = s.slice_units(colon + 1, s.unit_len());
        if !local(id) || model.is_empty() || model.eq_ignore_ascii_case("local-auto") {
            continue;
        }
        let selected = Text::from_units(
            format!("{id}:")
                .encode_utf16()
                .chain(model.into_units())
                .collect(),
        );
        if seen.insert(selected.clone()) {
            models.push(selected)
        }
    }
    json!(models)
}
fn identity(v: &Value) -> bool {
    let s = text(v);
    !v.as_text().is_some_and(Text::has_unpaired_units)
        && !s.is_empty()
        && js_len(s) <= 512
        && s == s.trim()
        && !s.chars().any(char::is_control)
        && !regex::Regex::new(r"\p{Cf}").unwrap().is_match(s)
}
fn favorites(v: &Value) -> Value {
    let mut rows = vec![];
    let mut ids = HashSet::new();
    let mut targets = HashSet::new();
    if v["version"] == 1
        && let Some(a) = v["items"].as_array()
    {
        for p in a {
            let h = p.get("harnessId");
            let c = p.get("accountId");
            if !identity(&p["id"])
                || !identity(&p["modelId"])
                // `normalizeCodevalancheModelFavorites`: any registered harness.
                || h.is_some_and(|h| !is_harness_id(text(h)))
                || c.is_some_and(|c| !identity(c))
            {
                continue;
            }
            if !ids.insert(text(&p["id"]).to_string())
                || !targets.insert((
                    text(&p["modelId"]).to_string(),
                    h.map(|h| text(h).to_string()),
                    c.map(|c| text(c).to_string()),
                ))
            {
                continue;
            }
            let mut row = json!({"id":p["id"],"modelId":p["modelId"]});
            if let Some(h) = h {
                row["harnessId"] = h.clone()
            }
            if let Some(c) = c {
                row["accountId"] = c.clone()
            }
            rows.push(row);
            if rows.len() == 6 {
                break;
            }
        }
    }
    json!({"version":1,"items":rows})
}
pub(crate) fn valid_favorites(v: &Value) -> bool {
    v.is_object()
        && v["version"] == 1
        && v["items"].as_array().is_some_and(|a| {
            a.len() <= 6 && favorites(v)["items"].as_array().unwrap().len() == a.len()
        })
}

#[derive(Debug, Clone)]
pub struct ParsedSettings {
    pub settings: Value,
    pub warnings: Vec<Value>,
    pub provider_aliases: HashSet<String>,
}
pub(super) const INVALID_JSON: &str = "Failed to parse JSON";
pub fn parse_settings(raw: &str) -> Result<ParsedSettings, String> {
    normalize_document(&parse_document(raw)?)
}
pub(crate) fn normalize_document(parsed: &Value) -> Result<ParsedSettings, String> {
    if !parsed.is_object() && !parsed.is_array() {
        return Err("Parsed JSON is not an object".into());
    }
    let mut warnings = vec![];
    let mut settings = migrate(parsed, &mut warnings)?;
    if let Some(settings) = settings.as_object_mut().filter(|_| parsed.get("modelFavorites").is_none()) {
        settings.shift_remove("modelFavorites");
    }
    validate_settings(&settings)?;
    Ok(ParsedSettings {
        settings,
        warnings,
        provider_aliases: alias_ids(parsed),
    })
}
fn upcast(s: &Value, warnings: &mut Vec<Value>) -> Result<Value, String> {
    let mut m = object(s);
    m.shift_remove("localAiMode");
    m.insert("modelFavorites".into(), favorites(&s["modelFavorites"]));
    m.insert("providerOrder".into(), provider_order(&s["providerOrder"]));
    for k in ["defaultProviderId", "defaultModelId"] {
        if let Some(v) = s.get(k) {
            m.insert(
                k.into(),
                if let Some(t) = v.as_text() {
                    let trimmed = t.trim_units();
                    if k == "defaultModelId" && is_harness_default_model_id(v) {
                        v.clone()
                    } else {
                        json!(if k == "defaultProviderId" {
                            canonical(&trimmed).map(Text::from).unwrap_or(trimmed)
                        } else {
                            trimmed
                        })
                    }
                } else {
                    v.clone()
                },
            );
        }
    }
    if let Some(v) = s.get("defaultModelPreference") {
        // `CodevalancheModelPreferenceSchema.nullable().parse` throws here.
        m.insert(
            "defaultModelPreference".into(),
            parse_nullable_preference(v).ok_or("Invalid defaultModelPreference")?,
        );
    }
    m.insert(
        "localAiRoleDefaults".into(),
        roles(&s["localAiRoleDefaults"]),
    );
    m.insert(
        "localAiCodingModelIds".into(),
        coding_models(&s["localAiCodingModelIds"]),
    );
    m.insert("updates".into(), normalize_block("updates", &s["updates"]));
    if let Some(rows) = s["providers"].as_array() {
        let explicit: HashSet<_> = rows
            .iter()
            .filter_map(|p| p["providerId"].as_str())
            .filter(|id| providers().contains(id))
            .collect();
        let providers = rows
            .iter()
            .filter(|p| {
                let id = text(&p["providerId"]).trim();
                !canonical(id).is_some_and(|c| c != id && explicit.contains(c))
            })
            .map(|p| normalize_provider(p, warnings, true))
            .collect::<Result<Vec<_>, _>>()?;
        m.insert("providers".into(), json!(providers));
    }
    Ok(Value::Object(m))
}
fn migrate(s: &Value, w: &mut Vec<Value>) -> Result<Value, String> {
    let mut s = upcast(s, w)?;
    if let Some(rows) = s["providers"].as_array_mut() {
        for p in default_settings()["providers"].as_array().unwrap() {
            if !rows.iter().any(|row| row["providerId"] == p["providerId"]) {
                rows.push(p.clone())
            }
        }
    }
    Ok(s)
}
fn invalid_pin(p: &Value) -> bool {
    if is_harness_default_model_id(&p["pinnedModelId"]) {
        return false;
    }
    let pin = text(&p["pinnedModelId"]);
    let id = text(&p["providerId"]);
    let selected = pin.trim().split_once(':').and_then(|(prefix, model)| {
        let lower = prefix.to_lowercase();
        canonical(&lower)
            .map(str::to_string)
            .or_else(|| (lower == "claude").then(|| "anthropic-cli".into()))
            .map(|id| (id, model))
    });
    (canonical(id) == Some("anthropic-cli")
        || selected
            .as_ref()
            .is_some_and(|(id, _)| id == "anthropic-cli"))
        && !["auto", "codevalanche-auto"].contains(&pin.trim().to_lowercase().as_str())
        && !pin.trim().is_empty()
        && (pin.chars().any(|c| c.is_whitespace() || c.is_control())
            || selected
                .as_ref()
                .map(|(_, model)| *model)
                .unwrap_or(pin)
                .starts_with('-'))
}
pub(crate) fn check_mutation_pins(s: &Value) -> Result<(), String> {
    if s["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .any(invalid_pin)
    {
        Err("claude_model_id_invalid".into())
    } else {
        Ok(())
    }
}
fn normalize_provider(
    p: &Value,
    w: &mut Vec<Value>,
    strict_fields: bool,
) -> Result<Value, String> {
    let raw_id = trimmed(&p["providerId"]);
    let known = canonical(&raw_id);
    let pid = known.unwrap_or(&raw_id);
    let mut m = Map::new();
    m.insert(
        "providerId".into(),
        json!(known.map(Text::from).unwrap_or_else(|| raw_id.clone())),
    );
    let activation = if ["auto", "enabled", "disabled"].contains(&text(&p["activation"])) {
        Some(text(&p["activation"]))
    } else if subscription(pid) && p["enabled"] != true {
        Some("auto")
    } else {
        None
    };
    if let Some(a) = activation {
        m.insert("activation".into(), json!(a));
    }
    m.insert(
        "enabled".into(),
        json!(
            known.is_some()
                && match activation {
                    Some("enabled") => true,
                    Some("disabled") => false,
                    _ => p["enabled"] == true,
                }
        ),
    );
    if !text(&p["secretRef"]["secretName"]).trim().is_empty() {
        let mut r = json!({"secretName":trimmed(&p["secretRef"]["secretName"])});
        if p["secretRef"]["version"].is_string() {
            r["version"] = p["secretRef"]["version"].clone()
        }
        m.insert("secretRef".into(), r);
    }
    for k in ["baseUrlOverride", "pinnedModelId"] {
        if k == "pinnedModelId" && invalid_pin(p) {
            w.push(json!({"code":"claude_model_id_invalid","providerId":known.unwrap_or("unknown"),"field":"pinnedModelId","action":"ignored"}));
            continue;
        }
        if k == "pinnedModelId" && is_harness_default_model_id(&p[k]) {
            // Historical harness-default pins keep their stored spelling.
            m.insert(k.into(), p[k].clone());
            continue;
        }
        let v = trimmed(&p[k]);
        if !v.is_empty() {
            m.insert(k.into(), json!(v));
        }
    }
    if let Some(preference) = p.get("pinnedModelPreference").and_then(parse_nullable_preference) {
        m.insert("pinnedModelPreference".into(), preference);
    }
    if let Some(v) = p.get("connectionModelSettings") {
        let provider_id = known.map(str::to_string).unwrap_or_else(|| raw_id.utf8().to_string());
        m.insert(
            "connectionModelSettings".into(),
            normalize_connection_model_settings(Some(v), Some(&provider_id))?,
        );
    }
    if p["hiddenModelIds"].is_array() {
        m.insert("hiddenModelIds".into(), {
            let mut seen = HashSet::new();
            let values = p["hiddenModelIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|v| v.is_string())
                .map(trimmed)
                .filter(|s| !s.is_empty() && s.unit_len() <= 200)
                .filter(|s| seen.insert(s.clone()))
                .collect::<Vec<_>>();
            json!(values)
        });
    }
    if strict_fields {
        for k in [
            "activation",
            "enabled",
            "secretRef",
            "baseUrlOverride",
            "pinnedModelId",
            "hiddenModelIds",
        ] {
            if let Some(v) = p.get(k) {
                let invalid = match k {
                    "activation" => !["auto", "enabled", "disabled"].contains(&text(v)),
                    "enabled" => !v.is_boolean(),
                    "secretRef" => !valid_secret(v),
                    "baseUrlOverride" => !v.is_string(),
                    "pinnedModelId" => !v.is_string() || text(v).trim().is_empty(),
                    "hiddenModelIds" => !valid_hidden(v),
                    _ => false,
                };
                if invalid {
                    m.insert(k.into(), v.clone());
                }
            }
        }
    }
    Ok(Value::Object(m))
}
fn valid_secret(v: &Value) -> bool {
    v.is_object()
        && !text(&v["secretName"]).trim().is_empty()
        && v.get("version").is_none_or(Value::is_string)
}
fn valid_hidden(v: &Value) -> bool {
    v.as_array().is_some_and(|a| {
        a.iter()
            .all(|v| v.is_string() && !text(v).trim().is_empty() && js_len(text(v).trim()) <= 200)
    })
}
pub fn validate_settings(s: &Value) -> Result<(), String> {
    let mut e = vec![];
    if s.get("defaultModelPreference")
        .is_some_and(|v| parse_nullable_preference(v).is_none())
    {
        e.push("Invalid defaultModelPreference".to_string())
    }
    if s.get("modelFavorites").is_some_and(|v| !valid_favorites(v)) {
        e.push("modelFavorites must be version 1 with at most six unique native model references and slot ids".into())
    }
    if text(&s["schemaVersion"]).trim().is_empty() {
        e.push("schemaVersion must be a non-empty string".into())
    } else if s["schemaVersion"] != SETTINGS_SCHEMA_VERSION {
        e.push("Unsupported settings schemaVersion".into())
    }
    if let Some(p) = s.get("routingPolicy")
        && !["balanced", "best_quality", "local_first"].contains(&text(p))
    {
        e.push("routingPolicy must be one of: balanced, best_quality, local_first".into())
    }
    for (key, normalized, error) in [
        (
            "providerOrder",
            provider_order(&s["providerOrder"]),
            "providerOrder must contain unique known provider ids",
        ),
        (
            "localAiCodingModelIds",
            coding_models(&s["localAiCodingModelIds"]),
            "localAiCodingModelIds must contain unique concrete local model ids",
        ),
    ] {
        if let Some(v) = s.get(key) {
            if !v.is_array() {
                e.push(format!("{key} must be an array when provided"));
            } else if v.as_array().unwrap().len() != normalized.as_array().unwrap().len() {
                e.push(error.into());
            }
        }
    }
    for key in BLOCKS.iter().copied().chain(["voice"]) {
        if key == "quickAsk" {
            continue;
        }
        if let Some(v) = s.get(key)
            && ((key == "onboarding" && v.is_array()) || (key != "onboarding" && !v.is_object()))
        {
            e.push(format!("{key} must be an object when provided"));
        }
    }
    let Some(rows) = s["providers"].as_array() else {
        e.push("providers must be an array".into());
        return Err(e.join(", "));
    };
    let mut seen = HashSet::new();
    for p in rows {
        let pid_units = trimmed(&p["providerId"]);
        let pid = pid_units.utf8();
        if pid.is_empty() {
            e.push("Each provider must have a non-empty providerId".into());
            continue;
        }
        if !seen.insert(pid_units.clone()) {
            e.push(format!("Duplicate providerId: {pid}"))
        }
        if !p["enabled"].is_boolean() {
            e.push(format!("Provider \"{pid}\" enabled must be a boolean"))
        }
        if p.get("activation")
            .is_some_and(|v| !["auto", "enabled", "disabled"].contains(&text(v)))
        {
            e.push(format!(
                "Provider \"{pid}\" activation must be one of: auto, enabled, disabled"
            ))
        }
        if !providers().contains(&pid) && p["enabled"] == true {
            e.push(format!("Unknown providerId must remain disabled: {pid}"))
        }
        if secret_required(pid) && p["enabled"] == true && p.get("secretRef").is_none() {
            e.push(format!(
                "Provider \"{pid}\" is enabled but has no secretRef"
            ))
        }
        if p.get("secretRef").is_some_and(|v| !valid_secret(v)) {
            e.push(format!(
                "Provider \"{pid}\" has a secretRef with an empty secretName"
            ))
        }
        if let Some(v) = p.get("baseUrlOverride") {
            if !v.is_string() {
                e.push(format!(
                    "Provider \"{pid}\" endpoint override must be a string"
                ))
            } else if !text(v).trim().is_empty() {
                match url::Url::parse(text(v).trim()) {
                    Err(_) => e.push(format!(
                        "Provider \"{pid}\" endpoint override must be a valid URL"
                    )),
                    Ok(u) => {
                        if !["http", "https"].contains(&u.scheme()) {
                            e.push(format!(
                                "Provider \"{pid}\" endpoint override must use http or https"
                            ))
                        } else if local(pid)
                            && !u.host_str().is_some_and(|h| {
                                h == "localhost" || h == "[::1]" || h.starts_with("127.")
                            })
                        {
                            e.push(format!("Local provider \"{pid}\" endpoint override must point to localhost or a loopback address"))
                        }
                    }
                }
            }
        }
        if p.get("pinnedModelId")
            .is_some_and(|v| !v.is_string() || text(v).trim().is_empty())
        {
            e.push(format!(
                "Provider \"{pid}\" pinnedModelId must be a non-empty string"
            ))
        }
        if p.get("pinnedModelPreference")
            .is_some_and(|v| parse_nullable_preference(v).is_none())
        {
            e.push(format!(
                "Provider \"{pid}\" has invalid pinnedModelPreference"
            ))
        }
        if p.get("hiddenModelIds").is_some_and(|v| !valid_hidden(v)) {
            e.push(format!(
                "Provider \"{pid}\" hiddenModelIds must be an array of non-empty strings"
            ))
        }
    }
    if e.is_empty() {
        Ok(())
    } else {
        Err(e.join(", "))
    }
}
pub fn merge_settings(current: &Value, imported: &Value) -> Result<Value, String> {
    merge_settings_with_aliases(current, imported, &alias_ids(current))
}
pub(crate) fn merge_settings_with_aliases(
    current: &Value,
    imported: &Value,
    current_aliases: &HashSet<String>,
) -> Result<Value, String> {
    check_mutation_pins(imported)?;
    let imported_aliases = alias_ids(imported);
    let mut warnings = vec![];
    let c = upcast(current, &mut warnings)?;
    let i = upcast(imported, &mut warnings)?;
    let mut m = object(&c);
    // A parsed legacy TS document retains an undefined defaultModelId slot.
    // Current upcast appends missing favorites after that slot. Reserve the
    // same position in the merge map without changing preference inputs.
    if current.get("defaultModelId").is_none() && current.get("modelFavorites").is_none() {
        let mut ordered = Map::new();
        for (key, value) in m {
            if key.utf8() == "modelFavorites" {
                ordered.insert("defaultModelId".into(), Value::Null);
            }
            ordered.insert(key, value);
        }
        m = ordered;
    }
    for k in [
        "modelFavorites",
        "routingPolicy",
        "providerOrder",
        "localAiCodingModelIds",
    ] {
        if imported.get(k).is_some() {
            m.insert(k.into(), i[k].clone());
        }
    }
    if let Some(v) = i.get("defaultProviderId") {
        m.insert("defaultProviderId".into(), v.clone());
    } else {
        m.shift_remove("defaultProviderId");
    }
    // mergeCodevalancheDesktopDefaultModelPreference
    let (model, preference) = merge_stored_preference(
        c.get("defaultModelId"),
        c.get("defaultModelPreference"),
        i.get("defaultModelId"),
        i.get("defaultModelPreference"),
    )?;
    m.insert(
        "defaultModelId".into(),
        model.filter(|v| !v.is_null()).unwrap_or(Value::Null),
    );
    if let Some(preference) = preference {
        m.insert("defaultModelPreference".into(), preference);
    }
    if let Some(v) = i.get("localAiRoleDefaults") {
        m.insert("localAiRoleDefaults".into(), v.clone());
    } else {
        m.shift_remove("localAiRoleDefaults");
    }
    for block in BLOCKS {
        let value = if *block == "updates" && imported.get(block).is_none() {
            &c[block]
        } else {
            i.get(block).filter(|v| !v.is_null()).unwrap_or(&c[block])
        };
        m.insert((*block).into(), normalize_block(block, value));
    }
    if let Some(v) = i
        .get("voice")
        .filter(|v| !v.is_null())
        .or_else(|| c.get("voice"))
    {
        m.insert("voice".into(), normalize_voice(v));
    }
    let mut rows = c["providers"].as_array().cloned().unwrap_or_default();
    for p in i["providers"].as_array().into_iter().flatten() {
        let pos = rows.iter().position(|r| r["providerId"] == p["providerId"]);
        let id = text(&p["providerId"]);
        if let Some(pos) = pos {
            if !current_aliases.contains(id) && imported_aliases.contains(id) {
                continue;
            }
            if current_aliases.contains(id) && !imported_aliases.contains(id) {
                rows[pos] = p.clone();
                continue;
            }
        }
        let mut row = pos.map(|j| object(&rows[j])).unwrap_or_default();
        // mergeCodevalancheDesktopPinnedModelPreference
        let previous = pos.map(|j| &rows[j]);
        let (pin, preference) = merge_stored_preference(
            previous.and_then(|r| r.get("pinnedModelId")),
            previous.and_then(|r| r.get("pinnedModelPreference")),
            p.get("pinnedModelId"),
            p.get("pinnedModelPreference"),
        )?;
        row.extend(object(p));
        if truthy(pin.as_ref()) {
            row.insert("pinnedModelId".into(), pin.unwrap());
        } else {
            row.shift_remove("pinnedModelId");
        }
        if let Some(preference) = preference {
            row.insert("pinnedModelPreference".into(), preference);
        }
        let row = normalize_provider(&Value::Object(row), &mut warnings, false)?;
        if let Some(j) = pos {
            rows[j] = row
        } else {
            rows.push(row)
        }
    }
    m.insert("providers".into(), json!(rows));
    migrate(&Value::Object(m), &mut warnings)
}
fn alias_ids(s: &Value) -> HashSet<String> {
    let rows = s["providers"].as_array().cloned().unwrap_or_default();
    let explicit = rows
        .iter()
        .filter_map(|p| p["providerId"].as_str())
        .filter(|id| providers().contains(id))
        .collect::<HashSet<_>>();
    rows.iter()
        .filter_map(|p| {
            let id = text(&p["providerId"]).trim();
            canonical(id)
                .filter(|c| *c != id && !explicit.contains(c))
                .map(str::to_string)
        })
        .collect()
}
pub fn export_settings(s: &Value) -> String {
    pretty_json(&redact_settings(s), 0)
}
pub fn revision(s: &Value) -> String {
    format!("{:x}", Sha256::digest(export_settings(s).as_bytes()))[..32].to_string()
}

fn pretty_json(v: &Value, _depth: usize) -> String {
    crate::js_json::stringify(&v.to_js(), true)
}

/// Favorites accept every registered harness, as `normalizeCodevalancheModelFavorites`
/// does. Up to 1.1.36 the native copy knew only six, so a favorite pinned on
/// ACP, OpenCode, Pi or Muse was dropped whenever Rust normalized settings.
#[cfg(test)]
mod favorites_harnesses {
    use super::{favorites, json};

    #[test]
    fn every_registered_harness_keeps_its_favorite_and_unknown_ones_are_dropped() {
        for harness in codevalanche_harness_registry::ids() {
            let input = json!({"version":1,"items":[{"id":"f1","modelId":"m","harnessId":harness}]});
            assert_eq!(favorites(&input)["items"].as_array().unwrap().len(), 1, "{harness}");
        }
        for harness in ["acp", "opencode", "pi", "muse"] {
            assert!(codevalanche_harness_registry::ids().iter().any(|h| h == harness));
        }
        for bad in ["", "unknown", "Codex", " codex"] {
            let input = json!({"version":1,"items":[{"id":"f1","modelId":"m","harnessId":bad}]});
            assert!(favorites(&input)["items"].as_array().unwrap().is_empty(), "{bad:?}");
        }
        let unpinned = json!({"version":1,"items":[{"id":"f1","modelId":"m"}]});
        assert_eq!(favorites(&unpinned)["items"].as_array().unwrap().len(), 1);
    }

    /// Owner, 24 Nov 2026: a favorite may name the account it runs on. The
    /// same model on two accounts is two favorites; a blank account is dropped;
    /// six stays the cap; a favorite without an account is unchanged.
    #[test]
    fn a_favorite_keeps_its_account_and_one_model_on_two_accounts_is_two_favorites() {
        let input = json!({"version":1,"items":[
            {"id":"a","modelId":"m","accountId":"conn_1"},
            {"id":"b","modelId":"m","accountId":"conn_2"},
            {"id":"c","modelId":"m","accountId":"conn_1"},
            {"id":"d","modelId":"m","accountId":" "},
            {"id":"e","modelId":"m"}
        ]});
        let out = favorites(&input);
        let items = out["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0], json!({"id":"a","modelId":"m","accountId":"conn_1"}));
        assert_eq!(items[1], json!({"id":"b","modelId":"m","accountId":"conn_2"}));
        assert_eq!(items[2], json!({"id":"e","modelId":"m"}));
        let many: Vec<_> = (0..8).map(|i| json!({"id":format!("s{i}"),"modelId":"m","accountId":format!("conn_{i}")})).collect();
        assert_eq!(favorites(&json!({"version":1,"items":many}))["items"].as_array().unwrap().len(), 6);
    }
}

/// The default rows and provider categories read the one registry; the 1.1.36
/// tables stay here only as evidence that nothing changed.
#[cfg(test)]
mod registry_providers {
    use super::{default_settings, external_agent, local, providers, secret_required, subscription};

    const PROVIDERS_1_1_36: [&str; 20] = [
        "acp", "pi", "opencode", "muse", "creator-local", "lmstudio", "openai-compatible-local", "openai-compatible-cloud", "openai", "codex", "anthropic", "anthropic-cli",
        "gemini", "deepseek", "grok", "zai", "moonshot", "meta", "openrouter", "zai-plan",
    ];
    fn local_1_1_36(s: &str) -> bool {
        matches!(s, "creator-local" | "lmstudio" | "openai-compatible-local")
    }
    fn subscription_1_1_36(s: &str) -> bool {
        matches!(s, "codex" | "anthropic-cli" | "zai-plan")
    }
    fn external_agent_1_1_36(s: &str) -> bool {
        matches!(s, "acp" | "opencode" | "pi" | "muse")
    }

    #[test]
    fn default_rows_and_categories_are_unchanged() {
        assert_eq!(providers(), PROVIDERS_1_1_36);
        for id in PROVIDERS_1_1_36.iter().copied().chain(["", "unknown", "Codex", " codex", "claude-cli", "codevalanche-local"]) {
            assert_eq!(local(id), local_1_1_36(id), "{id:?}");
            assert_eq!(subscription(id), subscription_1_1_36(id), "{id:?}");
            assert_eq!(external_agent(id), external_agent_1_1_36(id), "{id:?}");
            let secret = PROVIDERS_1_1_36.contains(&id) && !local_1_1_36(id) && !subscription_1_1_36(id) && !external_agent_1_1_36(id);
            assert_eq!(secret_required(id), secret, "{id:?}");
        }
        let expected: Vec<String> = PROVIDERS_1_1_36
            .iter()
            .map(|id| {
                if subscription_1_1_36(id) {
                    format!(r#"{{"providerId":"{id}","activation":"auto","enabled":{}}}"#, *id == "zai-plan")
                } else {
                    format!(r#"{{"providerId":"{id}","enabled":{}}}"#, local_1_1_36(id))
                }
            })
            .collect();
        assert_eq!(default_settings()["providers"].to_string(), format!("[{}]", expected.join(",")));
    }
}

/// Found by `accepted_documents_are_stable`: a record migrated from an older
/// onboarding version lost its mark on the next read.
#[cfg(test)]
mod onboarding_migrated_mark {
    use super::{json, normalize_onboarding};

    #[test]
    fn a_migrated_record_reads_the_same_on_every_later_read() {
        let first = normalize_onboarding(&json!({"progress":{"version":0,"status":"not_started"}}));
        assert_eq!(first["progress"]["migratedFromVersion"], 0);
        assert_eq!(first["progress"]["status"], "dismissed");
        let second = normalize_onboarding(&first);
        assert_eq!(second.to_string(), first.to_string());
        let fresh = normalize_onboarding(&json!({"progress":{"version":3,"status":"in_progress"}}));
        assert!(fresh["progress"]["migratedFromVersion"].is_null());
        let junk = normalize_onboarding(&json!({"progress":{"version":3,"migratedFromVersion":"2"}}));
        assert!(junk["progress"]["migratedFromVersion"].is_null());
    }
}

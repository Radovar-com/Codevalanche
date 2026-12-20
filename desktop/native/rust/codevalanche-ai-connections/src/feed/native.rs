//! What the feed observes on disk and in the shared scoped resource, as
//! `readNativePublicationObservations` and `observedSlots` do in
//! `codevalancheDesktopConfiguredConnectionsFeed.ts`: managed account homes
//! with their configured identities, the native slot identities, the
//! authentication evidence of the official sign-ins, the native default
//! choices and the source references a model choice carries. Reads only; the
//! identity migration is `migration.rs`.
use super::jw::{obj, s};
use crate::accounts::profiles::{self, Provider};
use crate::configured::authentication::{resolve_source, Current, Observer, Target};
use crate::configured::identity::{self, Env};
use crate::configured::ojson::{self, J};
use crate::Context;
use sha2::{Digest, Sha256};
use std::path::Path;

pub const SLOTS: [&str; 8] = identity::SLOTS;

/// One managed account home with a configured identity.
#[derive(Clone)]
pub struct Account {
    pub configured_connection_id: String,
    pub legacy_connection_id: Option<String>,
    pub profile_id: String,
    pub alias: String,
    pub driver: &'static str,
    pub harness: &'static str,
}

#[derive(Clone)]
pub struct Evidence {
    pub verification: J,
    pub state: &'static str,
}

#[derive(Default)]
pub struct Observed {
    pub accounts: Vec<Account>,
    /// `<harness>/<profile>` of every home without a configured identity.
    pub missing: Vec<String>,
    pub slot_ids: Vec<(&'static str, Option<String>)>,
    pub primary_legacy: Vec<(&'static str, Option<String>)>,
    pub evidence: Vec<Evidence>,
    pub choices: Vec<J>,
    pub source_refs: Vec<(String, String)>,
}
impl Observed {
    pub fn slot_id(&self, slot: &str) -> Option<&str> {
        self.slot_ids.iter().find(|(k, _)| *k == slot).and_then(|(_, v)| v.as_deref())
    }
}

fn plain_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
}

/// `listCodevalancheDesktop{Codex,Claude}AccountProfiles`: every home, with its identity if any.
fn list_homes(ctx: &Context, env: &Env, provider: Provider, harness: &'static str) -> Vec<(String, Option<String>, String)> {
    let Some(user_data) = env.absolute() else { return Vec::new() };
    let root = user_data.join(match harness {
        "codex" => "codex-account-profiles",
        _ => "claude-account-profiles",
    });
    if !plain_directory(&root) {
        return Vec::new();
    }
    let Ok(read) = std::fs::read_dir(&root) else { return Vec::new() };
    let mut names: Vec<String> = read.filter_map(|e| e.ok()).filter_map(|e| e.file_name().into_string().ok()).filter(|n| profiles::valid_id(n)).collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
        .into_iter()
        .filter_map(|id| {
            let home = root.join(&id);
            if !plain_directory(&home) {
                return None;
            }
            let identity = match provider {
                Provider::Claude => profiles::read(&home.join(".claude.json"))
                    .and_then(|v| profiles::text(&v["oauthAccount"]["emailAddress"]))
                    .map(|email| serde_json::json!({"accountRef": email.to_lowercase()})),
                Provider::Codex => profiles::codex_identity(&home, ctx.now_ms),
            };
            let account = identity.as_ref().and_then(|v| profiles::text(&v["accountRef"]));
            let alias = ["codevalanche-profile.json", "creator-profile.json"]
                .into_iter()
                .find_map(|file| profiles::read(&home.join(file)).and_then(|v| profiles::text(&v["alias"])))
                .or_else(|| identity.as_ref().and_then(|v| profiles::text(&v["email"])))
                .or_else(|| account.clone())
                .unwrap_or_else(|| id.clone());
            Some((id, account.map(|a| profiles::connection_id(provider.driver(), &a)), alias))
        })
        .collect()
}

fn sha(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

/// `primaryLegacyId`: the legacy id of the account a primary slot actually signs in with.
fn primary_legacy(ctx: &Context, slot: &'static str, connection_id: &str) -> Option<String> {
    let target = Target::Slot { slot, connection_id: connection_id.to_owned() };
    let current = resolve_source(ctx, &target)?;
    let driver = if slot == "codex-primary" { "codex" } else { "anthropic-cli" };
    let source = &current.source;
    if source.connection_id != connection_id
        || source.provider_id != driver
        || source.source_key != format!("slot:{slot}")
        || source.detached
        || !source.credential_present
        || source.fingerprint.as_deref().is_none_or(str::is_empty)
        || source.subject.as_deref().is_none_or(|s| crate::trim_ecma(s).is_empty())
    {
        return None;
    }
    Some(profiles::connection_id(driver, source.subject.as_deref()?))
}

fn target_driver(target: &Target) -> (&'static str, &'static str) {
    let codex = match target {
        Target::Managed { harness, .. } => *harness == "codex",
        Target::Slot { slot, .. } => *slot == "codex-primary",
    };
    if codex { ("codex", "codex") } else { ("anthropic-cli", "claude-code") }
}

/// `nativeSource` of `codevalancheDesktopNativeDefaultObservation.ts`.
fn native_source(ctx: &Context, targets: &[Target], connection_id: &str, driver: &str, harness: &str) -> Option<Current> {
    if !(driver == "codex" && harness == "codex" || driver == "anthropic-cli" && harness == "claude-code") {
        return None;
    }
    let mut matching = targets.iter().filter(|t| t.connection_id() == connection_id);
    let target = matching.next().filter(|_| matching.next().is_none())?;
    if let Target::Slot { slot, .. } = target {
        let available = if *slot == "codex-primary" {
            Provider::Codex.home(ctx).is_some()
        } else {
            ctx.env("CLAUDE_CONFIG_DIR").is_some_and(|v| !crate::trim_ecma(v).is_empty())
        };
        if !available {
            return None;
        }
    }
    let current = resolve_source(ctx, target)?;
    (current.source.provider_id == driver && !current.source.detached).then_some(current)
}

pub(super) fn json_text(value: &str) -> String {
    let mut out = String::new();
    ojson::write_string(&mut out, value);
    out
}

/// `readNativePublicationObservations` (without its cache: every call observes afresh).
pub fn observe(ctx: &Context, observer: &Observer) -> Observed {
    let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let mut out = Observed::default();
    for (provider, harness) in [(Provider::Codex, "codex"), (Provider::Claude, "claude-code")] {
        let configured = identity::configured_profiles(&env, harness);
        for (profile_id, legacy, alias) in list_homes(ctx, &env, provider, harness) {
            match configured.iter().find(|c| c.profile_id == profile_id) {
                Some(c) => out.accounts.push(Account {
                    configured_connection_id: c.configured_connection_id.clone(),
                    legacy_connection_id: legacy,
                    profile_id,
                    alias,
                    driver: provider.driver(),
                    harness,
                }),
                None => out.missing.push(format!("{harness}/{profile_id}")),
            }
        }
    }
    out.slot_ids = SLOTS.iter().map(|slot| (*slot, identity::read_slot(&env, slot))).collect();
    let codex_primary = Provider::Codex.home(ctx).is_some();
    let primary_slots = ["codex-primary", "claude-primary"]
        .into_iter()
        .filter(|slot| *slot != "codex-primary" || codex_primary);
    for slot in primary_slots.clone() {
        let legacy = out.slot_id(slot).and_then(|id| primary_legacy(ctx, slot, id));
        out.primary_legacy.push((slot, legacy));
    }
    let mut targets: Vec<Target> = out
        .accounts
        .iter()
        .map(|a| Target::Managed { harness: a.harness, profile_id: a.profile_id.clone(), connection_id: a.configured_connection_id.clone() })
        .collect();
    for slot in primary_slots {
        if let Some(id) = out.slot_id(slot) {
            targets.push(Target::Slot { slot, connection_id: id.to_owned() });
        }
    }
    for target in &targets {
        if let Some(found) = observer.evidence(ctx, target) {
            let entry = observer.catalog().read(&found.binding);
            let mut text = String::new();
            crate::configured::authentication::write_verification(
                &mut text,
                &found.binding,
                found.observation_generation,
                entry.verification.state,
                entry.verification.observed_at_ms,
                entry.verification.facet,
                &entry.verification.effects,
            );
            if let Some(verification) = ojson::parse(&text).filter(super::contract::verification_ok) {
                out.evidence.push(Evidence { verification, state: found.state });
            }
        }
        let (driver, harness) = target_driver(target);
        let id = target.connection_id();
        let source = native_source(ctx, &targets, id, driver, harness);
        if let Some(current) = source.as_ref().filter(|c| c.source.subject.as_deref().is_some_and(|s| !s.is_empty()) && c.source.credential_present) {
            out.choices.push(obj(vec![("kind", s("agent_default")), ("connectionId", s(id)), ("driverId", s(driver)), ("harnessId", s(harness))]));
            out.source_refs.push((id.to_owned(), source_reference(id, driver, harness, current)));
        }
    }
    out
}

/// `sourceReference`: `ns1_` and the digest of the source's identity (home, environment, key, subject).
pub fn source_reference(connection_id: &str, driver: &str, harness: &str, current: &Current) -> String {
    let home = current.home.to_string_lossy();
    let parts = [
        json_text("native-source-v1"),
        json_text(connection_id),
        json_text(driver),
        json_text(harness),
        json_text(&home),
        json_text(&current.source.environment_id),
        json_text(&current.source.source_key),
        json_text(current.source.subject.as_deref().unwrap_or("")),
    ];
    format!("ns1_{}", sha(&format!("[{}]", parts.join(","))))
}

/// `targetFor` / `nativeSource` for one connection: the managed account homes with a configured
/// identity, then the two primary slots, read afresh.
pub fn current_source(ctx: &Context, connection_id: &str, driver: &str, harness: &str) -> Option<Current> {
    let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let mut targets = Vec::new();
    for harness in ["codex", "claude-code"] {
        for configured in identity::configured_profiles(&env, harness) {
            targets.push(Target::Managed { harness, profile_id: configured.profile_id.clone(), connection_id: configured.configured_connection_id.clone() });
        }
    }
    for slot in ["codex-primary", "claude-primary"] {
        if let Some(id) = identity::read_slot(&env, slot) {
            targets.push(Target::Slot { slot, connection_id: id });
        }
    }
    native_source(ctx, &targets, connection_id, driver, harness)
}

/// `deriveCodevalancheProviderInstance` for a legacy connection id seen in the answer.
pub fn legacy_of_answer(connections: &[serde_json::Value], driver: &str) -> Option<String> {
    let found = connections.iter().find(|c| c["driverId"] == driver)?;
    let id = found["connectionId"].as_str()?;
    (id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))).then(|| id.to_owned())
}

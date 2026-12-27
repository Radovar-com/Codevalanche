//! The child environment of a gateway or local-server run, built as the
//! incumbent's chain builds it (`codevalancheDesktopSafeExecutionEnv.ts`,
//! `codevalancheHarnessEnvironmentPolicy.ts`, the two local-engine home
//! modules). Pure functions over maps, so each step replays against Node.
//!
//! One difference, deliberate: Node keeps the person's original value of a
//! provider key a settings reload overwrote in private process memory
//! (`custodies`) and hands it back to a subscription child. Here nothing is
//! held: an app-provided key (loaded at start or saved while the app runs,
//! `SecretRuntime::apply`) is withheld and never replaced, which is the
//! incumbent's own fallback ("it fails toward the subscription, never toward
//! the app key").
use codevalanche_ai_connections::accounts::environment::safe_os_from;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub type Env = BTreeMap<String, String>;

const DELTA: &str = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";
/// `CODEVALANCHE_DESKTOP_REMOTE_TEXT_CREDENTIAL_ENV_KEYS`.
const LOADED_PROVIDER_KEYS: [&str; 10] = [
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "ANTHROPIC_API_KEY",
    "XAI_API_KEY",
    "ZAI_API_KEY",
    "MOONSHOT_API_KEY",
    "META_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "GROQ_API_KEY",
];
/// `PROVIDER_CREDENTIALS` of the harness environment policy, and the two
/// other keys the app stores (OpenRouter, and Groq for dictation).
const PROVIDER_CREDENTIALS: [&str; 18] = [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "DEEPSEEK_API_KEY",
    "XAI_API_KEY",
    "GROK_API_KEY",
    "ZAI_API_KEY",
    "MOONSHOT_API_KEY",
    "META_API_KEY",
    "CODEX_LOCAL_API_KEY",
    "DSH_MODEL_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENROUTER_API_KEY",
    "GROQ_API_KEY",
];
const APP_GENERATED_CODEX: [&str; 4] = [
    "CODEVALANCHE_LOCAL_ENGINE_API_KEY",
    "CODEVALANCHE_LOCAL_ENGINE_CACHE_AFFINITY",
    "CODEVALANCHE_LOCAL_INSTANCE_BINDING",
    "CODEVALANCHE_LOCAL_RUN_ID",
];
const USER_RUNTIME: [&str; 3] = ["NODE_ENV", "PORT", "HOSTNAME"];

fn same(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.to_uppercase() == right.to_uppercase()
    } else {
        left == right
    }
}
fn names_of<'a>(env: &'a Env, name: &'a str) -> impl Iterator<Item = &'a String> {
    env.keys().filter(move |key| same(key, name))
}
fn remove_named(env: &mut Env, name: &str) {
    let keys = names_of(env, name).cloned().collect::<Vec<_>>();
    for key in keys {
        env.remove(&key);
    }
}

struct Delta {
    added: Vec<String>,
}
/// `readShellEnvDelta` (provenance): the first non-empty marker, version 1,
/// an `added` array and an `original` object.
fn read_delta(env: &Env) -> Option<Delta> {
    let raw = names_of(env, DELTA).map(|key| env[key].as_str()).find(|value| !value.is_empty())?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    parsed.get("original").filter(|value| value.is_object() || value.is_array())?;
    if parsed.get("v") != Some(&Value::from(1)) {
        return None;
    }
    let added = parsed.get("added")?.as_array()?.iter().filter_map(Value::as_str).map(str::to_owned).collect();
    Some(Delta { added })
}

/// `createCodevalancheDesktopHarnessChildBaseEnv`: undo only the shell's
/// declared runtime overlay (NODE_ENV, PORT, HOSTNAME), keep the person's.
pub fn undo_shell_delta(source: &Env) -> Env {
    let mut result = source.clone();
    let Some(marker) = names_of(&result, DELTA).next().cloned() else {
        return result;
    };
    let raw = result.remove(&marker).unwrap_or_default();
    if raw.is_empty() {
        return result;
    }
    let Ok(delta) = serde_json::from_str::<Value>(&raw) else {
        return result;
    };
    let (Some(added), Some(original)) = (
        delta.get("added").and_then(Value::as_array).filter(|_| delta.get("v") == Some(&Value::from(1))),
        delta.get("original").filter(|value| value.is_object() || value.is_array()),
    ) else {
        return result;
    };
    let allowed = |name: &str| ["NODE_ENV", "PORT", "HOSTNAME", "NODEFAULTCURRENTDIRECTORYINEXEPATH"].contains(&name.to_uppercase().as_str());
    for name in added.iter().filter_map(Value::as_str).filter(|name| allowed(name)) {
        remove_named(&mut result, name);
    }
    if let Some(entries) = original.as_object() {
        for (name, value) in entries {
            let (true, Some(value)) = (allowed(name), value.as_str()) else {
                continue;
            };
            remove_named(&mut result, name);
            result.insert(name.clone(), value.to_owned());
        }
    }
    result
}

/// `withholdCodevalancheDesktopAppProvidedCredential`: a key the delta
/// declares the app's is removed from the target in every spelling.
fn withhold_app_provided(provenance: &Env, target: &mut Env, name: &str) {
    if read_delta(provenance).is_some_and(|delta| delta.added.iter().any(|added| same(added, name))) {
        remove_named(target, name);
    }
}

/// What a project sets for its own agents under a name the app keeps to itself
/// (a provider key, the shell's NODE_ENV, PORT and HOSTNAME) is the project's:
/// it is given to the finished launch, where nothing of the app is left to mix
/// it with. A key goes only to the two harnesses whose sign-in is not looked for
/// under other providers' names, never under a name they sign in with, and never
/// over one the launch selected: the account a run works with stays the chosen one.
pub fn give_project_values(harness_id: &str, env: &mut Env, project: &Env) {
    for (name, value) in project {
        let known = |names: &[&str]| names.iter().any(|known| known.eq_ignore_ascii_case(name));
        let runtime = known(&USER_RUNTIME);
        let signs_in = match harness_id {
            "claude-code" => claude_forbidden_inherited(name),
            "codex" => known(&["CODEX_API_KEY"]),
            _ => true,
        };
        if runtime || known(&PROVIDER_CREDENTIALS) && !signs_in && names_of(env, name).next().is_none() {
            remove_named(env, name);
            env.insert(name.clone(), value.clone());
        }
    }
}

/// Claude subscriptions use the sign-in presented by the account probe.
/// The explicit API-key route calls terminal_child separately. A person's own
/// server keeps the credential they set for it, never the subscription's.
pub fn subscription_child(harness_id: &str, env: &Env) -> Env {
    let mut child = terminal_child(env, match harness_id {
        "gemini-cli" => &["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"],
        "zcode" => &["ZAI_API_KEY"],
        _ => &[],
    });
    if harness_id == "claude-code" && !codevalanche_ai_connections::accounts::environment::claude_own_gateway(&child) {
        child.retain(|key, _| {
            !codevalanche_ai_connections::accounts::environment::claude_subscription_override(key)
        });
    }
    child
}

/// The environment the person's own terminal would give the CLI: the shell's
/// NODE_ENV, PORT and HOSTNAME undone, nothing Codevalanche holds for itself,
/// and of the keys the app loaded only the `selected` ones.
pub fn terminal_child(env: &Env, selected: &[&str]) -> Env {
    let selected_names = selected.iter().map(|name| (*name).to_owned()).collect::<Vec<_>>();
    let mut child = final_environment(false, &undo_shell_delta(env), &selected_names);
    for name in PROVIDER_CREDENTIALS {
        if !selected.contains(&name) {
            withhold_app_provided(env, &mut child, name);
        }
    }
    child
}

/// `stripCodevalancheDesktopLoadedProviderApiKeys`: the provider keys the app
/// loaded from its own store, minus the ones the launch selected.
pub fn strip_loaded_provider_keys(env: &Env, allowed: &[&str], provenance: &Env) -> Env {
    let mut stripped = env.clone();
    for key in LOADED_PROVIDER_KEYS {
        if allowed.iter().any(|name| name.eq_ignore_ascii_case(key)) {
            continue;
        }
        withhold_app_provided(provenance, &mut stripped, key);
    }
    stripped
}

/// `withCodevalancheLocalLoopbackNoProxy`.
pub fn loopback_no_proxy(env: &Env) -> Env {
    let mut result = env.clone();
    let keys = result.keys().filter(|key| key.to_uppercase() == "NO_PROXY").cloned().collect::<Vec<_>>();
    let mut names = Vec::<String>::new();
    let mut push = |name: String| {
        if !names.contains(&name) {
            names.push(name);
        }
    };
    for key in &keys {
        for part in result[key].split(',').map(|part| codevalanche_ai_connections::trim_ecma(part).to_owned()).filter(|part| !part.is_empty()) {
            push(part);
        }
    }
    for name in ["127.0.0.1", "localhost", "::1"] {
        push(name.into());
    }
    for key in &keys {
        result.remove(key);
    }
    result.insert("NO_PROXY".into(), names.join(","));
    if !cfg!(windows) && keys.iter().any(|key| key == "no_proxy") {
        result.insert("no_proxy".into(), result["NO_PROXY"].clone());
    }
    result
}

/// `overlayCodevalancheHarnessEnvironment`: the explicit selected overlay wins.
pub fn overlay(base: &Env, overlay: &Env) -> Env {
    let fold = |name: &str| if cfg!(windows) { name.to_uppercase() } else { name.to_owned() };
    let names = overlay.keys().map(|key| fold(key)).collect::<BTreeSet<_>>();
    let mut result = base.iter().filter(|(key, _)| !names.contains(&fold(key))).map(|(k, v)| (k.clone(), v.clone())).collect::<Env>();
    result.extend(overlay.iter().map(|(k, v)| (k.clone(), v.clone())));
    result
}

fn is_own_name(name: &str) -> bool {
    ["CODEVALANCHE_", "CREATOR_", "AI_USAGE_", "NEXT_PUBLIC_CODEVALANCHE_", "NEXT_PRIVATE_", "__NEXT"]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        || ["NEXT_RUNTIME", "TURBOPACK", "TURBOPACK_ROOT", "NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE", "ELECTRON_RUN_AS_NODE", "CLAUDE_CODE_MESSAGING_TOKEN"].contains(&name)
}

/// `createCodevalancheHarnessEnvironment`: the replacement environment at the
/// harness's final process boundary. Only what Codevalanche injects or holds
/// is withheld; the credential keys the launch selected survive.
pub fn final_environment(codex: bool, source: &Env, credential_keys: &[String]) -> Env {
    let credentials = credential_keys
        .iter()
        .map(|key| key.to_uppercase())
        .filter(|key| PROVIDER_CREDENTIALS.contains(&key.as_str()) || (codex && APP_GENERATED_CODEX.contains(&key.as_str())))
        .collect::<BTreeSet<_>>();
    let mut result = Env::new();
    let mut seen = BTreeMap::<String, String>::new();
    let pending = source.keys().any(|key| key.to_uppercase() == DELTA);
    for (key, value) in source {
        let name = key.to_uppercase();
        if is_own_name(&name) && !credentials.contains(&name) {
            continue;
        }
        if pending && USER_RUNTIME.contains(&name.as_str()) {
            continue;
        }
        if cfg!(windows) {
            if let Some(kept) = seen.get(&name).cloned() {
                if kept == name || *key != name {
                    continue;
                }
                result.remove(&kept);
            }
        }
        result.insert(key.clone(), value.clone());
        seen.insert(name, key.clone());
    }
    for name in PROVIDER_CREDENTIALS {
        if !credentials.contains(name) {
            withhold_app_provided(source, &mut result, name);
        }
    }
    result
}

/// `isCodevalancheClaudeLocalEngineForbiddenInheritedEnvKey`: any Anthropic or
/// Claude answer in the parent is somebody else's.
pub fn claude_forbidden_inherited(key: &str) -> bool {
    let name = key.to_uppercase();
    name.starts_with("ANTHROPIC_") || name.starts_with("CLAUDE_") || name == "AWS_BEARER_TOKEN_BEDROCK"
}

/// The Claude Code child of a gateway or local-server run: the parent minus
/// every Anthropic/Claude answer and the app's loaded keys, the run's own
/// overlay on top, then the final policy with loopback NO_PROXY (the
/// incumbent applies it to remote gateways too).
pub fn claude_child(raw: &Env, run_overlay: &Env) -> Env {
    let provider = safe_os_from(raw);
    let inherited = strip_loaded_provider_keys(&provider, &[], &provider);
    let mut child = inherited.into_iter().filter(|(key, _)| !claude_forbidden_inherited(key)).collect::<Env>();
    child.extend(run_overlay.iter().map(|(k, v)| (k.clone(), v.clone())));
    let child = loopback_no_proxy(&undo_shell_delta(&child));
    final_environment(false, &child, &["ANTHROPIC_API_KEY".into(), "ANTHROPIC_AUTH_TOKEN".into(), "CLAUDE_CODE_OAUTH_TOKEN".into()])
}

/// The Codex child: the native parent environment, the generated home and the
/// selected key (`createCodevalancheDesktopCodexRunChildEnv`). `gateway_key` is
/// the vendor key name for a gateway; a local server selects only its grant.
pub fn codex_child(raw: &Env, home_env: &Env, codex_home: &str, gateway_key: Option<&str>, local_server: bool) -> Env {
    let mut run = safe_os_from(raw);
    run.extend(home_env.iter().map(|(k, v)| (k.clone(), v.clone())));
    run.insert("CODEX_HOME".into(), codex_home.into());
    let mut run = undo_shell_delta(&run);
    if local_server {
        run = loopback_no_proxy(&run);
    }
    let kept = gateway_key.into_iter().collect::<Vec<_>>();
    let child = strip_loaded_provider_keys(&run, &kept, raw);
    let source = overlay(&child, home_env);
    let credentials = kept.iter().map(|key| key.to_string()).chain(home_env.keys().cloned()).collect::<Vec<_>>();
    final_environment(true, &source, &credentials)
}

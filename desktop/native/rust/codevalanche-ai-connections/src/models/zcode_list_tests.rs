//! ZCode 4 (its CLI 0.18): the Coding Plan's models come from ZCode's own list,
//! so one that Z.ai adds is offered without a change in the app. The stand-in
//! below keeps the parts of 0.18 these rules rest on: it opens no session until
//! its own question is answered, and it knows the models only from its list and
//! the template. With `FN2_ZCODE_RESOURCES` (the `resources` folder of a real
//! ZCode 4) the same checks run against the real program.
use crate::models::zcode::{confirmed_extra, newest_list, observe, observe_catalog, runtimes, shared};
use crate::models::evidence;
use crate::Context;
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}, sync::Arc};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

const PROGRAM: &str = r#"
if (process.argv[2] === 'version') { console.log(process.env.FN2_VERSION || '0.18.0'); process.exit(0) }
const fs = require('node:fs')
const list = JSON.parse(fs.readFileSync(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, 'utf8')).config
const rule = JSON.parse(fs.readFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, 'utf8')).config.providerConfigRules.providerRules[0]
const template = list.providerConfigRules.templateRules.find(t => t.templateId === rule.templateId)
const available = (template ? template.config.builtinModelIds : []).map(modelId => {
  const found = list.modelConfigRules.modelRules.filter(r => new RegExp(r.modelMatch, 'i').test(modelId)).at(-1).config
  const levels = found.optionSpecs.reasoningLevel.values
  return { ref: {providerId: rule.providerId, modelId}, contextWindow: found.properties.contextWindow,
    maxOutputTokens: found.optionSpecs.maxOutputTokens.max,
    reasoning: {levels: levels.map(value => ({value, label: value})), defaultLevel: levels.at(-1)},
    properties: {inputFormat: {supportsText: true}, outputFormat: {supportsText: true}} }
})
const say = value => console.log(JSON.stringify(value))
const sessions = {}
let waiting = null, count = 0
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params, error} = JSON.parse(line)
  if (id === 'server-1' && !method) { if (error && waiting) waiting(); waiting = null; return }
  if (method === 'session/read') { // As 0.18: only the session's own model, with a stand-in window.
    const copy = JSON.parse(JSON.stringify(sessions[params.sessionId]))
    copy.settings.model.available = copy.settings.model.available.filter(r => r.ref.modelId === copy.session.model.modelId).map(r => ({...r, contextWindow: 200000}))
    return say({id, result: copy})
  }
  if (method !== 'session/create') return say({id, error: {code: -32601, message: 'Method not found'}})
  const open = () => {
    const row = params.model ? available.find(r => r.ref.modelId === params.model.modelId) : available[0]
    const level = params.thoughtLevel || (row && row.reasoning.defaultLevel)
    if (!row || !row.reasoning.levels.some(l => l.value === level)) return say({id, error: {code: -32603, message: 'not supported'}})
    const sessionId = 'sess_listed000' + (++count)
    sessions[sessionId] = {session: {sessionId, model: row.ref},
      settings: {model: {available}, thoughtLevel: {current: level}}, messages: []}
    say({id, result: sessions[sessionId]})
  }
  if (count) return open()
  waiting = open
  say({id: 'server-1', method: 'session/requestRuntimePreferences', params: {scope: 'runtime-materialization'}})
})
"#;

fn list(revision: u64, models: &[&str]) -> Value {
    let rule = |pattern: &str, window: u64, output: u64, levels: &[&str]| json!({"modelMatch":pattern,"config":{
        "properties":{"contextWindow":window},"optionSpecs":{"reasoningLevel":{"values":levels},"maxOutputTokens":{"max":output}}}});
    json!({"schemaVersion":1,"revision":revision,"config":{
        "providerConfigRules":{"templateRules":[{"templateId":"zai-api","config":{"builtinModelIds":models}}]},
        "modelConfigRules":{"modelRules":[
            rule(".*glm-5.*", 200_000, 64_000, &["disabled", "enabled"]),
            rule(".*glm-5\\.3.*", 1_000_000, 128_000, &["low", "high", "max"]),
            rule(".*glm-5\\.4.*", 1_000_000, 128_000, &["low", "high", "max"]),
        ]}}})
}

/// The list a newer release brings: the installed one, one revision on, with GLM-5.4 first.
fn with_the_new_model(installed: &Value) -> Value {
    let mut next = installed.clone();
    next["revision"] = json!(installed["revision"].as_u64().unwrap() + 1);
    for template in next["config"]["providerConfigRules"]["templateRules"].as_array_mut().unwrap() {
        if template["templateId"] == "zai-api" {
            template["config"]["builtinModelIds"].as_array_mut().unwrap().insert(0, json!("GLM-5.4"));
        }
    }
    let rules = &mut next["config"]["modelConfigRules"];
    for (field, name) in [("modelRules", "modelMatch"), ("modelApiRules", "modelMatch"), ("templateModelRules", "modelId")] {
        let Some(rows) = rules[field].as_array_mut() else { continue };
        let copies: Vec<Value> = rows.iter()
            .filter(|row| [".*glm-5\\.3.*", "GLM-5.3"].contains(&row[name].as_str().unwrap_or("")))
            .map(|row| {
                let mut copy = row.clone();
                copy[name] = json!(row[name].as_str().unwrap().replace("5\\.3", "5\\.4").replace("5.3", "5.4"));
                copy
            }).collect();
        rows.extend(copies);
    }
    next
}

struct Place {
    _temp: tempfile::TempDir,
    root: PathBuf,
    bundle: PathBuf,
    config: PathBuf,
    installed: PathBuf,
    ctx: Context,
}
impl Place {
    /// `newer`: the list ZCode's app has fetched since it was installed.
    fn fetched(&self, app: &str, value: &Value) {
        let folder = self.config.parent().unwrap().join("runtime/provider/windows-x86_64").join(app).join("endpoint-0123");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("zcode-builtin.json"), value.to_string()).unwrap();
    }
    fn installed_list(&self) -> Value {
        serde_json::from_slice(&fs::read(&self.installed).unwrap()).unwrap()
    }
    fn models(&self) -> Vec<shared::ConfirmedModel> {
        let (runtime, models, listed) = observe_catalog(&self.ctx);
        assert_eq!(runtime["connection"]["kind"], "runnable", "{runtime}");
        assert!(listed);
        models
    }
}
fn place(version: &str) -> Place {
    let temp = tempfile::tempdir().unwrap();
    let root = app_folder(temp.path());
    let bundle = root.join("zcode/resources/glm/zcode.cjs");
    let installed = root.join("zcode/resources/config/provider/zcode-builtin.json");
    let config = root.join("person").join(".zcode/v2/config.json");
    for file in [&bundle, &installed, &config] {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
    }
    fs::create_dir_all(root.join("profile")).unwrap();
    match std::env::var_os("FN2_ZCODE_RESOURCES").map(PathBuf::from) {
        Some(real) => {
            for entry in fs::read_dir(real.join("glm")).unwrap().flatten().filter(|e| e.path().is_file()) {
                fs::copy(entry.path(), bundle.with_file_name(entry.file_name())).unwrap();
            }
            fs::copy(real.join("config/provider/zcode-builtin.json"), &installed).unwrap();
        }
        None => {
            fs::write(&bundle, PROGRAM).unwrap();
            fs::write(&installed, list(44, &["GLM-5.3", "GLM-5.3-Flash"]).to_string()).unwrap();
        }
    }
    fs::write(&config, json!({"provider":{"builtin:zai-coding-plan":{
        "enabled":true,"kind":"anthropic","source":"custom","options":{
            "baseURL":"https://api.z.ai/api/anthropic","apiKeyRequired":true,"apiKey":"synthetic-placeholder"}}}}).to_string()).unwrap();
    let mut env = BTreeMap::from([
        ("PATH".into(), std::env::var("PATH").unwrap()),
        ("FN2_VERSION".into(), version.into()),
        ("HOME".into(), root.join("person").display().to_string()),
        ("USERPROFILE".into(), root.join("person").display().to_string()),
        ("CODEVALANCHE_ZCODE_CLI_PATH".into(), bundle.display().to_string()),
    ]);
    for name in ["SystemRoot", "SYSTEMROOT", "WINDIR"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.into(), value);
        }
    }
    let ctx = Context::new(root.join("profile"), env, 1_800_000_000_000, Arc::new(super::Fixture), Arc::new(super::Fixture)).unwrap();
    Place { _temp: temp, root, bundle, config, installed, ctx }
}
fn names(models: &[shared::ConfirmedModel]) -> Vec<&str> {
    models.iter().map(|m| m.native_id.as_str()).collect()
}

#[test]
fn a_model_zcode_adds_to_its_list_is_offered_without_a_change_in_the_app() {
    let place = place("0.18.0");
    assert_eq!(names(&place.models()), ["GLM-5.3", "GLM-5.3-Flash"], "the plan's list as installed");
    place.fetched("4.0.0", &with_the_new_model(&place.installed_list()));
    let models = place.models();
    assert_eq!(names(&models), ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"]);
    let new = &models[0];
    assert_eq!((new.context_window, new.max_output_tokens), (1_000_000, 128_000));
    assert_eq!(new.reasoning_efforts, ["low", "high", "extra_high"]);
    assert_eq!(["low", "high", "extra_high"].map(|e| new.reasoning_level(e).unwrap()), ["low", "high", "max"]);
    // The run asks for the same model again, on its own.
    let node = runtimes(&place.ctx, &place.bundle).remove(0);
    assert_eq!(confirmed_extra(&place.ctx, &node, &place.bundle, &place.config, "glm-5.4").as_ref(), Some(new));
    assert!(confirmed_extra(&place.ctx, &node, &place.bundle, &place.config, "glm-5.9").is_none());
    assert_eq!(observe(&place.ctx), observe_catalog(&place.ctx).0);
    assert!(!place.ctx.user_data.join(".native-zcode-metadata").read_dir().unwrap().any(|_| true), "nothing is left behind");
}

#[test]
fn the_picker_shows_the_plans_own_list_and_not_the_two_older_names() {
    let place = place("0.18.0");
    let service = super::ModelsService::new();
    let declared = service.shipped().unwrap();
    let definition = declared["providers"].as_array().unwrap().iter().find(|row| row["id"] == "zai-plan").unwrap();
    let settings = evidence::Settings {
        value: json!({"providers":[{"providerId":"zai-plan","enabled":true}]}),
        ready: true, source: "file", state: "file", authority: "settings_file",
    };
    let seen = evidence::observe(&place.ctx, &settings, definition, declared, true, true, None, false, None);
    let ids: Vec<_> = seen.discovered.iter().map(|row| row["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["zai-plan:glm-5.3", "zai-plan:glm-5.3-flash"]);
    assert_eq!(seen.discovered[0]["reasoningEfforts"], json!(["low", "high", "extra_high"]));
}

#[test]
fn only_a_newer_list_in_the_same_format_replaces_the_installed_one() {
    let place = place("0.18.0");
    let newest = || newest_list(&place.ctx, &place.bundle, &place.config).unwrap();
    let (installed, new) = (place.installed_list(), with_the_new_model(&place.installed_list()));
    assert_eq!(newest(), place.installed);
    place.fetched("3.9.0", &installed);
    assert_eq!(newest(), place.installed, "the same revision");
    let mut other = new.clone();
    other["schemaVersion"] = json!(2);
    other["revision"] = json!(9_000);
    place.fetched("5.0.0", &other);
    assert_eq!(newest(), place.installed, "another format");
    let broken = place.root.join("person/.zcode/v2/runtime/provider/windows-x86_64/4.0.1/endpoint-0123");
    fs::create_dir_all(&broken).unwrap();
    fs::write(broken.join("zcode-builtin.json"), "{").unwrap();
    assert_eq!(newest(), place.installed, "a broken file");
    place.fetched("4.0.0", &new);
    assert!(newest().ends_with(Path::new("4.0.0/endpoint-0123/zcode-builtin.json")));
}

#[test]
fn the_key_typed_into_zcode_4_connects_the_plan() {
    let place = place("0.18.0");
    let ready = || crate::accounts::zcode::installation(&place.ctx);
    let typed = place.config.with_file_name("provider_config.json");
    let write = |rule: Value| fs::write(&typed, json!({"schemaVersion":1,"config":{"providerConfigRules":{"providerRules":[rule]}}}).to_string()).unwrap();
    let rule = json!({"providerId":"zai-api","templateId":"zai-api","config":{"access":{"apiKey":"synthetic-placeholder"}}});
    write(rule.clone());
    assert_eq!(ready()["providerConfigPath"], json!(place.config), "the older file still answers where it is usable");
    fs::remove_file(&place.config).unwrap();
    assert_eq!((ready()["ready"].clone(), ready()["providerConfigPath"].clone()), (json!(true), json!(typed)));
    assert_eq!(names(&place.models()), ["GLM-5.3", "GLM-5.3-Flash"]);
    for (pointer, value) in [("/enabled", json!(false)), ("/templateId", json!("openrouter")), ("/config/access/apiKey", json!(" ")),
        ("/config/api", json!({"baseUrl":"https://elsewhere.invalid"})), ("/config/access/type", json!("zhipu-account"))] {
        let mut changed = rule.clone();
        let (parent, field) = pointer.rsplit_once('/').unwrap();
        changed.pointer_mut(parent).unwrap()[field] = value;
        write(changed);
        assert_eq!(ready()["reason"], "provider_config_missing", "{pointer}");
    }
}

#[test]
fn a_model_with_new_words_for_its_levels_is_still_offered() {
    let row = |levels: &[&str], default: &str| json!({"ref":{"providerId":shared::NATIVE_PROVIDER_ID,"modelId":"GLM-6"},
        "contextWindow":10,"maxOutputTokens":5,"properties":{"outputFormat":{"supportsText":true}},
        "reasoning":{"defaultLevel":default,"levels":levels.iter().map(|v| json!({"value":v})).collect::<Vec<_>>()}});
    let read = |levels: &[&str], default: &str| shared::confirmed_from_row(&row(levels, default))
        .map(|m| (m.reasoning_efforts.clone(), m.native_levels.clone(), m.default_reasoning_effort));
    let words = |list: &[&str]| list.iter().map(|w| w.to_string()).collect::<Vec<_>>();
    assert_eq!(read(&["disabled", "enabled"], "enabled"), Some((words(&["low", "high"]), vec!["disabled", "enabled"], Some("high".into()))));
    assert_eq!(read(&["low", "high", "ultra"], "ultra"), Some((words(&["low", "high"]), vec!["low", "high"], Some("high".into()))));
    assert_eq!(read(&["low"], "max"), None, "a default outside the model's own levels");
    let mut mute = row(&["high"], "high");
    mute["supportsToolCall"] = json!(false);
    assert!(shared::confirmed_from_row(&mute).is_none());
}

#[test]
fn a_message_on_a_model_just_read_starts_no_second_zcode_until_a_file_changes() {
    if std::env::var_os("FN2_ZCODE_RESOURCES").is_some() {
        return; // The starts are counted by the stand-in.
    }
    let place = place("0.18.0");
    let starts = place.root.join("starts");
    let counted = format!("require('node:fs').appendFileSync({}, '.')\n{PROGRAM}", json!(starts.display().to_string()));
    fs::write(&place.bundle, counted).unwrap();
    let count = || fs::read(&starts).unwrap().len();
    let node = runtimes(&place.ctx, &place.bundle).remove(0);
    let ask = |id: &str| confirmed_extra(&place.ctx, &node, &place.bundle, &place.config, id);
    assert!(ask("glm-5.3").is_some());
    let first = count();
    assert!(ask("glm-5.3").is_some());
    assert_eq!(count(), first, "the same files answer from what was read");
    place.fetched("4.0.0", &with_the_new_model(&place.installed_list()));
    assert!(ask("glm-5.4").is_some());
    assert!(count() > first, "a newer list is asked again");
}

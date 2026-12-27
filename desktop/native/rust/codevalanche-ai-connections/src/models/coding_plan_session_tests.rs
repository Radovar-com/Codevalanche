//! Standalone synthetic ZCode. The existing fixtures and oracles are untouched.
use crate::models::{evidence, projection, zcode::runtimes, ModelsService};
use crate::models::zcode::{confirmed_extra, observe, observe_catalog, shared, Runtime};
use crate::Context;
use serde_json::json;
use std::{collections::BTreeMap, fs, path::Path, sync::Arc};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

fn with_plan<T>(scenario: &str, check: impl FnOnce(&Context, &Path, &Path) -> T) -> T {
    let temp = tempfile::tempdir().unwrap();
    let root = app_folder(temp.path());
    let bundle = root.join("fixture/resources/glm/zcode.cjs");
    let config = root.join("fixture-provider.json");
    let home = root.join("isolated");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(root.join("profile")).unwrap();
    fs::create_dir_all(bundle.parent().unwrap()).unwrap();
    let builtin = root.join("fixture/resources/config/provider/zcode-builtin.json");
    fs::create_dir_all(builtin.parent().unwrap()).unwrap();
    fs::write(builtin, "{}").unwrap();
    fs::write(&config, json!({"provider":{"builtin:zai-coding-plan":{
        "enabled":true, "kind":"anthropic", "source":"custom", "options":{
            "baseURL":"https://api.z.ai/api/anthropic", "apiKeyRequired":true,
            "apiKey":"synthetic-placeholder"
        }
    }}}).to_string()).unwrap();
    fs::write(&bundle, r#"
const mode = process.env.FN2_CATALOG
const mark = step => require('node:fs').appendFileSync(process.env.FN2_TRACE, step + '\n')
mark(process.argv[2] === 'version' ? 'version' : 'server')
if (process.argv[2] === 'app-server') require('node:fs').appendFileSync(__filename + '.calls', 'server\n')
if (process.argv[2] === 'version' && mode === 'future') { console.log('0.17.0'); process.exit(0) }
if (process.argv[2] === 'version') { console.log(mode === 'old' ? '0.15.2' : '0.16.9'); process.exit(0) }
const providerId = 'codevalanche-zai-coding-plan'
const names = ['GLM-5.2', 'GLM-5-Turbo']
if (mode === 'extra') names.unshift('fixture-unlisted')
if (mode === 'incomplete') names.pop()
const available = names.map(modelId => ({
  ref: { providerId, modelId }, reasoning: { levels: [{ value: 'high' }] },
  contextWindow: modelId === 'GLM-5.2' ? 1000000 : 200000, maxOutputTokens: 64000
}))
const candidate = {
  ref: { providerId, modelId: 'Fixture-Next' },
  contextWindow: 123456, maxOutputTokens: 3210, supportsToolCall: true,
  reasoning: { defaultLevel: 'high', levels: [{value:'disabled'}, {value:'high'}] }
}
if (mode.startsWith('catalog-')) {
  if (mode === 'catalog-foreign') candidate.ref.providerId = 'builtin:zai-coding-plan'
  if (mode === 'catalog-tools') delete candidate.supportsToolCall
  if (mode === 'catalog-output') delete candidate.maxOutputTokens
  if (mode === 'catalog-effort') candidate.reasoning.defaultLevel = 'max'
  if (mode === 'catalog-alias') available.push({...candidate, ref:{providerId, modelId:'fixture-next'}})
  available.push(candidate)
}
let current = null
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line)
  mark(method === 'session/create' ? 'session' : method === 'session/read' ? 'read' : 'registry')
  let reply = {id, error:{code:-32601, message:'Method not found'}}
  if (method === 'workspace/updateProviderRegistry' && ['exact','extra','old','future'].includes(mode)) {
reply = {id, result:{workspaceState:{modelCatalog:{available}}}}
  }
  if (method === 'session/create' && mode !== 'missing' && typeof id === 'string' && !line.includes('synthetic-placeholder')) {
const config = JSON.parse(require('node:fs').readFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, 'utf8'))
if (config.config.providerOrder[0] !== providerId || process.cwd() === process.env.HOME) process.exit(1)
if (mode === 'empty-window') available[1].contextWindow = 0
if (mode === 'wrong-level') available[1].reasoning.levels = [{ value: 'low' }]
if (mode === 'no-matching-provider') available.forEach(item => { item.ref.providerId = 'other' })
if (mode === 'wrong-model') params.model.modelId = 'unlisted'
if (mode === 'badlevel') params.thoughtLevel = 'disabled'
if (mode === 'duplicate') available.push(available[0])
if (mode === 'foreign') available[0].ref.providerId = 'another'
reply = {id, result:{session:{sessionId:'sess_fixture123',model:params.model,mode:params.mode},
  settings:{model:{available},thoughtLevel:{current:params.thoughtLevel}},messages:[]}}
  }
  if (mode.startsWith('catalog-') && method === 'session/create' && reply.result) {
const personal = require('node:fs').readFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, 'utf8')
if (personal.includes('Fixture-Next')) process.exit(1)
if (params.model.modelId === 'Fixture-Next') {
  if (params.model.providerId !== providerId || params.model.options.reasoningLevel !== params.thoughtLevel) process.exit(1)
  reply.result.session.sessionId = 'sess_candidate' + id
  current = reply.result
}
  }
  if (method === 'session/read' && current && params.sessionId === current.session.sessionId && mode !== 'catalog-echo') {
const copy = JSON.parse(JSON.stringify(current))
if (mode === 'catalog-switch') copy.session.model.providerId = 'other'
if (mode === 'catalog-session') copy.session.sessionId = 'sess_unrelated'
if (mode === 'catalog-drift') copy.settings.model.available.at(-1).contextWindow++
if (mode === 'catalog-level') copy.settings.thoughtLevel.current = 'max'
reply = {id, result:copy}
  }
  mark(reply.error ? 'refused' : 'answered')
  console.log(JSON.stringify(reply))
})
"#).unwrap();
    let mut env = BTreeMap::from([
        ("PATH".into(), std::env::var("PATH").unwrap()),
        ("FN2_CATALOG".into(), scenario.into()),
        ("FN2_TRACE".into(), root.join("fixture-steps").display().to_string()),
        ("HOME".into(), home.display().to_string()),
        ("USERPROFILE".into(), home.display().to_string()),
        ("CODEVALANCHE_ZCODE_CLI_PATH".into(), bundle.display().to_string()),
        ("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH".into(), config.display().to_string()),
    ]);
    for name in ["SystemRoot", "SYSTEMROOT", "WINDIR"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.into(), value);
        }
    }
    let ctx = Context::new(
        root.join("profile"), env, 1_800_000_000_000,
        Arc::new(super::Fixture), Arc::new(super::Fixture),
    ).unwrap();
    let found = runtimes(&ctx, &bundle);
    assert!(!found.is_empty(), "fixture requires Node on PATH");
    assert!(!found[0].electron);
    if let Some(expected) = std::env::var_os("FN2_FIXTURE_NODE") {
        assert_eq!(app_folder(&found[0].executable), app_folder(expected));
    }
    let result = check(&ctx, &bundle, &config);
    let steps = fs::read_to_string(root.join("fixture-steps")).unwrap();
    assert!(steps.contains("server\nsession\nanswered\n"), "{scenario} stages {steps:?}");
    if scenario == "catalog-valid" {
        assert!(steps.contains("read\nanswered\n"), "{scenario} stages {steps:?}");
    }
    let isolated = ctx.user_data.join(".native-zcode-metadata");
    if isolated.exists() {
        assert!(isolated.read_dir().unwrap().next().is_none());
    }
    result
}

#[test]
fn catalog73_native_session_adds_exactly_one_confirmed_choice_to_the_public_models() {
    with_plan("catalog-valid", |ctx, bundle, _| {
        let service = ModelsService::new();
        let declared = service.shipped().unwrap();
        let definition = declared["providers"].as_array().unwrap().iter()
            .find(|row| row["id"] == "zai-plan").unwrap();
        let settings = evidence::Settings {
            value: json!({"defaultModelId":"zai-plan:fixture-next","providers":[
                {"providerId":"zai-plan","enabled":true}
            ]}),
            ready: true, source: "file", state: "file", authority: "settings_file",
        };
        let observed = evidence::observe(ctx, &settings, definition, declared, true, true, None, false, None);
        assert_eq!(observed.runtime["connection"]["kind"], "runnable", "prerequisite: ZCode session");
        assert_eq!(fs::read_to_string(bundle.with_extension("cjs.calls")).unwrap(), "server\n");
        assert!(!observed.runtime.to_string().contains("Fixture-Next"));
        let proofs = BTreeMap::from([("zcode".into(), json!({"harnessId":"zcode","executable":true}))]);
        let result = projection::models(ctx, &settings, &[observed], declared, false, None, Some(proofs));
        let rows = result["models"].as_array().unwrap();
        for known in ["zai-plan:glm-5.2", "zai-plan:glm-5-turbo"] {
            assert_eq!(rows.iter().filter(|row| row["id"] == known).count(), 1);
        }
        let row = rows.iter().find(|row| row["id"] == "zai-plan:fixture-next")
            .expect("catalog73: the session confirmed Fixture-Next but /models omitted it");
        assert_eq!(rows.len(), 3);
        assert_eq!(row["providerStatus"], "ready");
        assert_eq!(row["source"], "live-discovery");
        assert_eq!(row["label"], "Fixture-Next (Coding Plan)");
        assert_eq!(row["reasoningEfforts"], json!(["low","high"]));
        assert_eq!(row["defaultReasoningEffort"], "high");
        assert_eq!(row["modelChoice"]["modelId"], "fixture-next");
        assert_eq!(row["modelChoice"]["harnessId"], "zcode");
        assert_eq!(result["selectedModelChoice"], row["modelChoice"]);
        assert!(result["localEngineContextWindows"].as_array().unwrap().iter()
            .any(|w| w["selectedModelId"] == row["id"] && w["maxTokens"] == 123456));
    });
}

#[test]
fn catalog_exposes_only_the_rechecked_session_descriptor() {
    with_plan("catalog-valid", |ctx, bundle, config| {
        let (runtime, extra, listed) = observe_catalog(ctx);
            assert!(!listed);
        assert_eq!(runtime["connection"]["kind"], "runnable");
        assert_eq!(runtime, observe(ctx), "the inventory has no transient fields");
        assert!(!runtime.to_string().contains("Fixture-Next"));
        assert_eq!(extra.len(), 1);
        let accepted = &extra[0];
        assert_eq!(accepted.native_id, "Fixture-Next");
        assert_eq!(accepted.model_id, "fixture-next");
        assert_eq!(accepted.context_window, 123456);
        assert_eq!(accepted.max_output_tokens, 3210);
        assert_eq!(accepted.reasoning_efforts, ["low", "high"]);
        assert_eq!(accepted.default_reasoning_effort.as_deref(), Some("high"));
        let node = runtimes(ctx, bundle).remove(0);
        let selected = confirmed_extra(ctx, &node, bundle, config, "fixture-next").unwrap();
        assert_eq!(selected, *accepted);
        assert!(confirmed_extra(ctx, &node, bundle, config, "zai:fixture-next").is_none());
        assert!(confirmed_extra(ctx, &node, bundle, &config.with_extension("other"), "fixture-next").is_none());
        assert!(confirmed_extra(ctx, &node, &bundle.with_extension("other"), config, "fixture-next").is_none());
        let other = Runtime { executable: node.executable.clone(), electron: !node.electron };
        assert!(confirmed_extra(ctx, &other, bundle, config, "fixture-next").is_none());
        let plain = shared::personal_provider_config("fixture");
        assert_eq!(shared::personal_provider_config_with_extra("fixture", None), plain);
        let extended = shared::personal_provider_config_with_extra("fixture", Some(&selected));
        let extended = crate::json_compat::from_host(&extended);
        let rules = &extended["config"]["modelConfigRules"]["providerModelRules"];
        let rule = rules.as_array().unwrap().last().unwrap();
        assert_eq!(rule["providerId"], shared::NATIVE_PROVIDER_ID);
        assert_eq!(rule["modelId"], "Fixture-Next");
        assert_eq!(rule["config"]["properties"]["contextWindow"], 123456);
        assert_eq!(rule["config"]["optionSpecs"]["maxOutputTokens"]["max"], 3210);
        assert_eq!(rule["config"]["optionSpecs"]["reasoningLevel"]["values"], json!(["disabled", "high"]));
        // The chosen id and an earlier successful proof are insufficient after a source change.
        let mut changed = ctx.clone();
        changed.env.insert("FN2_CATALOG".into(), "catalog-echo".into());
        assert!(confirmed_extra(&changed, &node, bundle, config, "fixture-next").is_none());
    });
}

#[test]
fn catalog_requires_independent_selection_and_complete_plan_metadata() {
    for case in ["foreign", "tools", "output", "effort", "alias", "echo", "switch", "session", "drift", "level"] {
        with_plan(&format!("catalog-{case}"), |ctx, _, _| {
            let (runtime, extra, listed) = observe_catalog(ctx);
            assert!(!listed);
            assert_eq!(runtime["connection"]["kind"], "runnable", "{case}");
            assert!(extra.is_empty(), "{case}");
        });
    }
}

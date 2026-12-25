//! A run whose model choice names no model (`agent_default`): the account's own
//! CLI picks the model, so the run is admitted only against what the account's
//! native configuration says at launch. This is where the three launch-time
//! consumers of Node's `captureCodevalancheDesktopNativeDefaultRun` meet:
//!
//! - the request validator (`createCodevalancheDesktopNativeDefaultRequestValidator`):
//!   the choice the run was admitted under is the choice it names, the turn is
//!   not a retained one, and the workspace is the one the run was created in;
//! - the Claude factory (`claudeCliProviderFactory.ts`): the options a default
//!   run refuses (`native_default_route_unqualified`, `native_default_option_unqualified`)
//!   and the one refusal a failed capture is filed under;
//! - the Codex session identity (`codexCliRunSessionIdentity.ts`): the same capture,
//!   with the environment the CLI starts in.
//!
//! The lease is the feed's own ([`NativeDefaultRun`]); this owner only maps its
//! refusals to the sentences a person reads.
use super::{env::Env, managed::NEW_RUN_UNAVAILABLE_MESSAGE};
use crate::{error::AgentError, ports::NativeDefault, AgentResult};
use codevalanche_ai_connections::{
    accounts::codex_home::SIGN_IN_REQUIRED,
    feed::default_run::{decode_choice, Input, NativeDefaultRun, CLAUDE_SETTINGS_LINKED, CODEX_SETTINGS_LINKED},
    json_compat, Context,
};
use serde_json::Value;
use std::path::{Component, Path, PathBuf};

pub const UNAVAILABLE: &str = "native_default_configuration_unavailable";
pub const ROUTE_UNQUALIFIED: &str = "native_default_route_unqualified";
pub const OPTION_UNQUALIFIED: &str = "native_default_option_unqualified";
/// `studio.runStatus.failureModelBinding`.
pub const MODEL_BINDING_MESSAGE: &str = "This model is not set up correctly for this task. Choose the model again, or pick another one.";

/// `studio.runStatus.failureSessionGone`.
pub const RETAINED_MESSAGE: &str = "The AI app no longer has this conversation's session, so it can't continue it. Start a new task to go on.";
pub const RETAINED_UNQUALIFIED: &str = "native_source_retained_context_unqualified";

/// Whether the two drivers a model-less run is launched for (the account routes of Codex and
/// Claude Code); any other `agent_default` choice is another owner's.
pub fn is_cli_default(choice: &Value) -> bool {
    choice["kind"] == "agent_default"
        && matches!((choice["driverId"].as_str(), choice["harnessId"].as_str()), (Some("anthropic-cli"), Some("claude-code")) | (Some("codex"), Some("codex")))
}

/// The admission of a run whose choice names no model: what the request may carry
/// (`claudeCliProviderFactory.ts`, `codexCliRunAdmission.ts`). `None`: not a default run of these
/// CLIs. A retained (adopted) turn is never qualified for a default, nor is a model, an effort
/// or a native parameter the account's own settings would not have picked.
pub fn admit(picked: &Value, owned: &Value, input: &Value, engine: &Value, harness_turn: bool) -> AgentResult<Option<NativeDefault>> {
    if !is_cli_default(picked) {
        return Ok(None);
    }
    if harness_turn || input[crate::runtime::harness_turns::HARNESS_TURN_INPUT_FIELD] == true {
        return Err(AgentError::new(409, RETAINED_UNQUALIFIED, RETAINED_MESSAGE));
    }
    let given = |value: &Value| !value.is_null();
    refuse_options(&Options {
        subscription: true,
        names_a_model: input.get("selectedModelId").is_some() || input.get("modelId").is_some(),
        choice_options: picked.get("options"),
        reasoning_effort: given(&input["reasoningEffort"]) || given(&input["effort"]) || given(&engine["reasoningEffort"]),
        native_parameter: given(&input["nativeParameter"]),
    })?;
    Ok(Some(NativeDefault { choice: picked.clone(), owned: owned.clone(), harness_turn: false, workspace_root: input["workspaceRoot"].as_str().map(str::to_owned) }))
}

/// What a launch hands the capture besides the choice.
pub struct Launch<'a> {
    pub driver_id: &'a str,
    pub harness_id: &'a str,
    /// `policyContext.modelChoice` of the run: an `agent_default` choice.
    pub choice: &'a Value,
    pub workspace_root: &'a str,
    /// The CLI executable the run starts (its identity is part of the lease).
    pub command: Option<&'a str>,
}

/// The lease of a default run, asked again before every use.
pub struct DefaultLease(NativeDefaultRun);
impl DefaultLease {
    pub fn choice(&self) -> Value {
        json_compat::to_host(self.0.choice())
    }
    /// The environment the run's CLI starts in.
    pub fn env(&self) -> &Env {
        self.0.env()
    }
    pub fn source_reference(&self) -> &str {
        self.0.source_reference()
    }
    /// The connection id usage is published under.
    pub fn legacy_connection_id(&self) -> &str {
        self.0.legacy_connection_id()
    }
    pub fn assert_current(&self) -> AgentResult<()> {
        self.0.assert_current().map_err(refused)
    }
}

fn unavailable() -> AgentError {
    AgentError::new(409, UNAVAILABLE, NEW_RUN_UNAVAILABLE_MESSAGE)
}

/// A refusal with a remedy of its own keeps its code; the interface words it.
fn refused(code: &'static str) -> AgentError {
    if [SIGN_IN_REQUIRED, CODEX_SETTINGS_LINKED, CLAUDE_SETTINGS_LINKED].contains(&code) { AgentError::new(409, code, code) } else { unavailable() }
}

/// Capture the launch. A missing Codex session uses the existing native sign-in error.
pub fn capture(ctx: &Context, raw_env: &Env, launch: &Launch<'_>) -> AgentResult<DefaultLease> {
    let mut scoped = ctx.clone();
    scoped.env = raw_env.clone();
    let input = Input {
        choice: json_compat::from_host(launch.choice),
        driver_id: launch.driver_id.to_owned(),
        harness_id: launch.harness_id.to_owned(),
        workspace_root: Some(launch.workspace_root.to_owned()),
        command: launch.command.map(str::to_owned),
    };
    NativeDefaultRun::capture(&scoped, &input).map(DefaultLease).map_err(refused)
}

/// What the run's own request says about the default choice (`claudeCliProviderFactory.ts`).
pub struct Options<'a> {
    /// The route is the account's subscription (not an API key or a gateway).
    pub subscription: bool,
    /// The raw input names a model (`selectedModelId` or `modelId`).
    pub names_a_model: bool,
    /// The choice's own `options` object.
    pub choice_options: Option<&'a Value>,
    /// `reasoningEffort != null`.
    pub reasoning_effort: bool,
    /// `nativeParameter != null`.
    pub native_parameter: bool,
}

/// The refusals a default Claude run gives before it captures anything.
pub fn refuse_options(options: &Options<'_>) -> AgentResult<()> {
    let refuse = |code: &str| Err(AgentError::new(409, code, MODEL_BINDING_MESSAGE));
    if !options.subscription || options.names_a_model {
        return refuse(ROUTE_UNQUALIFIED);
    }
    let has_options = options.choice_options.and_then(Value::as_object).is_some_and(|map| !map.is_empty());
    if has_options || options.reasoning_effort || options.native_parameter {
        return refuse(OPTION_UNQUALIFIED);
    }
    Ok(())
}

/// `path.resolve`: the path with `.` and `..` folded away, never read from disk.
fn resolved(path: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in Path::new(path).components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// What the validator is asked about a run.
pub struct Validation<'a> {
    /// `request.policyContext.modelChoice`: the choice the run was admitted under.
    pub owned: &'a Value,
    /// The choice this launch names.
    pub selected: &'a Value,
    /// The raw input's `harnessTurn === true`.
    pub harness_turn: bool,
    /// `request.policyContext.workspace.rootRef`.
    pub root_ref: Option<&'a str>,
    /// The raw input's `workspaceRoot`.
    pub workspace_root: Option<&'a str>,
}

/// `createCodevalancheDesktopNativeDefaultRequestValidator`, for the CLI drivers: the
/// workspace root the run was created in when it is valid, and nothing otherwise. An ACP-family
/// choice is the connections owner's to validate and is never valid here.
pub fn validated_root(ctx: &Context, raw_env: &Env, check: &Validation<'_>) -> Option<String> {
    let owned = decode_choice(&json_compat::from_host(check.owned))?;
    let selected = decode_choice(&json_compat::from_host(check.selected))?;
    if owned != selected || check.harness_turn {
        return None;
    }
    let (driver, harness) = (selected["driverId"].as_str()?, selected["harnessId"].as_str()?);
    if !matches!((driver, harness), ("anthropic-cli", "claude-code") | ("codex", "codex")) {
        return None;
    }
    let root = check.root_ref?.strip_prefix("local:")?;
    if !Path::new(root).is_absolute() || resolved(root) != resolved(check.workspace_root?) {
        return None;
    }
    let host_choice = json_compat::to_host(&selected);
    let launch = Launch { driver_id: driver, harness_id: harness, choice: &host_choice, workspace_root: root, command: None };
    match capture(ctx, raw_env, &launch) {
        Ok(lease) => lease.assert_current().ok()?,
        Err(error) if error.code == UNAVAILABLE => return None,
        // A refusal with a remedy of its own: admission captures again and says it.
        Err(_) => {}
    }
    Some(root.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_ai_connections::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    use serde_json::json;
    use std::sync::Arc;

    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    struct NoCustody;
    impl SecretCustody for NoCustody {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("none".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("none".into())
        }
    }
    fn context(root: &Path) -> Context {
        Context::new(root.join("profile"), Env::new(), 0, Arc::new(Offline), Arc::new(NoCustody)).unwrap()
    }
    fn choice() -> Value {
        json!({"kind": "agent_default", "connectionId": "cvconn_0123", "driverId": "anthropic-cli", "harnessId": "claude-code"})
    }

    #[test]
    fn a_default_run_refuses_a_route_a_model_or_an_option_it_cannot_honour() {
        let ok = Options { subscription: true, names_a_model: false, choice_options: None, reasoning_effort: false, native_parameter: false };
        refuse_options(&ok).unwrap();
        let empty = json!({});
        refuse_options(&Options { choice_options: Some(&empty), ..ok }).unwrap();
        let given = json!({"fast": true});
        let code = |options: Options<'_>| refuse_options(&options).unwrap_err();
        let base = || Options { subscription: true, names_a_model: false, choice_options: None, reasoning_effort: false, native_parameter: false };
        assert_eq!(code(Options { subscription: false, ..base() }).code, ROUTE_UNQUALIFIED);
        assert_eq!(code(Options { names_a_model: true, ..base() }).code, ROUTE_UNQUALIFIED);
        assert_eq!(code(Options { choice_options: Some(&given), ..base() }).code, OPTION_UNQUALIFIED);
        assert_eq!(code(Options { reasoning_effort: true, ..base() }).code, OPTION_UNQUALIFIED);
        let refused = code(Options { native_parameter: true, ..base() });
        assert_eq!((refused.code.as_str(), refused.message.as_str()), (OPTION_UNQUALIFIED, MODEL_BINDING_MESSAGE));
    }

    #[test]
    fn a_capture_that_cannot_be_made_is_one_refusal_with_the_new_run_sentence() {
        let temp = tempfile::tempdir().unwrap();
        // No account behind the choice: nothing to bind the run to.
        let selected = choice();
        let launch = Launch { driver_id: "anthropic-cli", harness_id: "claude-code", choice: &selected, workspace_root: &temp.path().to_string_lossy(), command: None };
        let refused = capture(&context(temp.path()), &Env::new(), &launch).err().expect("no account");
        assert_eq!((refused.status, refused.code.as_str(), refused.message.as_str()), (409, UNAVAILABLE, NEW_RUN_UNAVAILABLE_MESSAGE));
        // A choice that does not decode is refused the same way.
        let invalid = json!({"kind": "agent_default", "driverId": "anthropic-cli"});
        let launch = Launch { choice: &invalid, ..launch };
        assert_eq!(capture(&context(temp.path()), &Env::new(), &launch).err().unwrap().code, UNAVAILABLE);
    }

    #[test]
    fn the_validator_holds_a_run_to_its_choice_its_turn_and_its_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = context(temp.path());
        let owned = choice();
        let root = temp.path().to_string_lossy().into_owned();
        let reference = format!("local:{root}");
        let base = || Validation { owned: &owned, selected: &owned, harness_turn: false, root_ref: Some(&reference), workspace_root: Some(&root) };
        // Every shape of refusal is "not valid"; with no account behind the choice even the
        // well-formed request is refused at the capture.
        assert_eq!(validated_root(&ctx, &Env::new(), &base()), None);
        let other = json!({"kind": "agent_default", "connectionId": "cvconn_9999", "driverId": "anthropic-cli", "harnessId": "claude-code"});
        assert_eq!(validated_root(&ctx, &Env::new(), &Validation { selected: &other, ..base() }), None);
        assert_eq!(validated_root(&ctx, &Env::new(), &Validation { harness_turn: true, ..base() }), None);
        let acp = json!({"kind": "agent_default", "connectionId": "c1", "driverId": "acp", "harnessId": "acp"});
        assert_eq!(validated_root(&ctx, &Env::new(), &Validation { owned: &acp, selected: &acp, ..base() }), None);
        assert_eq!(validated_root(&ctx, &Env::new(), &Validation { root_ref: Some("remote:/x"), ..base() }), None);
        assert_eq!(validated_root(&ctx, &Env::new(), &Validation { root_ref: Some("local:relative"), ..base() }), None);
    }

    #[test]
    fn the_admission_takes_only_a_default_of_the_two_account_routes_without_what_it_cannot_honour() {
        let picked = choice();
        let engine = json!({});
        let input = json!({"workspaceRoot": "/work", "prompt": "Hello"});
        let admitted = admit(&picked, &picked, &input, &engine, false).unwrap().expect("a default run");
        assert_eq!((admitted.choice, admitted.workspace_root.as_deref(), admitted.harness_turn), (picked.clone(), Some("/work"), false));
        // The Codex account route is the other one; ACP and every exact choice are another owner's.
        let codex = json!({"kind": "agent_default", "connectionId": "cvconn_0123", "driverId": "codex", "harnessId": "codex"});
        assert!(admit(&codex, &codex, &input, &engine, false).unwrap().is_some());
        let acp = json!({"kind": "agent_default", "connectionId": "c1", "driverId": "acp", "harnessId": "acp"});
        assert!(admit(&acp, &acp, &input, &engine, false).unwrap().is_none());
        let exact = json!({"connectionId": "cvconn_0123", "driverId": "codex", "harnessId": "codex", "modelId": "gpt-5.5"});
        assert!(admit(&exact, &exact, &input, &engine, false).unwrap().is_none());
        // A retained turn is not qualified, whichever way it is named.
        for refused in [admit(&picked, &picked, &input, &engine, true), admit(&picked, &picked, &json!({"harnessTurn": true}), &engine, false)] {
            let error = refused.err().expect("retained");
            assert_eq!((error.code.as_str(), error.message.as_str()), (RETAINED_UNQUALIFIED, RETAINED_MESSAGE));
        }
        let code = |input: Value, engine: Value| admit(&picked, &picked, &input, &engine, false).err().expect("refused").code;
        assert_eq!(code(json!({"selectedModelId": "claude:x"}), json!({})), ROUTE_UNQUALIFIED);
        assert_eq!(code(json!({"modelId": null}), json!({})), ROUTE_UNQUALIFIED);
        assert_eq!(code(json!({"reasoningEffort": "high"}), json!({})), OPTION_UNQUALIFIED);
        assert_eq!(code(json!({}), json!({"reasoningEffort": "low"})), OPTION_UNQUALIFIED);
        assert_eq!(code(json!({"nativeParameter": {"name": "x", "value": 1}}), json!({})), OPTION_UNQUALIFIED);
        // A null effort is no effort.
        assert!(admit(&picked, &picked, &json!({"reasoningEffort": null}), &json!({"reasoningEffort": null}), false).unwrap().is_some());
    }

    #[test]
    fn the_workspace_is_compared_the_way_path_resolve_does() {
        assert_eq!(resolved("/a/b/../c/./d"), PathBuf::from("/a/c/d"));
        assert_eq!(resolved("/a//b/"), PathBuf::from("/a/b"));
        assert_ne!(resolved("/a/b"), resolved("/a/B"));
    }
}

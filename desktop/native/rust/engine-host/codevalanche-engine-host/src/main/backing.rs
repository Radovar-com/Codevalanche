use super::*;

pub(super) struct ManagedBacking {
    pub(super) execution_receipt: Option<Value>,
    pub(super) child: backing_process::BackingChild,
    pub(super) pid: u32,
    pub(super) port: u16,
    pub(super) chat_url: String,
    /// The `Authorization` header value this host must present to THIS engine,
    /// when the engine it started demands one. `None` for an engine with no
    /// credential (the fake engine, and node-llama-cpp, which serve no key).
    ///
    /// It lives on the BACKING rather than at the call site so that every path
    /// which reaches this engine — chat, readiness, the death probe — takes the
    /// credential from the same place. A per-call-site header is a header some
    /// call site forgets.
    pub(super) upstream_auth: Option<String>,
    /// Retained live stderr/stdout capture so post-startup runtime logs and
    /// crash tails remain observable for the full lifetime of the process.
    #[allow(dead_code)]
    pub(super) stderr_capture: Option<BackingStderr>,
}

impl Drop for ManagedBacking {
    fn drop(&mut self) {
        // Explicit shutdown paths already reap the child. Unwinding or an early
        // return must also release the process this value owns.
        backing_process::cleanup_on_drop(&mut self.child);
    }
}

/// The recipe for (re)spawning the self-managed backing engine.
pub(super) struct SpawnPlan {
    pub(super) exe: String,
    /// Where the command line and the environment come from. Applied to EVERY
    /// spawn of this engine — first start and every respawn alike. It lives on
    /// the spawn recipe rather than at the call site precisely so a recovery
    /// path cannot forget it and bring an engine back untuned, unauthenticated,
    /// or open to every origin.
    pub(super) launch: BackingLaunch,
}

impl SpawnPlan {
    pub(super) fn credential_secret(&self) -> Option<&str> {
        match &self.launch {
            BackingLaunch::Declared { .. } => None,
            BackingLaunch::LlamaServer(launch) => Some(launch.credential.as_str()),
        }
    }
}

pub(super) fn free_port() -> Result<u16, String> {
    let probe = TcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("backing_port_probe_failed: {error}"))?;
    let port = probe
        .local_addr()
        .map_err(|error| format!("backing_port_probe_addr_failed: {error}"))?
        .port();
    Ok(port)
}

/// Whether the llama.cpp process this host spawned is the only holder of its
/// listening port. llama-server cannot answer an identity challenge (it is a
/// third party binary), so the credential is sent only after the OS says the
/// spawned pid owns the socket: the port was picked by binding and dropping, and
/// any program may take it in that gap. An engine with no credential (the fake
/// engine) sends no secret, so there is nothing to gate.
pub(super) fn backing_port_ownership(pid: u32, port: u16, auth: Option<&str>) -> codevalanche_loopback_http::port_owner::Ownership {
    use codevalanche_loopback_http::port_owner::{self, Ownership};
    if auth.is_none() {
        return Ownership::Owned;
    }
    port_owner::ownership(pid, port)
}

/// One health probe over the real socket, short transport timeout: true only
/// if the backing engine ANSWERED with the health shape ITS dialect uses.
///
/// Two shapes, because there are two engines and neither gets to be assumed:
///   * the Codevalanche/fake dialect answers `{"ok":true}`;
///   * llama.cpp's `llama-server` answers `{"status":"ok"}` — and, while the
///     weights are still loading, `{"status":"loading model"}` with HTTP 503,
///     which is precisely the state readiness must NOT accept.
///
/// The credential rides along when the engine has one. MEASURED at b10068 and
/// stated so nobody builds a security claim on it: `GET /health` answers 200
/// WITHOUT any key, and so does `GET /v1/models`. Only inference is protected.
/// So this header is not what proves the credential works — it is what keeps
/// every request this host makes to its engine authenticated by construction.
/// The proof that the key works is `assert_engine_demands_credential`, which
/// probes the surface that is actually protected.
pub(super) fn backing_health_answers(port: u16, auth: Option<&str>, llama_dialect: bool) -> bool {
    let agent = ureq::AgentBuilder::new()
        .timeout(BACKING_HEALTH_PROBE_TIMEOUT)
        .build();
    let mut request = agent.get(&format!("http://127.0.0.1:{port}/health"));
    if let Some(header) = auth {
        request = request.set("Authorization", header);
    }
    match request.call() {
        Ok(response) => response
            .into_json::<Value>()
            .map(|health| {
                if llama_dialect {
                    health["status"] == Value::String("ok".to_string())
                } else {
                    health["ok"] == Value::Bool(true)
                }
            })
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// Health for a backing this host already holds, using that backing's own
/// dialect and credential.
pub(super) fn managed_health_answers(managed: &ManagedBacking) -> bool {
    if !backing_port_ownership(managed.pid, managed.port, managed.upstream_auth.as_deref()).is_owned() {
        return false;
    }
    backing_health_answers(
        managed.port,
        managed.upstream_auth.as_deref(),
        managed.upstream_auth.is_some(),
    )
}

/// The status a probe came back with, or `None` when the transport itself
/// failed. `ureq` reports a non-2xx as an error, so both have to be flattened
/// into one answer before either can be reasoned about.
pub(super) fn probe_status(request: ureq::Request, body: &str) -> Option<u16> {
    match request.send_string(body) {
        Ok(response) => Some(response.status()),
        Err(ureq::Error::Status(status, _)) => Some(status),
        Err(_) => None,
    }
}

/// THE CREDENTIAL HANDSHAKE. Run once per spawn, against the engine this host
/// just started, before that engine is allowed to serve anybody.
///
/// It answers two questions that no amount of reading the argv can answer, and
/// it answers them from the ENGINE:
///
///   1. Does the engine actually REFUSE an unauthenticated caller? A launch
///      that projected a credential the engine never read produces a server
///      that answers every page in the user's browser — and looks perfect from
///      the launcher's side. Loopback is a location, not an authorization.
///   2. Does the engine ACCEPT the credential this host holds? A key-demanding
///      engine the host cannot talk to is an engine the host has locked itself
///      out of, and the first person to discover that would otherwise be a user
///      mid-request.
///
/// BOTH PROBES ARE ZERO-TOKEN, which is what makes running them on every spawn
/// affordable. MEASURED on b10068 with a real model loaded:
///
///   * `POST /v1/chat/completions` with no `Authorization` and body `{}` -> 401;
///     with a WRONG key -> 401; with no auth and an unparseable body -> 401,
///     i.e. the key is checked BEFORE the body is looked at, so no generation
///     is ever started by this probe;
///   * with the RIGHT key and body `{}` -> 400 (the request is rejected for
///     having no messages, which is a request that got PAST authentication).
///
/// Fail-closed on every other answer, including a transport failure: an engine
/// whose access behaviour this host could not establish is killed rather than
/// served from.
pub(super) fn assert_engine_demands_credential(port: u16, bearer: &str) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout(BACKING_READY_TIMEOUT)
        .build();
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");

    let anonymous = probe_status(
        agent.post(&url).set("Content-Type", "application/json"),
        "{}",
    );
    match anonymous {
        Some(401) => {}
        Some(status) => {
            return Err(format!(
                "backing_engine_serves_unauthenticated_callers: an unauthenticated \
                 POST /v1/chat/completions answered {status}, not 401. The engine this host started \
                 does not demand the credential the load plan stated, so every page the user's \
                 browser loads could drive it; the launch is refused rather than served."
            ))
        }
        None => {
            return Err(
                "backing_engine_credential_probe_unreachable: the anonymous probe got no answer at \
                 all, so this host cannot establish whether the engine it started refuses \
                 unauthenticated callers."
                    .to_string(),
            )
        }
    }

    let authenticated = probe_status(
        agent
            .post(&url)
            .set("Content-Type", "application/json")
            .set("Authorization", bearer),
        "{}",
    );
    match authenticated {
        // Anything that is not 401 got PAST the door. 400 is what b10068
        // answers to an empty body, and this deliberately does not pin 400: the
        // question here is authentication, and pinning the engine's validation
        // code would make a harmless upstream change look like an auth failure.
        Some(401) => Err(
            "backing_engine_rejected_this_hosts_credential: the engine answered 401 to the very \
             credential this host delivered in its environment. The host would be locked out of \
             the engine it started, so the launch is refused instead of discovering this on a \
             user's first request."
                .to_string(),
        ),
        Some(_) => Ok(()),
        None => Err(
            "backing_engine_credential_probe_unreachable: the authenticated probe got no answer at \
             all."
                .to_string(),
        ),
    }
}

/// How much of a dead backing engine's stderr is kept: the LAST lines, because
/// the reason a process died is at the end of what it printed.
/// Seconds since the epoch, for stamping a launch in the log. A clock that
/// cannot be read yields 0 rather than failing a launch report.
pub(super) fn epoch_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0)
}

/// Stop and reap the platform-owned backing tree. Windows keeps the existing
/// best-effort taskkill/root-kill/wait sequence. POSIX returns uncertainty before
/// a caller releases the slot or admits a replacement.
pub(super) fn kill_backing_tree(child: &mut backing_process::BackingChild) -> Result<(), String> {
    backing_process::cleanup(child).map_err(|_| "backing_engine_cleanup_unconfirmed".to_owned())
}

/// The ONLY inherited variables a backing engine gets, by name.
///
/// A cleared environment is not a usable one on Windows: without `SystemRoot`
/// the loader cannot resolve system DLLs and the child dies before `main`. So
/// the allowlist is not "nothing", it is "the minimum an OS process needs" --
/// enumerated here so that adding to it is a visible, reviewable edit rather
/// than a silent inheritance. Nothing on this list carries a credential.
///
/// Deliberately ABSENT and worth stating: no `*_API_KEY`, no session secret, no
/// `USERPROFILE`, no `APPDATA`. An engine that needs one of those needs it
/// DECLARED in the load plan, where the contract can see it.
///
/// The list is per-OS because "the minimum an OS process needs" is a different
/// set on each. Shipping the Windows names everywhere would not be harmless:
/// `os_essential_env` keeps only variables that are actually set, so on macOS
/// the Windows-shaped list silently narrowed to `PATH` alone and the child lost
/// `TMPDIR`. The Unix half omits `HOME` on purpose -- it is the Unix
/// `USERPROFILE`, and that name is excluded above for the same reason.
#[cfg(windows)]
pub(super) const OS_ESSENTIAL_ENV_NAMES: &[&str] = &[
    "SystemRoot",
    "windir",
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "TEMP",
    "TMP",
    "NUMBER_OF_PROCESSORS",
];

#[cfg(not(windows))]
pub(super) const OS_ESSENTIAL_ENV_NAMES: &[&str] = &["PATH", "TMPDIR"];

pub(super) fn os_essential_env() -> Vec<(String, String)> {
    OS_ESSENTIAL_ENV_NAMES
        .iter()
        .filter_map(|name| {
            std::env::var(name)
                .ok()
                .map(|value| (name.to_string(), value))
        })
        .collect()
}

/// The COMPLETE environment a backing engine is created with: the OS-essential
/// allow-list, plus exactly the variables this launch dialect projected.
///
/// Extracted from the spawn on purpose. While this composition lived inline in
/// `Command::env_clear().envs(..).envs(..)` there was no way to assert what a
/// child would receive without creating one, so the allow-list was a property of
/// a process nobody could examine. Here it is a value, and a test can state the
/// exact set — which is what makes "the credential arrives, and nothing else
/// does" a checkable sentence rather than a comment.
///
/// The result is what `env_clear` + `envs` produces, in that order: this is a
/// REPLACEMENT for the parent environment, never a supplement to it.
pub(super) fn compose_child_env(projected: &[(String, String)]) -> Vec<(String, String)> {
    let mut composed = os_essential_env();
    composed.extend(projected.iter().cloned());
    if let Some(folder) = shipped_vc_runtime_folder() {
        with_vc_runtime_on_path(&mut composed, &folder);
    }
    composed
}

/// The Visual C++ runtime DLLs the installer ships beside whisper-server
/// (`resources/runtime/whisper-server`, Microsoft's app-local deployment).
/// This host lives in `resources/runtime/engine-host`. llama.cpp release builds
/// import MSVCP140/VCRUNTIME140 and a downloaded runtime pack does not carry
/// them, so on a clean Windows (no VC++ Redistributable, Windows Sandbox) the
/// engine exited before `main` (Astra competition audit, 18 Nov 2026).
fn shipped_vc_runtime_folder() -> Option<std::path::PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let folder = std::env::current_exe().ok()?.parent()?.parent()?.join("whisper-server");
    vc_runtime_folder_is_complete(&folder).then_some(folder)
}

pub(super) fn vc_runtime_folder_is_complete(folder: &std::path::Path) -> bool {
    ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"].iter().all(|name| folder.join(name).is_file())
}

/// Appends `folder` to the child's PATH, last: an installed Redistributable
/// (System32) is still found first, and the shipped copy only fills the gap.
pub(super) fn with_vc_runtime_on_path(env: &mut Vec<(String, String)>, folder: &std::path::Path) {
    let folder = folder.to_string_lossy().into_owned();
    let separator = if cfg!(windows) { ';' } else { ':' };
    match env.iter_mut().rev().find(|(key, _)| key.eq_ignore_ascii_case("PATH")) {
        Some((_, value)) => {
            if !value.split(separator).any(|part| part.eq_ignore_ascii_case(&folder)) {
                if !value.is_empty() && !value.ends_with(separator) {
                    value.push(separator);
                }
                value.push_str(&folder);
            }
        }
        None => env.push(("PATH".into(), folder)),
    }
}

/// Spawn the backing engine and block until it is OBSERVABLY ready: its
/// /health answered over the real socket. Never a fixed sleep — the loop only
/// exits on an answered health probe, an early child exit, or the timeout.
/// Returns the engine handle and the MEASURED spawn-to-ready duration in ms.
pub(super) fn spawn_backing_engine(
    plan: &SpawnPlan,
    dialect: &str,
) -> Result<(ManagedBacking, u64), String> {
    let started = Instant::now();
    let backing = spawn_backing_engine_attempt(plan, dialect)?;
    Ok((backing, started.elapsed().as_millis() as u64))
}

/// What llama-server says it loaded: the window of its one sequence, read from
/// the running server rather than assumed from the command line.
fn observed_context(port: u16, auth: &str) -> Option<u64> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(1500))
        .redirects(0)
        .build();
    let props: Value = agent
        .get(&format!("http://127.0.0.1:{port}/props"))
        .set("Authorization", auth)
        .call()
        .ok()?
        .into_json()
        .ok()?;
    props["default_generation_settings"]["n_ctx"]
        .as_u64()
        .or_else(|| props["n_ctx"].as_u64())
        .filter(|n| *n > 0)
}

/// The receipt a ready llama-server is published with: what was launched, what
/// the server reports it loaded, and whether it can render a thinking switch.
fn llama_execution_receipt(
    launch: &LlamaServerLaunch,
    port: u16,
    auth: &str,
) -> Value {
    let context = observed_context(port, auth).or(launch.context_size);
    let plan_id = codevalanche_sha256::sha256_hex(
        format!(
            "{}|{}|{:?}|{:?}",
            launch.model_sha256.as_deref().unwrap_or(""),
            launch.runtime_descriptor_sha256.as_deref().unwrap_or(""),
            launch.context_size,
            launch.gpu_layers,
        )
        .as_bytes(),
    );
    let kv_cache_type = launch.cache_type_k.as_deref().unwrap_or("f16");
    let mut receipt = json!({
        "planId": plan_id,
        "artifactSha256": launch.model_sha256,
        "runtimeDescriptorSha256": launch.runtime_descriptor_sha256,
        "runtimeVersion": launch.runtime_version,
        "accepted": {"contextPerSlot": context, "kvCacheType": kv_cache_type},
        "observed": {"contextPerSlot": context, "thinkingSwitch": template_controls::observe(port, auth)},
    });
    if let Some(template) = &launch.chat_template {
        receipt["templateSha256"] = json!(template.sha256);
    }
    receipt
}

pub(super) fn spawn_backing_engine_attempt(
    plan: &SpawnPlan,
    dialect: &str,
) -> Result<ManagedBacking, String> {
    let started = Instant::now();
    let port = free_port()?;
    // The argv and the environment, per launch dialect, built at the spawn so a
    // respawn cannot bring the engine back with a stale command line.
    let (args, tuning_env, upstream_auth, llama) = match &plan.launch {
        BackingLaunch::Declared { args } => (
            args.iter()
                .map(|arg| arg.replace("{port}", &port.to_string()))
                .collect::<Vec<String>>(),
            Vec::new(),
            None,
            None,
        ),
        BackingLaunch::LlamaServer(launch) => (
            launch.project_argv(port).map_err(|reason| {
                format!("backing_engine_argv_refused: {reason}")
            })?,
            launch.project_env(),
            Some(launch.bearer()),
            Some(launch),
        ),
    };
    let llama_dialect = upstream_auth.is_some();
    // The platform factory clears the vendor environment, then applies exactly
    // this allowlist; stderr remains the actual drained vendor pipe.
    let mut child = backing_process::spawn(&plan.exe, &args, &compose_child_env(&tuning_env))
        .map_err(|error| format!("backing_engine_spawn_failed: {error}"))?;
    let stderr_tail = {
        let (stderr, stdout) = backing_process::take_output(&mut child);
        if stderr.is_some() || stdout.is_some() {
            Some(BackingStderr::capture_streams(stderr, stdout, upstream_auth.clone()))
        } else {
            None
        }
    };
    let launch_id = format!("{}-{}", std::process::id(), epoch_seconds());
    let report = |reason: String| {
        let tail = stderr_tail
            .as_ref()
            .map(BackingStderr::tail)
            .unwrap_or_default();
        append_backing_log(&launch_id, &args, &reason, &tail);
        match stderr_tail.as_ref() {
            Some(capture) => format!("{reason}{}", capture.refusal_suffix()),
            None => reason,
        }
    };
    let mut watch = ReadyWatch::new(llama_dialect, std::time::Instant::now());
    loop {
        match backing_process::try_wait(&mut child) {
            Ok(Some(status)) => {
                // The child is gone, but its stderr thread may still be draining
                // the last of the pipe. A short settle is the difference between
                // reporting the reason and reporting nothing.
                std::thread::sleep(BACKING_STDERR_SETTLE);
                return Err(report(format!("backing_engine_exited_before_ready: {status}")));
            }
            Ok(None) => {}
            Err(_) => return Err(report("backing_engine_process_ownership_lost".into())),
        }
        // The credential rides on the readiness probe, so the spawned pid must
        // hold the port first. Not listening yet is just not ready; a port some
        // other program holds ends the start with nothing sent to it.
        match backing_port_ownership(child.id(), port, upstream_auth.as_deref()) {
            codevalanche_loopback_http::port_owner::Ownership::Owned => {
                if backing_health_answers(port, upstream_auth.as_deref(), llama_dialect) {
                    break;
                }
            }
            codevalanche_loopback_http::port_owner::Ownership::NotListening => {}
            _ => {
                kill_backing_tree(&mut child)?;
                return Err(report("backing_engine_port_not_owned".into()));
            }
        }
        let seen = stderr_tail.as_ref().map(BackingStderr::bytes_seen).unwrap_or(0);
        if watch.expired(seen, std::time::Instant::now()) {
            kill_backing_tree(&mut child)?;
            std::thread::sleep(BACKING_STDERR_SETTLE);
            // An engine that hung is as silent to a reader as one that exited,
            // and for the same reason, so it gets the same treatment.
            return Err(report(format!(
                "backing_engine_ready_timeout_after_ms_{}",
                started.elapsed().as_millis()
            )));
        }
        std::thread::sleep(BACKING_READY_POLL_INTERVAL);
    }
    // Ready is not the same as SAFE. An engine that answers health while serving
    // every anonymous caller is exactly the outcome the credential exists to
    // prevent, so the handshake runs between readiness and the engine's first
    // served request — and a failure kills the engine rather than leaving it
    // listening.
    let mut execution_receipt = None;
    if let (Some(bearer), Some(launch)) = (upstream_auth.as_deref(), llama) {
        if !backing_port_ownership(child.id(), port, Some(bearer)).is_owned() {
            kill_backing_tree(&mut child)?;
            return Err(report("backing_engine_port_not_owned".into()));
        }
        if let Err(error) = assert_engine_demands_credential(port, bearer) {
            kill_backing_tree(&mut child)?;
            return Err(error);
        }
        let mut receipt = llama_execution_receipt(launch, port, bearer);
        request_budget::record_launch_policy(&mut receipt, &args, &tuning_env);
        execution_receipt = Some(receipt);
    }
    let chat_url = match resolve_chat_url(dialect, &format!("http://127.0.0.1:{port}")) {
        Ok(chat_url) => chat_url,
        Err(error) => {
            kill_backing_tree(&mut child)?;
            return Err(error);
        }
    };
    // Readiness/credential probes can block; recheck process ownership at the
    // handoff after those probes, before publishing a usable backing.
    backing_process::confirm_ready(&mut child)
        .map_err(|_| "backing_engine_process_ownership_lost".to_owned())?;
    let pid = child.id();
    // 6 Dec 2026 (1.1.79.2, Neon): the start's own lines (Vulkan device, layers
    // offloaded, KV cache, context) were dropped once health answered, so no
    // one could tell afterwards where the model ran. A started engine is now
    // logged like a failed one.
    if let Some(capture) = stderr_tail.as_ref() {
        append_backing_log(&launch_id, &args, "backing_engine_ready", &capture.tail());
        capture.enable_runtime_log();
    }
    Ok(ManagedBacking {
        execution_receipt,
        child,
        pid,
        port,
        chat_url,
        upstream_auth,
        stderr_capture: stderr_tail,
    })
}

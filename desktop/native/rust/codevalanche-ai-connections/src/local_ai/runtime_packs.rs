//! The existing install-only runtime-pack door, with preflight and swap-only gating.
use super::*;
use crate::qualification::{packs, CliActivity, UpdateLeaseGate};
use codevalanche_engine_control::windows_packs::{ARCH, ARM64, CODEX as CODEX_PACK, LLAMA as LLAMA_PACK};
use base64::Engine;
use sha2::{Digest, Sha256, Sha512};
use std::{fs, process::Command, sync::atomic::AtomicBool, time::Duration};
mod metadata;
use metadata::Source;

pub struct PreparedPack {
    pub descriptor: Value,
    pub payload_root: PathBuf,
    pub manifest: Option<(String, String)>,
}
pub trait PackPreparer: Send + Sync {
    fn prepare(
        &self,
        ctx: &Context,
        id: &str,
        from: Option<&str>,
    ) -> Result<PreparedPack, LocalError>;
}
struct UnknownActivity;
impl CliActivity for UnknownActivity {
    fn in_use(&self, _: &Context, _: &str) -> Result<bool, String> {
        Err("cli_update_active_state_unknown".into())
    }
}
pub struct RuntimePackService {
    preparer: Arc<dyn PackPreparer>,
    activity: Arc<dyn CliActivity>,
    gate: Arc<UpdateLeaseGate>,
    retire: Arc<dyn Fn() + Send + Sync>,
    /// Shared by every service in the process (6 Dec 2026): the upgrade at a
    /// model's start and Settings' Install button must not install the same
    /// pack into the same folder at once.
    flights: Arc<Mutex<std::collections::BTreeSet<(PathBuf, String)>>>,
}
fn shared_flights() -> Arc<Mutex<std::collections::BTreeSet<(PathBuf, String)>>> {
    static FLIGHTS: std::sync::OnceLock<Arc<Mutex<std::collections::BTreeSet<(PathBuf, String)>>>> = std::sync::OnceLock::new();
    FLIGHTS.get_or_init(Default::default).clone()
}
#[derive(Clone, Debug)]
struct PackProgress {
    phase: &'static str,
    completed_bytes: u64,
    total_bytes: u64,
}
fn shared_progress() -> &'static Mutex<BTreeMap<(PathBuf, String), PackProgress>> {
    static PROGRESS: std::sync::OnceLock<Mutex<BTreeMap<(PathBuf, String), PackProgress>>> =
        std::sync::OnceLock::new();
    PROGRESS.get_or_init(Default::default)
}
fn update_progress(ctx: &Context, id: &str, phase: &'static str, completed_bytes: u64, total_bytes: u64) {
    if let Ok(mut map) = shared_progress().lock() {
        map.insert(
            (ctx.user_data.clone(), id.to_string()),
            PackProgress {
                phase,
                completed_bytes,
                total_bytes,
            },
        );
    }
}
fn clear_progress(user_data: &Path, id: &str) {
    if let Ok(mut map) = shared_progress().lock() {
        map.remove(&(user_data.to_path_buf(), id.to_string()));
    }
}
pub fn install_progress(ctx: &Context, id: &str) -> Option<Value> {
    let entry = shared_progress()
        .lock()
        .ok()?
        .get(&(ctx.user_data.clone(), id.to_string()))
        .cloned()?;
    let percent = if entry.total_bytes > 0 {
        ((entry.completed_bytes as f64 / entry.total_bytes as f64) * 100.0)
            .floor()
            .clamp(0.0, 100.0) as u64
    } else {
        0
    };
    Some(json!({
        "phase": entry.phase,
        "completedBytes": entry.completed_bytes,
        "totalBytes": entry.total_bytes,
        "percent": percent,
    }))
}
impl Default for RuntimePackService {
    fn default() -> Self {
        Self::new()
    }
}
impl RuntimePackService {
    pub fn new() -> Self {
        Self::with_authorities(
            Arc::new(NativePackPreparer),
            Arc::new(UnknownActivity),
            UpdateLeaseGate::shared(),
            Arc::new(|| {}),
        )
    }
    pub fn with_authorities(
        preparer: Arc<dyn PackPreparer>,
        activity: Arc<dyn CliActivity>,
        gate: Arc<UpdateLeaseGate>,
        retire: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            preparer,
            activity,
            gate,
            retire,
            flights: shared_flights(),
        }
    }
    pub fn handle(&self, ctx: &Context, req: &Request) -> Response {
        let b = &req.body;
        let action = crate::trim_ecma(b["action"].as_str().unwrap_or(""));
        if !b.as_object().is_some_and(|o| {
            o.keys()
                .all(|k| ["action", "packId", "from"].contains(&k.as_str()))
        }) || action != "install"
            || b.get("from")
                .is_some_and(|v| v != "manifest" && v != "bundled")
        {
            return Response::json(
                400,
                json!({"ok":false,"statusCode":400,"error":"unsupported_runtime_pack_action","message":"Unsupported runtime-pack action."}),
            );
        }
        let id = crate::trim_ecma(b["packId"].as_str().unwrap_or(""));
        let id = requested_pack(id, ARM64);
        let from = b["from"].as_str();
        let result = self.install(ctx, id, from);
        match result {
            Ok(root) => Response::json(
                200,
                json!({"ok":true,"statusCode":200,"packId":id,"payloadRoot":root,"message":format!("{id} was verified and activated.")}),
            ),
            Err(e) => Response::json(
                e.status,
                json!({"ok":false,"statusCode":e.status,"packId":id,"error":e.code,"message":e.message}),
            ),
        }
    }
    fn install(&self, ctx: &Context, id: &str, from: Option<&str>) -> Result<PathBuf, LocalError> {
        if ![CODEX_PACK, LLAMA_PACK].contains(&id) {
            return Err(LocalError::new(
                400,
                "runtime_pack_not_approved",
                "This runtime pack is not approved for on-demand installation.",
            ));
        }
        if !metadata::resources(ctx).is_absolute() {
            return Err(LocalError::new(
                503,
                "runtime_pack_install_environment_unavailable",
                "The packaged runtime metadata or desktop state root is unavailable.",
            ));
        }
        if id == CODEX_PACK {
            let active = self.activity.in_use(ctx, "codex").map_err(gate_error)?;
            self.gate
                .with_swap(ctx, "codex", active, || Ok(()))
                .map_err(gate_error)?;
        }
        let key = (ctx.user_data.clone(), id.to_string());
        if !self
            .flights
            .lock()
            .map_err(|_| install_busy())?
            .insert(key.clone())
        {
            return Err(install_busy());
        }
        struct Release<'a> {
            service: &'a RuntimePackService,
            key: (PathBuf, String),
        }
        impl Drop for Release<'_> {
            fn drop(&mut self) {
                if let Ok(mut flights) = self.service.flights.lock() {
                    flights.remove(&self.key);
                }
                clear_progress(&self.key.0, &self.key.1);
            }
        }
        let _flight = Release { service: self, key };
        update_progress(ctx, id, "downloading", 0, source(id).size as u64);
        let prepared = self.preparer.prepare(ctx, id, from)?;
        let _payload_lease = packs::lease_payload(&prepared.descriptor, &prepared.payload_root)
            .map_err(|_| {
                LocalError::new(
                    503,
                    "payload_invalid",
                    "The candidate payload changed while proving its protocol.",
                )
            })?;
        let pointer = ctx
            .user_data
            .join("runtime-packs")
            .join(format!("active-{id}.json"));
        let mut recovered_torn_pointer = false;
        let previous = match storage::read_json(&pointer) {
            Ok(value) => value,
            Err(_) if packs::resolve_active(ctx, id).is_err() => {
                // Recover from a torn/corrupt activation JSON instead of
                // bricking future installs permanently.
                recovered_torn_pointer = true;
                None
            }
            Err(_) => {
                return Err(LocalError::new(
                    503,
                    "rollback_refused",
                    "The existing runtime activation could not be read.",
                ));
            }
        };
        let digest = packs::descriptor_hash(&prepared.descriptor).map_err(|_| {
            LocalError::new(503, "descriptor_invalid", "The descriptor is invalid.")
        })?;
        if let Some(active) = &previous {
            let revision = prepared.descriptor["packRevision"]
                .as_u64()
                .ok_or_else(|| {
                    LocalError::new(503, "descriptor_invalid", "The descriptor has no revision.")
                })?;
            let old = active["packRevision"].as_u64().ok_or_else(|| {
                LocalError::new(
                    503,
                    "rollback_refused",
                    "The existing runtime activation has an unsupported revision.",
                )
            })?;
            if revision < old || revision == old && active["descriptorSha256"] != digest {
                return Err(LocalError::new(
                    503,
                    "rollback_refused",
                    "Runtime pack revisions are monotonic; the current runtime was preserved.",
                ));
            }
        }
        let candidate = json!({"format":"codevalanche-runtime-pack-activation/v1","packId":id,"packRevision":prepared.descriptor["packRevision"],"descriptorSha256":digest,"payloadRoot":prepared.payload_root,"activatedAt":crate::qualification::timestamp(ctx.now_ms),"descriptor":prepared.descriptor});
        let swap = || -> Result<PathBuf, String> {
            if let Some((bytes, signature)) = &prepared.manifest {
                storage::write_bytes_atomic(
                    &PathBuf::from(format!("{}.manifest.json", prepared.payload_root.display())),
                    bytes.as_bytes(),
                )?;
                storage::write_bytes_atomic(
                    &PathBuf::from(format!(
                        "{}.manifest.json.sig",
                        prepared.payload_root.display()
                    )),
                    signature.as_bytes(),
                )?;
            }
            if !recovered_torn_pointer && storage::read_json(&pointer)? != previous {
                return Err("runtime_pack_busy".into());
            }
            if let Some(old) = &previous {
                storage::write_json_atomic(
                    &ctx.user_data
                        .join("runtime-packs")
                        .join(format!("previous-{id}.json")),
                    old,
                )?;
            }
            storage::write_json_atomic(&pointer, &candidate)?;
            (self.retire)();
            Ok(prepared.payload_root.clone())
        };
        let activated = if id == CODEX_PACK {
            let active = self.activity.in_use(ctx, "codex").map_err(gate_error)?;
            self.gate
                .with_swap(ctx, "codex", active, swap)
                .map_err(gate_error)?
        } else {
            swap().map_err(|code| {
                LocalError::new(503, &code, "The runtime pack could not be activated.")
            })?
        };
        if id == LLAMA_PACK {
            if let Some(revision) = prepared.descriptor["packRevision"].as_u64() {
                retire_older_llama_payloads(
                    &ctx.user_data.join("runtime-packs").join("payloads"),
                    revision,
                );
            }
        }
        Ok(activated)
    }
}
fn gate_error(code: String) -> LocalError {
    LocalError::new(
        if ["cli_update_cli_in_use", "cli_update_busy"].contains(&code.as_str()) {
            409
        } else {
            503
        },
        &code,
        if code == "cli_update_cli_in_use" {
            "Codex is in use; the runtime was not changed."
        } else {
            "The Codex update gate refused this change; the runtime was not changed."
        },
    )
}
pub struct NativePackPreparer;
pub(super) fn discard_owned_tree(root: &Path, work: &Path) -> bool {
    if !root.is_absolute()
        || !work.is_absolute()
        || root == work
        || !root.starts_with(work)
        || super::guard_store_tree(root, 0).is_err()
    {
        return false;
    }
    match fs::remove_dir_all(root) {
        Ok(()) => true,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}
struct ExtractCleanup(PathBuf, PathBuf);
impl Drop for ExtractCleanup {
    fn drop(&mut self) {
        let _ = discard_owned_tree(&self.0, &self.1);
    }
}
fn pack_error(code: &str) -> LocalError {
    LocalError::new(
        503,
        code,
        "The runtime pack could not be downloaded and activated.",
    )
}

fn install_busy() -> LocalError {
    LocalError::new(
        503,
        "runtime_pack_busy",
        "Another runtime-pack operation is in progress.",
    )
}

fn system_root(ctx: &Context) -> &str {
    ctx.env("SystemRoot")
        .or_else(|| ctx.env("SYSTEMROOT"))
        .unwrap_or("C:\\Windows")
}

pub(super) fn download_archive(
    ctx: &Context,
    id: &str,
    url: &str,
    size: u64,
    sha256: &str,
    sha512: &str,
    file: &str,
) -> Result<PathBuf, LocalError> {
    use codevalanche_downloader::{
        DownloadJob, DownloadOutcome, DownloadSource, Sha512StagingJob, SourceResponse,
    };
    use std::io::Read;
    if id.is_empty()
        || id.contains(['/', '\\', ':'])
        || file.is_empty()
        || file.contains(['/', '\\', ':'])
        || file == "."
        || file == ".."
    {
        return Err(pack_error("archive_invalid"));
    }
    let root = ctx
        .user_data
        .join("runtime-packs/work/runtime-pack-downloads")
        .join(id);
    let staging = root.join("staging");
    let destination = root.join(file);
    storage::read_bytes(&staging.join(".path-check"), 0).map_err(|_| pack_error("archive_invalid"))?;
    fs::create_dir_all(&staging).map_err(|_| pack_error("archive_invalid"))?;
    guard_store_tree(&staging, 0).map_err(|_| pack_error("archive_invalid"))?;
    let staged = Sha512StagingJob::from_request_parts(
        codevalanche_downloader::DOWNLOAD_PROTOCOL_VERSION,
        sha512,
        size,
        &staging.to_string_lossy(),
        &destination.to_string_lossy(),
    )
    .map_err(|_| pack_error("archive_invalid"))?;
    struct Governed {
        source: download::GovernedDownloadSource,
        total: u64,
    }
    impl DownloadSource for Governed {
        fn open(
            &self,
            url: &str,
            start: Option<u64>,
            _: Option<&str>,
        ) -> Result<SourceResponse, codevalanche_downloader::http::HttpError> {
            let r = self
                .source
                .open_stream(url, start.unwrap_or(0), self.total)
                .map_err(codevalanche_downloader::http::HttpError::Transport)?;
            let header = |key: &str| {
                r.headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(key))
                    .map(|(_, v)| v.clone())
            };
            let length = header("content-length")
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or(codevalanche_downloader::http::HttpError::MissingContentLength)?;
            Ok(SourceResponse {
                status: r.status,
                content_length: length,
                content_range: header("content-range"),
                body: r.reader,
            })
        }
    }
    let job = DownloadJob {
        url: url.into(),
        expected_digest: staged.expected_digest,
        if_range: None,
        expected_size_bytes: size,
        staging_dir: staging,
        destination_path: destination.clone(),
    };
    // If a corrupt or truncated archive is left at `destination`, remove it so
    // a retry re-downloads cleanly instead of bricking permanently.
    if destination.exists() {
        let valid_cached = guard_store_tree(&destination, 0).is_ok()
            && verify_archive_bytes(&destination, size, sha256, sha512);
        if !valid_cached {
            let _ = fs::remove_file(&destination);
        }
    }
    if !destination.exists() {
        update_progress(ctx, id, "downloading", 0, size);
        match codevalanche_downloader::run_download_with_source(
            &job,
            &mut |done, total| {
                update_progress(ctx, id, "downloading", done, if total > 0 { total } else { size });
            },
            &Governed {
                source: download::GovernedDownloadSource::new(ctx.transport.clone()),
                total: size,
            },
        ) {
            DownloadOutcome::Published {
                path,
                bytes,
                digest,
                ..
            } if path == destination && bytes == size && digest.to_hex() == sha256 => {}
            DownloadOutcome::Refused { code, .. } => {
                let code = serde_json::to_value(code).unwrap_or(Value::Null);
                let code_str = code.as_str().unwrap_or("");
                if [
                    "digest_mismatch",
                    "size_declaration_mismatch",
                    "oversize_body",
                    "staging_artifact_invalid",
                ]
                .contains(&code_str)
                {
                    let _ = fs::remove_file(&destination);
                    return Err(pack_error("archive_invalid"));
                }
                return Err(LocalError::new(
                    503,
                    "runtime_pack_offline",
                    "Could not download the local AI engine because this PC appears to be offline or the download server is unreachable. Check your internet connection and try again.",
                ));
            }
            _ => {
                let _ = fs::remove_file(&destination);
                return Err(pack_error("archive_invalid"));
            }
        }
    }
    update_progress(ctx, id, "verifying", size, size);
    guard_store_tree(&destination, 0).map_err(|_| pack_error("archive_invalid"))?;
    if !verify_archive_bytes(&destination, size, sha256, sha512) {
        let _ = fs::remove_file(&destination);
        return Err(pack_error("archive_invalid"));
    }
    Ok(destination)
}

fn verify_archive_bytes(destination: &Path, size: u64, sha256: &str, sha512: &str) -> bool {
    use std::io::Read;
    let Ok(mut file) = fs::File::open(destination) else {
        return false;
    };
    let Ok(before) = file.metadata() else {
        return false;
    };
    if before.len() != size {
        return false;
    }
    let mut sha_256 = Sha256::new();
    let mut sha_512 = Sha512::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let Ok(n) = file.read(&mut buffer) else {
            return false;
        };
        if n == 0 {
            break;
        }
        sha_256.update(&buffer[..n]);
        sha_512.update(&buffer[..n]);
    }
    let Ok(after) = file.metadata() else {
        return false;
    };
    before.len() == after.len()
        && before.modified().ok() == after.modified().ok()
        && format!("{:x}", sha_256.finalize()) == sha256
        && base64::engine::general_purpose::STANDARD.encode(sha_512.finalize()) == sha512
}
// Settings actions keep their original IDs. Resolve them before applying
// the approved pack list, so an ARM64 request never fetches an x64 archive.
fn requested_pack(id: &str, arm64: bool) -> &str {
    match (arm64, id) {
        (true, "llama-cpp-vulkan-x64") => "llama-cpp-cpu-arm64",
        (true, "codex-cli-win32-x64") => "codex-cli-win32-arm64",
        _ => id,
    }
}

fn source(id: &str) -> Source {
    match id {
        "codex-cli-win32-x64" => Source {
            descriptor: "codex-cli-0.156.1-win32-x64.codevalanche-runtime-pack.json".into(),
            url: "https://registry.npmjs.org/@openai/codex/-/codex-0.156.1-win32-x64.tgz".into(),
            size: 158968314,
            sha256: "306b193cac338678135c126f06af5d155b0846d68de136147db922bb8296478c".into(),
            sha512: "MJyLxbBs2zzp5kbaR/99Zwe7SmbrwUkveTcT+ayYlO48V0nYh0eU+h2lalBwvC7VJ/ya/bXnUtISJfJKhGCD/g==".into(),
            payload: "package/vendor/x86_64-pc-windows-msvc".into(),
            archive: "openai-codex-0.156.1-win32-x64.tgz".into(),
        },
        "llama-cpp-vulkan-x64" => Source {
            descriptor: "llama-cpp-b12977.codevalanche-runtime-pack.json".into(),
            url: "https://github.com/ggml-org/llama.cpp/releases/download/b12977/llama-b12977-bin-win-vulkan-x64.zip".into(),
            size: 38599391,
            sha256: "7eb25d19b6279242eadcd6bca45a1ffb2660b7de7fe074014ae6e2dc739c511f".into(),
            sha512: "dYKQeddCvuEzhBtPWFTurziSRkZXu9rs9XS9ilz9vjfoj2Gk4Spnw4MHk3ZVmSHN+g7Yz9c9JNQ1BrXjaEffhQ==".into(),
            payload: "".into(),
            archive: "llama-b12977-bin-win-vulkan-x64.zip".into(),
        },
        "codex-cli-win32-arm64" => Source {
            descriptor: "codex-cli-0.156.1-win32-arm64.codevalanche-runtime-pack.json".into(),
            url: "https://registry.npmjs.org/@openai/codex/-/codex-0.156.1-win32-arm64.tgz".into(),
            size: 148430396,
            sha256: "697f14257965db1f1f13747c7a6b32b6a4e961d741253e74f12f7c02992e3168".into(),
            sha512: "e5DsyOHlKWulTBz/neIczpcYLQDqtaLtBj2lgncOgeQw5mlAQVZHlGvKsoKVcEPUKLb8opIMJBxXi6cz3JJ4hg==".into(),
            payload: "package/vendor/aarch64-pc-windows-msvc".into(),
            archive: "openai-codex-0.156.1-win32-arm64.tgz".into(),
        },
        "llama-cpp-cpu-arm64" => Source {
            descriptor: "llama-cpp-b12977-arm64.codevalanche-runtime-pack.json".into(),
            url: "https://github.com/ggml-org/llama.cpp/releases/download/b12977/llama-b12977-bin-win-cpu-arm64.zip".into(),
            size: 13533655,
            sha256: "623c2062368a14660c16d837c6b9c71e36981f21ed0bb80e226ac631552f0782".into(),
            sha512: "lpHXEkyyMbQ+5FTF1s0BWfgjHehDIJQo2qRB1w7pCF6b0aB+FEoPuSmV0OYISgOH4r+74gkCMFF3x30LWIsXhQ==".into(),
            payload: "".into(),
            archive: "llama-b12977-bin-win-cpu-arm64.zip".into(),
        },
        _ => unreachable!("only approved runtime pack IDs reach the download table"),
    }
}
impl PackPreparer for NativePackPreparer {
    fn prepare(
        &self,
        ctx: &Context,
        id: &str,
        from: Option<&str>,
    ) -> Result<PreparedPack, LocalError> {
        let metadata::VerifiedMetadata { source: s, descriptor, manifest, thumbprint } =
            metadata::load(ctx, id, from)?;
        let destination = ctx
            .user_data
            .join("runtime-packs/payloads")
            .join(format!("{id}-r{}", descriptor["packRevision"]));
        if packs::verify_payload(&descriptor, &destination).is_ok() {
            check_candidate(ctx, id, &descriptor, &destination, &thumbprint)?;
            return Ok(PreparedPack {
                descriptor,
                payload_root: destination,
                manifest,
            });
        }
        let archive = download_archive(
            ctx,
            id,
            &s.url,
            s.size as u64,
            &s.sha256,
            &s.sha512,
            &s.archive,
        )?;
        let _archive_lease = packs::lease_payload(
            &json!({"payload":[{"file":s.archive,"sizeBytes":s.size,"sha256":s.sha256}]}),
            archive.parent().unwrap(),
        )
        .map_err(|_| pack_error("archive_invalid"))?;
        let work = ctx.user_data.join("runtime-packs/work");
        let extraction = work
            .join("runtime-pack-extract")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&extraction).map_err(|_| pack_error("extraction_failed"))?;
        let _extraction_cleanup = ExtractCleanup(extraction.clone(), work.clone());
        storage::read_bytes(&extraction.join(".path-check"), 1)
            .map_err(|_| pack_error("extraction_failed"))?;
        let extractor = if cfg!(windows) {
            PathBuf::from(system_root(ctx)).join("System32/tar.exe")
        } else {
            PathBuf::from("/usr/bin/tar")
        };
        let mut command = Command::new(extractor);
        command
            .arg("-xf")
            .arg(&archive)
            .arg("-C")
            .arg(&extraction)
            .arg("--");
        for row in descriptor["payload"]
            .as_array()
            .ok_or_else(|| pack_error("descriptor_invalid"))?
        {
            command.arg(if s.payload.is_empty() {
                row["file"].as_str().unwrap_or("").into()
            } else {
                format!("{}/{}", s.payload, row["file"].as_str().unwrap_or(""))
            });
        }
        command.env_clear().envs(&ctx.env);
        let output = codevalanche_process_supervisor::bounded_probe::run(
            &mut command,
            Duration::from_secs(120),
            65536,
            &AtomicBool::new(false),
        );
        drop(_archive_lease);
        if archive.starts_with(&work) && super::guard_store_tree(&archive, 0).is_ok() {
            let _ = fs::remove_file(&archive);
        }
        let output = output.map_err(|_| pack_error("extraction_failed"))?;
        if !output.success {
            return Err(pack_error("extraction_failed"));
        }
        let extracted = extraction.join(&s.payload);
        packs::verify_payload(&descriptor, &extracted).map_err(|_| pack_error("payload_invalid"))?;
        check_candidate(ctx, id, &descriptor, &extracted, &thumbprint)?;
        update_progress(ctx, id, "extracting", s.size as u64, s.size as u64);
        fs::create_dir_all(destination.parent().unwrap()).map_err(|_| pack_error("extraction_failed"))?;
        if destination.exists() {
            // A previous crashed extraction left a corrupt/unverified payload
            // folder at `destination`; clear it safely rather than bricking.
            if packs::verify_payload(&descriptor, &destination).is_err()
                && super::guard_store_tree(&destination, 0).is_ok()
            {
                fs::remove_dir_all(&destination).map_err(|_| pack_error("extraction_failed"))?;
            } else {
                return Err(pack_error("payload_invalid"));
            }
        }
        codevalanche_fs_journal::atomic::move_entry(&extracted, &destination).map_err(|_| pack_error("extraction_failed"))?;
        Ok(PreparedPack {
            descriptor,
            payload_root: destination,
            manifest,
        })
    }
}

fn check_candidate(
    ctx: &Context,
    id: &str,
    descriptor: &Value,
    root: &Path,
    thumbprint: &str,
) -> Result<(), LocalError> {
    if id == CODEX_PACK {
        packs::verify_codex_publisher(ctx, &root.join("bin/codex.exe"), thumbprint)
            .map_err(|_| pack_error("publisher_invalid"))?;
    }
    canary(ctx, id, descriptor, root)
}

pub(super) fn canary_home_matches(observed: &str, expected: &Path) -> bool {
    if !Path::new(observed).is_absolute() {
        return false;
    }
    if cfg!(windows) {
        let normal = |s: &str| {
            let s = s.replace('/', "\\");
            if let Some(s) = s.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{s}")
            } else {
                s.strip_prefix(r"\\?\").unwrap_or(&s).to_owned()
            }
        };
        if !normal(observed).eq_ignore_ascii_case(&normal(&expected.to_string_lossy())) {
            return false;
        }
    } else if Path::new(observed) != expected {
        return false;
    }
    match (Path::new(observed).canonicalize(), expected.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}
fn canary(ctx: &Context, id: &str, descriptor: &Value, root: &Path) -> Result<(), LocalError> {
    if id != CODEX_PACK {
        return Ok(());
    }
    let failed = || {
        LocalError::new(
            503,
            "canary_failed",
            "The candidate runtime did not satisfy the disposable-home protocol canary.",
        )
    };
    let _payload = packs::lease_payload(descriptor, root).map_err(|_| failed())?;
    let executable = root.join(descriptor["entrypoint"].as_str().ok_or_else(failed)?);
    let parent = ctx.user_data.join("runtime-packs/work");
    let canary_root = parent.join(format!("canary-{}", uuid::Uuid::new_v4()));
    let home = canary_root.join("home");
    let state = canary_root.join("user-data");
    let codex = canary_root.join("harness/codex");
    let temp = canary_root.join("tmp");
    let os = system_root(ctx);
    let mut env = BTreeMap::from([
        ("USERPROFILE".into(), home.to_string_lossy().into_owned()),
        ("HOME".into(), home.to_string_lossy().into_owned()),
        (
            "APPDATA".into(),
            home.join("AppData/Roaming").to_string_lossy().into_owned(),
        ),
        (
            "LOCALAPPDATA".into(),
            home.join("AppData/Local").to_string_lossy().into_owned(),
        ),
        ("TEMP".into(), temp.to_string_lossy().into_owned()),
        ("TMP".into(), temp.to_string_lossy().into_owned()),
        ("CODEX_HOME".into(), codex.to_string_lossy().into_owned()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            state.to_string_lossy().into_owned(),
        ),
        ("DISABLE_AUTOUPDATER".into(), "1".into()),
    ]);
    if cfg!(windows) {
        env.insert("SystemRoot".into(), os.into());
        env.insert("WINDIR".into(), os.into());
        env.insert(
            "PATH".into(),
            Path::new(os)
                .join("System32")
                .to_string_lossy()
                .into_owned(),
        );
    } else {
        env.insert("PATH".into(), "/usr/bin:/bin".into());
    }
    for path in [
        &home,
        &state,
        &codex,
        &temp,
        &home.join("AppData/Roaming"),
        &home.join("AppData/Local"),
    ] {
        fs::create_dir_all(path).map_err(|_| failed())?;
    }
    struct Cleanup(PathBuf, PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            fn direct(path: &Path) -> bool {
                let Ok(meta) = fs::symlink_metadata(path) else {
                    return false;
                };
                if meta.file_type().is_symlink() {
                    return false;
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if meta.file_attributes() & 0x400 != 0 {
                        return false;
                    }
                }
                if meta.is_dir() {
                    let Ok(entries) = fs::read_dir(path) else {
                        return false;
                    };
                    for entry in entries {
                        let Ok(entry) = entry else { return false };
                        if !direct(&entry.path()) {
                            return false;
                        }
                    }
                }
                true
            }
            if self.0.starts_with(&self.1) && self.0 != self.1 && direct(&self.0) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
    }
    let _cleanup = Cleanup(canary_root, parent);
    let isolated = Context::new(
        state,
        env.clone(),
        ctx.now_ms,
        Arc::clone(&ctx.transport),
        Arc::clone(&ctx.custody),
    )
    .map_err(|_| failed())?;
    let begun = std::time::Instant::now();
    let mut command = Command::new(&executable);
    command
        .arg("--version")
        .current_dir(&isolated.user_data)
        .env_clear()
        .envs(&env);
    let result = codevalanche_process_supervisor::bounded_probe::run(
        &mut command,
        Duration::from_secs(30),
        4096,
        &AtomicBool::new(false),
    )
    .map_err(|_| failed())?;
    if !result.success
        || crate::trim_ecma(&String::from_utf8_lossy(&result.stdout))
            != format!(
                "codex-cli {}",
                descriptor["engineVersion"].as_str().unwrap_or("")
            )
    {
        return Err(failed());
    }
    let remaining = Duration::from_secs(30)
        .saturating_sub(begun.elapsed())
        .as_millis() as u64;
    if remaining == 0 {
        return Err(failed());
    }
    let mut session =
        crate::codex_metadata::MetadataSession::start(&isolated, &executable, &codex, remaining)
            .map_err(|_| failed())?;
    let initialized = session.initialize_result();
    if !["userAgent", "codexHome", "platformFamily", "platformOs"]
        .iter()
        .all(|key| initialized[*key].as_str().is_some_and(|s| !s.is_empty()))
        || !initialized["codexHome"]
            .as_str()
            .is_some_and(|home| canary_home_matches(home, &codex))
    {
        return Err(failed());
    }
    match session.request(
        "model/list",
        json!({"limit":100,"cursor":null,"includeHidden":false}),
    ) {
        Ok(value) => {
            let rows = value
                .as_array()
                .or_else(|| value["models"].as_array())
                .or_else(|| value["data"].as_array())
                .ok_or_else(failed)?;
            if rows.iter().any(|row| {
                !row["id"]
                    .as_str()
                    .or_else(|| row["model"].as_str())
                    .is_some_and(|s| !s.is_empty() && s == crate::trim_ecma(s))
            }) {
                return Err(failed());
            }
            Ok(())
        }
        Err(_) => {
            if session
                .last_protocol_error_code()
                .is_some_and(|code| [401, 403].contains(&code))
            {
                Ok(())
            } else {
                Err(failed())
            }
        }
    }
}

/// 1.1.79.1 (Maintainer, 6 Dec 2026: "facem sa se instaleze"): after an app update
/// a PC that already used the local engine still points at the older llama
/// pack revision, which the new pinned descriptor no longer verifies, so every
/// local model refused to start until the user found the install button.
/// True when `pointer` is an activation of an OLDER revision of the pinned pack:
/// a PC that never installed the engine (no pointer) is never sent a download.
pub fn llama_pointer_is_stale(pointer: &Value, pinned: &Value) -> bool {
    let older = |p: &Value| p["packRevision"].as_u64().filter(|n| *n > 0);
    pointer["packId"] == LLAMA_PACK
        && matches!((older(pointer), older(pinned)), (Some(active), Some(pin)) if active < pin)
}

/// Installs the pinned llama pack when the active one is an older revision (see
/// [`llama_pointer_is_stale`]), through the same verified install as the
/// "Install" button. True only when it installed now; any refusal leaves the
/// state as it was and the caller reports the missing runtime as before.
pub fn upgrade_stale_llama(ctx: &Context) -> bool {
    if !llama_upgrade_pending(ctx) {
        return false;
    }
    static SERVICE: std::sync::OnceLock<RuntimePackService> = std::sync::OnceLock::new();
    match SERVICE.get_or_init(RuntimePackService::new).install(ctx, LLAMA_PACK, None) {
        Ok(_) => {
            if let Some(pinned) = packs::descriptor(LLAMA_PACK).ok().and_then(|d| d["packRevision"].as_u64()) {
                retire_older_llama_payloads(&ctx.user_data.join("runtime-packs").join("payloads"), pinned);
            }
            true
        }
        // Settings' Install (or another start) is installing it right now: wait
        // for that one instead of refusing this start.
        Err(error) if error.code == "runtime_pack_busy" => {
            let key = (ctx.user_data.clone(), LLAMA_PACK.to_string());
            let deadline = std::time::Instant::now() + Duration::from_secs(600);
            while std::time::Instant::now() < deadline
                && shared_flights().lock().map(|flights| flights.contains(&key)).unwrap_or(false)
            {
                std::thread::sleep(Duration::from_millis(250));
            }
            packs::resolve_active(ctx, LLAMA_PACK).is_ok()
        }
        Err(_) => false,
    }
}

/// 6 Dec 2026 (1.1.79.2, Neon): after the upgrade, the older llama revisions
/// (r1, r2: about 40 MB each) stayed on disk for good. Each one below `pinned`
/// is removed; one still open by a running engine refuses and stays for the
/// next upgrade. Only this pack's own `-r<n>` folders are ever touched.
pub(crate) fn retire_older_llama_payloads(payloads: &Path, pinned: u64) -> Vec<String> {
    let prefix = format!("{LLAMA_PACK}-r");
    let mut retired = Vec::new();
    for entry in fs::read_dir(payloads).into_iter().flatten().filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(revision) = name.strip_prefix(&prefix).and_then(|n| n.parse::<u64>().ok()) else { continue };
        let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink());
        if revision < pinned && is_dir && fs::remove_dir_all(entry.path()).is_ok() {
            retired.push(name);
        }
    }
    retired.sort();
    retired
}

/// True when the active llama pack is an older revision of the pinned one (an
/// app update moved past it): a start upgrades it instead of refusing (412).
pub fn llama_upgrade_pending(ctx: &Context) -> bool {
    if packs::resolve_active(ctx, LLAMA_PACK).is_ok() {
        return false;
    }
    let pointer = storage::read_json(&ctx.user_data.join("runtime-packs").join(format!("active-{LLAMA_PACK}.json")));
    matches!((pointer, packs::descriptor(LLAMA_PACK)), (Ok(Some(pointer)), Ok(pinned)) if llama_pointer_is_stale(&pointer, &pinned))
}

#[cfg(test)]
mod stale_llama_tests {
    use super::*;

    #[test]
    fn an_older_active_llama_revision_is_stale_and_upgraded() {
        let pinned = json!({"packId": LLAMA_PACK, "packRevision": 3});
        assert!(llama_pointer_is_stale(&json!({"packId": LLAMA_PACK, "packRevision": 2}), &pinned));
    }

    #[test]
    fn the_pinned_revision_another_pack_or_no_revision_is_left_alone() {
        let pinned = json!({"packId": LLAMA_PACK, "packRevision": 3});
        assert!(!llama_pointer_is_stale(&json!({"packId": LLAMA_PACK, "packRevision": 3}), &pinned));
        assert!(!llama_pointer_is_stale(&json!({"packId": LLAMA_PACK, "packRevision": 4}), &pinned));
        assert!(!llama_pointer_is_stale(&json!({"packId": "codex-cli-win32-x64", "packRevision": 1}), &pinned));
        assert!(!llama_pointer_is_stale(&json!({"packId": LLAMA_PACK}), &pinned));
    }

}

#[cfg(test)]
mod shared_flight_tests {
    use super::*;

    #[test]
    fn every_pack_service_shares_one_set_of_installs_in_flight() {
        // 6 Dec 2026: the upgrade at a model's start had its own service and
        // could install into the same folder as Settings' Install at once.
        let app = RuntimePackService::new();
        let upgrade = RuntimePackService::with_authorities(
            Arc::new(NativePackPreparer),
            Arc::new(UnknownActivity),
            UpdateLeaseGate::shared(),
            Arc::new(|| {}),
        );
        assert!(Arc::ptr_eq(&app.flights, &upgrade.flights));
    }
}

#[cfg(test)]
mod retire_payload_tests {
    use super::*;
    use crate::{HttpRequest, HttpResponse, SecretCustody, TransportError};

    struct OfflineTransport;
    impl crate::HttpTransport for OfflineTransport {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    struct NoCustody;
    impl SecretCustody for NoCustody {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("no".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("no".into()) }
    }

    #[test]
    fn install_refuses_untrusted_metadata_and_releases_the_flight_for_retry() {
        let dir = tempfile::tempdir().unwrap();
        let mut ctx = Context::new(
            dir.path().into(),
            BTreeMap::new(),
            1_700_000_000_000,
            Arc::new(OfflineTransport),
            Arc::new(NoCustody),
        ).unwrap();
        let service = RuntimePackService::new();
        let rejected = |ctx: &Context, code: &str| {
            let error = service.install(ctx, LLAMA_PACK, Some("bundled")).unwrap_err();
            assert_eq!(error.status, 503);
            assert_eq!(error.code, code);
            assert!(install_progress(ctx, LLAMA_PACK).is_none());
        };
        rejected(&ctx, "runtime_pack_install_environment_unavailable");
        ctx.env.insert(
            "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
            dir.path().to_string_lossy().into_owned(),
        );
        let metadata = dir.path().join("runtime-packs");
        fs::create_dir_all(&metadata).unwrap();
        let descriptor = metadata.join(source(LLAMA_PACK).descriptor);
        rejected(&ctx, "descriptor_invalid");
        fs::write(&descriptor, b"{}").unwrap();
        rejected(&ctx, "descriptor_invalid");
        fs::write(&descriptor, packs::descriptor(LLAMA_PACK).unwrap().to_string()).unwrap();
        rejected(&ctx, "signature_invalid");
        let signature = format!("{}.sig", source(LLAMA_PACK).descriptor);
        fs::write(metadata.join(signature), b"invalid").unwrap();
        rejected(&ctx, "signature_invalid");
        assert!(!metadata.join(format!("active-{LLAMA_PACK}.json")).exists());
    }

    #[test]
    fn only_older_llama_revisions_are_removed_after_the_upgrade() {
        let root = std::env::temp_dir().join(format!("cv-retire-llama-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for name in ["llama-cpp-vulkan-x64-r1", "llama-cpp-vulkan-x64-r2", "llama-cpp-vulkan-x64-r3", "codex-cli-win32-x64-r1"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("x.exe"), b"x").unwrap();
        }
        std::fs::write(root.join("llama-cpp-vulkan-x64-r1.manifest.json"), b"{}").unwrap();
        let retired = super::retire_older_llama_payloads(&root, 3);
        assert_eq!(retired, vec!["llama-cpp-vulkan-x64-r1", "llama-cpp-vulkan-x64-r2"]);
        assert!(root.join("llama-cpp-vulkan-x64-r3").exists(), "the pinned revision stays");
        assert!(root.join("codex-cli-win32-x64-r1").exists(), "another pack is never touched");
        assert!(root.join("llama-cpp-vulkan-x64-r1.manifest.json").exists(), "only folders are removed");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn install_retires_older_llama_payloads_and_recovers_from_torn_pointer() {
        struct StubPreparer {
            payload_root: PathBuf,
            descriptor: Value,
        }
        impl PackPreparer for StubPreparer {
            fn prepare(&self, _: &Context, _: &str, _: Option<&str>) -> Result<PreparedPack, LocalError> {
                Ok(PreparedPack {
                    descriptor: self.descriptor.clone(),
                    payload_root: self.payload_root.clone(),
                    manifest: None,
                })
            }
        }

        let root = std::env::temp_dir().join(format!("cv-p14-install-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let payloads = root.join("runtime-packs/payloads");
        let r1 = payloads.join("llama-cpp-vulkan-x64-r1");
        let r2 = payloads.join("llama-cpp-vulkan-x64-r2");
        let r3 = payloads.join("llama-cpp-vulkan-x64-r3");
        for dir in [&r1, &r2, &r3] {
            fs::create_dir_all(dir).unwrap();
        }
        let exe_bytes = b"fake-llama-server-binary";
        fs::write(r1.join("llama-server.exe"), b"old1").unwrap();
        fs::write(r2.join("llama-server.exe"), b"old2").unwrap();
        fs::write(r3.join("llama-server.exe"), exe_bytes).unwrap();
        let exe_sha = format!("{:x}", Sha256::digest(exe_bytes));
        let descriptor = json!({
            "format": "codevalanche-runtime-pack/v1",
            "packId": LLAMA_PACK,
            "engine": "llama.cpp",
            "packRevision": 3,
            "engineVersion": "b12977",
            "os": "win32",
            "arch": "x64",
            "accelerators": ["vulkan"],
            "artifactFormats": ["gguf"],
            "operations": ["chat"],
            "protocolVersions": ["openai-v1"],
            "entrypoint": "llama-server.exe",
            "payload": [{"file": "llama-server.exe", "sizeBytes": exe_bytes.len(), "sha256": exe_sha}]
        });
        // Write a torn/corrupt active pointer to verify recovery without permanent bricking.
        fs::write(root.join("runtime-packs/active-llama-cpp-vulkan-x64.json"), b"{torn-json").unwrap();

        let env = BTreeMap::from([(
            "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".to_string(),
            root.to_string_lossy().into_owned(),
        )]);
        let ctx = Context::new(
            root.clone(),
            env,
            1_700_000_000_000,
            Arc::new(OfflineTransport),
            Arc::new(NoCustody),
        )
        .unwrap();
        let service = RuntimePackService::with_authorities(
            Arc::new(StubPreparer {
                payload_root: r3.clone(),
                descriptor,
            }),
            Arc::new(UnknownActivity),
            UpdateLeaseGate::shared(),
            Arc::new(|| {}),
        );
        service
            .install(&ctx, LLAMA_PACK, None)
            .expect("install must recover from torn pointer and succeed");
        assert!(!r1.exists(), "Settings Install must retire older r1 payload");
        assert!(!r2.exists(), "Settings Install must retire older r2 payload");
        assert!(r3.exists(), "active r3 payload must remain");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn download_archive_recovers_corrupt_cached_file_and_classifies_offline() {
        use crate::HttpStreamResponse;

        struct GoodTransport(Vec<u8>);
        impl crate::HttpTransport for GoodTransport {
            fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
                panic!("stream only")
            }
            fn stream(&self, _: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
                Ok(HttpStreamResponse {
                    status: 200,
                    headers: BTreeMap::from([("content-length".into(), self.0.len().to_string())]),
                    reader: Box::new(std::io::Cursor::new(self.0.clone())),
                })
            }
        }
        let payload = b"valid-pack-archive-bytes-0123456789".to_vec();
        let sha256 = format!("{:x}", Sha256::digest(&payload));
        let sha512 = base64::engine::general_purpose::STANDARD.encode(Sha512::digest(&payload));

        // 1. Corrupt file already sitting at destination must be deleted and re-downloaded cleanly.
        let root = std::env::temp_dir().join(format!("cv-p14-corrupt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dest = root
            .join("runtime-packs/work/runtime-pack-downloads")
            .join(LLAMA_PACK)
            .join("test-pack.zip");
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::write(&dest, b"corrupt-truncated").unwrap();

        let ctx_good = Context::new(
            root.clone(),
            BTreeMap::new(),
            1_700_000_000_000,
            Arc::new(GoodTransport(payload.clone())),
            Arc::new(NoCustody),
        )
        .unwrap();
        let downloaded = download_archive(
            &ctx_good,
            LLAMA_PACK,
            "https://github.com/ggml-org/llama.cpp/releases/download/b12977/test-pack.zip",
            payload.len() as u64,
            &sha256,
            &sha512,
            "test-pack.zip",
        )
        .expect("corrupt cached archive must be replaced by fresh download");
        assert_eq!(fs::read(&downloaded).unwrap(), payload);

        // 2. Offline transport must return explicit runtime_pack_offline error code.
        let _ = fs::remove_file(&dest);
        let ctx_offline = Context::new(
            root.clone(),
            BTreeMap::new(),
            1_700_000_000_000,
            Arc::new(OfflineTransport),
            Arc::new(NoCustody),
        )
        .unwrap();
        let err = download_archive(
            &ctx_offline,
            LLAMA_PACK,
            "https://github.com/ggml-org/llama.cpp/releases/download/b12977/test-pack.zip",
            payload.len() as u64,
            &sha256,
            &sha512,
            "test-pack.zip",
        )
        .expect_err("offline download must fail");
        assert_eq!(err.code, "runtime_pack_offline");
        let _ = fs::remove_dir_all(&root);
    }
}

#[test]
fn arm64_downloads_use_native_archives_and_distinct_descriptors() {
    assert_eq!(requested_pack("llama-cpp-vulkan-x64", true), "llama-cpp-cpu-arm64");
    assert_eq!(requested_pack("codex-cli-win32-x64", true), "codex-cli-win32-arm64");
    assert_eq!(requested_pack("llama-cpp-vulkan-x64", false), "llama-cpp-vulkan-x64");
    assert_eq!(requested_pack("unrecognized", true), "unrecognized");
    let codex = source("codex-cli-win32-arm64");
    assert!(codex.url.ends_with("/codex-0.156.1-win32-arm64.tgz"));
    assert!(packs::verify_npm_signature("0.156.1-win32-arm64", &codex.sha512, metadata::pinned_npm_signature(true)));
    assert_eq!(codex.payload, "package/vendor/aarch64-pc-windows-msvc");
    let llama = source("llama-cpp-cpu-arm64");
    assert!(llama.url.ends_with("/llama-b12977-bin-win-cpu-arm64.zip"));
    assert_eq!(llama.descriptor, "llama-cpp-b12977-arm64.codevalanche-runtime-pack.json");
    assert!(source("codex-cli-win32-x64").url.ends_with("-win32-x64.tgz"));
    assert!(source("llama-cpp-vulkan-x64").url.ends_with("-win-vulkan-x64.zip"));
}

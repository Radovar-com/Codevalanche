//! Register as commands::mix_export_host alongside commands::mix_export.
//! No filesystem path crosses IPC. One bounded, private export per process.
use super::{
    mix_export::{export_mp4, SilentExport, ExportResult, Failure},
    ShellState,
};
use crate::host_bridge::authorize_studio_caller;
use std::{
    fs::File,
    io::{Read, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    State, WebviewWindow,
};

const BAD: Failure = "mix_export_invalid";
const BUSY: Failure = "mix_export_busy";
const IO: Failure = "mix_export_io";
const CHUNK: usize = 1024 * 1024;
static TRANSFER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
static ACTIVE: Mutex<Option<Arc<Job>>> = Mutex::new(None);
static RUNNING: Mutex<()> = Mutex::new(());

const STAGE: &str = "mix-export-";

/// A crash leaves its stage behind, up to the size of a source and a result.
/// Called only when this profile's shell owns no job, so every stage is dead.
/// Links are never followed: only a real folder with the stage name goes.
fn sweep(root: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let named = entry.file_name().to_str().is_some_and(|name| name.starts_with(STAGE));
        if named && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

enum Phase {
    Upload { file: File, offset: u64 },
    Rendering,
    Download { file: File, offset: u64, bytes: u64 },
    Closed,
}
struct Job {
    id: String,
    size: u64,
    cancelled: AtomicBool,
    phase: Mutex<Phase>,
    // Drop open file handles before removing the sandbox.
    dir: tempfile::TempDir,
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, Failure> + Send + 'static,
) -> Result<T, Failure> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| IO)?
}
fn find(id: &str) -> Result<Arc<Job>, Failure> {
    let guard = ACTIVE.lock().map_err(|_| IO)?;
    guard
        .as_ref()
        .filter(|j| j.id == id && !j.cancelled.load(Ordering::Acquire))
        .cloned()
        .ok_or(BAD)
}
fn close(id: &str) -> Result<(), Failure> {
    let mut slot = ACTIVE.lock().map_err(|_| IO)?;
    if let Some(job) = slot.as_ref().filter(|j| j.id == id) {
        job.cancelled.store(true, Ordering::Release);
        let old = slot.take();
        drop(slot);
        drop(old);
    }
    Ok(())
}

#[tauri::command]
pub async fn mix_export_open(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    bytes: u64,
) -> Result<String, Failure> {
    authorize_studio_caller(&window, &shell)?;
    if !(32..=320 * 1024 * 1024).contains(&bytes) {
        return Err(BAD);
    }
    let root = shell.user_data_path.clone();
    let id = blocking(move || {
        let mut slot = ACTIVE.try_lock().map_err(|_| BUSY)?;
        if slot.is_some() {
            return Err(BUSY);
        }
        let _idle = RUNNING.try_lock().map_err(|_| BUSY)?;
        sweep(&root);
        let dir = tempfile::Builder::new()
            .prefix(STAGE)
            .tempdir_in(&root)
            .map_err(|_| IO)?;
        // The folder owns the file: it goes away with the job.
        let (file, _) = tempfile::Builder::new()
            .prefix("source")
            .suffix(".mp4")
            .rand_bytes(0)
            .tempfile_in(dir.path())
            .map_err(|_| IO)?
            .keep()
            .map_err(|_| IO)?;
        let id = uuid::Uuid::new_v4().simple().to_string();
        *slot = Some(Arc::new(Job {
            id: id.clone(),
            size: bytes,
            cancelled: AtomicBool::new(false),
            phase: Mutex::new(Phase::Upload { file, offset: 0 }),
            dir,
        }));
        Ok(id)
    })
    .await?;
    let token = id.clone();
    tauri::async_runtime::spawn(async move {
        let start = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            if start.elapsed() >= Duration::from_secs(900) {
                let _ = blocking(move || close(&token)).await;
                break;
            }
            if find(&token).is_err() {
                break;
            }
        }
    });
    Ok(id)
}

#[tauri::command]
pub async fn mix_export_append(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    request: Request<'_>,
) -> Result<(), Failure> {
    authorize_studio_caller(&window, &shell)?;
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .ok_or(BAD)
    };
    let id = header("x-mix-id")?;
    let at = header("x-mix-offset")?.parse::<u64>().map_err(|_| BAD)?;
    let InvokeBody::Raw(body) = request.body() else {
        return Err(BAD);
    };
    if body.is_empty() || body.len() > CHUNK {
        return Err(BAD);
    }
    let job = find(id)?;
    let permit = TRANSFER.try_acquire().map_err(|_| BUSY)?;
    let data = body.clone();
    blocking(move || {
        let mut phase = job.phase.try_lock().map_err(|_| BUSY)?;
        let _permit = permit;
        let Phase::Upload { file, offset } = &mut *phase else {
            return Err(BAD);
        };
        if *offset != at || data.len() as u64 != (job.size - at).min(CHUNK as u64) {
            return Err(BAD);
        }
        if file.write_all(&data).is_err() {
            *phase = Phase::Closed;
            return Err(IO);
        }
        *offset += data.len() as u64;
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn mix_export_run(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    request: SilentExport,
) -> Result<ExportResult, Failure> {
    authorize_studio_caller(&window, &shell)?;
    let job = find(&request.source_id)?;
    blocking(move || {
        let _only = RUNNING.try_lock().map_err(|_| BUSY)?;
        {
            let mut phase = job.phase.try_lock().map_err(|_| BUSY)?;
            if !matches!(&*phase,Phase::Upload{offset,..} if *offset==job.size) {
                return Err(BAD);
            }
            *phase = Phase::Rendering;
        }
        let result = export_mp4(&job.dir, &request, &job.cancelled, |_| {})?;
        let file = File::open(job.dir.path().join("result.mp4")).map_err(|_| IO)?;
        *job.phase.lock().map_err(|_| IO)? = Phase::Download {
            file,
            offset: 0,
            bytes: result.bytes,
        };
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn mix_export_read(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    source_id: String,
    offset: u64,
) -> Result<Response, Failure> {
    authorize_studio_caller(&window, &shell)?;
    let job = find(&source_id)?;
    let permit = TRANSFER.try_acquire().map_err(|_| BUSY)?;
    blocking(move || {
        let _permit = permit;
        let mut phase = job.phase.try_lock().map_err(|_| BUSY)?;
        let Phase::Download {
            file,
            offset: at,
            bytes,
        } = &mut *phase
        else {
            return Err(BAD);
        };
        if offset != *at || offset >= *bytes {
            return Err(BAD);
        }
        let mut data = vec![0; (*bytes - offset).min(CHUNK as u64) as usize];
        if file.read_exact(&mut data).is_err() {
            *phase = Phase::Closed;
            return Err(IO);
        }
        *at += data.len() as u64;
        Ok(Response::new(data))
    })
    .await
}

#[tauri::command]
pub async fn mix_export_close(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    source_id: String,
) -> Result<(), Failure> {
    authorize_studio_caller(&window, &shell)?;
    blocking(move || close(&source_id)).await
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_dead_stage_is_removed_and_nothing_else() {
        let root = tempfile::tempdir().unwrap();
        for name in ["mix-export-old", "mix-projects-v2", "other"] {
            std::fs::create_dir(root.path().join(name)).unwrap();
            std::fs::write(root.path().join(name).join("source.mp4"), b"x").unwrap();
        }
        std::fs::write(root.path().join("mix-export-file"), b"x").unwrap();
        super::sweep(root.path());
        assert!(!root.path().join("mix-export-old").exists());
        for kept in ["mix-projects-v2/source.mp4", "other/source.mp4", "mix-export-file"] {
            assert!(root.path().join(kept).exists());
        }
    }
}

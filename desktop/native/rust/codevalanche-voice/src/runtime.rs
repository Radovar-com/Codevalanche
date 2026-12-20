//! ONNX Runtime ownership. No ambient model or runtime discovery is performed.
use crate::{error, Result, VoiceError};
use ort::{environment::Environment, session::Session};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};

pub struct OrtRuntime {
    environment: Environment,
}
// ort creates one environment per process, even after the final handle is
// dropped. Retain its strong handle and reject a later, different DLL path.
static PROCESS_RUNTIME: Mutex<Option<(PathBuf, Environment)>> = Mutex::new(None);
impl OrtRuntime {
    pub fn load(library: &Path) -> Result<Self> {
        if !library.is_absolute() {
            return Err(error("ONNX runtime library path must be absolute"));
        }
        let metadata = std::fs::symlink_metadata(library)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(error("Invalid ONNX runtime library"));
        }
        let canonical = library.canonicalize()?;
        let mut process = PROCESS_RUNTIME
            .lock()
            .map_err(|_| error("Voice runtime initialization lock poisoned"))?;
        if let Some((loaded, environment)) = process.as_ref() {
            if loaded != &canonical {
                return Err(error("A different ONNX runtime library is already loaded"));
            }
            return Ok(Self {
                environment: environment.clone(),
            });
        }
        preload_beside(library);
        let environment = ort::init_from(&canonical)
            .map_err(|e| VoiceError(e.to_string()))?
            .with_name("codevalanche-voice")
            .with_telemetry(false)
            .build()?;
        *process = Some((canonical, environment.clone()));
        Ok(Self { environment })
    }

    /// Uses the host's existing process environment when another native
    /// subsystem initialized ort before the voice library.
    pub fn from_environment(environment: Environment) -> Self {
        Self { environment }
    }
    pub(crate) fn session(&self, model: &Path, threads: usize) -> Result<Session> {
        Ok(Session::builder(&self.environment)?
            .with_no_environment_execution_providers()?
            .with_execution_providers([ort::ep::CPU::default().with_arena_allocator(true).build()])?
            .with_intra_threads(threads)?
            .with_inter_threads(1)?
            .commit_from_file(model)?)
    }
}

/// Loads the ONNX Runtime library with its own folder first in the DLL search,
/// so the Visual C++ runtime DLLs the payload ships beside it (MSVCP140.dll,
/// VCRUNTIME140_1.dll, ...) are found on a clean Windows without the
/// Redistributable. `ort` then loads the same path and gets this module.
#[cfg(windows)]
fn preload_beside(library: &Path) {
    use std::os::windows::ffi::OsStrExt;
    const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x0000_0008;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryExW(name: *const u16, file: *mut core::ffi::c_void, flags: u32) -> *mut core::ffi::c_void;
    }
    let wide: Vec<u16> = library.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    // A failure is reported by `ort::init_from` with its own message.
    // SAFETY: a NUL-terminated wide path; the module stays loaded for the process.
    let _ = unsafe { LoadLibraryExW(wide.as_ptr(), std::ptr::null_mut(), LOAD_WITH_ALTERED_SEARCH_PATH) };
}

#[cfg(not(windows))]
fn preload_beside(_library: &Path) {}

pub(crate) fn verify_file(path: &Path, size: u64, digest: &str) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() != size {
        return Err(error("Voice model assets are missing or invalid"));
    }
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    if format!("{:x}", hash.finalize()) != digest {
        return Err(error("Voice model SHA256 mismatch"));
    }
    Ok(())
}
pub(crate) fn floats<'a>(
    outputs: &'a ort::session::SessionOutputs<'_>,
    name: &str,
    max: usize,
) -> Result<&'a [f32]> {
    let tensor = outputs
        .get(name)
        .ok_or_else(|| error("Missing voice model output"))?;
    let (_, data) = tensor.try_extract_tensor::<f32>()?;
    if data.is_empty() || data.len() > max || data.iter().any(|v| !v.is_finite()) {
        return Err(error(
            "Invalid voice model output dimensions or non-finite value",
        ));
    }
    Ok(data)
}

use crate::{attachments::disk, Context, Result};
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata},
    io::Read,
    path::Path,
};
#[derive(Debug, Clone)]
pub struct Observation {
    pub candidate_observed: bool,
    pub evidence_refs: Vec<String>,
    pub summary: String,
}
pub struct RunEvidenceRequest<'a> {
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub workspace_root: &'a Path,
    pub goal_id: &'a str,
    pub objective: &'a str,
    pub run_id: &'a str,
}
/// The runtime verifies durable events, replay, run binding and terminal state.
/// Implementations must return observations only after all those checks pass.
pub trait GoalEvidence: Send + Sync {
    fn observe_run(&self, request: &RunEvidenceRequest<'_>) -> Result<Option<Observation>>;
}
fn observed(candidate: bool, refs: Vec<String>, summary: impl Into<String>) -> Observation {
    Observation {
        candidate_observed: candidate,
        evidence_refs: refs,
        summary: summary.into(),
    }
}
fn identity(file: &File, m: &Metadata) -> Result<String> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
        let handle = file.as_raw_handle() as _;
        if unsafe { GetFileInformationByHandle(handle, &raw mut info) } == 0
            || unsafe {
                GetFileInformationByHandleEx(
                    handle,
                    FileBasicInfo,
                    (&raw mut basic).cast(),
                    std::mem::size_of::<FILE_BASIC_INFO>() as u32,
                )
            } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(format!(
            "{}:{}:{}:{}:{}:{}:{}:{}:{}",
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
            info.nNumberOfLinks,
            m.len(),
            basic.CreationTime,
            basic.LastWriteTime,
            basic.ChangeTime,
            basic.FileAttributes
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}:{}:{}:{}:{}:{}:{}",
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec()
        ))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = file;
        Err(crate::Error::new(
            503,
            "goal_evidence_file_identity_unavailable",
            "Stable file identity is unavailable on this platform.",
        ))
    }
}
pub fn workspace(ctx: &Context, wid: &str, objective: &str) -> Result<Observation> {
    let marker_re = Regex::new(r"(?i)\bmarker\s+([A-Za-z0-9._:-]+)").unwrap();
    let file_re = Regex::new(r"(?i)\bcreate\s+([A-Za-z0-9._/\\-]+\.[A-Za-z0-9]+)\b").unwrap();
    let fallback = Regex::new(r"(?i)\bfile\s+([A-Za-z0-9._/\\-]+\.[A-Za-z0-9]+)\b").unwrap();
    let marker = marker_re.captures(objective).and_then(|c| c.get(1));
    let file = file_re
        .captures(objective)
        .or_else(|| fallback.captures(objective))
        .and_then(|c| c.get(1));
    let (Some(marker), Some(file)) = (marker, file) else {
        return Ok(observed(
            false,
            vec![],
            "No server-verifiable evidence collector matched this objective.",
        ));
    };
    let marker = marker.as_str();
    let file = file.as_str();
    if file.encode_utf16().count() > 400 || marker.encode_utf16().count() > 200 {
        return Ok(observed(
            false,
            vec![],
            "The candidate file path or marker exceeds the bounded evidence-collector contract.",
        ));
    }
    let relative = file
        .replace('\\', "/")
        .trim_start_matches('/')
        .trim()
        .to_owned();
    if relative.is_empty()
        || relative.contains('\0')
        || relative.split('/').any(|s| s == "..")
        || relative.as_bytes().get(1) == Some(&b':')
    {
        return Ok(observed(
            false,
            vec![],
            "Goal references an unsafe candidate evidence path.",
        ));
    }
    let manifest = ctx.workspace(wid, "workspace.read")?;
    let root = ctx.projects.root(&manifest)?;
    let path = disk::path(&root, &relative, false)?;
    let read = || -> Result<Option<Vec<u8>>> {
        let before = fs::symlink_metadata(&path)?;
        if !before.is_file() || before.file_type().is_symlink() || before.len() > 1024 * 1024 {
            return Ok(None);
        }
        let canonical = path.canonicalize()?;
        if canonical != path {
            return Ok(None);
        }
        let mut handle = File::open(&path)?;
        let opened = handle.metadata()?;
        let opened_identity = identity(&handle, &opened)?;
        let mut bytes = Vec::new();
        handle
            .by_ref()
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        let after_handle = handle.metadata()?;
        let after = fs::symlink_metadata(disk::path(&root, &relative, false)?)?;
        let final_handle = File::open(disk::path(&root, &relative, false)?)?;
        if bytes.len() > 1024 * 1024
            || before.len() != opened.len()
            || before.modified().ok() != opened.modified().ok()
            || before.created().ok() != opened.created().ok()
            || opened_identity != identity(&handle, &after_handle)?
            || opened_identity != identity(&final_handle, &after)?
            || bytes.len() as u64 != after_handle.len()
            || path.canonicalize()? != canonical
        {
            return Ok(None);
        }
        Ok(Some(bytes))
    };
    let bytes = match read() {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            return Ok(observed(
                false,
                vec![],
                "The candidate evidence file is not a bounded regular workspace file.",
            ))
        }
        Err(e) if e.status == 404 => {
            return Ok(observed(
                false,
                vec![],
                format!("Waiting for {relative} to exist in the workspace."),
            ))
        }
        Err(e) => return Err(e),
    };
    if !String::from_utf8_lossy(&bytes).contains(marker) {
        return Ok(observed(
            false,
            vec![format!("workspace_file:{relative}")],
            format!("Waiting for {relative} to contain marker {marker}."),
        ));
    }
    Ok(observed(
        true,
        vec![
            format!("workspace_file:{relative}"),
            format!("marker:{marker}"),
            format!("sha256:{:x}", Sha256::digest(bytes)),
        ],
        format!("Candidate evidence verified: {relative} contains marker {marker}."),
    ))
}

//! Native first-project bootstrap and disk-space report.
use crate::files::reply::{self, OnboardingNo, Writer, Yes};
use crate::ProjectsError;
use serde_json::{json, Value};
use std::path::Path;

pub fn create_sample(parent: &Path) -> Value {
    if !parent.is_absolute() {
        return Writer::<reply::CreateSample>::send(reply::SampleRefused {
            ok: OnboardingNo, reason: "parent_not_absolute".into(), path: None, detail: None,
        });
    }
    let sample: Value = serde_json::from_str(include_str!("onboarding_sample.json"))
        .expect("packaged sample files");
    let root = parent.join(sample["directory"].as_str().unwrap());
    let result = (|| -> std::io::Result<Value> {
        use codevalanche_fs_journal::atomic::{move_entry_no_replace, replace_file, sync_dir};
        let existing = match std::fs::symlink_metadata(&root) {
            Ok(metadata) => Some(metadata),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        };
        if let Some(metadata) = &existing {
            if !metadata.is_dir() {
                return Ok(Writer::<reply::CreateSample>::send(reply::SampleRefused {
                    ok: OnboardingNo, reason: "path_not_a_folder".into(),
                    path: Some(json!(root).into()), detail: None,
                }));
            }
            if std::fs::read_dir(&root)?.next().is_some() {
                return Ok(Writer::<reply::CreateSample>::send(reply::SampleProject {
                    ok: Yes, path: json!(root).into(), created: false, written: Vec::new(),
                }));
            }
        }
        // Fill a sibling before exposing the first document. If an empty
        // folder was supplied by the user, preserve its identity and ACL.
        std::fs::create_dir_all(parent)?;
        let stage = tempfile::Builder::new().prefix(".creator-sample-").tempdir_in(parent)?;
        let mut written = vec![];
        for file in sample["files"].as_array().unwrap() {
            let name = file["relativePath"].as_str().unwrap();
            replace_file(&stage.path().join(name), file["content"].as_str().unwrap().as_bytes())
                .map_err(std::io::Error::other)?;
            written.push(name);
        }
        if existing.is_none() {
            move_entry_no_replace(stage.path(), &root)?;
            let _ = stage.keep();
            sync_dir(parent).map_err(std::io::Error::other)?;
        } else {
            crate::fs::assert_physical_directory(&root).map_err(|error| std::io::Error::other(error.message))?;
            for name in &written {
                move_entry_no_replace(&stage.path().join(name), &root.join(name))?;
            }
            sync_dir(&root).map_err(std::io::Error::other)?;
        }
        Ok(Writer::<reply::CreateSample>::send(reply::SampleProject {
            ok: Yes, path: json!(root).into(), created: true,
            written: written.into_iter().map(str::to_owned).collect(),
        }))
    })();
    result.unwrap_or_else(|error| Writer::<reply::CreateSample>::send(reply::SampleRefused {
        ok: OnboardingNo, reason: "write_failed".into(), path: Some(json!(root).into()),
        detail: Some(error.to_string().trim().into()),
    }))
}

/// Model facts are supplied by the native Local AI owner. Projects never guesses
/// catalogue values from an older build or changes model configuration.
pub fn space_report(model_facts: &Value, available: Result<i128, ProjectsError>) -> Value {
    let (free, error) = match available {
        Ok(n) if n < 0 => (
            None,
            Some("The filesystem reported an implausible free-space figure.".into()),
        ),
        Ok(n) if n > 9_007_199_254_740_991 => (
            None,
            Some("The filesystem reported a free-space figure too large to represent exactly.".into()),
        ),
        Ok(n) => (Some(n as u64), None),
        Err(e) => (None, Some(e.message)),
    };
    Writer::<reply::ReadOnboarding>::send(reply::OnboardingSpace {
        ok: Yes, free, error,
        label: model_facts["starterModelLabel"].clone().into(),
        size: model_facts["starterModelSizeBytes"].clone().into(),
        memory: model_facts["starterModelMemoryBytes"].clone().into(),
        kind: model_facts["starterModelMemoryKind"].clone().into(),
    })
}

#[cfg(windows)]
pub fn available_bytes(path: &Path) -> Result<i128, ProjectsError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let _ = std::fs::metadata(path)?;
    let wide = path
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let mut available = 0u64;
    // SAFETY: NUL-terminated path and valid output pointer for the call duration.
    if unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(available as i128)
}
#[cfg(unix)]
pub fn available_bytes(path: &Path) -> Result<i128, ProjectsError> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| ProjectsError::new(400, "path_invalid", "Invalid path."))?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: libc writes to a properly allocated statvfs and reads a C string.
    if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let stats = unsafe { stats.assume_init() };
    if stats.f_frsize == 0 {
        return Err(ProjectsError::new(
            500,
            "capacity_invalid",
            "The filesystem reported an implausible capacity.",
        ));
    }
    Ok(stats.f_bavail as i128 * stats.f_frsize as i128)
}

#[cfg(test)]
mod p12_save {
    use super::*;
    use codevalanche_fs_journal::io_scope::{Observer, Scope};
    use std::{fs, io, sync::{Arc, atomic::{AtomicUsize, Ordering}}};

    struct FailSecond(AtomicUsize);
    impl Observer for FailSecond {
        fn transfer(
            &self, _: &str, _: &Path, _: u64, write: bool, requested: usize,
            transfer: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            if write && self.0.fetch_add(1, Ordering::Relaxed) == 1 {
                return Err(io::ErrorKind::StorageFull.into());
            }
            transfer(requested)
        }
        fn operation(&self, _: &str, _: &'static str) {}
        fn replaced(&self, _: &Path) {}
    }

    #[test]
    fn failed_first_project_never_blocks_a_complete_retry() {
        for exists in [false, true] {
            let parent = tempfile::tempdir().unwrap();
            let root = parent.path().join("Codevalanche Sample");
            if exists { fs::create_dir(&root).unwrap(); }
            let scope = Scope::new(Arc::new(FailSecond(0.into())), "sample");
            let result = Scope::run(Some(scope), || create_sample(parent.path()));
            assert_eq!(result["ok"], false);
            assert_eq!(root.exists(), exists);
            if exists { assert_eq!(fs::read_dir(&root).unwrap().count(), 0); }
            assert_eq!(create_sample(parent.path())["created"], true);
            for name in ["README.md", "package.json", "index.js"] {
                assert!(!fs::read(root.join(name)).unwrap().is_empty());
            }
            fs::write(root.join("README.md"), b"mine").unwrap();
            assert_eq!(create_sample(parent.path())["created"], false);
            assert_eq!(fs::read(root.join("README.md")).unwrap(), b"mine");
        }
    }
}

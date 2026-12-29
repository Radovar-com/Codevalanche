use super::*;
/// What a folder that took the place of a project's own says; the Studio's words for it are `studio.failure.folderReplaced`.
pub(super) const REPLACED: &str = "This location now contains a different folder. Open the project from the list and choose its folder there.";
pub fn register(root: &Path) -> ProjectsResult<Value> {
    static REGISTERED: std::sync::OnceLock<Mutex<BTreeMap<String, Value>>> =
        std::sync::OnceLock::new();
    let actual = capture(root)?;
    let mut key = path_text(root).replace('\\', "/");
    if cfg!(windows) {
        key = key.to_lowercase();
    }
    let mut registered = REGISTERED
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .map_err(|_| {
            error(
                500,
                "registry_lock_poisoned",
                "Workspace registry lock is unavailable.",
            )
        })?;
    if let Some(previous) = registered.get(&key) {
        if !same_physical(previous, &actual) {
            return Err(error(
                409,
                "folder_replaced",
                "Codevalanche workspace root identity changed.",
            ));
        }
    }
    registered.insert(key, actual.clone());
    Ok(actual)
}
pub fn validate(v: &Value) -> ProjectsResult<()> {
    if v["schemaVersion"] != 1
        || ["realPath", "device", "inode", "birthtimeMs"]
            .iter()
            .any(|k| text(v, k).is_empty())
        || !Path::new(text(v, "realPath")).is_absolute()
    {
        return Err(error(
            500,
            "invalid_workspace_identity",
            "Codevalanche workspace root identity is invalid.",
        ));
    }
    Ok(())
}
pub fn capture(root: &Path) -> ProjectsResult<Value> {
    if !root.is_absolute() {
        return Err(error(
            400,
            "folder_invalid",
            "Local workspace folder must be an absolute path.",
        ));
    }
    let mut ancestor = (!crate::fs::verified_directory(root)).then_some(root);
    while let Some(p) = ancestor {
        if crate::fs::component_is_redirect(p).map_err(map_io)? {
            return Err(error(
                400,
                "folder_invalid",
                if p == root {
                    "Codevalanche workspace root must be a physical directory, not a symlink or junction."
                } else {
                    "Codevalanche workspace root traverses a symlink or junction."
                },
            ));
        }
        ancestor = p.parent();
    }
    let info = fs::metadata(root).map_err(map_io)?;
    if !info.is_dir() {
        return Err(error(
            400,
            "folder_invalid",
            "Codevalanche workspace root must be a physical directory, not a symlink or junction.",
        ));
    }
    let real = fs::canonicalize(root).map_err(map_io)?;
    let (device, inode, birthtime) = file_identity(root, &info)?;
    Ok(
        json!({"schemaVersion":1,"realPath":path_text(&real),"device":device,"inode":inode,"birthtimeMs":birthtime}),
    )
}
pub fn verify(root: &Path, expected: Option<&Value>) -> ProjectsResult<Value> {
    let actual = capture(root)?;
    if let Some(expected) = expected.filter(|v| !v.is_null()) {
        validate(expected)?;
        if !same_physical(expected, &actual)
            || !equal_path(
                Path::new(text(expected, "realPath")),
                Path::new(text(&actual, "realPath")),
            )
        {
            return Err(error(409, "folder_replaced", REPLACED));
        }
    }
    Ok(actual)
}
pub fn same_physical(a: &Value, b: &Value) -> bool {
    ["device", "inode", "birthtimeMs"]
        .iter()
        .all(|k| a[k] == b[k])
}
fn map_io(e: std::io::Error) -> ProjectsError {
    match e.kind() {
        std::io::ErrorKind::NotFound => error(
            409,
            "folder_unavailable",
            "This folder is no longer available. Restore it or choose its new location and try again.",
        ),
        std::io::ErrorKind::PermissionDenied => error(
            423,
            "folder_access_denied",
            "Codevalanche can't access this folder. Check its permissions or close apps locking it, then try again.",
        ),
        _ => error(
            500,
            "folder_open_failed",
            "Codevalanche couldn't open this folder. Check that it is available and try again.",
        ),
    }
}
/// The record says the project is the app's own, but the folder it names is not
/// one the app makes: those always end in the project's id, also after the
/// storage moved. The project is the person's and its link is missing. Words
/// that are no full path, of this system or another, name no folder at all.
/// Files beside the records mean the project does live here, whatever its record says.
pub fn names_another_folder(record: &Value, id: &str, registry: &Path) -> bool {
    let folder = text(record, "rootDir").trim_end_matches(['/', '\\']);
    let full = folder.starts_with(['/', '\\']) || folder.as_bytes().get(1) == Some(&b':');
    full && folder.rsplit(['/', '\\']).next() != Some(id) && holds_only_records(registry)
}
/// The app keeps nothing else in the folder of a project that lives elsewhere.
fn holds_only_records(registry: &Path) -> bool {
    fs::read_dir(registry).is_ok_and(|entries| {
        entries.into_iter().all(|entry| entry.is_ok_and(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            entry.file_type().is_ok_and(|kind| {
                (name == ".creator" && kind.is_dir())
                    || (name.starts_with("registry-") && name.ends_with(".json") && kind.is_file())
            })
        }))
    })
}
#[cfg(windows)]
fn file_identity(root: &Path, _: &fs::Metadata) -> ProjectsResult<(String, String, String)> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(root)
        .map_err(map_io)?;
    let mut i: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut i) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let inode = ((i.nFileIndexHigh as u64) << 32) | i.nFileIndexLow as u64;
    let birth =
        ((i.ftCreationTime.dwHighDateTime as u64) << 32) | i.ftCreationTime.dwLowDateTime as u64;
    let ms = birth / 10_000 - 11_644_473_600_000;
    Ok((
        i.dwVolumeSerialNumber.to_string(),
        inode.to_string(),
        ms.to_string(),
    ))
}
#[cfg(unix)]
fn file_identity(_: &Path, m: &fs::Metadata) -> ProjectsResult<(String, String, String)> {
    use std::os::unix::fs::MetadataExt;
    let birth = m
        .created()
        .unwrap_or(std::time::UNIX_EPOCH)
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    Ok((m.dev().to_string(), m.ino().to_string(), birth.to_string()))
}
#[cfg(test)]
#[test]
fn a_folder_the_system_refuses_is_told_in_plain_words_without_its_path() {
    use std::io::{Error, ErrorKind};
    for (kind, status, code) in [
        (ErrorKind::PermissionDenied, 423, "folder_access_denied"),
        (ErrorKind::NotFound, 409, "folder_unavailable"),
        (ErrorKind::Other, 500, "folder_open_failed"),
    ] {
        let told = map_io(Error::new(kind, "EACCES: lstat '/home/person/private'"));
        assert_eq!((told.status, told.code.as_str()), (status, code));
        assert!(!told.message.contains("EACCES") && !told.message.contains("private"), "{}", told.message);
    }
}

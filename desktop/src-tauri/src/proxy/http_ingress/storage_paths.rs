//! Node's `getTenantStorageRoot`, including its CV-004 tenant segment rule.
use super::gate::trim;
use std::path::{Component, Path, PathBuf};

/// Every refusal: Node would throw, or the input is outside what is ported.
const RELAY: &str = "domain_error";
/// `isCodevalancheTenantStorageSegment`: at most 128 UTF-16 units.
const MAX_TENANT_LENGTH: usize = 128;
/// Windows device names, matched case-insensitively with any extension.
const WINDOWS_DEVICE_NAMES: [&str; 6] = ["con", "prn", "aux", "nul", "conin$", "conout$"];

/// `workspace_root` is the raw `CODEVALANCHE_WORKSPACE_ROOT` value and `cwd`
/// Next's working directory. An error is a tenant Node would throw on.
pub fn tenant_storage_root(
    workspace_root: Option<&str>,
    cwd: &Path,
    tenant_id: &str,
) -> Result<PathBuf, &'static str> {
    // The sidecar always sets the root; Next's own default under its working
    // directory is left to Node.
    let root = workspace_root
        .map(trim)
        .filter(|root| !root.is_empty())
        .ok_or(RELAY)?;
    let storage_root = resolve(cwd, root)?;
    // Length counts UTF-16 units and the scoped-root test lower-cases with
    // Unicode tables; only ASCII tenants are ported.
    if !tenant_id.is_ascii() || !is_tenant_storage_segment(tenant_id) {
        return Err(RELAY);
    }
    if let Some(base) = storage_root.file_name() {
        let base = base.to_str().filter(|base| base.is_ascii()).ok_or(RELAY)?;
        if base.eq_ignore_ascii_case(tenant_id) {
            return Ok(storage_root);
        }
    }
    let tenant_root = storage_root.join(tenant_id);
    // CV-004: the tenant directory is one level under the storage root.
    if normalize(&tenant_root).parent() != Some(storage_root.as_path()) {
        return Err(RELAY);
    }
    Ok(tenant_root)
}

/// `isCodevalancheTenantStorageSegment` for an ASCII tenant id.
pub fn is_tenant_storage_segment(tenant_id: &str) -> bool {
    if tenant_id.is_empty() || tenant_id.len() > MAX_TENANT_LENGTH || !tenant_id.is_ascii() {
        return false;
    }
    if tenant_id == "." || tenant_id == ".." {
        return false;
    }
    if tenant_id
        .bytes()
        .any(|byte| byte < 0x20 || b"<>:\"/\\|?*".contains(&byte))
    {
        return false;
    }
    if tenant_id.ends_with(['.', ' ']) || trim(tenant_id) != tenant_id {
        return false;
    }
    !is_windows_device_name(tenant_id)
}

/// `^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$`/i.
fn is_windows_device_name(tenant_id: &str) -> bool {
    let lower = tenant_id.to_ascii_lowercase();
    let stem = lower
        .split_once('.')
        .map_or(lower.as_str(), |(stem, _)| stem);
    WINDOWS_DEVICE_NAMES.contains(&stem)
        || ["com", "lpt"].iter().any(|prefix| {
            stem.strip_prefix(prefix)
                .is_some_and(|rest| rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit())
        })
}

/// Node's `path.resolve(cwd, value)` for the forms the shell can reproduce
/// exactly: an absolute path, or a plain relative one under an absolute cwd.
pub fn resolve(cwd: &Path, value: &str) -> Result<PathBuf, &'static str> {
    let path = Path::new(value);
    if path.is_absolute() {
        return Ok(normalize(path));
    }
    // A rooted or drive-relative Windows path resolves against per-drive
    // state Node reads from its own process.
    if is_js_absolute(value) || matches!(path.components().next(), Some(Component::Prefix(_))) {
        return Err(RELAY);
    }
    if !cwd.is_absolute() {
        return Err(RELAY);
    }
    Ok(normalize(&cwd.join(path)))
}

/// `path.isAbsolute` on the host platform.
pub fn is_js_absolute(value: &str) -> bool {
    if cfg!(windows) {
        let bytes = value.as_bytes();
        let separator = |byte: u8| byte == b'/' || byte == b'\\';
        bytes.first().copied().is_some_and(separator)
            || (bytes.len() > 2
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && separator(bytes[2]))
    } else {
        value.starts_with('/')
    }
}

/// `path.normalize` for an absolute path: dot segments are removed lexically,
/// before anything is looked up on disk.
pub fn normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(result.components().next_back(), Some(Component::Normal(_))) {
                    result.pop();
                } else if !result.has_root() {
                    result.push(component.as_os_str());
                }
            }
            _ => result.push(component.as_os_str()),
        }
    }
    result
}

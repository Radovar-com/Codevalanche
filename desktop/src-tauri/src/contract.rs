use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use codevalanche_fs_journal::atomic::{copy_file_atomic, replace_file};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

const MODIFIER_ORDER: [&str; 4] = ["mod", "ctrl", "alt", "shift"];
const CONTEXTS: [&str; 4] = [
    "composerFocus",
    "terminalFocus",
    "sidePanelOpen",
    "paletteOpen",
];

#[derive(Debug, Clone, PartialEq, Eq, Error, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopHostError {
    #[error("unauthorized_sender")]
    UnauthorizedSender,
    #[error("invalid_url")]
    InvalidUrl,
    #[error("workspace_editor_request_invalid")]
    WorkspaceEditorRequestInvalid,
    #[error("workspace_editor_path_invalid")]
    WorkspaceEditorPathInvalid,
    #[error("workspace_editor_open_failed")]
    WorkspaceEditorOpenFailed,
    /// f45: the editor's link handler is not registered on this PC.
    #[error("workspace_editor_not_installed")]
    WorkspaceEditorNotInstalled,
    #[error("workspace_reveal_request_invalid")]
    WorkspaceRevealRequestInvalid,
    #[error("workspace_reveal_path_invalid")]
    WorkspaceRevealPathInvalid,
    #[error("workspace_reveal_failed")]
    WorkspaceRevealFailed,
}

pub fn authorize_main_studio_caller(
    label: &str,
    current_url: &str,
    allowed_origin: &str,
) -> Result<(), DesktopHostError> {
    if label != "main-studio" {
        return Err(DesktopHostError::UnauthorizedSender);
    }
    let current = Url::parse(current_url).map_err(|_| DesktopHostError::UnauthorizedSender)?;
    let allowed = Url::parse(allowed_origin).map_err(|_| DesktopHostError::UnauthorizedSender)?;
    if !is_loopback_http(&current) || current.origin() != allowed.origin() {
        return Err(DesktopHostError::UnauthorizedSender);
    }
    Ok(())
}

fn is_loopback_http(url: &Url) -> bool {
    let loopback = url
        .host_str()
        .and_then(|host| host.parse::<std::net::IpAddr>().ok())
        .is_some_and(|address| address.is_loopback())
        || url
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("localhost"));
    url.scheme() == "http" && loopback && url.username().is_empty() && url.password().is_none()
}

pub fn normalize_external_url(candidate: &str) -> Option<String> {
    let parsed = Url::parse(candidate.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    Some(parsed.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceEditorOpen {
    pub canonical_path: PathBuf,
    /// The same path without the Windows verbatim prefix, as an editor takes it.
    pub path: PathBuf,
    /// The editor's link, for an editor whose program cannot be started directly.
    pub url: String,
}

/// Decides whether the shell may act on a path at all.
///
/// `AUDIT-API-SURFACE-20260902` §4, MEDIUM: `open_workspace_in_editor` and
/// `reveal_workspace` accepted ANY absolute path that existed and handed it to
/// `ShellExecuteW` / `explorer.exe /select`. Absolute-and-exists is not
/// containment — it is every file on the machine. The predicate is supplied by
/// the shell (registered workspace roots plus the profile), so these functions
/// stay pure and the set of reachable paths lives in one place.
pub type PathAdmission<'a> = &'a dyn Fn(&Path) -> bool;

/// The predicate for a caller with no containment to apply. Admits nothing,
/// which is the only safe default: a helper with no idea which paths are
/// legitimate has no business opening one.
pub fn admit_no_path(_path: &Path) -> bool {
    false
}

/// f45: the editors the shell can hand a path to, in the order they are offered.
pub const WORKSPACE_EDITORS: &[&str] = &["vscode", "cursor", "windsurf"];

/// f45: the editors whose link handler is registered on this PC, so the page
/// offers only editors that will open. `registered` answers for one scheme.
pub fn installed_workspace_editors(registered: &dyn Fn(&str) -> bool) -> Vec<&'static str> {
    WORKSPACE_EDITORS.iter().copied().filter(|editor| registered(editor)).collect()
}

pub fn prepare_workspace_editor_open(
    workspace_path: &str,
    editor: &str,
    admitted: PathAdmission<'_>,
) -> Result<WorkspaceEditorOpen, DesktopHostError> {
    let scheme = match editor {
        "cursor" => "cursor",
        "vscode" => "vscode",
        "windsurf" => "windsurf",
        _ => return Err(DesktopHostError::WorkspaceEditorRequestInvalid),
    };
    let requested = Path::new(workspace_path);
    if !requested.is_absolute() || workspace_path.contains('\0') {
        return Err(DesktopHostError::WorkspaceEditorRequestInvalid);
    }
    let canonical_path =
        fs::canonicalize(requested).map_err(|_| DesktopHostError::WorkspaceEditorOpenFailed)?;
    let metadata =
        fs::metadata(&canonical_path).map_err(|_| DesktopHostError::WorkspaceEditorOpenFailed)?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err(DesktopHostError::WorkspaceEditorPathInvalid);
    }
    // AFTER canonicalization, so a `..` walk or a junction is measured where it
    // actually lands and not where it was written.
    let path = strip_windows_verbatim_prefix(&canonical_path);
    if !admitted(&path) {
        return Err(DesktopHostError::WorkspaceEditorPathInvalid);
    }
    let normalized = path
        .to_string_lossy()
        .replace('\\', "/");
    let mut url = Url::parse(&format!("{scheme}://file/"))
        .map_err(|_| DesktopHostError::WorkspaceEditorRequestInvalid)?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| DesktopHostError::WorkspaceEditorRequestInvalid)?;
        segments.clear();
        for segment in normalized.trim_start_matches('/').split('/') {
            segments.push(segment);
        }
    }
    Ok(WorkspaceEditorOpen {
        canonical_path,
        path,
        url: url.to_string(),
    })
}

fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    text.strip_prefix(r"\\?\")
        .map(PathBuf::from)
        .unwrap_or_else(|| path.to_path_buf())
}

pub fn prepare_reveal_workspace(
    workspace_path: &str,
    admitted: PathAdmission<'_>,
) -> Result<PathBuf, DesktopHostError> {
    let requested = Path::new(workspace_path);
    if !requested.is_absolute() || workspace_path.contains('\0') {
        return Err(DesktopHostError::WorkspaceRevealRequestInvalid);
    }
    let canonical =
        fs::canonicalize(requested).map_err(|_| DesktopHostError::WorkspaceRevealFailed)?;
    let metadata = fs::metadata(&canonical).map_err(|_| DesktopHostError::WorkspaceRevealFailed)?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err(DesktopHostError::WorkspaceRevealPathInvalid);
    }
    let resolved = strip_windows_verbatim_prefix(&canonical);
    // Same rule as the editor open: `explorer.exe /select` on an arbitrary
    // absolute path is a file browser pointed anywhere on the machine.
    if !admitted(&resolved) {
        return Err(DesktopHostError::WorkspaceRevealPathInvalid);
    }
    Ok(resolved)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MenuKeymapChord {
    pub modifiers: Vec<String>,
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MenuKeymapCondition {
    pub context: String,
    pub negated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MenuKeymapBinding {
    #[serde(deserialize_with = "deserialize_nullable_menu_keymap_chord")]
    pub chord: Option<MenuKeymapChord>,
    pub condition: Option<MenuKeymapCondition>,
}

fn deserialize_nullable_menu_keymap_chord<'de, D>(
    deserializer: D,
) -> Result<Option<MenuKeymapChord>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<MenuKeymapChord>::deserialize(deserializer)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuKeymapSetResult {
    pub ok: bool,
    pub persisted: bool,
    pub count: usize,
    pub keymap_count: usize,
    #[serde(skip)]
    pub accelerators: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Serialize, Deserialize)]
struct MenuKeymapState {
    accelerators: BTreeMap<String, Option<String>>,
    keymap: BTreeMap<String, MenuKeymapBinding>,
}

#[derive(Debug, Clone)]
pub struct MenuKeymapStore {
    path: PathBuf,
}

impl MenuKeymapStore {
    pub fn new(user_data_path: &Path) -> Self {
        Self {
            path: user_data_path.join("appearance").join("menu-keymap.json"),
        }
    }

    /// The `{ rowId: accelerator | null }` map the native menu is built from.
    ///
    /// Read separately from [`Self::get`] because they answer different
    /// questions: the renderer wants the chords it can edit, the menu wants the
    /// accelerator strings it can spell. A present `null` suppresses a shipped
    /// accelerator; a missing row retains it. A missing or corrupt file means
    /// "no overrides", never a failed launch.
    pub fn accelerators(&self) -> BTreeMap<String, Option<String>> {
        self.read().map(|(state, _)| state.accelerators).unwrap_or_default()
    }

    pub fn get(&self) -> Result<BTreeMap<String, MenuKeymapBinding>, DesktopHostError> {
        Ok(self
            .read()
            .map(|(state, _)| normalize_renderer_keymap(state.keymap))
            .unwrap_or_default())
    }

    /// The stored state, one row at a time: a row this build cannot read is
    /// left out alone, never the whole file. `false` when anything was left
    /// out (the file is then kept aside before the next save).
    fn read(&self) -> Option<(MenuKeymapState, bool)> {
        let bytes = fs::read(&self.path).ok()?;
        let Ok(serde_json::Value::Object(root)) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            return Some((MenuKeymapState { accelerators: BTreeMap::new(), keymap: BTreeMap::new() }, false));
        };
        let mut whole = true;
        let mut rows = |key: &str| match root.get(key) {
            Some(serde_json::Value::Object(rows)) => rows.clone(),
            _ => {
                whole = false;
                serde_json::Map::new()
            }
        };
        let (raw_accelerators, raw_keymap) = (rows("accelerators"), rows("keymap"));
        let mut accelerators = BTreeMap::new();
        for (row, value) in raw_accelerators {
            match serde_json::from_value::<Option<String>>(value) {
                Ok(value) => drop(accelerators.insert(row, value)),
                Err(_) => whole = false,
            }
        }
        let mut keymap = BTreeMap::new();
        for (row, value) in raw_keymap {
            match serde_json::from_value::<MenuKeymapBinding>(value) {
                Ok(binding) => drop(keymap.insert(row, binding)),
                Err(_) => whole = false,
            }
        }
        Some((MenuKeymapState { accelerators, keymap }, whole))
    }

    /// Copies a file this build could not read whole next to it, as
    /// `menu-keymap.json.corrupt-<ms>-<pid>`, before it is saved over.
    fn keep_aside_if_unreadable(&self) {
        if matches!(self.read(), Some((_, false))) {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            let aside = self.path.with_file_name(format!(
                "menu-keymap.json.corrupt-{}-{}",
                now.as_millis(),
                std::process::id()
            ));
            let _ = copy_file_atomic(&self.path, &aside);
        }
    }

    pub fn set(
        &self,
        overrides: BTreeMap<String, Option<MenuKeymapChord>>,
        keymap: BTreeMap<String, MenuKeymapBinding>,
    ) -> MenuKeymapSetResult {
        let accelerators = normalize_menu_overrides(overrides);
        let keymap = normalize_renderer_keymap(keymap);
        let state = MenuKeymapState {
            accelerators: accelerators.clone(),
            keymap,
        };
        let persisted = (|| -> Result<(), std::io::Error> {
            let parent = self.path.parent().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "keymap parent missing")
            })?;
            fs::create_dir_all(parent)?;
            self.keep_aside_if_unreadable();
            let mut bytes = serde_json::to_vec_pretty(&state)
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
            bytes.push(b'\n');
            // Synced before the rename (update risk 9, audit 8 Nov 2026): a
            // power cut after an unsynced rename can leave an empty file,
            // which silently drops every custom shortcut.
            replace_file(&self.path, &bytes).map_err(std::io::Error::other)
        })()
        .is_ok();
        MenuKeymapSetResult {
            ok: persisted,
            persisted,
            count: state.accelerators.len(),
            keymap_count: state.keymap.len(),
            accelerators,
        }
    }
}

fn normalize_menu_overrides(
    overrides: BTreeMap<String, Option<MenuKeymapChord>>,
) -> BTreeMap<String, Option<String>> {
    overrides
        .into_iter()
        .filter(|(row_id, _)| valid_row_id(row_id))
        .filter_map(|(row_id, chord)| match chord {
            Some(chord) => build_accelerator(&chord).map(|value| (row_id, Some(value))),
            None => Some((row_id, None)),
        })
        .collect()
}

fn normalize_renderer_keymap(
    keymap: BTreeMap<String, MenuKeymapBinding>,
) -> BTreeMap<String, MenuKeymapBinding> {
    keymap
        .into_iter()
        .take(128)
        .filter(|(row_id, binding)| {
            valid_row_id(row_id)
                && binding
                    .chord
                    .as_ref()
                    .map(|chord| build_accelerator(chord).is_some())
                    .unwrap_or(true)
                && binding
                    .condition
                    .as_ref()
                    .map(|condition| CONTEXTS.contains(&condition.context.as_str()))
                    .unwrap_or(true)
        })
        .map(|(row_id, mut binding)| {
            if let Some(chord) = binding.chord.as_mut() {
                chord.modifiers = MODIFIER_ORDER
                    .iter()
                    .filter(|modifier| chord.modifiers.iter().any(|value| value == **modifier))
                    .map(|value| (*value).to_owned())
                    .collect();
                if chord.key.chars().count() == 1 {
                    chord.key = chord.key.to_uppercase();
                }
            }
            (row_id, binding)
        })
        .collect()
}

fn valid_row_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn build_accelerator(chord: &MenuKeymapChord) -> Option<String> {
    let key = normalize_accelerator_key(&chord.key)?;
    let modifiers: Vec<&str> = MODIFIER_ORDER
        .iter()
        .filter(|modifier| chord.modifiers.iter().any(|value| value == **modifier))
        .map(|modifier| match *modifier {
            "mod" => "CmdOrCtrl",
            "ctrl" => "Ctrl",
            "alt" => "Alt",
            "shift" => "Shift",
            _ => unreachable!(),
        })
        .collect();
    if modifiers.is_empty() && !is_function_key(&key) {
        return None;
    }
    Some(
        modifiers
            .into_iter()
            .chain(std::iter::once(key.as_str()))
            .collect::<Vec<_>>()
            .join("+"),
    )
}

fn normalize_accelerator_key(value: &str) -> Option<String> {
    let mapped = match value {
        "ArrowUp" => "Up",
        "ArrowDown" => "Down",
        "ArrowLeft" => "Left",
        "ArrowRight" => "Right",
        "Escape" => "Esc",
        "Enter" => "Return",
        "Space" | "Home" | "End" | "PageUp" | "PageDown" | "Backspace" | "Delete" | "Insert" => {
            value
        }
        _ if is_function_key(value) => value,
        _ if value.chars().count() == 1 && !value.chars().next()?.is_control() => {
            return Some(value.to_uppercase())
        }
        _ => return None,
    };
    Some(mapped.to_owned())
}

fn is_function_key(value: &str) -> bool {
    value
        .strip_prefix('F')
        .and_then(|number| number.parse::<u8>().ok())
        .map(|number| (1..=24).contains(&number))
        .unwrap_or(false)
}

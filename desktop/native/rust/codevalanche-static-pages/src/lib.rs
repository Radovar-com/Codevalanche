//! Immutable application pages. API requests retain their normal owner and gate.
use http::{HeaderMap, Method, Uri};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Component, Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, OnceLock},
};

pub const MESSAGE_CONTRACT_HEADER: &str = "x-codevalanche-message-contract";
const MESSAGE_CONTRACT_FINGERPRINT_HEADER: &str = "x-codevalanche-message-contract-fingerprint";
const MESSAGE_CONTRACT_PATH: &str = "/api/codevalanche-desktop/agent/message-contract";

pub struct StudioMessageContract {
    revision: u32,
    marker: String,
    refusal: String,
}

fn wire_manifest() -> &'static Value {
    static WIRE: OnceLock<Value> = OnceLock::new();
    WIRE.get_or_init(|| serde_json::from_str(include_str!(
        "../../../../../lib/generated/contracts/agent-message/manifest.json"
    )).expect("generated message contract manifest"))
}

fn wire_fingerprint() -> &'static str {
    wire_manifest()["wireSha256"].as_str().expect("generated wire fingerprint")
}

impl StudioMessageContract {
    pub fn new(revision: u32, generation: &str, refusal: &str) -> Self {
        Self {
            revision,
            marker: format!("{revision}.{generation}"),
            refusal: refusal.to_owned(),
        }
    }

    fn accepts_legacy_wire(&self) -> bool {
        self.revision == 1 && wire_manifest()["legacyRevision1WireSha256"].as_str() == Some(wire_fingerprint())
    }

    pub fn accepts(&self, marker: Option<&str>) -> bool {
        marker == Some(self.marker.as_str())
    }

    pub fn refusal(&self) -> &str {
        &self.refusal
    }
}

struct Entry {
    file: PathBuf,
    hash: String,
    content_type: String,
    policy: Option<String>,
    status: u16,
}

pub struct StaticStudio {
    root: PathBuf,
    files: BTreeMap<String, Entry>,
    quick_ask_enabled: AtomicBool,
    message_contract: Option<StudioMessageContract>,
    message_contract_compatible: bool,
}

pub struct StaticAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, &'static str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or("studio_static_manifest_invalid")
}

fn safe_file(root: &Path, file: &Path) -> Result<PathBuf, &'static str> {
    if file.as_os_str().is_empty()
        || file
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("studio_static_path_invalid");
    }
    let mut candidate = root.to_path_buf();
    for component in file.components() {
        candidate.push(component);
        if fs::symlink_metadata(&candidate)
            .map_err(|_| "studio_static_file_missing")?
            .file_type()
            .is_symlink()
        {
            return Err("studio_static_symlink");
        }
    }
    let resolved = candidate
        .canonicalize()
        .map_err(|_| "studio_static_file_missing")?;
    if !resolved.starts_with(root) || !resolved.is_file() {
        return Err("studio_static_path_invalid");
    }
    Ok(resolved)
}

fn checked_read(root: &Path, entry: &Entry) -> Result<Vec<u8>, &'static str> {
    let path = safe_file(root, &entry.file)?;
    let bytes = fs::read(path).map_err(|_| "studio_static_file_unreadable")?;
    if format!("{:x}", Sha256::digest(&bytes)) != entry.hash {
        return Err("studio_static_integrity");
    }
    Ok(bytes)
}

fn policy(value: &Value) -> Result<String, &'static str> {
    let sources = value["scriptSrc"]
        .as_array()
        .ok_or("studio_static_csp_invalid")?;
    if sources.is_empty() {
        return Err("studio_static_csp_invalid");
    }
    let mut allowed = Vec::new();
    for source in sources {
        let source = source.as_str().ok_or("studio_static_csp_invalid")?;
        let hash = source
            .strip_prefix("'sha256-")
            .and_then(|s| s.strip_suffix('\''));
        if source != "'self'"
            && !hash.is_some_and(|h| {
                h.len() == 44
                    && h.ends_with('=')
                    && h.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
            })
        {
            return Err("studio_static_csp_invalid");
        }
        allowed.push(source);
    }
    let policy = text(value, "contentSecurityPolicy")?;
    let script_sources = format!("{} 'wasm-unsafe-eval'", allowed.join(" "));
    let expected = include_str!("../../../../src-tauri/src/proxy/studio_static_policy.txt")
        .trim()
        .replace("@SCRIPT_SOURCES@", &script_sources);
    if policy != expected || http::HeaderValue::from_str(policy).is_err() {
        return Err("studio_static_csp_invalid");
    }
    Ok(policy.to_owned())
}

impl StaticStudio {
    /// Updated by the native signed-feature authority; no network is read here.
    pub fn set_quick_ask_enabled(&self, enabled: bool) {
        self.quick_ask_enabled.store(enabled, Ordering::Release);
    }
    pub fn load(root: &Path) -> Result<Self, &'static str> {
        Self::load_manifest(root, None)
    }

    pub fn load_for_shell(root: &Path, contract: StudioMessageContract) -> Result<Self, &'static str> {
        Self::load_manifest(root, Some(contract))
    }

    fn load_manifest(
        root: &Path,
        message_contract: Option<StudioMessageContract>,
    ) -> Result<Self, &'static str> {
        let root = root
            .canonicalize()
            .map_err(|_| "studio_static_root_missing")?;
        let manifest = safe_file(&root, Path::new("studio-static-manifest.json"))?;
        let value: Value = serde_json::from_slice(
            &fs::read(manifest).map_err(|_| "studio_static_manifest_unreadable")?,
        )
        .map_err(|_| "studio_static_manifest_invalid")?;
        if value["schemaVersion"].as_u64() != Some(1)
            || value["entrypoint"].as_str() != Some("/studio.html")
        {
            return Err("studio_static_manifest_invalid");
        }
        let message_contract_compatible = message_contract.as_ref().is_none_or(|contract| {
            value["messageContractRevision"].as_u64() == Some(u64::from(contract.revision))
                && match value.get("messageContractFingerprint") {
                    None => contract.accepts_legacy_wire(),
                    Some(fingerprint) => fingerprint.as_str() == Some(wire_fingerprint()),
                }
        });
        let mut studio = Self {
            root,
            files: BTreeMap::new(),
            quick_ask_enabled: AtomicBool::new(true),
            message_contract,
            message_contract_compatible,
        };
        for (section, documents) in [("documents", true), ("assets", false)] {
            for (url, row) in value[section]
                .as_object()
                .ok_or("studio_static_manifest_invalid")?
            {
                if !url.starts_with('/')
                    || url.contains(['?', '#', '\\', '%', '\r', '\n', ':'])
                    || url.contains("//")
                    || url.split('/').any(|p| p == ".." || p == ".")
                    || url == "/api"
                    || url.starts_with("/api/")
                    || url == "/browser-remote"
                    || url.starts_with("/browser-remote/")
                {
                    return Err("studio_static_path_invalid");
                }
                if documents && !DOCUMENT_ROUTES.contains(&url.as_str()) {
                    return Err("studio_static_path_invalid");
                }
                let hash = text(row, "sha256")?;
                if hash.len() != 64
                    || !hash
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                {
                    return Err("studio_static_manifest_invalid");
                }
                let content_type = if documents {
                    "text/html; charset=utf-8"
                } else {
                    text(row, "contentType")?
                };
                if http::HeaderValue::from_str(content_type).is_err() {
                    return Err("studio_static_manifest_invalid");
                }
                if !documents
                    && (url.ends_with(".html")
                        || content_type.to_ascii_lowercase().starts_with("text/html"))
                {
                    return Err("studio_static_manifest_invalid");
                }
                let status = match row.get("status").and_then(Value::as_u64) {
                    None | Some(200) => 200,
                    Some(404) if documents => 404,
                    _ => return Err("studio_static_manifest_invalid"),
                };
                let entry = Entry {
                    file: PathBuf::from(text(row, "file")?),
                    hash: hash.to_owned(),
                    content_type: content_type.to_owned(),
                    policy: if documents { Some(policy(row)?) } else { None },
                    status,
                };
                // Documents are few and small. Hashing every asset here held a cold
                // launch ~4 s before anything else could start, and `answer`
                // hashes each asset as it is served anyway.
                if documents {
                    checked_read(&studio.root, &entry)?;
                } else {
                    safe_file(&studio.root, &entry.file)?;
                }
                if studio.files.insert(url.clone(), entry).is_some() {
                    return Err("studio_static_manifest_invalid");
                }
            }
        }
        if !studio.files.contains_key("/studio") {
            return Err("studio_static_document_missing");
        }
        Ok(studio)
    }

    pub fn message_contract_marker(&self) -> Option<&str> {
        self.message_contract.as_ref().map(|contract| contract.marker.as_str())
    }

    pub fn handles(&self, method: &Method, uri: &Uri) -> bool {
        let route = canonical_route(uri.path());
        (method == Method::GET || method == Method::HEAD)
            && (self.message_contract_owns(uri.path(), route)
                || self.files.contains_key(route)
                || self.document_owner(route).is_some()
                || excluded_document(uri.path()))
    }

    fn message_contract_owns(&self, path: &str, route: &str) -> bool {
        self.message_contract.is_some()
            && (path == MESSAGE_CONTRACT_PATH
                || (!self.message_contract_compatible
                    && (route == "/studio" || self.document_owner(route) == Some("/studio"))))
    }

    fn answer_message_contract(
        &self,
        contract: &StudioMessageContract,
        method: &Method,
        path: &str,
        request_headers: &HeaderMap,
    ) -> StaticAnswer {
        let mut headers = vec![
            ("cache-control".into(), "no-store".into()),
            ("x-content-type-options".into(), "nosniff".into()),
        ];
        let revision = contract.revision.to_string();
        let mut revisions = request_headers.get_all(MESSAGE_CONTRACT_HEADER).iter();
        let mut fingerprints = request_headers.get_all(MESSAGE_CONTRACT_FINGERPRINT_HEADER).iter();
        let wire_matches = match fingerprints.next() {
            Some(value) => value == wire_fingerprint() && fingerprints.next().is_none(),
            None => contract.accepts_legacy_wire(),
        };
        if self.message_contract_compatible
            && wire_matches
            && path == MESSAGE_CONTRACT_PATH
            && method == Method::GET
            && revisions.next().is_some_and(|value| value == revision.as_str())
            && revisions.next().is_none()
        {
            headers.push((MESSAGE_CONTRACT_HEADER.into(), contract.marker.clone()));
            headers.push((MESSAGE_CONTRACT_FINGERPRINT_HEADER.into(), wire_fingerprint().to_owned()));
            return StaticAnswer {
                status: 204,
                headers,
                body: Vec::new(),
            };
        }
        headers.push(("content-type".into(), "text/plain; charset=utf-8".into()));
        StaticAnswer {
            status: 409,
            headers,
            body: if method == Method::HEAD {
                Vec::new()
            } else {
                contract.refusal().as_bytes().to_vec()
            },
        }
    }

    fn document_owner<'a>(&'a self, route: &'a str) -> Option<&'a str> {
        if self
            .files
            .get(route)
            .is_some_and(|entry| entry.policy.is_some())
        {
            return Some(route);
        }
        if !route.ends_with(".txt") {
            return None;
        }
        let direct = route.strip_suffix(".txt")?;
        let direct = if direct == "/index" { "/" } else { direct };
        if self
            .files
            .get(direct)
            .is_some_and(|entry| entry.policy.is_some())
        {
            return Some(direct);
        }
        // Next's export router requests nested segment files, not only page.txt.
        DOCUMENT_ROUTES
            .iter()
            .copied()
            .filter(|owner| self.files.contains_key(*owner))
            .filter(|owner| route.starts_with(&format!("{}/__next.", owner.trim_end_matches('/'))))
            .max_by_key(|owner| owner.len())
    }

    pub fn answer(&self, method: &Method, uri: &Uri, headers: &HeaderMap) -> Option<StaticAnswer> {
        if method != Method::GET && method != Method::HEAD {
            return None;
        }
        let route = canonical_route(uri.path());
        if let Some(contract) = self
            .message_contract
            .as_ref()
            .filter(|_| self.message_contract_owns(uri.path(), route))
        {
            return Some(self.answer_message_contract(contract, method, uri.path(), headers));
        }
        if excluded_document(route) {
            let flight =
                headers.get("rsc").is_some_and(|value| value == "1") || route.ends_with(".txt");
            let target = if flight {
                if self.files.contains_key("/_not-found.txt") {
                    "/_not-found.txt"
                } else {
                    "/404.txt"
                }
            } else {
                "/404"
            };
            if let Some(mut answer) = self.answer(
                method,
                &target.parse().expect("fixed not-found URI"),
                headers,
            ) {
                if answer.status != 503 {
                    answer.status = 404;
                }
                return Some(answer);
            }
            return Some(StaticAnswer {
                status: 404,
                headers: vec![
                    ("content-type".into(), "text/plain; charset=utf-8".into()),
                    ("cache-control".into(), "no-store".into()),
                    ("x-content-type-options".into(), "nosniff".into()),
                ],
                body: if method == Method::HEAD {
                    Vec::new()
                } else {
                    b"Not Found".to_vec()
                },
            });
        }
        if route != uri.path()
            && self
                .files
                .get(route)
                .is_some_and(|entry| entry.policy.is_some())
        {
            let location = match uri.query() {
                Some(query) => format!("{route}?{query}"),
                None => route.to_owned(),
            };
            return Some(StaticAnswer {
                status: 308,
                headers: vec![
                    ("location".into(), location),
                    ("content-length".into(), "0".into()),
                    ("cache-control".into(), "no-cache".into()),
                ],
                body: Vec::new(),
            });
        }
        let owner = self.document_owner(route);
        let flight = owner
            .is_some_and(|owner| owner != route || headers.get("rsc").is_some_and(|v| v == "1"));
        let flight_path = if route == "/" {
            "/index.txt".to_owned()
        } else {
            format!("{route}.txt")
        };
        let path = if flight && owner == Some(route) {
            flight_path.as_str()
        } else {
            route
        };
        // Only Studio documents and files emitted by the isolated build belong here.
        let entry = match self.files.get(path) {
            Some(entry) => entry,
            None if flight => return Some(unavailable()),
            None => return None,
        };
        let invalid_tab = owner == Some("/studio")
            && uri.query().is_some_and(|query| {
                // The canonical query decoder also handles percent-encoded tab names.
                let parsed = url_query_tab(query);
                parsed.is_some_and(|tab| !tab.is_empty() && tab != "code" && tab != "preview")
            });
        let disabled =
            owner == Some("/studio/quick-ask") && !self.quick_ask_enabled.load(Ordering::Acquire);
        let status = if invalid_tab || disabled {
            404
        } else {
            self.files
                .get(owner.unwrap_or(route))
                .map_or(entry.status, |document| document.status)
        };
        let selected = if invalid_tab || disabled {
            let fallback = self
                .files
                .get(if flight { "/_not-found.txt" } else { "/404" })
                .or_else(|| {
                    if flight {
                        self.files.get("/404.txt")
                    } else {
                        None
                    }
                });
            match fallback {
                Some(entry) => entry,
                None if disabled => return Some(unavailable()),
                None => entry,
            }
        } else {
            entry
        };
        match checked_read(&self.root, selected) {
            Ok(bytes) => {
                let mut headers = vec![
                    (
                        "content-type".into(),
                        if flight {
                            "text/x-component".into()
                        } else {
                            selected.content_type.clone()
                        },
                    ),
                    ("content-length".into(), bytes.len().to_string()),
                    ("cache-control".into(), "no-cache".into()),
                    ("x-content-type-options".into(), "nosniff".into()),
                ];
                if let Some(policy) = &selected.policy {
                    headers.push(("content-security-policy".into(), policy.clone()));
                }
                if DOCUMENT_ROUTES.contains(&route) {
                    headers.push((
                        "vary".into(),
                        "RSC, Next-Router-State-Tree, Next-Router-Prefetch".into(),
                    ));
                }
                Some(StaticAnswer {
                    status,
                    headers,
                    body: if method == Method::HEAD {
                        Vec::new()
                    } else {
                        bytes
                    },
                })
            }
            Err(_) => Some(StaticAnswer {
                status: 503,
                headers: vec![("cache-control".into(), "no-store".into())],
                body: b"studio_static_unavailable".to_vec(),
            }),
        }
    }
}

fn unavailable() -> StaticAnswer {
    StaticAnswer {
        status: 503,
        headers: vec![("cache-control".into(), "no-store".into())],
        body: b"studio_static_unavailable".to_vec(),
    }
}

const DOCUMENT_ROUTES: &[&str] = &[
    "/",
    "/studio",
    "/account",
    "/studio/settings",
    "/studio/quick-ask",
    "/studio/computer-use-pip",
    // CU-PRESENCE: the screen-edge light and the Stop pill, each in its own window.
    "/studio/computer-use-bar",
    "/studio/computer-use-glow",
    "/internal/design-tokens",
    "/404",
];

fn excluded_document(path: &str) -> bool {
    ["/browser-remote", "/studio/browser-remote", "/vitrina", "/studio/vitrina"]
        .iter()
        .any(|prefix| {
            path == *prefix
                || path
                    .strip_prefix(prefix)
                    .is_some_and(|tail| tail.starts_with('/') || tail.starts_with('.'))
        })
}

fn canonical_route(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/index.html" {
        return "/";
    }
    let route = trimmed.strip_suffix(".html").unwrap_or(trimmed);
    if DOCUMENT_ROUTES.contains(&route) {
        route
    } else {
        path
    }
}

fn url_query_tab(query: &str) -> Option<String> {
    let mut found = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if decode_query(key) == "tab" {
            if found.is_some() {
                return Some("\0".into());
            }
            found = Some(decode_query(value));
        }
    }
    found
}
fn decode_query(text: &str) -> String {
    let mut bytes = Vec::new();
    let source = text.as_bytes();
    let mut i = 0;
    while i < source.len() {
        if source[i] == b'%' && i + 2 < source.len() {
            if let Ok(hex) = std::str::from_utf8(&source[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    bytes.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        bytes.push(if source[i] == b'+' { b' ' } else { source[i] });
        i += 1;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

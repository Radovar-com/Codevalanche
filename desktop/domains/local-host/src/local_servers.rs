use serde::Serialize;

mod reply;

use std::collections::HashSet;

#[derive(Debug, Clone, Serialize)]
pub struct LaunchServerDeclaration {
    pub id: String,
    pub name: JsString,
    pub port: u16,
    pub url: String,
    pub source: &'static str,
}

/// JavaScript strings can end in an unpaired UTF-16 unit after slice().
/// Preserve those units at the HTTP JSON boundary instead of replacing them.
#[derive(Debug, Clone)]
pub struct JsString(pub Vec<u16>);
impl Serialize for JsString {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut encoded = String::from("\"");
        for scalar in char::decode_utf16(self.0.iter().copied()) {
            match scalar {
                Ok(c) => {
                    let quoted =
                        serde_json::to_string(&c.to_string()).map_err(serde::ser::Error::custom)?;
                    encoded.push_str(&quoted[1..quoted.len() - 1]);
                }
                Err(unit) => encoded.push_str(&format!("\\u{:04x}", unit.unpaired_surrogate())),
            }
        }
        encoded.push('"');
        serde_json::value::RawValue::from_string(encoded)
            .map_err(serde::ser::Error::custom)?
            .serialize(serializer)
    }
}

fn json_string_units(raw: &serde_json::value::RawValue) -> Option<Vec<u16>> {
    let text = raw.get();
    if !text.starts_with('"') {
        return None;
    }
    let mut units = vec![];
    let mut chars = text[1..text.len() - 1].chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            let unit = match chars.next()? {
                'u' => {
                    let mut unit = 0;
                    for _ in 0..4 {
                        unit = (unit << 4) | chars.next()?.to_digit(16)? as u16;
                    }
                    unit
                }
                '"' => 34,
                '\\' => 92,
                '/' => 47,
                'b' => 8,
                'f' => 12,
                'n' => 10,
                'r' => 13,
                't' => 9,
                _ => return None,
            };
            units.push(unit);
        } else {
            units.extend(c.encode_utf16(&mut [0; 2]).iter().copied());
        }
    }
    Some(units)
}

fn js_whitespace(unit: u16) -> bool {
    matches!(unit,0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff)
}
fn trim_units(units: &[u16]) -> &[u16] {
    let start = units
        .iter()
        .position(|u| !js_whitespace(*u))
        .unwrap_or(units.len());
    let end = units
        .iter()
        .rposition(|u| !js_whitespace(*u))
        .map_or(start, |i| i + 1);
    &units[start..end]
}

pub fn parse_launch_servers(text: &str) -> Vec<LaunchServerDeclaration> {
    type RawMap = std::collections::BTreeMap<String, Box<serde_json::value::RawValue>>;
    let Ok(parsed) = serde_json::from_str::<RawMap>(text.strip_prefix('\u{feff}').unwrap_or(text))
    else {
        return vec![];
    };
    let Some(configurations) = parsed.get("configurations").and_then(|raw| {
        serde_json::from_str::<Vec<Box<serde_json::value::RawValue>>>(raw.get()).ok()
    }) else {
        return vec![];
    };
    let mut seen = HashSet::new();
    let mut rows = vec![];
    for config in configurations {
        let Ok(config) = serde_json::from_str::<RawMap>(config.get()) else {
            continue;
        };
        let port = match config.get("port") {
            Some(raw) if raw.get().starts_with('"') => json_string_units(raw)
                .filter(|s| !s.is_empty() && s.len() <= 5 && s.iter().all(|u| matches!(u, 48..=57)))
                .and_then(|s| String::from_utf16(&s).ok())
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|p| *p > 0),
            Some(raw) => raw
                .get()
                .parse::<f64>()
                .ok()
                .filter(|n| n.fract() == 0.0 && *n >= 1.0 && *n <= 65535.0)
                .map(|n| n as u16),
            _ => None,
        };
        let Some(port) = port else { continue };
        if !seen.insert(port) {
            continue;
        }
        let raw = config
            .get("name")
            .and_then(|raw| json_string_units(raw))
            .unwrap_or_default();
        let raw = trim_units(&raw);
        let name = if raw.is_empty() {
            format!("Port {port}").encode_utf16().collect::<Vec<_>>()
        } else {
            raw.to_vec()
        };
        let name = JsString(
            name.into_iter()
                .filter(|u| *u >= 0x20 && *u != 0x7f)
                .take(80)
                .collect(),
        );
        let url = config
            .get("url")
            .and_then(|raw| json_string_units(raw))
            .map(|u| String::from_utf16_lossy(&u));
        rows.push(LaunchServerDeclaration {
            id: format!("launch-{port}"),
            name,
            port,
            url: launch_url(url.as_deref(), port),
            source: "launch.json",
        });
        if rows.len() == 24 {
            break;
        }
    }
    rows
}

fn launch_url(raw: Option<&str>, port: u16) -> String {
    let fallback = format!("http://localhost:{port}/");
    let Some(url) = raw.and_then(|raw| url::Url::parse(crate::js_trim(raw)).ok()) else {
        return fallback;
    };
    if !matches!(url.scheme(), "http" | "https")
        || !matches!(
            url.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
        )
        || url.port_or_known_default() != Some(port)
    {
        return fallback;
    }
    format!("{}/", url.origin().ascii_serialization())
}

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;
pub const COLLECTOR_TIMEOUT: Duration = Duration::from_secs(5);
pub const COLLECTOR_MAX_OUTPUT: usize = 4 * 1024 * 1024;
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listener {
    pub pid: u64,
    pub host: String,
    pub port: u16,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProcess {
    pub id: String,
    pub pid: u64,
    /// The project whose agent started this process (its helper's Job), when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub display_name: String,
    pub command: String,
    pub args: String,
    pub ports: Vec<u16>,
    pub addresses: Vec<Address>,
}
#[derive(Debug, Clone, Serialize)]
pub struct Address {
    pub host: String,
    pub port: u16,
    pub url: String,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inventory {
    pub ok: bool,
    pub generated_at: String,
    pub servers: Vec<ServerProcess>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
#[derive(Clone, Copy)]
pub enum Collector {
    Netstat,
    Tasklist,
}
impl Collector {
    pub fn spec(self) -> (&'static str, Vec<&'static str>) {
        match self {
            Self::Netstat => ("netstat", vec!["-ano", "-p", "tcp"]),
            Self::Tasklist => ("tasklist", vec!["/fo", "csv", "/nh"]),
        }
    }
}
pub trait Collectors: Sync {
    fn collect(&self, kind: Collector) -> Result<String, String>;
}
pub struct NativeCollectors;
impl Collectors for NativeCollectors {
    fn collect(&self, kind: Collector) -> Result<String, String> {
        let (file, args) = kind.spec();
        let output = codevalanche_process_supervisor::bounded_probe::run(
            std::process::Command::new(file).args(args),
            COLLECTOR_TIMEOUT,
            COLLECTOR_MAX_OUTPUT,
            &std::sync::atomic::AtomicBool::new(false),
        )
        .map_err(|error| format!("local_servers_{error:?}"))?;
        if !output.success {
            return Err("local_servers_command_failed".into());
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

fn decimal(text: &str) -> Option<u64> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991)
}

pub fn parse_netstat(text: &str) -> Vec<Listener> {
    let mut result = vec![];
    let mut seen = HashSet::new();
    for line in text.lines() {
        let cols: Vec<_> = line
            .split(crate::js_whitespace)
            .filter(|c| !c.is_empty())
            .collect();
        if cols.len() < 5
            || !matches!(cols[0].to_ascii_uppercase().as_str(), "TCP" | "TCPV6")
            || !matches!(cols[2], "0.0.0.0:0" | "[::]:0" | "*:0")
        {
            continue;
        }
        let Some((host, port)) = cols[1].rsplit_once(':') else {
            continue;
        };
        let host = if host.starts_with('[') && host.ends_with(']') {
            &host[1..host.len() - 1]
        } else {
            if host.contains(':') {
                continue;
            }
            host
        };
        if !matches!(host, "0.0.0.0" | "127.0.0.1" | "::" | "::1") || port.len() > 5 {
            continue;
        }
        let Some(port) = decimal(port)
            .filter(|p| *p > 0 && *p <= 65535)
            .map(|p| p as u16)
        else {
            continue;
        };
        let Some(pid) = decimal(cols[cols.len() - 1]) else {
            continue;
        };
        if seen.insert((pid, port)) {
            result.push(Listener {
                pid,
                host: host.into(),
                port,
            });
        }
    }
    result
}

fn csv_record(line: &str) -> Option<Vec<String>> {
    let mut chars = line.chars().peekable();
    let mut fields = vec![];
    let mut current = String::new();
    let mut quoted = false;
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                current.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => fields.push(std::mem::take(&mut current)),
            _ => current.push(c),
        }
    }
    if quoted {
        return None;
    }
    fields.push(current);
    Some(fields)
}

pub fn parse_tasklist(text: &str) -> BTreeMap<u64, String> {
    let mut names = BTreeMap::new();
    for line in text.lines() {
        let Some(fields) = csv_record(crate::js_trim(line)) else {
            continue;
        };
        if fields.len() < 2 || crate::js_trim(&fields[0]).is_empty() {
            continue;
        }
        if let Some(pid) = decimal(crate::js_trim(&fields[1])) {
            names
                .entry(pid)
                .or_insert_with(|| crate::js_trim(&fields[0]).into());
        }
    }
    names
}

pub fn build_processes(
    listeners: &[Listener],
    names: &BTreeMap<u64, String>,
    exclude_pids: &[u64],
    exclude_ports: &[u16],
) -> Vec<ServerProcess> {
    let mut groups: BTreeMap<u64, Vec<&Listener>> = BTreeMap::new();
    for listener in listeners {
        if listener.pid == 0 || listener.pid == 4 || exclude_pids.contains(&listener.pid) {
            continue;
        }
        groups.entry(listener.pid).or_default().push(listener);
    }
    let mut processes = vec![];
    for (pid, mut group) in groups {
        group.sort_by_key(|l| l.port);
        let mut ports: Vec<u16> = group.iter().map(|l| l.port).collect();
        ports.dedup();
        if ports.iter().all(|p| exclude_ports.contains(p)) {
            continue;
        }
        let command = names.get(&pid).cloned().unwrap_or_default();
        let display_name = if command.is_empty() {
            format!("pid {pid}")
        } else {
            match command.rfind('.') {
                Some(index) if index > 0 => command[..index].into(),
                _ => command.clone(),
            }
        };
        let mut seen = HashSet::new();
        let addresses = group
            .into_iter()
            .filter(|l| seen.insert((l.host.clone(), l.port)))
            .map(|l| Address {
                host: l.host.clone(),
                port: l.port,
                url: format!(
                    "http://{}:{}/",
                    if l.host.contains(':') {
                        "[::1]"
                    } else {
                        "127.0.0.1"
                    },
                    l.port
                ),
            })
            .collect();
        processes.push(ServerProcess {
            id: format!("local-server-{pid}"),
            pid,
            workspace_id: None,
            display_name,
            command,
            args: String::new(),
            ports,
            addresses,
        });
    }
    processes.sort_by_key(|p| (p.ports[0], p.pid));
    processes
}

pub fn bound_error(error: &str) -> String {
    let first = error.lines().next().unwrap_or("");
    let paths =
        regex::Regex::new(r#"[A-Za-z]:[\\/][^\s"']*|\\\\[^\s"']+"#).expect("constant regex");
    let scrubbed = paths.replace_all(first, "<path>");
    let bounded: String = crate::js_trim(&scrubbed).chars().take(200).collect();
    if bounded.is_empty() {
        "local_servers_failed".into()
    } else {
        bounded
    }
}

pub fn list_processes(
    collectors: &dyn Collectors,
    pids: &[u64],
    exclude_pids: &[u64],
    exclude_ports: &[u16],
) -> Inventory {
    let mut result = Inventory {
        ok: true,
        generated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        servers: vec![],
        error: None,
    };
    if !cfg!(windows) {
        result.ok = false;
        result.error = Some("unsupported_platform".into());
        return result;
    }
    let pids: HashSet<u64> = pids
        .iter()
        .copied()
        .filter(|p| *p > 0 && *p <= 9_007_199_254_740_991)
        .collect();
    if pids.is_empty() {
        return result;
    }
    let collected = std::thread::scope(|scope| {
        let netstat = scope.spawn(|| collectors.collect(Collector::Netstat));
        let tasklist = scope.spawn(|| collectors.collect(Collector::Tasklist));
        let left = netstat
            .join()
            .unwrap_or_else(|_| Err("local_servers_failed".into()));
        let right = tasklist
            .join()
            .unwrap_or_else(|_| Err("local_servers_failed".into()));
        Ok::<_, String>((left?, right?))
    });
    match collected {
        Ok((netstat, tasklist)) => {
            result.servers = build_processes(
                &parse_netstat(&netstat)
                    .into_iter()
                    .filter(|l| pids.contains(&l.pid))
                    .collect::<Vec<_>>(),
                &parse_tasklist(&tasklist),
                exclude_pids,
                exclude_ports,
            )
        }
        Err(error) => {
            result.ok = false;
            result.error = Some(bound_error(&error));
        }
    }
    result
}
/// Read the native preview registry fresh for this admitted tenant. Only live
/// starting/running child PIDs recorded by the spawn owner are authoritative;
/// an OS scan, command name, root path, or persisted PID list is not provenance.
pub trait PreviewPidSource: Sync {
    fn authoritative_preview_pids(&self, tenant: &str) -> Result<Vec<u64>, String>;
}
/// Resolve a published workspace through the native project registry with the
/// same admitted tenant. Unknown, foreign, or unavailable roots return Err.
pub trait WorkspaceRegistry: Sync {
    fn workspace_root(&self, tenant: &str, id: &str) -> Result<PathBuf, String>;
    /// DRUM-ZI 28 Nov 2026: the ports the processes of the agents working in
    /// `root` listen on, as their contained helpers read them from their own
    /// Jobs. Membership of the agent's Job is the provenance; never a scan.
    fn agent_listeners(&self, _root: &std::path::Path) -> Vec<AgentListener> {
        Vec::new()
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentListener {
    pub pid: u64,
    pub port: u16,
    pub ipv6: bool,
}
/// The agent's listening processes as server rows of `workspace_id`, other
/// than the pids already listed.
pub fn agent_servers(
    collectors: &dyn Collectors,
    listeners: &[AgentListener],
    workspace_id: &str,
    listed: &[u64],
) -> Vec<ServerProcess> {
    if listeners.is_empty() {
        return Vec::new();
    }
    let rows: Vec<Listener> = listeners
        .iter()
        .map(|row| Listener {
            pid: row.pid,
            host: if row.ipv6 { "::1".into() } else { "127.0.0.1".into() },
            port: row.port,
        })
        .collect();
    let names = collectors
        .collect(Collector::Tasklist)
        .map(|text| parse_tasklist(&text))
        .unwrap_or_default();
    let mut servers = build_processes(&rows, &names, listed, &[]);
    for server in &mut servers {
        server.workspace_id = Some(workspace_id.to_owned());
    }
    servers
}
pub struct LocalServersDomain<'a> {
    pub pids: &'a dyn PreviewPidSource,
    pub workspaces: &'a dyn WorkspaceRegistry,
    pub collectors: &'a dyn Collectors,
}
impl LocalServersDomain<'_> {
    /// `tenant` comes from the admitted native session, never from query input.
    pub fn get(&self, tenant: &str, query: &str) -> crate::HttpReply {
        let pids = self
            .pids
            .authoritative_preview_pids(tenant)
            .unwrap_or_default();
        let mut inventory = list_processes(self.collectors, &pids, &[], &[]);
        let mut launch_servers = None;
        if let Some((_, id)) =
            url::form_urlencoded::parse(query.as_bytes()).find(|(key, _)| key == "workspaceId")
            && id.encode_utf16().count() <= 512
            && !crate::js_trim(&id).is_empty()
        {
            let id = crate::js_trim(&id);
            let root = self.workspaces.workspace_root(tenant, id).ok();
            launch_servers = Some(root.as_deref().map(list_launch_servers).unwrap_or_default());
            if let Some(root) = root.filter(|_| inventory.ok) {
                let listed: Vec<u64> = inventory.servers.iter().map(|server| server.pid).collect();
                let agent = agent_servers(self.collectors, &self.workspaces.agent_listeners(&root), id, &listed);
                inventory.servers.extend(agent);
            }
        }
        Self::reply(inventory, launch_servers)
    }

    fn reply(inventory: Inventory, launch_servers: Option<Vec<LaunchServer>>) -> crate::HttpReply {
        // Keep the original flattened Serde form as the byte-for-byte oracle.
        #[cfg(test)]
        #[derive(Serialize)]
        struct Payload {
            #[serde(flatten)]
            inventory: Inventory,
            #[serde(rename = "launchServers", skip_serializing_if = "Option::is_none")]
            launch_servers: Option<Vec<LaunchServer>>,
        }
        let response = reply::send(&inventory, launch_servers.as_deref());
        #[cfg(test)]
        if !reply::mutating() {
            let original = serde_json::to_vec(&Payload { inventory, launch_servers }).unwrap();
            assert_eq!(response.body_bytes(), original);
        }
        response
    }
}

pub fn probe_loopback(port: u16) -> Option<bool> {
    match std::net::TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(400),
    ) {
        Ok(stream) => {
            drop(stream);
            Some(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => Some(false),
        Err(_) => None,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LaunchServer {
    #[serde(flatten)]
    pub declaration: LaunchServerDeclaration,
    pub running: bool,
}

pub fn list_launch_servers(root: &std::path::Path) -> Vec<LaunchServer> {
    let Ok(bytes) = std::fs::read(root.join(".claude").join("launch.json")) else {
        return vec![];
    };
    let rows = parse_launch_servers(&String::from_utf8_lossy(&bytes));
    std::thread::scope(|scope| {
        let handles: Vec<_> = rows
            .into_iter()
            .map(|row| {
                scope.spawn(move || {
                    let running = probe_loopback(row.port) == Some(true);
                    LaunchServer {
                        declaration: row,
                        running,
                    }
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    })
}

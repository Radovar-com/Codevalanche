//! Console client of the existing native terminal door. Project, conversation
//! and running-agent operations retain their respective domain owners.
use codevalanche_settings_domain::{SettingsEnvironment, SettingsStore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    net::{IpAddr, SocketAddr, TcpStream},
    path::Path,
    time::Duration,
};
use url::Url;

#[derive(Debug, Clone, Copy)]
pub enum Failure {
    Stopped,
    Auth,
    Failed,
    Usage,
    ListFirst,
}
impl Failure {
    fn key(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Auth => "auth",
            Self::Failed => "failed",
            Self::Usage => "usage",
            Self::ListFirst => "listFirst",
        }
    }
}
pub fn message(locale: &str, key: &str) -> String {
    let messages: Value = serde_json::from_str(include_str!(
        "../../../../lib/desktop/terminal/messages.json"
    ))
    .expect("embedded terminal messages");
    let bundles = messages.as_object().expect("terminal bundles");
    let language = bundles
        .keys()
        .find(|language| language.eq_ignore_ascii_case(locale))
        .map(String::as_str)
        .or_else(|| {
            locale
                .split('-')
                .next()
                .filter(|language| bundles.contains_key(*language))
        })
        .unwrap_or("en");
    messages[language][key]
        .as_str()
        .or_else(|| messages["en"][key].as_str())
        .unwrap_or("")
        .to_owned()
}
pub fn error_message(locale: &str, failure: Failure) -> String {
    message(locale, failure.key())
}
pub fn locale(profile: &Path, system: &str) -> String {
    let explicit = std::env::var("CODEVALANCHE_DESKTOP_SETTINGS_PATH").ok();
    locale_with_settings_path(profile, explicit.as_deref(), system)
}

fn locale_with_settings_path(profile: &Path, explicit: Option<&str>, system: &str) -> String {
    let profile = std::path::absolute(profile).unwrap_or_else(|_| profile.to_path_buf());
    let mut environment = SettingsEnvironment::user_data(profile);
    if let Some(path) = explicit {
        environment
            .values
            .insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), path.into());
    }
    SettingsStore::new(environment)
        .shell_ui_locale_compat()
        .unwrap_or_else(|| system.to_owned())
}
struct Session {
    origin: String,
    proxy: Url,
    token: String,
}
fn local_origin(raw: &str, exact: bool) -> Result<Url, Failure> {
    let url = Url::parse(raw).map_err(|_| Failure::Auth)?;
    let loopback = url
        .host_str()
        .and_then(|host| host.parse::<std::net::Ipv4Addr>().ok())
        .is_some_and(|ip| ip.is_loopback() && (!exact || ip.octets() == [127, 0, 0, 1]));
    if url.scheme() != "http"
        || !loopback
        || url.port().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Failure::Auth);
    }
    Ok(url)
}
fn session(profile: &Path) -> Result<Session, Failure> {
    let value: Value = serde_json::from_slice(
        &fs::read(profile.join("auth/terminal-session.json")).map_err(|_| Failure::Stopped)?,
    )
    .map_err(|_| Failure::Stopped)?;
    let token = value["token"]
        .as_str()
        .filter(|token| {
            token.len() == 64
                && token
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or(Failure::Auth)?
        .to_owned();
    let origin = value["origin"].as_str().ok_or(Failure::Auth)?.to_owned();
    local_origin(&origin, true)?;
    let proxy = local_origin(value["proxyOrigin"].as_str().ok_or(Failure::Auth)?, false)?;
    Ok(Session {
        origin,
        proxy,
        token,
    })
}
fn request(session: &Session, route: &str, body: Option<&Value>) -> Result<Value, Failure> {
    let bytes = body
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|_| Failure::Failed)?
        .unwrap_or_default();
    let (status, body) = exchange(
        &session.proxy,
        if body.is_some() { "POST" } else { "GET" },
        &format!("/__codevalanche/terminal/{route}"),
        &session.token,
        &bytes,
        true,
    )
    .map_err(|error| match error {
        ExchangeError::Unreachable => Failure::Stopped,
        ExchangeError::Malformed | ExchangeError::TooLarge => Failure::Failed,
    })?;
    if status == 401 || status == 403 {
        return Err(Failure::Auth);
    }
    if !(200..300).contains(&status) {
        return Err(Failure::Failed);
    }
    let value: Value =
        serde_json::from_slice(&body.map_err(|_| Failure::Failed)?).map_err(|_| Failure::Failed)?;
    if value["ok"] != true {
        return Err(Failure::Failed);
    }
    Ok(value)
}

/// Why a loopback exchange with the terminal door produced no answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExchangeError {
    /// Connecting, writing or reading failed or timed out.
    Unreachable,
    /// The answer's framing could not be read.
    Malformed,
    /// More than 4 MiB of body.
    TooLarge,
}
/// One bounded HTTP/1.1 exchange with the proxy at `proxy` (a validated
/// loopback origin): 8 seconds per connect/read/write, at most 4 MiB of body,
/// no redirect followed. The status is returned with the body's own result,
/// so a caller can judge the status before the body's framing. `frame_empty`
/// sends `Content-Type`/`Content-Length` for an empty body too.
pub fn exchange(
    proxy: &Url,
    method: &str,
    target: &str,
    token: &str,
    body: &[u8],
    frame_empty: bool,
) -> Result<(u16, Result<Vec<u8>, ExchangeError>), ExchangeError> {
    let ip: IpAddr = proxy
        .host_str()
        .ok_or(ExchangeError::Unreachable)?
        .parse()
        .map_err(|_| ExchangeError::Unreachable)?;
    let port = proxy.port().ok_or(ExchangeError::Unreachable)?;
    if target.contains(['\r', '\n'])
        || token.contains(['\r', '\n'])
        || method.contains(['\r', '\n', ' '])
    {
        return Err(ExchangeError::Malformed);
    }
    let timeout = Duration::from_secs(8);
    let mut socket = TcpStream::connect_timeout(&SocketAddr::new(ip, port), timeout)
        .map_err(|_| ExchangeError::Unreachable)?;
    socket
        .set_read_timeout(Some(timeout))
        .map_err(|_| ExchangeError::Unreachable)?;
    socket
        .set_write_timeout(Some(timeout))
        .map_err(|_| ExchangeError::Unreachable)?;
    let framing = if frame_empty || !body.is_empty() {
        format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        )
    } else if method == "GET" {
        String::new()
    } else {
        "Content-Length: 0\r\n".into()
    };
    let header=format!("{method} {target} HTTP/1.1\r\nHost: {}:{port}\r\nx-codevalanche-desktop-launch-token: {token}\r\nConnection: close\r\n{framing}\r\n",ip);
    socket
        .write_all(header.as_bytes())
        .and_then(|_| socket.write_all(body))
        .map_err(|_| ExchangeError::Unreachable)?;
    let mut response = Vec::new();
    socket
        .take(4 * 1024 * 1024 + 65_537)
        .read_to_end(&mut response)
        .map_err(|_| ExchangeError::Unreachable)?;
    if response.len() > 4 * 1024 * 1024 + 65_536 {
        return Err(ExchangeError::TooLarge);
    }
    let separator = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or(ExchangeError::Malformed)?;
    if separator > 65_536 {
        return Err(ExchangeError::Malformed);
    }
    let header =
        std::str::from_utf8(&response[..separator]).map_err(|_| ExchangeError::Malformed)?;
    let status = header
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or(ExchangeError::Malformed)?;
    Ok((status, framed_body(header, &response[separator + 4..])))
}
fn framed_body(header: &str, raw: &[u8]) -> Result<Vec<u8>, ExchangeError> {
    let mut body = raw.to_vec();
    let lengths: Vec<_> = header
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case("content-length")
                .then_some(value.trim())
        })
        .collect();
    if lengths.len() > 1 {
        return Err(ExchangeError::Malformed);
    }
    if let Some(length) = lengths.first() {
        if length.is_empty()
            || !length.bytes().all(|byte| byte.is_ascii_digit())
            || length.parse::<usize>().ok() != Some(body.len())
        {
            return Err(ExchangeError::Malformed);
        }
    }
    if header.lines().any(|line| {
        line.split_once(':').is_some_and(|(key, value)| {
            key.eq_ignore_ascii_case("transfer-encoding")
                && value.trim().eq_ignore_ascii_case("chunked")
        })
    }) {
        body = unchunk(&body).map_err(|_| ExchangeError::Malformed)?;
    }
    if body.len() > 4 * 1024 * 1024 {
        return Err(ExchangeError::TooLarge);
    }
    Ok(body)
}
fn unchunk(mut bytes: &[u8]) -> Result<Vec<u8>, Failure> {
    let mut output = Vec::new();
    loop {
        let end = bytes
            .windows(2)
            .position(|window| window == b"\r\n")
            .ok_or(Failure::Failed)?;
        let size = std::str::from_utf8(&bytes[..end])
            .ok()
            .and_then(|line| usize::from_str_radix(line.split(';').next()?.trim(), 16).ok())
            .ok_or(Failure::Failed)?;
        bytes = &bytes[end + 2..];
        if size == 0 {
            return Ok(output);
        }
        if size > 4 * 1024 * 1024 - output.len()
            || bytes.len() < size + 2
            || &bytes[size..size + 2] != b"\r\n"
        {
            return Err(Failure::Failed);
        }
        output.extend_from_slice(&bytes[..size]);
        bytes = &bytes[size + 2..];
    }
}
fn array(value: &Value, key: &str) -> Result<Vec<Value>, Failure> {
    value[key].as_array().cloned().ok_or(Failure::Failed)
}
fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}
fn clean(text: &str) -> String {
    use unicode_general_category::{get_general_category as category, GeneralCategory::*};
    let text: String = text
        .chars()
        .map(|ch| {
            if matches!(
                category(ch),
                Control | Format | LineSeparator | ParagraphSeparator
            ) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    String::from_utf16_lossy(&text.encode_utf16().take(160).collect::<Vec<_>>())
}
fn date(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|date| date.timestamp_millis())
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
                .map(|date| date.and_utc().timestamp_millis())
        })
}

pub fn run(profile: &Path, args: &[String], cwd: &Path, language: &str) -> Result<String, Failure> {
    let command = args.first().map(String::as_str).ok_or(Failure::Usage)?;
    let valid = match command {
        "status" | "list" => args.len() == 1,
        "new" => {
            args.len() == 2
                && !args[1].trim().is_empty()
                && args[1].encode_utf16().count() <= 100_000
        }
        "open" => {
            args.len() == 2
                && args[1].len() <= 3
                && !args[1].starts_with('0')
                && args[1].bytes().all(|byte| byte.is_ascii_digit())
                && args[1].parse::<usize>().is_ok_and(|index| index > 0)
        }
        _ => false,
    };
    if !valid {
        return Err(Failure::Usage);
    }
    let session = session(profile)?;
    let api = |route: &str, body: Option<&Value>| request(&session, &format!("api{route}"), body);
    let open = |body: &Value| request(&session, "open", Some(body));
    match command {
        "status" => {
            let runs = array(&api("/codevalanche-desktop/agent/running", None)?, "runs")?;
            let live: HashSet<_> = runs
                .iter()
                .filter(|run| run["liveness"] == "live")
                .map(|run| {
                    (
                        run["workspaceId"].to_string(),
                        run["conversationId"].to_string(),
                    )
                })
                .collect();
            Ok(format!(
                "{} {} {}\n",
                message(language, "running"),
                message(language, "active"),
                live.len()
            ))
        }
        "list" => {
            let workspaces = array(&api("/codevalanche/workspaces", None)?, "workspaces")?;
            let runs = array(&api("/codevalanche-desktop/agent/running", None)?, "runs")?;
            let mut rows = Vec::new();
            for workspace in workspaces {
                let id = workspace["id"].as_str().ok_or(Failure::Failed)?;
                for row in array(
                    &api(
                        &format!("/codevalanche/workspaces/{}/conversations", encode(id)),
                        None,
                    )?,
                    "conversations",
                )? {
                    let running = runs.iter().find(|run| {
                        run["workspaceId"] == workspace["id"] && run["conversationId"] == row["id"]
                    });
                    let state = running.map_or("inactive", |run| {
                        if run["liveness"] == "stale" {
                            "stale"
                        } else if run.get("needsAttention").is_some_and(|value| {
                            value != &Value::Null
                                && value != &Value::Bool(false)
                                && value != &json!("")
                        }) || run["status"]
                            .as_str()
                            .is_some_and(|status| status.starts_with("waiting_"))
                        {
                            "waiting"
                        } else if run["status"] == "cancel_requested" {
                            "stopping"
                        } else if run["liveness"] == "live"
                            && matches!(
                                run["status"].as_str(),
                                Some("running" | "running_external_agent")
                            )
                        {
                            "working"
                        } else {
                            "unknown"
                        }
                    });
                    let mut saved =
                        json!({"workspaceId":id,"conversationId":row["id"],"state":state});
                    for field in ["title", "updatedAt"] {
                        if let Some(value) = row.get(field) {
                            saved[field] = value.clone();
                        }
                    }
                    rows.push(saved);
                }
            }
            let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
                .map_err(|_| Failure::Failed)?;
            rows.sort_by(|a, b| {
                match (
                    date(a["updatedAt"].as_str().unwrap_or("")),
                    date(b["updatedAt"].as_str().unwrap_or("")),
                ) {
                    (Some(a), Some(b)) => b.cmp(&a),
                    _ => collator.compare(
                        b["updatedAt"].as_str().unwrap_or(""),
                        a["updatedAt"].as_str().unwrap_or(""),
                    ),
                }
                .then_with(|| {
                    collator.compare(
                        a["conversationId"].as_str().unwrap_or(""),
                        b["conversationId"].as_str().unwrap_or(""),
                    )
                })
            });
            rows.truncate(20);
            let saved = json!({"origin":session.origin,"fingerprint":format!("{:x}",Sha256::digest(session.token.as_bytes())),"rows":rows});
            private_write(
                &profile.join("terminal-list.json"),
                &serde_json::to_vec(&saved).map_err(|_| Failure::Failed)?,
            )
            .map_err(|_| Failure::Failed)?;
            if rows.is_empty() {
                return Ok(format!("{}\n", message(language, "empty")));
            }
            Ok(rows
                .iter()
                .enumerate()
                .map(|(index, row)| {
                    format!(
                        "{}. {} — {}\n",
                        index + 1,
                        clean(row["title"].as_str().unwrap_or("")),
                        message(language, row["state"].as_str().unwrap_or("unknown"))
                    )
                })
                .collect())
        }
        "open" => {
            let saved: Value = serde_json::from_slice(
                &fs::read(profile.join("terminal-list.json")).map_err(|_| Failure::ListFirst)?,
            )
            .map_err(|_| Failure::ListFirst)?;
            let index = args[1].parse::<usize>().map_err(|_| Failure::Usage)? - 1;
            if saved["origin"] != session.origin
                || saved["fingerprint"] != format!("{:x}", Sha256::digest(session.token.as_bytes()))
            {
                return Err(Failure::ListFirst);
            }
            let row = saved["rows"]
                .as_array()
                .and_then(|rows| rows.get(index))
                .ok_or(Failure::ListFirst)?;
            let workspace = row["workspaceId"].as_str().ok_or(Failure::Failed)?;
            let conversation = row["conversationId"].as_str().ok_or(Failure::Failed)?;
            let verified = api(
                &format!(
                    "/codevalanche/workspaces/{}/conversations/{}",
                    encode(workspace),
                    encode(conversation)
                ),
                None,
            )?;
            if verified["conversation"]["id"] != conversation {
                return Err(Failure::Failed);
            }
            open(&json!({"workspaceId":workspace,"conversationId":conversation}))?;
            Ok(format!("{}\n", message(language, "opened")))
        }
        "new" => {
            let cwd = fs::canonicalize(cwd).map_err(|_| Failure::Failed)?;
            let cwd_text = cwd
                .to_string_lossy()
                .trim_start_matches("\\\\?\\")
                .to_owned();
            let workspaces = array(&api("/codevalanche/workspaces", None)?, "workspaces")?;
            let workspace = workspaces.into_iter().find(|row| {
                row["rootDir"].as_str().is_some_and(|root| {
                    codevalanche_platform_core::same_path_text(root, &cwd_text)
                })
            });
            let workspace=match workspace{Some(workspace)=>workspace,None=>api("/codevalanche/workspaces",Some(&json!({"name":cwd.file_name().map(|name|name.to_string_lossy().to_string()).unwrap_or_else(||"Codevalanche".into()),"rootDir":cwd_text,"fidelityMode":"close"})))?["workspace"].clone()};
            let workspace = workspace["id"].as_str().ok_or(Failure::Failed)?;
            let conversation = api(
                &format!(
                    "/codevalanche/workspaces/{}/conversations",
                    encode(workspace)
                ),
                Some(&json!({"initialPrompt":args[1]})),
            )?;
            let conversation = conversation["conversation"]["id"]
                .as_str()
                .ok_or(Failure::Failed)?;
            open(&json!({"workspaceId":workspace,"conversationId":conversation,"text":args[1]}))?;
            Ok(format!("{}\n", message(language, "created")))
        }
        _ => Err(Failure::Usage),
    }
}

pub fn private_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use codevalanche_fs_journal::{atomic::{replace_writable_file_with, AtomicWriteOptions}, FsLimits};
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("private path unavailable"))?;
    fs::create_dir_all(parent)?;
    crate::private_acl::secure_private_path(parent, true)
        .map_err(|_| std::io::Error::other("private directory unavailable"))?;
    let options = AtomicWriteOptions {
        temp_prefix: ".terminal-".into(),
        ..AtomicWriteOptions::durable()
    };
    replace_writable_file_with(path, bytes, &options, &FsLimits::DEFAULT, |temporary| {
        crate::private_acl::secure_private_path(temporary, false)
            .map(|_| ())
            .map_err(|_| std::io::Error::other("private file unavailable"))
    }).map_err(std::io::Error::other)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_keeps_legacy_documents_and_refuses_unknown_schemas() {
        let fixture = tempfile::tempdir().expect("terminal fixture");
        let profile = fixture.path().join("profile");
        fs::create_dir(&profile).expect("fixture profile");
        fs::write(
            profile.join("settings.json"),
            br#"{"localization":{"uiLocale":"ro"}}"#,
        )
        .expect("legacy profile settings");
        assert_eq!(locale_with_settings_path(&profile, None, "en"), "ro");

        let explicit = fixture.path().join("selected.json");
        let explicit_path = explicit.to_str().expect("synthetic path is UTF-8");
        fs::write(&explicit, br#"{"localization":{"uiLocale":" de "}}"#)
            .expect("legacy explicit settings");
        assert_eq!(
            locale_with_settings_path(&profile, Some(explicit_path), "en"),
            "de"
        );

        fs::write(
            &explicit,
            br#"{"schemaVersion":"999.0.0","providers":[],"localization":{"uiLocale":"de"}}"#,
        )
        .expect("unknown settings schema");
        assert_eq!(
            locale_with_settings_path(&profile, Some(explicit_path), "en"),
            "en"
        );
    }
}

#[cfg(test)]
#[test]
fn p12_terminal_list_survives_a_busy_reader_and_keeps_its_attributes() {
    use codevalanche_platform_core as platform;
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("terminal-list.json");
    let mut previous = platform::create_hidden(&path).unwrap();
    previous.write_all(br#"{"rows":[1]}"#).unwrap();
    drop(previous);
    let read = platform::read_without_delete(&path).unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(350));
        drop(read);
    });
    let saved = private_write(&path, br#"{"rows":[2]}"#);
    release.join().unwrap();
    saved.unwrap();
    assert_eq!(fs::read(&path).unwrap(), br#"{"rows":[2]}"#);
    assert_eq!(platform::hidden_attribute(&std::fs::metadata(&path).unwrap()), platform::WINDOWS.then_some(true));
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
}

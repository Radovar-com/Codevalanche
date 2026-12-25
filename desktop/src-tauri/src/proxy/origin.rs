//! ONE STUDIO ORIGIN PER INSTALLATION (live register #30; owner decision,
//! 10 Oct 2026, option A).
//!
//! WHAT WAS WRONG. The proxy bound a new random `127.a.b.c` on a new ephemeral
//! port at every launch, and that pair IS the origin WebView2 loads. The engine
//! keys `localStorage`, `sessionStorage` and IndexedDB by origin, so every
//! restart opened the Studio on empty storage: composer attachments and drafts,
//! unsaved editor buffers, the unsynced-message outbox, the composer's restored
//! model selection. On 9 Oct the main profile held 346 dead origins, one per
//! launch.
//!
//! WHAT THE RANDOM ORIGIN PROTECTED, AND WHERE EACH PART LIVES NOW.
//!
//! 1. Authentication never came from the address. A request is served only
//!    with this launch's `HttpOnly` + `SameSite=Strict` client cookie (minted by
//!    the one-shot bootstrap query) or the host-only capability header, and the
//!    sidecar also requires the launch token the proxy injects. All of them are
//!    still drawn fresh on every launch in [`super::AuthenticatedProxy::start`],
//!    so a previous launch's cookie or bootstrap URL opens nothing on the same
//!    origin (`tests/proxy_transport.rs`).
//! 2. The HOST keeps the Studio apart from every other loopback web server.
//!    Cookies are host-scoped and port-blind, and `SameSite` counts
//!    `127.0.0.1:3000` and `127.0.0.1:<proxy>` as one site, so on 127.0.0.1 a
//!    project's dev server or the workspace preview would be sent the Studio's
//!    cookie. The host is still a random `127.a.b.c` from the same generator,
//!    never 127.0.0.1 and never `localhost`; it is drawn once per installation
//!    instead of once per launch.
//! 3. Nothing off this machine can name it: the pair is random per installation
//!    and is kept in the user's own profile. A process of the same user could
//!    always read it from `main.log` (`boot.proxy.ready`), and knowing it grants
//!    nothing without the per-launch credentials (1).
//!
//! THE RECORD is `<profile>/webview2/main-studio-origin.json`, beside the
//! browser profile whose storage it keys, so the two are cleared together. It
//! is tried first on each launch and written only when an origin is minted.
//!
//! WHEN THE RECORDED ADDRESS CANNOT BE BOUND (another program holds the port,
//! or Windows reserved it), the shell uses a separate fallback record when
//! there is a Studio data directory. Each launch tries the original first.
//! The alternate origin has its own storage and is reused during conflicts.
//! Without a browser store there is no data to recover and the move sticks.
//! Minted ports come from [`MINTED_PORTS`], below the Windows
//! dynamic range (49152+), where ephemeral ports and the Hyper-V/WinNAT
//! reservations that move between reboots live.

use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener};
use std::ops::RangeInclusive;
use std::path::{Path, PathBuf};

use rand::{thread_rng, Rng, RngCore};
use serde::{Deserialize, Serialize};

use super::ProxyError;

const RECORD_SCHEMA: &str = "codevalanche.desktop.studio-origin@1";

/// The record's file name, inside `<profile>/webview2/`.
pub const ORIGIN_RECORD_FILE: &str = "main-studio-origin.json";

/// Where a minted origin's port is drawn from.
pub const MINTED_PORTS: RangeInclusive<u16> = 20_000..=44_999;

const BIND_ATTEMPTS: usize = 16;

/// This installation's origin record, beside the Studio's WebView2 profile
/// (`crate::window::webview_data_directory`).
pub fn studio_origin_record(user_data_path: &Path) -> PathBuf {
    user_data_path.join("webview2").join(ORIGIN_RECORD_FILE)
}

/// Where the origin this launch serves came from. Logged on `boot.proxy.ready`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OriginSource {
    /// No record: an origin for this launch only (tests, tools).
    PerLaunch,
    /// The installation's recorded origin.
    Recorded,
    /// There was no usable record (first launch, or a record this shell would
    /// not have written); a new origin was minted and recorded.
    Minted,
    /// The recorded origins were busy, so this launch uses a new address.
    Rehomed,
}

impl OriginSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PerLaunch => "per-launch",
            Self::Recorded => "recorded",
            Self::Minted => "minted",
            Self::Rehomed => "rehomed",
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct OriginRecord {
    schema: String,
    address: Ipv4Addr,
    port: u16,
}

/// The bound listener and the address the origin is spelled from.
pub(super) struct BoundOrigin {
    pub listener: TcpListener,
    pub address: SocketAddrV4,
    pub source: OriginSource,
}

/// Bind the listener the Studio origin is served from.
pub(super) fn bind_studio_listener(record: Option<&Path>) -> Result<BoundOrigin, ProxyError> {
    let Some(record) = record else {
        let (listener, address) = bind_fresh(|| 0)?;
        return Ok(BoundOrigin {
            listener,
            address,
            source: OriginSource::PerLaunch,
        });
    };
    let mut target = record.to_path_buf();
    let mut source = OriginSource::Minted;
    let mut remaining = BIND_ATTEMPTS;
    while remaining > 0 {
        let address = match read_record(&target) {
            Ok(address) => address,
            Err(RecordState::Missing) => break,
            Err(RecordState::Unusable(reason)) => {
                crate::shell_log!(Warn, "studio_origin_record_unusable:{reason}");
                break;
            }
        };
        match TcpListener::bind(address) {
            Ok(listener) => {
                return Ok(BoundOrigin {
                    listener,
                    address,
                    source: OriginSource::Recorded,
                });
            }
            Err(error) => {
                crate::shell_log!(Warn, "studio_origin_rehomed:{address}:{error}");
                source = OriginSource::Rehomed;
            }
        }
        // Only a missing browser directory proves there is no store to keep.
        // On an uncertain read preserve both copies of the old address.
        if target == record && record.parent().is_some_and(|parent| {
            matches!(parent.join(crate::MAIN_STUDIO_LABEL).try_exists(), Ok(false))
        }) {
            break;
        }
        remaining -= 1;
        target = record.with_file_name(format!(
            "main-studio-origin-{}-{}.json", address.ip(), address.port()
        ));
    }
    let (listener, address) = bind_fresh(|| thread_rng().gen_range(MINTED_PORTS))?;
    // A chain of unavailable fallback addresses must not displace a saved one.
    if remaining == 0 {
        crate::shell_log!(Warn, "studio_origin_fallback_limit");
    } else if let Err(error) = write_record(&target, address) {
        // This launch is served all the same; the next one mints again.
        crate::shell_log!(Warn, "studio_origin_record_unwritable:{error}");
    }
    Ok(BoundOrigin {
        listener,
        address,
        source,
    })
}

/// A random host, never 127.0.0.1: no octet after the first is 0 or 255.
fn random_loopback_host() -> Ipv4Addr {
    let mut octets = [0_u8; 3];
    thread_rng().fill_bytes(&mut octets);
    Ipv4Addr::new(
        127,
        1 + octets[0] % 254,
        1 + octets[1] % 254,
        1 + octets[2] % 254,
    )
}

fn is_minted_host(address: Ipv4Addr) -> bool {
    let [first, rest @ ..] = address.octets();
    first == 127 && rest.iter().all(|octet| (1..=254).contains(octet))
}

fn bind_fresh(port: impl Fn() -> u16) -> Result<(TcpListener, SocketAddrV4), ProxyError> {
    for _ in 0..BIND_ATTEMPTS {
        let Ok(listener) = TcpListener::bind(SocketAddrV4::new(random_loopback_host(), port()))
        else {
            continue;
        };
        match listener.local_addr() {
            Ok(SocketAddr::V4(address)) => return Ok((listener, address)),
            Ok(SocketAddr::V6(_)) => continue,
            Err(error) => return Err(ProxyError::Bind(error.to_string())),
        }
    }
    Err(ProxyError::Bind("random_loopback_unavailable".into()))
}

enum RecordState {
    Missing,
    Unusable(&'static str),
}

/// Only an address this shell could have minted is trusted: a record naming
/// 127.0.0.1 would share the Studio's cookies with every local dev server.
fn read_record(path: &Path) -> Result<SocketAddrV4, RecordState> {
    match read_one_record(path) {
        Ok(address) => Ok(address),
        // The main record is gone or damaged: the synced copy keeps the origin.
        Err(state) => read_one_record(&backup_record(path)).map_err(|_| state),
    }
}

fn read_one_record(path: &Path) -> Result<SocketAddrV4, RecordState> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(RecordState::Missing),
        Err(_) => return Err(RecordState::Unusable("unreadable")),
    };
    let record: OriginRecord =
        serde_json::from_slice(&bytes).map_err(|_| RecordState::Unusable("malformed"))?;
    if record.schema != RECORD_SCHEMA {
        return Err(RecordState::Unusable("schema"));
    }
    if !is_minted_host(record.address) || record.port < 1024 {
        return Err(RecordState::Unusable("address"));
    }
    Ok(SocketAddrV4::new(record.address, record.port))
}

/// Written whole, through a temporary file and a rename, so a crash mid-write
/// leaves the previous record rather than half a file.
fn write_record(path: &Path, address: SocketAddrV4) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "origin record parent missing")
    })?;
    std::fs::create_dir_all(parent)?;
    let record = OriginRecord {
        schema: RECORD_SCHEMA.into(),
        address: *address.ip(),
        port: address.port(),
    };
    let mut bytes = serde_json::to_vec_pretty(&record)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    bytes.push(b'\n');
    replace_synced(path, &bytes)?;
    // A second copy (update risk 9, audit 8 Nov 2026): the Studio origin is
    // the key of the web view's own storage, so a record lost to a power cut
    // would move the Studio to a new origin and leave everything the page kept
    // behind. A torn or emptied record is read back from this copy.
    replace_synced(&backup_record(path), &bytes)
}

fn backup_record(path: &Path) -> std::path::PathBuf {
    path.with_extension("json.bak")
}

fn replace_synced(path: &Path, bytes: &[u8]) -> io::Result<()> {
    codevalanche_fs_journal::atomic::replace_file(path, bytes).map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy::cookies::{SessionAuthority, SessionCookieJar};
    use crate::proxy::{host_capability_for_origin, AuthenticatedProxy, ProxyConfig};
    use std::sync::Arc;

    fn written(path: &Path, body: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    fn recorded(path: &Path) -> SocketAddrV4 {
        read_record(path).unwrap_or_else(|_| panic!("no usable record at {}", path.display()))
    }

    #[test]
    fn the_first_launch_mints_a_private_host_and_records_it() {
        let profile = tempfile::tempdir().unwrap();
        let record = studio_origin_record(profile.path());
        let bound = bind_studio_listener(Some(&record)).unwrap();
        assert_eq!(bound.source, OriginSource::Minted);
        assert!(is_minted_host(*bound.address.ip()), "{}", bound.address);
        assert_ne!(*bound.address.ip(), Ipv4Addr::LOCALHOST);
        assert!(
            MINTED_PORTS.contains(&bound.address.port()),
            "{}",
            bound.address
        );
        assert_eq!(recorded(&record), bound.address);
        assert!(!record.with_extension("json.tmp").exists());
        drop(bound);
        let again = bind_studio_listener(Some(&record)).unwrap();
        assert_eq!(
            (again.source, again.address),
            (OriginSource::Recorded, recorded(&record))
        );
    }

    #[test]
    fn studio_storage_keeps_its_preferred_and_temporary_origins() {
        let profile = tempfile::tempdir().unwrap();
        let record = studio_origin_record(profile.path());
        let preferred = bind_studio_listener(Some(&record)).unwrap();
        let home = preferred.address;
        std::fs::create_dir_all(crate::window::webview_data_directory(
            profile.path(),
            crate::MAIN_STUDIO_LABEL,
        )).unwrap();
        let original = std::fs::read(&record).unwrap();

        // Leave the first listener bound for two launches.
        let temporary = bind_studio_listener(Some(&record)).unwrap();
        let away = temporary.address;
        assert_ne!(home, away);
        assert_eq!(temporary.source, OriginSource::Rehomed);
        drop(temporary);
        assert_eq!(bind_studio_listener(Some(&record)).unwrap().address, away);
        assert_eq!(std::fs::read(&record).unwrap(), original, "preserve the preferred record");
        assert_eq!(std::fs::read(backup_record(&record)).unwrap(), original);

        drop(preferred);
        let back = bind_studio_listener(Some(&record)).unwrap();
        assert_eq!(back.address, home);
        assert_eq!(back.source, OriginSource::Recorded);
        // A later collision can still reach work saved at the other address.
        assert_eq!(bind_studio_listener(Some(&record)).unwrap().address, away);
    }

    #[test]
    fn returning_to_each_origin_restores_only_that_profiles_saved_drafts() {
        let profile = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let launch = || {
            let record = studio_origin_record(profile.path());
            bind_studio_listener(Some(&record)).unwrap()
        };
        let draft = |root: &Path, address: SocketAddrV4| {
            crate::window::webview_data_directory(root, crate::MAIN_STUDIO_LABEL)
                .join(format!("draft-{}-{}", address.ip(), address.port()))
        };
        let other_record = studio_origin_record(other.path());
        let independent = bind_studio_listener(Some(&other_record)).unwrap();
        let independent_address = independent.address;
        written(&draft(other.path(), independent_address), "separate");
        let main = launch();
        let home = main.address;
        written(&draft(profile.path(), home), "original");
        let alternate = launch();
        let away = alternate.address;
        assert_ne!(home, away);
        assert!(!draft(profile.path(), away).exists());
        written(&draft(profile.path(), away), "temporary");
        drop(alternate);
        let alternate = launch();
        assert_eq!(alternate.address, away);
        let edited = draft(profile.path(), alternate.address);
        assert_eq!(std::fs::read_to_string(&edited).unwrap(), "temporary");
        written(&edited, "edited while away");
        let third = launch();
        assert_ne!(third.address, home);
        assert_ne!(third.address, away);
        drop(third);
        drop(alternate);
        drop(main);

        for _ in 0..2 {
            let returned = launch();
            assert_eq!(returned.address, home, "preferred origin after release");
            let again = launch();
            assert_eq!(again.address, away, "first alternate after release");
            for (bound, expected) in [(&returned, "original"), (&again, "edited while away")] {
                let path = draft(profile.path(), bound.address);
                assert_eq!(std::fs::read_to_string(path).unwrap(), expected);
                assert!(!draft(other.path(), bound.address).exists());
            }
        }
        drop(independent);
        let reopened = bind_studio_listener(Some(&other_record)).unwrap();
        assert_eq!(reopened.address, independent_address);
        let path = draft(other.path(), reopened.address);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "separate");
    }

    #[test]
    fn a_busy_origin_recovered_from_backup_survives_the_next_launch() {
        let profile = tempfile::tempdir().unwrap();
        let record = studio_origin_record(profile.path());
        let main = bind_studio_listener(Some(&record)).unwrap();
        let home = main.address;
        std::fs::create_dir_all(crate::window::webview_data_directory(
            profile.path(),
            crate::MAIN_STUDIO_LABEL,
        )).unwrap();
        written(&record, "{");
        let away = bind_studio_listener(Some(&record)).unwrap();
        assert_ne!(away.address, home);
        drop(away);
        drop(main);
        assert_eq!(recorded(&backup_record(&record)), home, "preserve the last valid copy");
        assert_eq!(bind_studio_listener(Some(&record)).unwrap().address, home);
    }

    #[test]
    fn a_record_this_shell_would_not_have_written_is_replaced() {
        for body in [
            r#"{"schema":"codevalanche.desktop.studio-origin@1","address":"127.0.0.1","port":30000}"#,
            r#"{"schema":"codevalanche.desktop.studio-origin@1","address":"127.0.9.9","port":30000}"#,
            r#"{"schema":"codevalanche.desktop.studio-origin@1","address":"10.0.0.7","port":30000}"#,
            r#"{"schema":"codevalanche.desktop.studio-origin@1","address":"127.4.5.6","port":80}"#,
            r#"{"schema":"codevalanche.desktop.studio-origin@2","address":"127.4.5.6","port":30000}"#,
            "not json",
        ] {
            let profile = tempfile::tempdir().unwrap();
            let record = studio_origin_record(profile.path());
            written(&record, body);
            let bound = bind_studio_listener(Some(&record)).unwrap();
            assert_eq!(bound.source, OriginSource::Minted, "{body}");
            assert!(
                is_minted_host(*bound.address.ip()),
                "{body} -> {}",
                bound.address
            );
            assert_eq!(recorded(&record), bound.address, "{body}");
        }
    }

    #[test]
    fn without_a_record_the_origin_lasts_one_launch() {
        let bound = bind_studio_listener(None).unwrap();
        assert_eq!(bound.source, OriginSource::PerLaunch);
        assert!(is_minted_host(*bound.address.ip()), "{}", bound.address);
    }

    /// The host-only capability is per launch even when the origin is not:
    /// the second launch registers its own, and the first one's is gone.
    #[test]
    fn the_host_capability_is_drawn_again_on_the_same_origin() {
        let profile = tempfile::tempdir().unwrap();
        let record = studio_origin_record(profile.path());
        let start = || {
            AuthenticatedProxy::start(
                ProxyConfig::new("http://127.0.0.1:9", "a".repeat(64))
                    .with_origin_record(record.clone()),
                Arc::new(SessionCookieJar::new(SessionAuthority::Accounts)),
            )
            .unwrap()
        };
        let first = start();
        let origin = first.origin().to_owned();
        let first_capability = host_capability_for_origin(&origin).expect("first capability");
        drop(first);
        assert_eq!(host_capability_for_origin(&origin), None);
        let second = start();
        assert_eq!(second.origin(), origin);
        let second_capability = host_capability_for_origin(&origin).expect("second capability");
        assert_ne!(first_capability, second_capability);
    }

    /// Update risk 9 (audit 8 Nov 2026): an emptied or torn record (a power
    /// cut after an unsynced rename) used to mint a NEW origin, which leaves
    /// everything the Studio page kept in its own storage behind.
    #[test]
    fn a_record_emptied_by_a_power_cut_keeps_the_same_origin() {
        for damage in ["", "\0\0\0\0", "{\"schema\":\"codevalanche.desk"] {
            let profile = tempfile::tempdir().unwrap();
            let record = studio_origin_record(profile.path());
            let first = bind_studio_listener(Some(&record)).unwrap();
            let address = first.address;
            drop(first);
            written(&record, damage);
            let again = bind_studio_listener(Some(&record)).unwrap();
            assert_eq!(again.address, address, "{damage:?}");
            assert_eq!(again.source, OriginSource::Recorded, "{damage:?}");
        }
    }

    #[test]
    fn the_record_and_its_copy_are_written_whole() {
        let profile = tempfile::tempdir().unwrap();
        let record = studio_origin_record(profile.path());
        let bound = bind_studio_listener(Some(&record)).unwrap();
        assert_eq!(recorded(&record), bound.address);
        assert_eq!(std::fs::read(&record).unwrap(), std::fs::read(backup_record(&record)).unwrap());
        assert!(!record.with_extension("json.tmp").exists());
        assert!(!backup_record(&record).with_extension("bak.tmp").exists());
    }
}

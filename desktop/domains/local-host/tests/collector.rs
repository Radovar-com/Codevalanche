use codevalanche_local_host_domain::local_servers::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::net::TcpListener;
use std::path::PathBuf;
#[cfg(windows)]
use std::sync::Barrier;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn localized_netstat_dedupes_families_and_rejects_nonlisteners_and_lan() {
    let rows = parse_netstat(
        "TCP 0.0.0.0:3000 0.0.0.0:0 ASCULTARE 41\nTCP [::]:3000 [::]:0 EN ECOUTE 41\nTCP [::1]:444 [::]:0 LISTENING 42\nTCP 192.168.1.2:80 0.0.0.0:0 LISTENING 43\nTCP 127.0.0.1:19 8.8.8.8:0 ESTABLISHED 44\nTCP ::1:18 [::]:0 LISTENING 45\nTCP 127.0.0.1:0 0.0.0.0:0 LISTENING 46\nTCP 127.0.0.1:4 0.0.0.0:0 LISTENING 9007199254740992",
    );
    assert_eq!(
        rows,
        vec![
            Listener {
                pid: 41,
                host: "0.0.0.0".into(),
                port: 3000
            },
            Listener {
                pid: 42,
                host: "::1".into(),
                port: 444
            }
        ]
    );
}

#[test]
fn csv_names_and_process_grouping_keep_all_ports_of_partially_excluded_processes() {
    let names = parse_tasklist(
        "\"my, \"\"server\"\".exe\",\"41\",\"Console\"\n\"new.exe\",\"41\"\n\"unterminated,42\n\"node.exe\",\"42\"",
    );
    assert_eq!(names.get(&41).unwrap(), "my, \"server\".exe");
    let listeners = parse_netstat(
        "TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 41\nTCP [::1]:443 [::]:0 LISTENING 41\nTCP 127.0.0.1:7000 0.0.0.0:0 LISTENING 99\nTCP 127.0.0.1:5 0.0.0.0:0 LISTENING 4",
    );
    let result = build_processes(&listeners, &names, &[], &[443]);
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!([
          {"id":"local-server-41","pid":41,"displayName":"my, \"server\"","command":"my, \"server\".exe","args":"","ports":[443,3000],"addresses":[{"host":"::1","port":443,"url":"http://[::1]:443/"},{"host":"0.0.0.0","port":3000,"url":"http://127.0.0.1:3000/"}]},
          {"id":"local-server-99","pid":99,"displayName":"pid 99","command":"","args":"","ports":[7000],"addresses":[{"host":"127.0.0.1","port":7000,"url":"http://127.0.0.1:7000/"}]}
        ])
    );
    assert!(build_processes(&listeners, &names, &[41, 99], &[]).is_empty());
}

#[cfg(windows)]
struct ParallelCollectors {
    barrier: Barrier,
}
#[cfg(windows)]
impl Collectors for ParallelCollectors {
    fn collect(&self, kind: Collector) -> Result<String, String> {
        self.barrier.wait();
        Ok(match kind { Collector::Netstat => "TCP 127.0.0.1:3000 0.0.0.0:0 LISTENING 41\nTCP 127.0.0.1:4000 0.0.0.0:0 LISTENING 77", Collector::Tasklist => "\"node.exe\",\"41\"\n\"foreign.exe\",\"77\"" }.into())
    }
}
struct NeverCollectors;
impl Collectors for NeverCollectors {
    fn collect(&self, _: Collector) -> Result<String, String> {
        panic!("no provenance must never scan")
    }
}

// The collectors are Windows' netstat and tasklist; elsewhere the inventory
// answers `unsupported_platform` before any scan (below).
#[cfg(windows)]
#[test]
fn pid_gate_never_scans_without_provenance_and_parallel_inventory_keeps_exact_pids() {
    assert!(list_processes(&NeverCollectors, &[], &[], &[]).ok);
    assert!(
        list_processes(&NeverCollectors, &[0, 9007199254740992], &[], &[])
            .servers
            .is_empty()
    );
    let result = list_processes(
        &ParallelCollectors {
            barrier: Barrier::new(2),
        },
        &[41],
        &[],
        &[],
    );
    assert!(result.ok);
    assert_eq!(result.servers.len(), 1);
    assert_eq!(result.servers[0].pid, 41);
}

#[cfg(windows)]
struct FailingCollectors;
#[cfg(windows)]
impl Collectors for FailingCollectors {
    fn collect(&self, _: Collector) -> Result<String, String> {
        Err("failed C:\\private\\profile.txt and \\\\server\\share\nprivate second line".into())
    }
}
#[cfg(windows)]
#[test]
fn collector_failures_are_bounded_path_scrubbed_and_fail_closed() {
    let result = list_processes(&FailingCollectors, &[41], &[], &[]);
    assert!(!result.ok);
    assert!(result.servers.is_empty());
    assert_eq!(result.error.as_deref(), Some("failed <path> and <path>"));
}

#[cfg(not(windows))]
#[test]
fn other_platforms_refuse_by_name_without_scanning() {
    let result = list_processes(&NeverCollectors, &[41], &[], &[]);
    assert!(!result.ok);
    assert!(result.servers.is_empty());
    assert_eq!(result.error.as_deref(), Some("unsupported_platform"));
}

struct Pids;
impl PreviewPidSource for Pids {
    fn authoritative_preview_pids(&self, tenant: &str) -> Result<Vec<u64>, String> {
        assert_eq!(tenant, "tenant-a");
        Ok(vec![])
    }
}
struct Registry {
    root: PathBuf,
    calls: AtomicUsize,
}
impl WorkspaceRegistry for Registry {
    fn workspace_root(&self, tenant: &str, id: &str) -> Result<PathBuf, String> {
        assert_eq!(tenant, "tenant-a");
        self.calls.fetch_add(1, Ordering::SeqCst);
        if id == "owned" {
            Ok(self.root.clone())
        } else {
            Err("unknown or foreign".into())
        }
    }
}

#[test]
fn route_reads_only_tenant_owned_workspace_launch_file_and_loopback_probe() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(format!("workspace-{}", std::process::id()));
    std::fs::create_dir_all(root.join(".claude")).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::fs::write(
        root.join(".claude/launch.json"),
        format!("{{\"configurations\":[{{\"port\":{port},\"name\":\"Web\"}}]}}"),
    )
    .unwrap();
    let registry = Registry {
        root: root.clone(),
        calls: AtomicUsize::new(0),
    };
    let service = LocalServersDomain {
        pids: &Pids,
        workspaces: &registry,
        collectors: &NeverCollectors,
    };
    let response = service.get("tenant-a", "workspaceId=owned&workspaceId=foreign");
    assert_eq!(response.status, 200);
    assert_eq!(response.body["launchServers"][0]["running"], true);
    assert_eq!(response.body["servers"], json!([]));
    assert_eq!(
        service.get("tenant-a", "workspaceId=foreign").body["launchServers"],
        json!([])
    );
    assert!(
        service
            .get("tenant-a", "")
            .body
            .get("launchServers")
            .is_none()
    );
    assert!(
        service
            .get("tenant-a", &format!("workspaceId={}", "a".repeat(513)))
            .body
            .get("launchServers")
            .is_none()
    );
    assert_eq!(registry.calls.load(Ordering::SeqCst), 2);
    std::fs::write(
        root.join(".claude/launch.json"),
        serde_json::json!({"configurations":[{"port":port,"name":format!("{}😀","a".repeat(79))}]})
            .to_string(),
    )
    .unwrap();
    let raw_response = service.get("tenant-a", "workspaceId=%EF%BB%BFowned%EF%BB%BF");
    assert!(
        std::str::from_utf8(raw_response.body_bytes())
            .unwrap()
            .contains(&format!("\"name\":\"{}\\ud83d\"", "a".repeat(79)))
    );
    assert_eq!(probe_loopback(port), Some(true));
    drop(listener);
    assert_ne!(probe_loopback(port), Some(true));
    std::fs::remove_dir_all(&root).unwrap();
}

#[cfg(windows)]
#[test]
fn real_windows_inventory_returns_only_test_owned_listener_pid() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let result = list_processes(
        &NativeCollectors,
        &[u64::from(std::process::id())],
        &[],
        &[],
    );
    assert!(result.ok, "{:?}", result.error);
    assert!(!result.servers.is_empty());
    assert!(
        result
            .servers
            .iter()
            .all(|s| s.pid == u64::from(std::process::id()))
    );
    assert!(result.servers.iter().any(|s| s.ports.contains(&port)));
}

#[test]
fn fixed_collector_specs_do_not_accept_route_or_workspace_arguments() {
    assert_eq!(
        Collector::Netstat.spec(),
        ("netstat", vec!["-ano", "-p", "tcp"])
    );
    assert_eq!(
        Collector::Tasklist.spec(),
        ("tasklist", vec!["/fo", "csv", "/nh"])
    );
    assert_eq!(COLLECTOR_TIMEOUT, std::time::Duration::from_secs(5));
    assert_eq!(COLLECTOR_MAX_OUTPUT, 4 * 1024 * 1024);
    let _: BTreeMap<u64, String> = parse_tasklist("");
}

/// DRUM-ZI 28 Nov 2026: the servers the project's agent started (members of
/// its helper's Job) are listed for that project, named, and marked as its own.
#[cfg(windows)]
struct AgentRegistry;
#[cfg(windows)]
impl WorkspaceRegistry for AgentRegistry {
    fn workspace_root(&self, _: &str, id: &str) -> Result<PathBuf, String> {
        match id {
            "shop" => Ok(PathBuf::from("C:/work/shop")),
            "blog" => Ok(PathBuf::from("C:/work/blog")),
            _ => Err("unknown".into()),
        }
    }
    fn agent_listeners(&self, root: &std::path::Path) -> Vec<AgentListener> {
        if root == std::path::Path::new("C:/work/shop") {
            vec![AgentListener { pid: 41, port: 5173, ipv6: false }, AgentListener { pid: 41, port: 5173, ipv6: true }]
        } else {
            vec![]
        }
    }
}
#[cfg(windows)]
struct NamesOnly;
#[cfg(windows)]
impl Collectors for NamesOnly {
    fn collect(&self, kind: Collector) -> Result<String, String> {
        match kind {
            Collector::Tasklist => Ok("\"node.exe\",\"41\"".into()),
            Collector::Netstat => panic!("the agent's ports come from its Job, never from a scan"),
        }
    }
}
#[cfg(windows)]
#[test]
fn the_server_the_projects_agent_started_is_listed_for_that_project_only() {
    let service = LocalServersDomain { pids: &Pids, workspaces: &AgentRegistry, collectors: &NamesOnly };
    let shop = service.get("tenant-a", "workspaceId=shop").body;
    assert_eq!(shop["servers"].as_array().unwrap().len(), 1, "{shop}");
    let server = &shop["servers"][0];
    assert_eq!(server["workspaceId"], "shop");
    assert_eq!(server["displayName"], "node");
    assert_eq!(server["ports"], json!([5173]));
    assert_eq!(server["addresses"][0]["url"], "http://127.0.0.1:5173/");
    assert_eq!(service.get("tenant-a", "workspaceId=blog").body["servers"], json!([]));
    assert_eq!(service.get("tenant-a", "").body["servers"], json!([]), "no project, no agent rows");
}

//! Private hints from an admitted agent's output. The preview must still prove
//! the candidate serves its workspace with a fresh marker before adopting it.
use super::{transitions::fail, NativeRuntime};
use crate::{AgentContext, AgentResult};
use std::collections::BTreeSet;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock,
    },
    time::Duration,
};

pub(super) struct ObservedServers {
    /// Which of a conversation's runs came last.
    order: u64,
    ports: BTreeSet<u16>,
    tail: String,
}
impl Default for ObservedServers {
    fn default() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        Self { order: NEXT.fetch_add(1, Ordering::Relaxed), ports: BTreeSet::new(), tail: String::new() }
    }
}
impl ObservedServers {
    pub(super) fn observe(&mut self, output: &str) {
        static ADDRESS: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(
            r#"(?i)http://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):([0-9]{1,5})(?:[/\s\x1b"'<>\\]|$)"#
        ).expect("static loopback URL pattern")
        });
        let combined = format!("{}{output}", self.tail);
        for address in ADDRESS.captures_iter(&combined) {
            if self.ports.len() == 64 {
                break;
            }
            if let Ok(port) = address[1].parse::<u16>() {
                if port != 0 {
                    self.ports.insert(port);
                }
            }
        }
        self.tail = combined
            .chars()
            .rev()
            .take(64)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
    }
}

impl NativeRuntime {
    pub(super) fn observe_dev_server_output(&self, id: &str, output: &str) {
        if let Ok(mut runs) = self.owned.lock() {
            if let Some(run) = runs.get_mut(id) {
                run.preview_servers.observe(output);
            }
        }
    }

    /// Hints only: the preview proves the workspace with a fresh marker before
    /// borrowing a port. No journal, user prompt or ambient port is authority.
    pub fn workspace_dev_server_ports(
        &self,
        ctx: &AgentContext,
        id: &str,
        root: &Path,
    ) -> AgentResult<Vec<u16>> {
        let scope = self
            .services
            .conversations
            .read_scope(ctx, id, None, None)?;
        self.check_scope(ctx, &scope)?;
        let canonical = root
            .canonicalize()
            .map_err(|_| fail("workspace_not_found"))?;
        if scope.workspace_root.canonicalize().ok().as_ref() != Some(&canonical) {
            return Err(fail("codevalanche_agent_run_workspace_root_mismatch"));
        }
        let candidates = {
            let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            // One conversation may hold several agents (a CLI that had to be
            // started again beside what the first one left running): a Stop of
            // its last turn speaks for all of them.
            let last_stopped = |conversation: &str, actor: &str, tenant: &str| {
                runs.values()
                    .filter(|run| {
                        run.scope.conversation_id == conversation
                            && run.scope.workspace_id == id
                            && run.scope.actor_id == actor
                            && run.scope.tenant_id == tenant
                    })
                    .max_by_key(|run| run.preview_servers.order)
                    .is_some_and(|run| run.stop_requested.load(Ordering::Acquire))
            };
            runs.values()
                .filter(|run| !last_stopped(&run.scope.conversation_id, &run.scope.actor_id, &run.scope.tenant_id))
                .filter(|run| {
                    run.scope.tenant_id == ctx.projects.tenant_id
                        && run.scope.actor_id == ctx.projects.owner_id
                        && run.scope.workspace_id == id
                        && run.scope.workspace_root.canonicalize().ok().as_ref() == Some(&canonical)
                })
                .filter_map(|run| Some((run.physical.clone()?, run.preview_servers.ports.clone())))
                .collect::<Vec<_>>()
        };
        let mut ports = BTreeSet::new();
        for (physical, observed) in candidates {
            if physical.poll(Duration::ZERO)?.is_some() {
                continue;
            }
            let current = physical.current_run()?;
            let reservation = {
                let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
                let Some(owner) = runs.get(&current) else {
                    continue;
                };
                if owner.stop_requested.load(Ordering::Acquire)
                    || owner.scope.tenant_id != ctx.projects.tenant_id
                    || owner.scope.actor_id != ctx.projects.owner_id
                    || owner.scope.workspace_id != id
                    || owner.scope.workspace_root.canonicalize().ok().as_ref() != Some(&canonical)
                {
                    continue;
                }
                owner.reservation.clone()
            };
            if reservation.assert_current().is_ok() {
                ports.extend(observed);
            }
        }
        Ok(ports.into_iter().take(128).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_explicit_loopback_http_ports_and_handles_split_output() {
        let mut hints = ObservedServers::default();
        hints.observe("Local: http://local");
        hints.observe(
            "host:4004/\nhttp://127.0.0.1:5173/ http://[::1]:3000/ http://0.0.0.0:8080/\n",
        );
        hints.observe("http://localhost:0/ http://localhost:65536/ http://localhost:123.evil/ http://localhost:123@evil/ http://evil:9000/ https://localhost:9999/");
        assert_eq!(hints.ports, BTreeSet::from([3000, 4004, 5173, 8080]));
    }
    #[test]
    fn observations_are_bounded_and_do_not_retain_full_output() {
        let mut hints = ObservedServers::default();
        for port in 1..200 {
            hints.observe(&format!("http://localhost:{port}/\n"));
        }
        assert_eq!(hints.ports.len(), 64);
        hints.observe(&"x".repeat(100_000));
        assert!(hints.tail.len() <= 256);
    }
}

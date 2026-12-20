//! The live host registry, start leases and spawn custody that let shutdown win every race with a start.

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ActiveHostLease(u64);

struct ActiveHost {
    lease: ActiveHostLease,
    handle: HostKillHandle,
}

#[derive(Default)]
pub(super) struct ActiveHostRegistry {
    next_lease: u64,
    current: Option<ActiveHost>,
}

impl ActiveHostRegistry {
    pub(super) fn publish(
        &mut self,
        handle: HostKillHandle,
    ) -> Result<ActiveHostLease, HostProcessError> {
        if self.current.is_some() {
            return Err(HostProcessError::SpawnFailed);
        }
        self.next_lease = self
            .next_lease
            .checked_add(1)
            .ok_or(HostProcessError::SpawnFailed)?;
        let lease = ActiveHostLease(self.next_lease);
        self.current = Some(ActiveHost { lease, handle });
        Ok(lease)
    }

    pub(super) fn clear_owned(&mut self, lease: ActiveHostLease) -> bool {
        if self
            .current
            .as_ref()
            .is_some_and(|active| active.lease == lease)
        {
            self.current.take();
            true
        } else {
            false
        }
    }

    pub(super) fn take_current(&mut self) -> Option<HostKillHandle> {
        self.current.take().map(|active| active.handle)
    }

    pub(super) fn current_pid(&self) -> Option<u32> {
        self.current.as_ref().and_then(|active| active.handle.pid())
    }

    /// Which host holds custody now (a child or the in-process runtime).
    #[cfg(test)]
    pub(super) fn current_lease(&self) -> Option<ActiveHostLease> {
        self.current.as_ref().map(|active| active.lease)
    }
}

pub(super) struct PublishedHost {
    pub(super) host: BridgeHost,
    pub(super) lease: ActiveHostLease,
}

/// One bring-up attempt's right to install what it builds.
///
/// WHY A GENERATION AND NOT THE SHUTDOWN FLAG. `stopping` is terminal: once it
/// is set, nothing may publish a host ever again, which is exactly right for a
/// closing window and exactly wrong for a toggle the owner can turn back on.
/// So `disable` (and `enable`) bump a generation instead, and every attempt
/// carries the one it was started under. A start still minting a certificate
/// or spawning a helper when access is turned off finishes, sees a generation
/// that is no longer its own, kills what it built and installs nothing — which
/// is the "o pornire întârziată nu îl poate reactiva" guarantee, enforced at
/// the same lock the installation takes.
#[derive(Clone)]
pub(super) struct StartLease {
    pub(super) stopping: Arc<AtomicBool>,
    pub(super) generation: Arc<AtomicU64>,
    pub(super) mine: u64,
}

impl StartLease {
    pub(super) fn cancelled(&self) -> bool {
        self.stopping.load(Ordering::SeqCst) || self.generation.load(Ordering::SeqCst) != self.mine
    }
}

/// Linearize terminal recheck, process spawn and kill-handle publication.
/// The gate is deliberately released before any host protocol I/O.
pub(super) struct SpawnCustody<'a> {
    pub(super) gate: &'a Mutex<()>,
    pub(super) active_host: &'a Mutex<ActiveHostRegistry>,
    pub(super) cancel: &'a StartLease,
}

impl SpawnCustody<'_> {
    pub(super) fn clear_owned(&self, lease: ActiveHostLease) -> bool {
        self.active_host
            .lock()
            .is_ok_and(|mut active| active.clear_owned(lease))
    }
}

#[derive(Clone, Copy)]
pub(super) struct SpawnHooks<'a> {
    pub(super) before: Option<&'a Arc<dyn Fn() + Send + Sync>>,
    pub(super) after: Option<&'a Arc<dyn Fn(u32) + Send + Sync>>,
}

pub(super) struct TlsHooks<'a> {
    pub(super) spawn: SpawnHooks<'a>,
    pub(super) after_publish: Option<&'a Arc<dyn Fn() + Send + Sync>>,
    pub(super) after_result: Option<&'a Arc<dyn Fn() + Send + Sync>>,
}

pub(super) fn spawn_and_publish(
    executable: &Path,
    args: &[String],
    environment: &BTreeMap<String, String>,
    custody: &SpawnCustody<'_>,
    hooks: SpawnHooks<'_>,
) -> Result<Option<PublishedHost>, HostProcessError> {
    let _gate = custody
        .gate
        .lock()
        .map_err(|_| HostProcessError::SpawnFailed)?;
    if custody.cancel.cancelled() {
        return Ok(None);
    }
    if custody
        .active_host
        .lock()
        .map_err(|_| HostProcessError::SpawnFailed)?
        .current
        .is_some()
    {
        return Err(HostProcessError::SpawnFailed);
    }
    if let Some(hook) = hooks.before {
        hook();
    }
    if custody.cancel.cancelled() {
        return Ok(None);
    }
    let host = HostProcess::spawn_with_env(executable, args, Some(environment))?;
    if let Some(hook) = hooks.after {
        if let Some(pid) = host.pid() {
            hook(pid);
        }
    }
    let mut active = custody
        .active_host
        .lock()
        .map_err(|_| HostProcessError::SpawnFailed)?;
    let lease = active.publish(HostKillHandle::Process(host.kill_handle()))?;
    Ok(Some(PublishedHost {
        host: BridgeHost::Process(host),
        lease,
    }))
}

/// The in-process twin of [`spawn_and_publish`]: the same gate, the same
/// cancellation rechecks and the same single active host, so shutdown wins
/// every race with a start exactly as it does against a child process.
pub(super) fn build_and_publish(
    factory: &InProcessBridgeFactory,
    custody: &SpawnCustody<'_>,
) -> Result<Option<PublishedHost>, HostProcessError> {
    let _gate = custody
        .gate
        .lock()
        .map_err(|_| HostProcessError::SpawnFailed)?;
    if custody.cancel.cancelled() {
        return Ok(None);
    }
    if custody
        .active_host
        .lock()
        .map_err(|_| HostProcessError::SpawnFailed)?
        .current
        .is_some()
    {
        return Err(HostProcessError::SpawnFailed);
    }
    let mut host = factory()?;
    let mut active = match custody.active_host.lock() {
        Ok(active) => active,
        Err(_) => {
            host.shutdown();
            return Err(HostProcessError::SpawnFailed);
        }
    };
    let lease = match active.publish(HostKillHandle::InProcess(host.kill_switch())) {
        Ok(lease) => lease,
        Err(error) => {
            drop(active);
            host.shutdown();
            return Err(error);
        }
    };
    Ok(Some(PublishedHost {
        host: BridgeHost::InProcess(host),
        lease,
    }))
}

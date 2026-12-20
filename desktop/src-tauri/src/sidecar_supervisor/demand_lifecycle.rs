//! Intentional idle retirement uses the same owned child slot and launch recipe
//! as crash recovery. It never calls the crash-budget or terminal-event paths.
use super::*;

impl SidecarSupervisor {
    /// No Node server is launched until admitted demand (or the bounded initial
    /// background-work inventory) asks for one. This constructor is opt-in only.
    pub fn dormant(
        launch: SidecarLaunch,
        policy: SupervisorPolicy,
        config: demand::DemandConfig,
    ) -> Self {
        let transition = Arc::new(Mutex::new(()));
        let mut supervisor = Self::build(None, launch, policy, Some(transition.clone()));
        let slot = supervisor.child.clone();
        let status = supervisor.status.clone();
        let events = supervisor.events.clone();
        let stop = supervisor.stop.clone();
        let launch = supervisor.launch.clone();
        let wake_transition = transition.clone();
        let wake = Arc::new(move || {
            let _transition = wake_transition
                .lock()
                .map_err(|_| "node_demand_transition_unavailable".to_owned())?;
            if stop.load(Ordering::Acquire) {
                return Err("node_demand_stopping".to_owned());
            }
            status.publish(SidecarPhase::Starting, SidecarReason::Startup);
            publish_event(&events, &status.snapshot());
            let child = match launch(&stop) {
                Ok(child) => child,
                Err(error) => {
                    status.publish(SidecarPhase::Stopped, SidecarReason::RuntimeFailure);
                    publish_event(&events, &status.snapshot());
                    return Err(error);
                }
            };
            let pid = child.pid();
            let identity = child.containment_identity();
            {
                let mut current = slot
                    .lock()
                    .map_err(|_| "node_demand_unavailable".to_owned())?;
                if stop.load(Ordering::Acquire) {
                    return Err("node_demand_stopping".to_owned());
                }
                if current.is_some() {
                    return Err("node_demand_child_already_owned".to_owned());
                }
                *current = Some(child);
            }
            status.set_owned_process_identity(identity);
            status.pid.store(pid, Ordering::Release);
            status.publish(SidecarPhase::Healthy, SidecarReason::Ready);
            publish_event(&events, &status.snapshot());
            crate::logging::info("node_demand_awake", Some(json!({"pid": pid})));
            Ok(())
        });

        let slot = supervisor.child.clone();
        let status = supervisor.status.clone();
        let events = supervisor.events.clone();
        let stop = supervisor.stop.clone();
        let sleep = Arc::new(move || {
            // try_lock also makes reentrant lifecycle observers safe: a crash
            // publication cannot synchronously start an idle retirement while
            // the monitor already owns that process transition.
            let _transition = transition
                .try_lock()
                .map_err(|_| "node_demand_transition_busy".to_owned())?;
            if stop.load(Ordering::Acquire) {
                return Err("node_demand_stopping".to_owned());
            }
            let mut child = slot
                .lock()
                .map_err(|_| "node_demand_unavailable".to_owned())?
                .take()
                .ok_or_else(|| "node_demand_child_unavailable".to_owned())?;
            // Revoke this process generation before ending its containment.
            status.publish(SidecarPhase::Stopped, SidecarReason::Shutdown);
            publish_event(&events, &status.snapshot());
            match child.terminate_and_confirm_empty(Duration::from_secs(2)) {
                Ok(receipt) => status.publish_containment(receipt),
                Err(error) if child.containment_identity().is_some() => {
                    // Keep the evidence owner. The existing monitor reconciles
                    // an exit; an unconfirmed job is never called asleep.
                    *slot
                        .lock()
                        .map_err(|_| "node_demand_unavailable".to_owned())? = Some(child);
                    status.publish(SidecarPhase::Restarting, SidecarReason::RuntimeFailure);
                    publish_event(&events, &status.snapshot());
                    return Err(format!("node_demand_containment_unconfirmed:{error}"));
                }
                Err(_) => {} // Unowned policy fixtures, same rule as monitor.rs.
            }
            drop(child);
            status.pid.store(0, Ordering::Release);
            crate::logging::info("node_demand_asleep", None);
            Ok(())
        });
        let demand = demand::NodeDemand::new(config, false, wake, sleep);
        let _ = supervisor
            .status
            .demand_readiness_epoch
            .set(demand.readiness_epoch());
        supervisor.demand = Some(demand);
        supervisor
    }

    pub fn node_demand(&self) -> Option<Arc<demand::NodeDemand>> {
        self.demand.clone()
    }

    /// Start after the proxy and runtime are attached. Existing persisted
    /// scheduled work must receive its first process-owned beat even when the
    /// user never touches the window. Unknown producer coverage then keeps the
    /// process awake; only a complete observer may authorize idle retirement.
    pub fn start_demand_monitor(&mut self) {
        let Some(demand) = self.demand.as_ref().cloned() else {
            return;
        };
        if self.demand_monitor.is_some() {
            return;
        }
        let stop = self.stop.clone();
        self.demand_monitor = thread::Builder::new()
            .name("codevalanche-node-demand".into())
            .spawn(move || {
                if !interruptible_sleep(Duration::from_secs(15), &stop) {
                    return;
                }
                if let Err(error) = demand.acquire() {
                    crate::logging::warn(
                        "node_demand_initial_inventory_failed",
                        Some(json!({"error":error})),
                    );
                }
                while interruptible_sleep(Duration::from_secs(5), &stop) {
                    if let Err(error) = demand.try_sleep(Instant::now()) {
                        crate::logging::warn(
                            "node_demand_sleep_refused",
                            Some(json!({"error":error})),
                        );
                    }
                }
            })
            .ok();
    }
}

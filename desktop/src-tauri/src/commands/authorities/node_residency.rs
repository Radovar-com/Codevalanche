//! Read-only adapters into existing native and Node activity authorities.
//! Unknown source coverage always keeps the optional Node server resident.
use super::*;
#[path = "node_automation_clock.rs"]
pub mod automation_clock;
#[cfg(test)]
#[path = "node_automation_clock_tests/mod.rs"]
mod automation_clock_tests;
use crate::sidecar_supervisor::demand::{IdleObservation, NodeDemand};

impl RegisteredAuthorities {
    pub fn configure_node_demand(
        &self,
        demand: Option<Arc<NodeDemand>>,
        jar: Arc<crate::proxy::cookies::SessionCookieJar>,
    ) {
        let Some(demand) = demand else {
            return;
        };
        let account_demand = Arc::downgrade(&demand);
        self.account_auth.set_demand_gate(Arc::new(move || {
            let demand = account_demand
                .upgrade()
                .ok_or_else(|| "node_demand_stopped".to_owned())?;
            demand
                .acquire()
                .map(|lease| Box::new(lease) as Box<dyn Send>)
        }));
        let Some(config) = self.backend_bootstrap.clone() else {
            return;
        };
        let clock = automation_clock::start_registered(&demand, &config.sidecar_origin, &config.launch_token, &config.admission_secret);
        let ready_config = config.clone();
        let session_jar = jar.clone();
        crate::sidecar_supervisor::demand_registry::register_session(
            &config.sidecar_origin,
            &demand,
            Arc::new(move || session_jar.current(crate::proxy::cookies::now_ms())),
        );
        let account = self.account_auth.clone();
        demand.set_readiness_probe(ready_probe(
            Arc::new(move || account.invoke("accountAuth.onState", &Value::Null)),
            jar,
            ready_config,
        ));
        let pty = self.pty.clone();
        let mobile = self.mobile_bridge.clone();
        let update = self.update.clone();
        demand.set_observer(Arc::new(move || {
            if mobile.access_enabled() {
                return IdleObservation::Busy;
            }
            let mobile_state = mobile.invoke("mobileBridge.getState", &Value::Null);
            match crate::sidecar_supervisor::demand_observation::mobile_bridge(
                &mobile_state,
                mobile.access_enabled(),
            ) {
                IdleObservation::Idle => {}
                other => return other,
            }
            let terminals = pty.node_residency_count();
            if terminals.is_some_and(|count| count > 0) {
                return IdleObservation::Busy;
            }
            if terminals.is_none() {
                return IdleObservation::Unknown;
            }
            // Reconcile before both activity censuses. Newly started work must
            // be visible before the sleep decision, never after its last check.
            let covered = clock.as_ref().and_then(|clock| clock.refresh().ok());
            // This existing observation includes native reservations and
            // unsettled operations as well as the global Node worker census.
            // It does not authorize, acknowledge or start an update.
            let native = update.invoke(
                "updates.observeRestart",
                &serde_json::json!({"version":"astra129-node-residency"}),
            );
            if native["ok"] != true {
                return IdleObservation::Unknown;
            }
            if native["observation"]["activeTaskCount"]
                .as_u64()
                .is_some_and(|count| count > 0)
            {
                return IdleObservation::Busy;
            }
            let node = sidecar_http::request_private_get_json(
                &config.sidecar_origin,
                "/api/codevalanche-desktop/node-lifecycle/idle",
                &config.launch_token,
                &config.admission_secret,
                Some(Duration::from_secs(3)),
            );
            let Ok(node) = node else {
                return IdleObservation::Unknown;
            };
            if node.status != 200 {
                return IdleObservation::Unknown;
            }
            let Some(mut node) = node.body else {
                return IdleObservation::Unknown;
            };
            if let Some(doc) = covered {
                let workers = sidecar_http::request_private_get_json(
                    &config.sidecar_origin, "/api/codevalanche-desktop/update/idle",
                    &config.launch_token, &config.admission_secret, Some(Duration::from_secs(3)),
                ).ok().filter(|reply| reply.status == 200).and_then(|reply| reply.body);
                if let Some(workers) = workers {
                    automation_clock::NativeAutomationClock::cover(&doc, &mut node, &workers, crate::proxy::cookies::now_ms() as i64);
                }
            }
            crate::sidecar_supervisor::demand_observation::combine(&native, &node, terminals)
        }));
    }
}

/// Whether Node is ready for the account state and session cookie the shell
/// holds now: the private ready proof counts only if neither the account
/// state nor the jar's lifecycle context changed while it was asked.
fn ready_probe(
    account: Arc<dyn Fn() -> Value + Send + Sync>,
    jar: Arc<crate::proxy::cookies::SessionCookieJar>,
    ready_config: Arc<BackendBootstrapConfig>,
) -> crate::sidecar_supervisor::demand::ReadinessProbe {
    Arc::new(move || {
        let state = account();
        if state["ok"] != true
            || matches!(
                state["state"]["phase"].as_str(),
                None | Some("restoring" | "waiting_browser" | "exchanging" | "admitting")
            )
        {
            return Ok(false);
        }
        let cookie = jar.current_bound(crate::proxy::cookies::now_ms());
        if state["state"]["user"].is_object() && cookie.is_none() {
            return Ok(false);
        }
        let response = sidecar_http::request_private_ready_json(
            &ready_config.sidecar_origin,
            &ready_config.launch_token,
            &ready_config.admission_secret,
            cookie.as_ref().map(|(cookie, _)| cookie.as_str()),
            Duration::from_secs(3),
        );
        let Ok(response) = response else {
            return Ok(false);
        };
        let Some(body) = response.body else {
            return Ok(false);
        };
        Ok(response.status == 200
            && body.as_object().is_some_and(|row| row.len() == 3)
            && body["schema"] == "codevalanche.node-lifecycle-ready@1"
            && body["backendReady"] == true
            && body["sessionReady"] == true
            // The private request may overlap an account action. Its
            // proof belongs to the exact state and jar lifecycle context
            // captured above, including clear/re-adopt of equal bytes.
            && account() == state
            && jar.current_bound(crate::proxy::cookies::now_ms()) == cookie)
    })
}

#[cfg(test)]
#[path = "node_residency_ready_tests.rs"]
mod ready_tests;

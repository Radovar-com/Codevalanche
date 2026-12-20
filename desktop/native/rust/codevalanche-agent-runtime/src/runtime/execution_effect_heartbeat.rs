use super::{fail, AgentResult};
use codevalanche_agent_durable_writer::worker_leases::HEARTBEAT_MS;
use std::{sync::mpsc, time::Duration};

pub(super) fn start_effect_heartbeat<Refresh>(
    prepare: impl FnOnce() -> AgentResult<Refresh> + Send + 'static,
) -> impl FnOnce() -> AgentResult<AgentResult<()>> + Send
where
    Refresh: FnMut() -> AgentResult<()>,
{
    let (stop, receive) = mpsc::sync_channel(1);
    let heartbeat = std::thread::spawn(move || {
        let mut refresh = prepare()?;
        loop {
            if receive
                .recv_timeout(Duration::from_millis(HEARTBEAT_MS as u64))
                .is_ok()
            {
                return Ok(());
            }
            refresh()?;
        }
    });
    move || {
        let _ = stop.send(());
        heartbeat
            .join()
            .map_err(|_| fail("run_worker_heartbeat_panicked"))
    }
}

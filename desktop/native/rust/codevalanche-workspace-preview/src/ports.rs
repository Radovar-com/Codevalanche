use codevalanche_workspace_web_core::{Context, ProjectsError, WebResult};
use std::{
    collections::BTreeSet,
    net::{Ipv4Addr, TcpListener},
    sync::{Mutex, OnceLock},
};
static CLAIMS: OnceLock<Mutex<BTreeSet<u16>>> = OnceLock::new();
fn claims() -> &'static Mutex<BTreeSet<u16>> {
    CLAIMS.get_or_init(|| Mutex::new(BTreeSet::new()))
}
/// A launch claim survives the brief child-listener handoff. Proxy listeners
/// are transferred directly, so they have no bind-and-close window.
pub(super) struct Reservation {
    pub port: u16,
    listener: Option<TcpListener>,
}
impl Reservation {
    /// Owner incident 12 Nov 2026: the person asked for the preview on port
    /// 4004 and it came up on 3400. A port asked for is taken when it is free;
    /// otherwise the preview takes a port of its range, as before, and the
    /// answer says which (the caller compares).
    pub fn acquire_preferred(ctx: &Context, preferred: Option<u16>) -> WebResult<Self> {
        if let Some(port) = preferred.filter(|port| *port > 0) {
            let mut claims = claims().lock().unwrap();
            if !claims.contains(&port) {
                if let Ok(listener) = TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
                    claims.insert(port);
                    return Ok(Self { port, listener: Some(listener) });
                }
            }
        }
        Self::acquire(ctx)
    }
    /// The server's port and the preview's own (the proxy, whose address the
    /// person sees). A port asked for goes to the preview, claimed first so
    /// the server never takes it.
    pub fn pair(ctx: &Context, preferred: Option<u16>) -> WebResult<(Self, Self)> {
        if preferred.is_some() {
            let proxy = Self::acquire_preferred(ctx, preferred)?;
            return Ok((Self::acquire(ctx)?, proxy));
        }
        let child = Self::acquire(ctx)?;
        Ok((child, Self::acquire(ctx)?))
    }
    pub fn acquire(ctx: &Context) -> WebResult<Self> {
        let raw = super::policy::environment(
            &ctx.environment,
            "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_BASE",
        )
        .filter(|s| !s.is_empty())
        .unwrap_or("3400");
        let base = raw.trim().parse::<f64>().unwrap_or(f64::NAN);
        if !base.is_finite() || base.fract() != 0.0 || !(1.0..=65535.0).contains(&base) {
            return Err(no_port());
        }
        let count = super::policy::environment(
            &ctx.environment,
            "CODEVALANCHE_WORKSPACE_PREVIEW_PORT_COUNT",
        )
        .and_then(super::policy::parse_int)
        .unwrap_or(200.0)
        .clamp(2.0, 1000.0) as u32;
        let mut claims = claims().lock().unwrap();
        for offset in 0..count {
            let port = base as u32 + offset;
            if port > 65535 {
                break;
            }
            let port = port as u16;
            if claims.contains(&port) {
                continue;
            }
            if let Ok(listener) = TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
                claims.insert(port);
                return Ok(Self {
                    port,
                    listener: Some(listener),
                });
            }
        }
        Err(no_port())
    }
    pub fn release_listener(&mut self) {
        self.listener.take();
    }
    pub fn take_listener(&mut self) -> TcpListener {
        self.listener.take().expect("owned preview port listener")
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        self.listener.take();
        claims().lock().unwrap().remove(&self.port);
    }
}
fn no_port() -> ProjectsError {
    ProjectsError::new(409,"PREVIEW_CONFLICT","No free preview port is available. Stop orphaned preview processes or restart Codevalanche, then try again.")
}

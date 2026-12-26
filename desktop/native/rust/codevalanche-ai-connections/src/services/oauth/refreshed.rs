//! Saving a renewed connector sign-in, and the renewals the store could not keep.
use super::*;

/// How long a sent refresh may still finish after its caller left.
const REFRESH_SAVE_GRACE: Duration = Duration::from_secs(3);

pub(super) fn save_refreshed(c: &Context, id: &str, tokens: &Value) -> Result<(), String> {
    update(c, |rs| {
        if let Some(r) = rs.get_mut(id) {
            r["accessToken"] = tokens["accessToken"].clone();
            if tokens["refreshToken"].is_string() {
                r["refreshToken"] = tokens["refreshToken"].clone()
            }
            r["expiresAt"] = tokens["expiresAt"].clone();
            if r["accountLabel"].is_null() {
                r["accountLabel"] = tokens["accountLabel"].clone()
            }
            r["state"] = "connected".into();
            r["updatedAt"] = stamp(c.now_ms).into()
        }
    })
}
pub(super) type Unsaved = BTreeMap<(PathBuf, String), (String, Value)>;
/// Renewals the store refused to keep, with the refresh token each replaced.
/// The service no longer accepts that one, so the next use saves these first.
pub(super) fn unsaved() -> std::sync::MutexGuard<'static, Unsaved> {
    static UNSAVED: Mutex<Unsaved> = Mutex::new(BTreeMap::new());
    UNSAVED.lock().unwrap_or_else(|p| p.into_inner())
}

impl Services {
    pub(crate) fn access_token_cancellable(
        &self,
        c: &Context,
        id: &str,
        cancel: &crate::Cancellation,
    ) -> Result<String, String> {
        // The server retires the old refresh token when it answers. The caller
        // leaves at once, but a refresh already sent gets a moment to be saved.
        let (services, context, id, caller) = (self.clone(), c.clone(), id.to_owned(), cancel.clone());
        let exchange = Cancellation::new();
        let sent = exchange.clone();
        let (done, answer) = std::sync::mpsc::channel();
        std::thread::Builder::new()
            .name("connector-token".into())
            .spawn(move || {
                let lock = connector_lock(&context, &id);
                let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                let _ = done.send(services.access_token_locked_cancellable(&context, &id, Some((&caller, &sent))));
            })
            .map_err(|_| "unavailable")?;
        loop {
            let result = answer.recv_timeout(Duration::from_millis(40));
            if cancel.is_cancelled() {
                if result.is_err() {
                    let late = exchange.clone();
                    let waiting = std::thread::Builder::new().name("connector-token-end".into()).spawn(move || {
                        let _ = answer.recv_timeout(REFRESH_SAVE_GRACE);
                        late.cancel();
                    });
                    if waiting.is_err() {
                        exchange.cancel();
                    }
                }
                return Err("request_cancelled".into());
            }
            match result {
                Ok(token) => return token,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => return Err("unavailable".into()),
            }
        }
    }
}

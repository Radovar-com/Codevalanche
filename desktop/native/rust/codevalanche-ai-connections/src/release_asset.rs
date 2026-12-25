//! One signed release asset from the rolling `harness-manifest` release (model catalog,
//! harness manifest): HTTPS only, at most five redirects, one 15 s budget for the pair.
use crate::Context;
use std::collections::BTreeMap;
pub fn fetch(
    ctx: &Context,
    url: &str,
    max_bytes: usize,
    started: std::time::Instant,
    failure: &'static str,
) -> Result<Vec<u8>, String> {
    let mut url = url.to_string();
    for _ in 0..=5 {
        let remaining = 15_000_u64
            .saturating_sub(started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
        if remaining == 0 {
            return Err(failure.into());
        }
        let parsed = url::Url::parse(&url).map_err(|_| failure)?;
        if parsed.scheme() != "https"
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(failure.into());
        }
        let response = ctx
            .transport
            .execute(crate::HttpRequest {
                method: "GET".into(),
                url: url.clone(),
                headers: BTreeMap::from([("accept".into(), "application/octet-stream".into())]),
                body: Vec::new(),
                timeout_ms: remaining,
                max_bytes,
                purpose: "artifact_download",
            })
            .map_err(|_| failure)?;
        if [301, 302, 303, 307, 308].contains(&response.status) {
            let location = response
                .headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("location"))
                .map(|(_, v)| v)
                .ok_or(failure)?;
            url = parsed.join(location).map_err(|_| failure)?.to_string();
            continue;
        }
        if response.status != 200 || response.body.len() > max_bytes {
            return Err(failure.into());
        }
        return Ok(response.body);
    }
    Err(failure.into())
}

#[derive(Default)]
struct Due {
    last: Option<i64>,
    flight: bool,
}

/// Each asset owns a separate schedule keyed by the installation. Fetching
/// and verifying the asset remain responsibilities of its caller.
pub struct Schedule(std::sync::Mutex<BTreeMap<std::path::PathBuf, Due>>);

impl Schedule {
    pub const fn new() -> Self {
        Self(std::sync::Mutex::new(BTreeMap::new()))
    }

    fn reserve(&self, installation: &std::path::Path, now_ms: i64) -> bool {
        let mut cells = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let cell = cells.entry(installation.to_path_buf()).or_default();
        if cell.flight
            || cell.last.is_some_and(|at| now_ms >= at && now_ms - at < 6 * 60 * 60 * 1000)
        {
            return false;
        }
        cell.last = Some(now_ms);
        cell.flight = true;
        true
    }

    fn finish(&self, installation: &std::path::Path) {
        let mut cells = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cell) = cells.get_mut(installation) {
            cell.flight = false;
        }
    }

    pub fn start(
        &'static self,
        ctx: &Context,
        generation: std::sync::Arc<std::sync::atomic::AtomicU64>,
        refresh: fn(&Context) -> Result<bool, String>,
    ) {
        if !self.reserve(&ctx.user_data, ctx.now_ms) {
            return;
        }
        let context = ctx.clone();
        std::thread::spawn(move || {
            if refresh(&context) == Ok(true) {
                generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            }
            self.finish(&context.user_data);
        });
    }
}

#[cfg(test)]
mod schedule_tests {
    use super::Schedule;
    use std::path::Path;

    #[test]
    fn assets_are_independent_and_a_running_refresh_is_never_restarted() {
        let catalog = Schedule::new();
        let manifest = Schedule::new();
        let root = Path::new("one");
        assert!(catalog.reserve(root, 1));
        assert!(manifest.reserve(root, 1));
        assert!(catalog.reserve(Path::new("two"), 1));
        assert!(!catalog.reserve(root, 21_600_001));
        catalog.finish(root);
        assert!(!catalog.reserve(root, 21_600_000));
        assert!(catalog.reserve(root, 21_600_001));
        catalog.finish(root);
        assert!(catalog.reserve(root, 0));
    }
}

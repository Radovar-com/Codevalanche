//! Only the two independent CLI catalogs may overlap. Inventory, permission
//! checks and the generation check around the whole read stay with the caller.
use serde_json::Value;

pub(super) fn collect<T: Send>(
    defs: &[Value],
    eligible: impl Fn(&Value) -> bool,
    read: impl Fn(&Value) -> T + Sync,
) -> Vec<T> {
    let index = |id: &str| defs.iter().position(|d| d["id"] == id && eligible(d));
    let (Some(a), Some(b)) = (index("codex"), index("anthropic-cli")) else {
        return defs.iter().map(read).collect();
    };
    let (start, end) = (a.min(b), a.max(b));
    let mut rows = Vec::with_capacity(defs.len());
    rows.extend(defs[..start].iter().map(&read));
    std::thread::scope(|scope| {
        // A failed spawn never ran the probe. Keep the original serial path.
        let worker = std::thread::Builder::new().name("native-catalog".into());
        let Ok(first) = worker.spawn_scoped(scope, || read(&defs[start])) else {
            rows.extend(defs[start..=end].iter().map(&read));
            return;
        };
        rows.extend(defs[start + 1..=end].iter().map(&read));
        let result = first.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        rows.insert(start, result);
    });
    rows.extend(defs[end + 1..].iter().map(read));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{sync::{mpsc, Mutex}, time::Duration};

    #[test]
    fn both_native_probes_overlap_once_and_keep_provider_order_even_on_failure() {
        for ids in [["codex", "other", "anthropic-cli"], ["anthropic-cli", "other", "codex"]] {
            let defs = ids.map(|id| json!({"id": id}));
            let (send, receive) = mpsc::channel();
            let receive = Mutex::new(receive);
            let calls = Mutex::new(Vec::new());
            let rows = collect(&defs, |_| true, |def| {
                let id = def["id"].as_str().unwrap();
                calls.lock().unwrap().push(id.to_owned());
                if id == ids[0] {
                    receive.lock().unwrap().recv_timeout(Duration::from_secs(3)).unwrap();
                }
                if id == ids[2] {
                    send.send(()).unwrap();
                    return Err("unavailable");
                }
                Ok(id.to_owned())
            });
            assert_eq!(calls.into_inner().unwrap().len(), 3);
            assert_eq!(rows, [Ok(ids[0].to_owned()), Ok("other".to_owned()), Err("unavailable")]);
        }
    }

    #[test]
    fn a_single_eligible_account_stays_on_the_calling_thread() {
        let defs = ["codex", "anthropic-cli"].map(|id| json!({"id": id}));
        let id = std::thread::current().id();
        for excluded in &defs {
            let rows = collect(&defs, |d| d != excluded, |_| std::thread::current().id());
            assert_eq!(rows, [id, id]);
        }
    }
}

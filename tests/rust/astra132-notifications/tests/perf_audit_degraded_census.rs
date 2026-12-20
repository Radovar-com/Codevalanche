//! Audit de performanță (7 nov 2026): watcherul de notificări de stare nu mai
//! re-parcurge arborii întregi de 10 ori pe secundă cât timp recensământul lor
//! eșuează.
//!
//! Un recensământ eșuează persistent pe un profil real: peste 100.000 de
//! intrări, un `workspace-root.json` de altă schemă sau un link. Codul vechi
//! forța parcurgerea completă a ambilor arbori la fiecare scanare de 100 ms cât
//! timp starea era indisponibilă, adică exact în cazul în care parcurgerea e
//! cea mai scumpă și eșuează iar. Acum recensământul eșuat se reîncearcă după o
//! perioadă de arbore (1 s), apoi tot mai rar (până la 30 s); revenirea după un
//! producător indisponibil rămâne imediată.
use astra129_demand::proxy::state_notifications::{StateNotifications, WatchSpec};
use std::{fs, path::PathBuf, sync::atomic::{AtomicUsize, Ordering}, thread, time::{Duration, Instant}};

static NEXT: AtomicUsize = AtomicUsize::new(0);
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("perf-audit-census-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Un arbore de `files` fișiere JSON în 50 de proiecte; opțional, la sfârșit
/// (ultimul în ordinea sortată), un pointer de schemă necunoscută care face
/// recensământul să eșueze după ce a parcurs tot.
fn tree(root: &PathBuf, files: usize, failing: bool) {
    for index in 0..files {
        let project = root.join(format!("cws_{:02}", index % 50)).join(".creator");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join(format!("c{index:06}.json")), b"{}").unwrap();
    }
    if failing {
        let last = root.join("zz_last").join(".creator");
        fs::create_dir_all(&last).unwrap();
        fs::write(last.join("workspace-root.json"), br#"{"schemaVersion":0}"#).unwrap();
    }
}

#[test]
fn a_failing_census_is_not_rewalked_every_scan() {
    let f = Fixture::new();
    let root = f.0.join("workspaces");
    tree(&root, 300, false);
    let broker = StateNotifications::start(vec![WatchSpec::tree(root.clone(), vec![2, 3, 4])]).unwrap();
    // Recensământul devine invalid (schemă necunoscută): starea devine indisponibilă.
    let last = root.join("zz_last").join(".creator");
    fs::create_dir_all(&last).unwrap();
    fs::write(last.join("workspace-root.json"), br#"{"schemaVersion":0}"#).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while broker.versions().is_some() {
        assert!(Instant::now() < deadline, "un recensământ invalid trebuie să retragă acoperirea");
        thread::sleep(Duration::from_millis(10));
    }
    let walks = broker.tree_walks();
    thread::sleep(Duration::from_millis(3000));
    let during = broker.tree_walks() - walks;
    println!("PERF degraded_census_walks_in_3s={during}");
    // Vechiul cod: ~30 de parcurgeri complete în 3 s. Acum: cel mult o reîncercare pe secundă, în scădere.
    assert!(during <= 4, "recensământul eșuat a fost re-parcurs de {during} ori în 3 s");
    // Reparat pointerul, acoperirea revine la următoarea reîncercare: aici cel
    // mult 4 s (a treia reîncercare), plus marjă pentru o mașină încărcată.
    fs::write(last.join("workspace-root.json"), serde_json::json!({"schemaVersion":2,"rootDir":f.0.join("external")}).to_string()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while broker.versions().is_none() {
        assert!(Instant::now() < deadline, "după reparare, acoperirea trebuie să revină");
        thread::sleep(Duration::from_millis(20));
    }
}

/// Benchmark manual: cât costă o parcurgere completă (o pornire face exact una).
/// `cargo test --release --manifest-path tests/rust/astra132-notifications/Cargo.toml --test perf_audit_degraded_census -- --ignored --nocapture`
#[test]
#[ignore]
fn census_walk_cost_benchmark() {
    for files in [2_000usize, 18_000, 60_000] {
        let f = Fixture::new();
        let root = f.0.join("workspaces");
        tree(&root, files, false);
        let mut best = f64::MAX;
        for _ in 0..3 {
            let started = Instant::now();
            let broker = StateNotifications::start(vec![WatchSpec::tree(root.clone(), vec![2])]).unwrap();
            best = best.min(started.elapsed().as_secs_f64() * 1000.0);
            drop(broker);
        }
        // Bucla e secvențială: o scanare = 100 ms de somn + parcurgerea. Cât dintr-un
        // nucleu ține watcherul: degradat înainte (parcurgere la fiecare scanare),
        // sănătos (o parcurgere la 10 scanări) și degradat după (o reîncercare la 30 s).
        let share = |period_ms: f64| best / (period_ms + best) * 100.0;
        println!("PERF census_walk entries~{} walk_ms={best:.1} core_share_degraded_before={:.0}% core_share_healthy={:.0}% core_share_degraded_after={:.1}%", files + 100, share(100.0), share(1000.0), share(30_000.0));
    }
}

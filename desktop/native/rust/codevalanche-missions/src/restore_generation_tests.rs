//! A crash lost OpenReport between the database rename and installing Missions.
//! Model the recovery owner's durable contract with ordinary document writes.
use super::*;

const G1: &str = "0123456789abcdef0123456789abcdef";
const G2: &str = "abcdef0123456789abcdef0123456789";

fn generation(db: &Store, id: &str) {
    db.put_document("store.recovery", "generation", "generation.v1", id)
        .unwrap();
}

fn open(dir: &TempDir) -> (Arc<Store>, OpenReport) {
    let (db, report) = Store::open(
        dir.path().join("codevalanche.db"),
        StoreOptions {
            backup_interval: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(report.recovery.is_none());
    (Arc::new(db), report)
}

#[test]
fn generation_survives_lost_report_and_is_consumed_only_once() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, host) = setup(&dir);
    engine.set_launch_on_poll(true);
    start(&engine, "old", 5);
    engine.store.database().backup_now().unwrap();
    engine.tick(WS).unwrap();
    assert_eq!(host.started_len(), 5);
    drop(engine);
    damage(&dir);
    let (db, report) = Store::open(
        dir.path().join("codevalanche.db"),
        StoreOptions {
            backup_interval: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        report.recovery.unwrap().code,
        RecoveryCode::RestoredFromBackup
    );
    generation(&db, G1);
    drop(db); // No Missions::after_open and no saved report.
    let (engine, _) = reopen(&dir, &host);
    assert_eq!(
        engine.store.project(WS).unwrap().unwrap().lifecycle,
        Lifecycle::Stopped
    );
    engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
    poll_together(&engine);
    assert_eq!(host.started_len(), 5);
    fresh_owner_turn(&engine);
    let saved = engine.store.project(WS).unwrap();
    drop(engine);
    for _ in 0..3 {
        let (engine, report) = reopen(&dir, &host);
        assert!(report.recovery.is_none());
        assert_eq!(engine.store.project(WS).unwrap(), saved);
        engine
            .store
            .reconcile_restore(|| panic!("duplicate collection"))
            .unwrap();
    }
    let (db, report) = open(&dir);
    generation(&db, G2);
    let barrier = std::sync::Barrier::new(4);
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                barrier.wait();
                let m = MissionsStore::after_open(db.clone(), &report).unwrap();
                assert!(m.restore_pending().unwrap());
                assert_eq!(
                    m.project(WS).unwrap().unwrap().lifecycle,
                    Lifecycle::Stopped
                );
            });
        }
    });
    let seen = db
        .get_document("missions.restore", "generation")
        .unwrap()
        .unwrap();
    assert_eq!(seen.body, G2);
    assert_eq!(seen.revision, 2);
    assert_eq!(
        db.get_document("missions.restore", "verified-journal")
            .unwrap()
            .unwrap()
            .revision,
        1
    );
}

#[test]
fn generation_and_hold_roll_back_together_on_an_interrupted_write() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, _) = setup(&dir);
    drop(engine);
    let (db, report) = open(&dir);
    generation(&db, G1);
    db.write(|txn| {
        txn.connection().execute_batch("CREATE TEMP TRIGGER fail_hold BEFORE UPDATE ON missions_projects BEGIN SELECT RAISE(ABORT,'test fault'); END;")?;
        Ok(())
    }).unwrap();
    assert!(MissionsStore::after_open(db.clone(), &report).is_err());
    assert!(db
        .get_document("missions.restore", "generation")
        .unwrap()
        .is_none());
    assert!(db
        .get_document("missions.restore", "verified-journal")
        .unwrap()
        .is_none());
    drop(db);
    let (db, report) = open(&dir);
    let m = MissionsStore::after_open(db.clone(), &report).unwrap();
    assert_eq!(
        m.project(WS).unwrap().unwrap().lifecycle,
        Lifecycle::Stopped
    );
    assert_eq!(
        db.get_document("missions.restore", "generation")
            .unwrap()
            .unwrap()
            .body,
        G1
    );
}

#[test]
fn generation_must_be_a_known_version_and_valid_token() {
    let dir = tempfile::tempdir().unwrap();
    let (db, report) = open(&dir);
    for (kind, id) in [
        ("generation.v1", ""),
        ("generation.v1", "0123456789ABCDEF0123456789ABCDEF"),
        ("generation.v2", G2),
    ] {
        db.put_document("store.recovery", "generation", kind, id)
            .unwrap();
        assert!(MissionsStore::after_open(db.clone(), &report).is_err());
        assert!(db
            .get_document("missions.restore", "generation")
            .unwrap()
            .is_none());
    }
}

#[test]
fn actual_restore_without_first_report_never_dispatches_old_agents() {
    // Restore the same pre-dispatch copy automatically and twice by hand.
    // No synthetic generation documents, only the host is simulated.
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("codevalanche.db");
    let (engine, host) = setup(&dir);
    engine.set_launch_on_poll(true);
    assert_eq!(start(&engine, "pre_recovery", 5)["ok"], true);
    let copy = engine.store.database().backup_now().unwrap();
    engine.tick(WS).unwrap();
    assert_eq!(host.started_len(), 5);
    drop(engine);
    let mut ids = std::collections::BTreeSet::new();
    for pass in 0..3 {
        if pass == 0 {
            damage(&dir);
        } else {
            codevalanche_store::restore_pre_migration_copy(&path, &copy).unwrap();
        }
        let (db, report) = Store::open(
            &path,
            StoreOptions {
                backup_interval: None,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(report.recovery.is_some(), pass == 0);
        let token = db
            .get_document("store.recovery", "generation")
            .unwrap()
            .unwrap();
        assert!(ids.insert(token.body.as_str().unwrap().to_owned()));
        drop(db);
        // Lose the report before the scheduler has ever seen the restored store.
        for boot in 0..3 {
            let (engine, report) = reopen(&dir, &host);
            assert!(report.recovery.is_none());
            assert_eq!(engine.store.restore_pending().unwrap(), boot == 0);
            let seen = engine
                .store
                .database()
                .get_document("missions.restore", "generation")
                .unwrap()
                .unwrap();
            assert_eq!(seen.body, token.body);
            assert_eq!(seen.revision, 1);
            assert_eq!(
                engine.store.project(WS).unwrap().unwrap().lifecycle,
                Lifecycle::Stopped
            );
            engine.store.reconcile_restore(|| Ok(vec![])).unwrap();
            poll_together(&engine);
            assert_eq!(
                host.started_len(),
                5,
                "unexpected relaunch on pass {pass}, boot {boot}"
            );
        }
    }
}

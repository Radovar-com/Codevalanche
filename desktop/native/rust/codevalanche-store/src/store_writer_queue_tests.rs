use super::*;

trait QueueProbe {
    fn try_enqueue(&self, message: Msg) -> std::result::Result<(), mpsc::TrySendError<Msg>>;
}

impl QueueProbe for mpsc::Sender<Msg> {
    fn try_enqueue(&self, message: Msg) -> std::result::Result<(), mpsc::TrySendError<Msg>> {
        self.send(message)
            .map_err(|error| mpsc::TrySendError::Disconnected(error.0))
    }
}

impl QueueProbe for mpsc::SyncSender<Msg> {
    fn try_enqueue(&self, message: Msg) -> std::result::Result<(), mpsc::TrySendError<Msg>> {
        self.try_send(message)
    }
}

#[test]
fn full_writer_queue_preserves_pending_jobs_in_order() {
    const EXPECTED_CAPACITY: usize = 32;

    let directory = tempfile::tempdir().unwrap();
    let options = StoreOptions {
        backup_interval: None,
        ..StoreOptions::default()
    };
    let (store, _) = Store::open(&directory.path().join("store.sqlite"), options).unwrap();
    let (entered, wait_for_writer) = mpsc::sync_channel(1);
    let (release, hold_writer) = mpsc::sync_channel(1);
    let held = Msg::Job(Box::new(move |_| {
        let _ = entered.send(());
        let _ = hold_writer.recv();
        false
    }));
    assert!(store.inner.tx.send(held).is_ok());
    let watchdog = Duration::from_secs(5);
    wait_for_writer.recv_timeout(watchdog).unwrap();

    let (completed, results) = mpsc::sync_channel(EXPECTED_CAPACITY + 1);
    let make_job = |sequence| {
        let completed = completed.clone();
        Msg::Job(Box::new(move |_| {
            let _ = completed.send(sequence);
            false
        }))
    };
    for sequence in 0..EXPECTED_CAPACITY {
        assert!(store.inner.tx.try_enqueue(make_job(sequence)).is_ok());
    }
    let overflow = match store.inner.tx.try_enqueue(make_job(EXPECTED_CAPACITY)) {
        Err(mpsc::TrySendError::Full(job)) => job,
        Ok(()) => panic!("writer queue admitted a 33rd waiting job"),
        Err(mpsc::TrySendError::Disconnected(_)) => panic!("writer disconnected during the probe"),
    };
    release.send(()).unwrap();
    assert!(store.inner.tx.send(overflow).is_ok());
    for sequence in 0..=EXPECTED_CAPACITY {
        assert_eq!(results.recv_timeout(watchdog).unwrap(), sequence);
    }
    store.write(|_| Ok(())).unwrap();
}

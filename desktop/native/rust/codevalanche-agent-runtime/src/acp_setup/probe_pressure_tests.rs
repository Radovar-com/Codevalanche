use super::*;

// Keep sending until the real bounded channel refuses a packet. Retry the
// very same packet through the blocking path, which abandonment must release.
fn flood<T>(
    writer: mpsc::SyncSender<T>,
    packet: impl Fn() -> T,
    full: mpsc::Sender<usize>,
    done: mpsc::Sender<()>,
) {
    for sent in 0..2048 {
        match writer.try_send(packet()) {
            Ok(()) => {}
            Err(mpsc::TrySendError::Full(value)) => {
                full.send(sent).unwrap();
                assert!(
                    writer.send(value).is_err(),
                    "packet accepted after abandonment"
                );
                done.send(()).unwrap();
                return;
            }
            Err(_) => panic!("reader gone before capacity was reached"),
        }
    }
    panic!("channel accepted 2048 packets with no reader");
}

#[test]
fn acp_pressure_caps_both_pipes_and_abandon_unblocks_readers() {
    let (writer, output) = output_channel();
    let (links, challenges) = link_channel();
    let (pipe, full_output) = mpsc::channel();
    let (link, full_links) = mpsc::channel();
    let (done, stopped) = mpsc::channel();
    let closed = done.clone();
    let bytes = std::thread::spawn(move || flood(writer, || Some(vec![b'x'; 8192]), pipe, done));
    let urls = std::thread::spawn(move || flood(links, || "fixture".to_owned(), link, closed));
    let started = Instant::now();
    let remaining = || Duration::from_secs(10).saturating_sub(started.elapsed());
    let held = full_output
        .recv_timeout(remaining())
        .expect("output never filled");
    let links = full_links
        .recv_timeout(remaining())
        .expect("challenge pipe never filled");
    assert_eq!((held, links), (32, 8));
    let stop = Instant::now();
    drop((output, challenges));
    for _ in 0..2 {
        stopped
            .recv_timeout(Duration::from_secs(1).saturating_sub(stop.elapsed()))
            .expect("blocked sender did not observe abandonment");
    }
    bytes.join().unwrap();
    urls.join().unwrap();
    eprintln!(
        "retained={held} x 8 KiB, links={links}, abandon={:?}",
        stop.elapsed()
    );
    assert!(stop.elapsed() < Duration::from_secs(1));
    assert!(held <= 32 && links <= 8);
}

#[test]
fn acp_pressure_streams_long_lines_then_recognizes_the_next_challenge() {
    let mut lines = SignInLines::new();
    let mut max = 0;
    let mut total = 0;
    for _ in 0..128 {
        let (passed, links) = lines.push(&[b'x'; 8192]);
        assert!(links.is_empty());
        assert!(passed.iter().all(|b| *b == b'x'));
        total += passed.len();
        max = max.max(lines.pending.len());
    }
    let challenge = format!(
        "{}https://accounts.google.com/example\n",
        policy::ANTIGRAVITY_SIGN_IN_PREFIX
    );
    let (passed, links) = lines.push(format!("\n{challenge}").as_bytes());
    assert_eq!(total + passed.len(), 1024 * 1024 + 1);
    assert_eq!(links.len(), 1);
    eprintln!("retained partial line={max}");
    assert!(max <= 32 * 1024);
}

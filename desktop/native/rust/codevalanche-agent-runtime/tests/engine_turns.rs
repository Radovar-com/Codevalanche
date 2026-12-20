//! Check of 1.1.58 (12 Nov 2026): local turns take the engine one at a time,
//! in the order they asked, and alternate between conversations; a waiting
//! turn says what it waits for, Stop takes it out of line, and giving the
//! round back hands the engine to the next turn. One test: the line is the
//! app's own (process-wide), so its cases run in order.
use codevalanche_agent_runtime::provider_routes::engine::turns::{in_line, take_turn, Waiting};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant};

const GEMMA: &str = "gemma4:26b";
const LFM: &str = "lfm2.5:24b-a2b";

/// Starts a turn on another thread; reports what it waited for, then when it has the engine.
fn waiter(tag: &'static str, cancel: Arc<AtomicBool>, said: Arc<Mutex<Vec<(String, Waiting)>>>, name: &'static str) -> (mpsc::Receiver<bool>, mpsc::Sender<()>, std::thread::JoinHandle<()>) {
    let (got, got_rx) = mpsc::channel();
    let (done_tx, done) = mpsc::channel::<()>();
    let handle = std::thread::spawn(move || {
        let ticket = take_turn(tag, &|| cancel.load(Ordering::SeqCst), &mut |waiting, _| said.lock().unwrap().push((name.to_owned(), waiting)));
        got.send(ticket.is_some()).unwrap();
        if ticket.is_some() {
            let _ = done.recv();
        }
        drop(ticket);
    });
    (got_rx, done_tx, handle)
}

fn waiting_now(rx: &mpsc::Receiver<bool>) -> bool {
    matches!(rx.recv_timeout(Duration::from_millis(400)), Err(mpsc::RecvTimeoutError::Timeout))
}

fn wait_for_line(count: usize) {
    let deadline = Instant::now() + Duration::from_secs(5);
    // rejoin() publishes the ticket but has no notification until it owns the engine.
    loop {
        let queued = in_line();
        if queued == count { return; }
        assert!(queued < count && Instant::now() < deadline, "expected {count} tickets, found {queued}");
        std::thread::yield_now();
    }
}

#[test]
fn local_turns_take_the_engine_one_at_a_time_in_order_and_alternate() {
    let said = Arc::new(Mutex::new(vec![]));
    let never = Arc::new(AtomicBool::new(false));

    // 1. Two conversations on Gemma: B waits for A's turn, says so, then answers.
    let a = take_turn(GEMMA, &|| false, &mut |_, _| panic!("the first turn never waits")).unwrap();
    let (b_got, b_done, b) = waiter(GEMMA, never.clone(), said.clone(), "B");
    assert!(waiting_now(&b_got), "B waits while A has the engine");
    assert_eq!(said.lock().unwrap().first(), Some(&("B".to_owned(), Waiting::SameModel)), "B's row: waiting for its turn");

    // 2. A third conversation on LFM2.5 queues behind B (never interrupting anyone).
    let (c_got, c_done, c) = waiter(LFM, never.clone(), said.clone(), "C");
    assert!(waiting_now(&c_got));

    // 3. A's turn ends (its round is given back): B, then C, in order.
    a.leave();
    assert!(b_got.recv_timeout(Duration::from_secs(5)).unwrap(), "B has the engine after A");
    assert!(waiting_now(&c_got), "C still waits: B came first");
    let c_reasons: Vec<_> = said.lock().unwrap().iter().filter(|(who, _)| who == "C").map(|(_, w)| w.clone()).collect();
    assert!(c_reasons.iter().all(|w| *w == Waiting::OtherModel), "C (LFM2.5) waits behind Gemma turns: then loading its own model: {c_reasons:?}");
    b_done.send(()).unwrap();
    b.join().unwrap();
    assert!(c_got.recv_timeout(Duration::from_secs(5)).unwrap(), "C has the engine after B");
    c_done.send(()).unwrap();
    c.join().unwrap();
    assert_eq!(in_line(), 0, "everyone gave the engine back");

    // 4. A waiting turn on another model says it loads its model next.
    said.lock().unwrap().clear();
    let a = take_turn(LFM, &|| false, &mut |_, _| {}).unwrap();
    let (d_got, d_done, d) = waiter(GEMMA, never.clone(), said.clone(), "D");
    assert!(waiting_now(&d_got));
    assert_eq!(said.lock().unwrap().first(), Some(&("D".to_owned(), Waiting::OtherModel)), "D's row: then loading Gemma");

    // 5. Stop while waiting: the turn leaves the line and the next one moves up.
    let stop = Arc::new(AtomicBool::new(false));
    let (e_got, _e_done, e) = waiter(GEMMA, stop.clone(), said.clone(), "E");
    assert!(waiting_now(&e_got));
    stop.store(true, Ordering::SeqCst);
    assert!(!e_got.recv_timeout(Duration::from_secs(5)).unwrap(), "E was cancelled while waiting");
    e.join().unwrap();
    drop(a);
    assert!(d_got.recv_timeout(Duration::from_secs(5)).unwrap(), "D has the engine; E is gone from the line");
    d_done.send(()).unwrap();
    d.join().unwrap();
    assert_eq!(in_line(), 0);

    // 6. Alternation: two conversations sending back to back take turns.
    let order = Arc::new(Mutex::new(vec![]));
    // Keep both conversations queued. Scheduling alone doesn't guarantee that
    // a competitor arrives before a 60 ms round finishes on a busy machine.
    let mut threads = vec![];
    let (acquired, rounds) = mpsc::channel();
    let (queued, waiting) = mpsc::channel();
    for name in ["X", "Y"] {
        let order = order.clone();
        let acquired = acquired.clone();
        let queued = queued.clone();
        threads.push(std::thread::spawn(move || {
            for _ in 0..3 {
                let mut announced = false;
                let ticket = take_turn(GEMMA, &|| false, &mut |_, _| {
                    if !announced {
                        queued.send(name).unwrap();
                        announced = true;
                    }
                }).unwrap();
                order.lock().unwrap().push(name);
                let (release, ready) = mpsc::channel();
                acquired.send(release).unwrap();
                ready.recv_timeout(Duration::from_secs(10)).unwrap();
                drop(ticket);
            }
        }));
        if name == "X" {
            wait_for_line(1);
        }
    }
    drop(acquired);
    drop(queued);
    for round in 0..6 {
        let release = rounds.recv_timeout(Duration::from_secs(5)).unwrap();
        if round < 5 {
            let next = waiting.recv_timeout(Duration::from_secs(5))
                .unwrap_or_else(|e| panic!("no competing turn in round {round}: {e}"));
            assert_eq!(next, if round % 2 == 0 { "Y" } else { "X" });
        }
        assert_eq!(in_line(), if round < 5 { 2 } else { 1 });
        release.send(()).unwrap();
    }
    threads.into_iter().for_each(|t| t.join().unwrap());
    let order = order.lock().unwrap().clone();
    eprintln!("turn order: {order:?}");
    assert_eq!(order, vec!["X", "Y", "X", "Y", "X", "Y"], "turns alternate between the two conversations");

    // 7. A turn waiting for a person (an approval) gives its place to the next
    // turn; answered, it rejoins at the back, and later turns come after it.
    said.lock().unwrap().clear();
    let p = take_turn(GEMMA, &|| false, &mut |_, _| {}).unwrap();
    let (q_got, q_done, q) = waiter(GEMMA, never.clone(), said.clone(), "Q");
    assert!(waiting_now(&q_got), "Q waits while P answers");
    p.yield_place();
    assert!(q_got.recv_timeout(Duration::from_secs(5)).unwrap(), "P waits for a person: Q has the engine");
    // rejoin blocks until Q leaves. Keep the driver free to release Q.
    let (p_back, resumed) = mpsc::channel();
    let rejoining = std::thread::spawn(move || {
        p.rejoin();
        p_back.send(p).unwrap();
    });
    wait_for_line(2);
    let (r_got, r_done, r) = waiter(GEMMA, never.clone(), said.clone(), "R");
    wait_for_line(3);
    assert!(waiting_now(&r_got), "R asked after P was answered: it waits behind Q and P");
    assert!(matches!(resumed.try_recv(), Err(mpsc::TryRecvError::Empty)), "P still awaits Q");
    q_done.send(()).unwrap();
    q.join().unwrap();
    let p = resumed.recv_timeout(Duration::from_secs(5)).expect("P resumes after Q");
    rejoining.join().unwrap();
    assert!(waiting_now(&r_got), "P (answered first) is ahead of R");
    drop(p);
    assert!(r_got.recv_timeout(Duration::from_secs(5)).unwrap(), "after P, R");
    r_done.send(()).unwrap();
    r.join().unwrap();
    assert_eq!(in_line(), 0);

    // 8. Stop can finish an answered turn while it is waiting to resume.
    // Neither that waiter nor a late acknowledgement may reclaim the engine.
    let a = Arc::new(take_turn(GEMMA, &|| false, &mut |_, _| {}).unwrap());
    a.yield_place();
    let b = take_turn(LFM, &|| false, &mut |_, _| {}).unwrap();
    let (exited, exit) = mpsc::channel();
    let pending = Arc::clone(&a);
    let resuming = std::thread::spawn(move || {
        pending.rejoin();
        exited.send(()).unwrap();
    });
    wait_for_line(2);
    a.leave();
    exit.recv_timeout(Duration::from_secs(5)).expect("Stop releases the waiter before B finishes");
    resuming.join().unwrap();
    a.rejoin();
    assert_eq!(in_line(), 1, "only B remains after a late answer");
    drop(b);
    assert_eq!(in_line(), 0, "the next conversation has a free engine");
}

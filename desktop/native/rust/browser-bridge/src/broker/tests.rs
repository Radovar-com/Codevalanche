use super::*;

fn cmd(id: &str, session: &str, token: &str) -> Value {
    json!({"v":1,"id":id,"session":session,"token":token,"type":"command","action":"start","args":{}})
}
fn transmit(queue: &mut Queue, message: &Value) -> mpsc::Receiver<Response> {
    let (tx, rx) = mpsc::sync_channel(1);
    queue.push(message, tx).unwrap();
    rx
}
fn reply(input: &Value) -> Value {
    json!({"v":1,"type":"result","id":input["id"],"session":input["session"],"token":input["token"],"ok":true,"result":{"title":"page"}})
}

#[test]
fn active_scope_and_request_tokens_are_required() {
    let mut queue = Queue::default();
    let command = cmd("id", "a", "token");
    let rx = transmit(&mut queue, &command);
    let response = reply(&command);
    for field in ["id", "session", "token", "type", "v"] {
        let mut other = response.clone();
        other[field] = json!("mismatch");
        assert!(queue.answer(other).is_none());
        assert!(matches!(rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    }
    let mut pending = response.clone();
    pending["type"] = json!("pending");
    assert_eq!(queue.answer(pending.clone()), Some(pending));
    queue.answer(response.clone());
    assert_eq!(rx.recv().unwrap().unwrap(), response);
    assert!(queue.answer(response).is_none());
}
#[test]
fn stop_drains_its_queue_even_if_another_session_is_busy() {
    let mut queue = Queue::default();
    let a = cmd("i", "a", "token-a");
    let b = cmd("j", "b", "token-b");
    let pending_a = transmit(&mut queue, &a);
    let pending_b = transmit(&mut queue, &b);
    let mut stop = a.clone();
    stop["type"] = json!("stop");
    queue.stop(&stop, true).unwrap();
    assert_eq!(pending_a.recv().unwrap().unwrap_err(), STOPPED);
    assert_eq!(queue.outbound.len(), 2);
    let first: Value = serde_json::from_slice(&queue.outbound.pop_front().unwrap().1).unwrap();
    assert_eq!(first["type"], "stop");
    assert_eq!(queue.outbound.pop_front().unwrap().0, "b");
    assert_eq!(
        queue.push(&a, mpsc::sync_channel(1).0).unwrap_err(),
        STOPPED
    );
    queue.answer(reply(&b));
    assert!(pending_b.recv().unwrap().is_ok());
}
#[test]
fn incompatible_and_duplicate_profiles_never_replace_a_live_port() {
    let peers = Profiles::default();
    let mut hello =
        json!({"v":2,"type":"hello","profile":Uuid::new_v4().to_string(),"browser":"chrome"});
    assert!(matches!(
        handshake(&hello, &peers),
        Err("protocol_mismatch")
    ));
    hello["v"] = json!(1);
    let connected = handshake(&hello, &peers).unwrap();
    assert!(matches!(
        handshake(&hello, &peers),
        Err("profile_connected")
    ));
    assert!(Arc::ptr_eq(
        &connected.1,
        peers.lock().unwrap().get(&connected.0).unwrap()
    ));
}

#[test]
fn native_ipc_two_profiles_stop_cancel_timeout_and_disconnect() {
    let (tx, rx) = mpsc::sync_channel(3); // one Stop and two port closures
    let bridge = ExtensionBroker::start(move |profile, event| {
        let _ = tx.send((profile.to_owned(), event));
    })
    .unwrap();
    assert!(ExtensionBroker::start(|_, _| {}).is_err());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let profile = Uuid::new_v4().to_string();
        let other_profile = Uuid::new_v4().to_string();
        let mut client = ipc::connect().await.unwrap();
        let mut other = ipc::connect().await.unwrap();
        let limit = Duration::from_secs(8);
        for (peer, id) in [(&mut client, &profile), (&mut other, &other_profile)] {
            let input = json!({"v":1,"type":"hello","profile":id,"browser":"chrome"});
            wire::send(peer, &wire::encode(&input).unwrap())
                .await
                .unwrap();
            let hello = timeout(limit, wire::receive(peer)).await.unwrap().unwrap();
            assert_eq!(hello, json!({"v":1,"type":"hello","ok":true}));
        }
        assert_eq!(bridge.profiles().len(), 2);
        let command = cmd("i", "a", "token");
        let port = bridge.clone();
        let wanted = profile.clone();
        let request = command.clone();
        let caller = std::thread::spawn(move || port.request(&wanted, request, limit, &|| false));
        let got = timeout(limit, wire::receive(&mut client))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got, command);
        // Same IDs on the wrong pipe must not satisfy a request.
        wire::send(&mut other, &wire::encode(&reply(&got)).unwrap())
            .await
            .unwrap();
        let mut stop = command.clone();
        stop["type"] = json!("stop");
        wire::send(&mut client, &wire::encode(&stop).unwrap())
            .await
            .unwrap();
        assert_eq!(caller.join().unwrap().unwrap_err(), STOPPED);
        assert_eq!(rx.recv_timeout(limit).unwrap(), (profile.clone(), stop));
        let slow = cmd("j", "b", "token-b");
        assert_eq!(
            bridge
                .request(&profile, slow, Duration::from_millis(100), &|| false)
                .unwrap_err(),
            "browser_timeout"
        );
        let mut next = timeout(limit, wire::receive(&mut client))
            .await
            .unwrap()
            .unwrap();
        if next["type"] == "command" {
            next = timeout(limit, wire::receive(&mut client))
                .await
                .unwrap()
                .unwrap();
        }
        assert_eq!(next["type"], "stop");
        let cancel = cmd("k", "c", "token-c");
        assert_eq!(
            bridge
                .request(&profile, cancel, limit, &|| true)
                .unwrap_err(),
            STOPPED
        );
        bridge.disconnect_browser("chrome");
        for _ in 0..2 {
            assert_eq!(rx.recv_timeout(limit).unwrap().1["type"], "disconnect");
        }
        assert!(bridge.profiles().is_empty());
    });
}

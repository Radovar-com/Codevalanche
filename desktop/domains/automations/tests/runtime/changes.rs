use super::*;

const HOUR: i64 = 3_600_000;

struct Scenario {
    dir: PathBuf,
    w: Workspace,
    c: AdmittedContext,
    agent: Arc<Agent>,
    path: String,
}

impl Scenario {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("automation-{}", uuid::Uuid::new_v4()));
        let (w, c) = fixture_identity(&dir);
        std::fs::create_dir_all(&w.root).unwrap();
        let agent = Arc::new(Agent::default());
        let d = reopen(&dir, &w, &agent);
        std::fs::write(PathBuf::from(&w.root).join("README.md"), "one").unwrap();
        let mut draft = body(&w);
        draft["watchFile"] = json!("README.md");
        draft["enabled"] = json!(true);
        draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
        draft["retryPolicy"] = json!({"strategy":"fixed","maxAttempts":3,"baseDelayMs":1000});
        let created = d.handle(req(&c, "POST", BASE, draft, NOW));
        assert_eq!(created.status, 200, "{}", created.body);
        let path = format!(
            "{BASE}/{}",
            created.body["automation"]["id"].as_str().unwrap()
        );
        Self {
            dir,
            w,
            c,
            agent,
            path,
        }
    }
    fn open(&self) -> AutomationDomain {
        reopen(&self.dir, &self.w, &self.agent)
    }
    fn item(&self, at: i64) -> Value {
        a39_item(&self.open(), &self.c, &self.w, at)
    }
    fn change(&self, text: &str) {
        std::fs::write(PathBuf::from(&self.w.root).join("README.md"), text).unwrap();
    }
    fn check(&self, at: i64) -> Value {
        let tick = self.open().tick(&self.c, at).unwrap();
        assert_eq!(tick["automationErrors"], json!([]));
        let item = self.item(at);
        println!(
            "check={} calls={}",
            item["lastRun"]["changeCheck"],
            self.calls()
        );
        item
    }
    fn decide(&self, id: &Value, allow: bool, at: i64) -> u16 {
        self.open()
            .handle(req(
                &self.c,
                "POST",
                &format!("{}/run", self.path),
                json!({"workspaceRoot":self.w.root,"changeDecision":{"id":id,"allow":allow}}),
                at,
            ))
            .status
    }
    fn calls(&self) -> usize {
        self.agent.starts.lock().unwrap().len()
    }

    fn stop(&self, id: &Value, at: i64) -> u16 {
        self.open()
            .handle(req(
                &self.c,
                "POST",
                &format!("{}/cancel", self.path),
                json!({"workspaceRoot":self.w.root, "runId":id}),
                at,
            ))
            .status
    }
}

#[test]
fn original_measurement_survives_reopen_recheck_and_single_handoff() {
    let s = Scenario::new();
    s.change("a longer value");
    let initial = s.check(SLOT);
    let watch = &initial["automation"]["watch"];
    let id = &watch["pendingId"];
    let result = json!({"checkedAt":iso(SLOT).unwrap(),"previousBytes":3,"bytes":14});
    assert_eq!(watch["result"], result);
    assert!(!watch.to_string().contains("a longer value"));
    let now = SLOT + HOUR;
    assert_eq!(s.check(now)["automation"]["watch"]["result"], result);
    assert_eq!(s.item(now + 1)["automation"]["watch"]["result"], result);
    assert_eq!(s.calls(), 0);
    assert_eq!(s.decide(id, true, now + 2), 200);
    assert_eq!(s.decide(id, true, now + 3), 409);
    let request = s.agent.starts.lock().unwrap()[0].clone();
    assert_eq!(request.run["changeResult"], result);
    assert_eq!(s.stop(&json!(request.lease.run_id), now + 4), 200);
    terminal(&s.agent, &request, CompletionOutcomeV1::Canceled);
    s.open().poll(&s.c, now + 5).unwrap();
    assert_eq!(s.item(now + 6)["lastRun"]["changeResult"], result);
    assert_eq!(s.decide(id, true, now + 7), 409);
    assert_eq!(s.calls(), 1);
}

#[test]
fn stop_waiting_review_is_durable_and_cannot_stop_a_different_version() {
    let s = Scenario::new();
    s.change("two");
    let old = s.check(SLOT)["automation"]["watch"]["pendingId"].clone();
    s.change("new");
    let now = SLOT + HOUR;
    let current = s.check(now)["automation"]["watch"]["pendingId"].clone();
    assert_eq!(s.stop(&old, now + 1), 409);
    assert_eq!(s.stop(&current, now + 2), 200);
    let item = s.item(now + 3);
    assert!(item["automation"]["watch"]["pendingId"].is_null());
    assert_eq!(item["automation"]["watch"]["resolution"], "stopped");
    assert_eq!(s.decide(&current, true, now + 4), 409);
    assert_eq!(s.check(now + HOUR)["lastRun"]["changeCheck"], "unchanged");
    assert!(s.agent.cancels.lock().unwrap().is_empty());
    assert_eq!(s.calls(), 0);
}

#[test]
fn observed_mismatch_or_failed_check_cannot_revive_after_content_is_restored() {
    for unreadable in [false, true] {
        let s = Scenario::new();
        s.change("two");
        let old = s.check(SLOT)["automation"]["watch"]["pendingId"].clone();
        if unreadable {
            s.change(&"x".repeat(8 * 1024 * 1024 + 1));
            assert_eq!(
                s.check(SLOT + HOUR)["lastRun"]["changeCheck"],
                "unavailable"
            );
        } else {
            s.change("three");
            assert_eq!(s.decide(&old, true, SLOT + 1), 409);
        }
        s.change("two");
        assert_eq!(s.decide(&old, true, SLOT + HOUR + 1), 409);
        assert_eq!(s.calls(), 0);
    }
}

#[test]
fn pause_or_new_condition_dismisses_the_pending_result_even_after_resume() {
    for patch in [
        json!({"enabled":false}),
        json!({"stopCondition":"Review only explicit changes"}),
        json!({"trigger":{"type":"manual"}}),
        json!({"watchFile":"CHANGELOG.md"}),
    ] {
        let s = Scenario::new();
        s.change("two");
        std::fs::write(PathBuf::from(&s.w.root).join("CHANGELOG.md"), "two").unwrap();
        let old = s.check(SLOT)["automation"]["watch"]["pendingId"].clone();
        for (i, mut body) in [patch, json!({"enabled":true})].into_iter().enumerate() {
            body["workspaceRoot"] = json!(s.w.root);
            assert_eq!(
                s.open()
                    .handle(req(&s.c, "PATCH", &s.path, body, SLOT + 1 + i as i64))
                    .status,
                200
            );
        }
        let watch = &s.item(SLOT + 3)["automation"]["watch"];
        assert!(watch["pendingId"].is_null());
        assert!(watch["result"].is_null());
        assert_eq!(s.decide(&old, true, SLOT + 4), 409);
        assert_eq!(s.calls(), 0);
    }
}

#[test]
fn unchanged_then_approved_once_across_real_reopens() {
    let s = Scenario::new();
    s.change("one");
    let item = s.check(SLOT);
    assert_eq!(s.calls(), 0);
    assert_eq!(item["lastRun"]["changeCheck"], "unchanged");
    assert!(!item["running"].as_bool().unwrap());
    assert!(item["automation"]["watch"].get("digest").is_none());
    s.change("two");
    let item = s.check(SLOT + HOUR);
    let id = &item["automation"]["watch"]["pendingId"];
    assert_eq!(id, &item["lastRun"]["runId"]);
    assert_eq!(item["lastRun"]["outcome"], "waiting_review");
    let at = SLOT + 2 * HOUR;
    assert_eq!(s.check(at)["automation"]["watch"]["pendingId"], *id);
    assert_eq!(s.calls(), 0);
    assert_eq!(s.decide(id, true, at + 1), 200);
    assert_eq!(s.decide(id, true, at + 2), 409);
    let started = s.agent.starts.lock().unwrap()[0].clone();
    assert_eq!(started.run["changeReviewId"], *id);
    assert_eq!(
        started.definition["instructions"],
        body(&s.w)["instructions"]
    );
    terminal(&s.agent, &started, CompletionOutcomeV1::Success);
    s.open().poll(&s.c, at + 3).unwrap();
    assert_eq!(s.item(at + 4)["lastRun"]["summary"], "observed");
    assert_eq!(s.decide(id, true, at + 5), 409);
    assert_eq!(s.check(at + HOUR)["lastRun"]["changeCheck"], "unchanged");
    println!("approved total calls={}", s.calls());
    assert_eq!(s.calls(), 1);
}

#[test]
fn decline_and_superseded_version_never_run() {
    let s = Scenario::new();
    s.change("two");
    let first = s.check(SLOT)["automation"]["watch"]["pendingId"].clone();
    assert_eq!(s.calls(), 0);
    assert_eq!(s.decide(&first, false, SLOT + 1), 200);
    let declined = s.item(SLOT + 2);
    assert_eq!(declined["automation"]["watch"]["declined"], true);
    assert!(declined["automation"]["watch"]["result"].is_null());
    assert_eq!(s.decide(&first, true, SLOT + 2), 409);
    assert_eq!(s.check(SLOT + HOUR)["lastRun"]["changeCheck"], "unchanged");
    s.change("three");
    let at = SLOT + 2 * HOUR;
    let second = s.check(at)["automation"]["watch"]["pendingId"].clone();
    s.change("newer");
    assert_eq!(s.decide(&second, true, at + 1), 409);
    assert_ne!(
        s.check(at + HOUR)["automation"]["watch"]["pendingId"],
        second
    );
    assert_eq!(s.calls(), 0);
}

#[test]
fn two_windows_can_consume_a_reopened_review_only_once() {
    let s = Scenario::new();
    s.change("two");
    let item = s.check(SLOT);
    let watch = &item["automation"]["watch"];
    assert_eq!(watch["result"]["bytes"], watch["result"]["previousBytes"]);
    assert_eq!(watch["result"]["bytes"], 3);
    let barrier = std::sync::Barrier::new(2);
    let decide = || {
        barrier.wait();
        s.decide(&watch["pendingId"], true, SLOT + 1)
    };
    let mut replies = std::thread::scope(|scope| {
        let first = scope.spawn(decide);
        [decide(), first.join().unwrap()]
    });
    replies.sort();
    assert_eq!(replies, [200, 409]);
    assert_eq!(s.calls(), 1);
}

#[test]
fn legacy_watch_has_no_invented_size_and_next_check_records_real_bytes() {
    let s = Scenario::new();
    {
        let g = WorkspaceStore::open(&s.w).unwrap().lock().unwrap();
        let mut rows: Vec<Value> = g.read("automations.json").unwrap();
        let digest = rows[0]["watch"]["digest"].clone();
        rows[0]["watch"] = json!({"file":"README.md","digest":digest,"declined":false});
        g.write("automations.json", &rows).unwrap();
    }
    s.change("EDIT");
    let item = s.check(SLOT);
    let watch = &item["automation"]["watch"];
    assert_eq!(watch["result"]["bytes"], 4);
    assert!(watch["result"].get("previousBytes").is_none());
    assert!(watch.get("baselineBytes").is_none());
    assert_eq!(s.decide(&watch["pendingId"], false, SLOT + 1), 200);
    assert_eq!(s.calls(), 0);
}

#[test]
fn disconnected_after_dispatch_never_reuses_approval() {
    let s = Scenario::new();
    s.change("two");
    let id = s.check(SLOT)["automation"]["watch"]["pendingId"].clone();
    assert_eq!(s.calls(), 0);
    *s.agent.start_unavailable.lock().unwrap() = true;
    assert_eq!(s.decide(&id, true, SLOT + 1), 503);
    assert_eq!(s.calls(), 1);
    assert_eq!(s.decide(&id, true, SLOT + 2), 409);
    let now = SLOT + 70_000;
    assert!(s.open().poll(&s.c, now).is_err());
    assert_eq!(s.item(now)["recoveryUnconfirmed"], true);
    *s.agent.absent.lock().unwrap() = true;
    s.open().poll(&s.c, now + 1).unwrap();
    assert_eq!(s.item(now + 1)["lastRun"]["interruptedByRestart"], true);
    s.check(SLOT + HOUR);
    assert_eq!(s.calls(), 1);
}

#[test]
fn editing_instructions_invalidates_old_approval_and_manual_checks_stay_local() {
    let s = Scenario::new();
    s.change("two");
    let run = s.open().handle(req(
        &s.c,
        "POST",
        &format!("{}/run", s.path),
        json!({"workspaceRoot":s.w.root}),
        NOW + 1,
    ));
    assert_eq!(run.status, 200);
    assert_eq!(run.body["changeCheck"], "changed");
    let original = s.item(NOW + 2)["automation"]["watch"]["pendingId"].clone();
    let patch = s.open().handle(req(&s.c,"PATCH",&s.path,
        json!({"workspaceRoot":s.w.root,"instructions":"Read only the changelog","watchFile":"README.md"}),NOW+3));
    assert_eq!(patch.status, 200);
    assert!(patch.body["automation"]["watch"].get("digest").is_none());
    let updated = &patch.body["automation"]["watch"]["pendingId"];
    assert_ne!(updated, &original);
    assert_eq!(s.decide(&original, true, NOW + 4), 409);
    assert_eq!(s.calls(), 0);
    assert_eq!(s.decide(updated, true, NOW + 5), 200);
    assert_eq!(s.calls(), 1);
    assert_eq!(
        s.agent.starts.lock().unwrap()[0].definition["instructions"],
        "Read only the changelog"
    );
}

#[test]
fn unreadable_check_does_not_replace_the_baseline_or_allow_a_retry() {
    let s = Scenario::new();
    s.change(&"x".repeat(8 * 1024 * 1024 + 1));
    let failure = s.check(SLOT);
    assert_eq!(failure["lastRun"]["changeCheck"], "unavailable");
    assert_eq!(failure["lastRun"]["outcome"], "failed");
    let retry = s.open().handle(req(
        &s.c,
        "POST",
        &format!("{}/retry", s.path),
        json!({"workspaceRoot":s.w.root,"runId":failure["lastRun"]["runId"]}),
        SLOT + 1,
    ));
    assert_eq!(retry.status, 409);
    s.change("one");
    assert_eq!(s.check(SLOT + HOUR)["lastRun"]["changeCheck"], "unchanged");
    assert_eq!(s.calls(), 0);
}

#[test]
fn missing_file_and_untrusted_paths_never_start_the_agent() {
    let s = Scenario::new();
    for file in ["../README.md", ".env", "package.json"] {
        let r = s.open().handle(req(
            &s.c,
            "PATCH",
            &s.path,
            json!({"workspaceRoot":s.w.root,"watchFile":file}),
            NOW + 1,
        ));
        assert_eq!(r.status, 400, "{file}");
    }
    assert_eq!(s.calls(), 0);
}

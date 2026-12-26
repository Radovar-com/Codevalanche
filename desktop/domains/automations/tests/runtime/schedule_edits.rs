//! Exercise the real definition routes and scheduler against a controlled clock.
use super::*;

const URL: &str = "/api/codevalanche-desktop/automations";
const MINUTE: i64 = 60_000;

fn hourly(minute: u8) -> Value {
    json!({"type":"schedule","preset":"hourly","time":format!("0:{minute:02}")})
}

struct Schedule {
    dir: PathBuf,
    domain: AutomationDomain,
    agent: Arc<Agent>,
    context: AdmittedContext,
    workspace: Workspace,
    path: String,
}

impl Schedule {
    fn new(minute: u8, policy: &str) -> Self {
        let (dir, domain, agent, _, context, workspace) = fixture();
        let mut draft = body(&workspace);
        draft["enabled"] = json!(true);
        draft["trigger"] = hourly(minute);
        draft["misfirePolicy"] = json!(policy);
        let created = domain.handle(req(&context, "POST", URL, draft, NOW));
        assert_eq!(created.status, 200, "{}", created.body);
        let id = created.body["automation"]["id"].as_str().unwrap();
        Self {
            dir,
            domain,
            agent,
            context,
            workspace,
            path: format!("{URL}/{id}"),
        }
    }

    fn edit(&self, ms: i64, mut patch: Value) {
        patch["workspaceRoot"] = json!(self.workspace.root);
        let reply = self.domain.handle(req(
            &self.context,
            "PATCH",
            &self.path,
            patch.clone(),
            NOW + ms,
        ));
        assert_eq!(reply.status, 200, "{}", reply.body);
        for field in ["enabled", "instructions", "name", "misfirePolicy"] {
            if let Some(value) = patch.get(field) {
                assert_eq!(&reply.body["automation"][field], value);
            }
        }
    }

    fn next(&self, ms: i64) -> Value {
        let mut list = req(&self.context, "GET", URL, Value::Null, NOW + ms);
        list.query
            .push(("workspaceRoot".into(), self.workspace.root.clone()));
        let reply = self.domain.handle(list);
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body["items"].as_array().unwrap().len(), 1);
        reply.body["items"][0]["nextRunAt"].clone()
    }

    fn restart(&mut self, zone: &str) {
        self.workspace.time_zone = zone.into();
        self.domain = AutomationDomain::open(
            self.dir.join("profile"),
            Arc::new(Projects(self.workspace.clone())),
            self.agent.clone(),
            Arc::new(Beat::default()),
        )
        .unwrap();
    }

    fn beat(&self, ms: i64) -> Value {
        let result = self.domain.tick(&self.context, NOW + ms).unwrap();
        assert_eq!(result["automationErrors"], json!([]));
        assert_eq!(result["retried"], json!([]));
        result
    }

    fn check(&self, ms: i64, next: Value, due: i64, outcome: &str, revision: u64) {
        let first = self.beat(ms);
        let second = self.beat(ms + 5_000);
        let starts = self.agent.starts.lock().unwrap();
        let runs: Vec<_> = starts.iter().map(|r| json!({"revision":r.definition["revision"],"scheduledFor":r.run["scheduledFor"],"trigger":r.run["triggerFired"]})).collect();
        println!(
            "schedule {}",
            json!({"nextRunAt":next,"delay":ms-due,"expect":outcome,"starts":runs,"skips":first["skipped"],"secondFired":second["fired"],"secondSkipped":second["skipped"]})
        );
        assert_eq!(second["fired"], json!([]));
        assert_eq!(second["skipped"], json!([]));
        let skip = outcome == "skip";
        let fire = outcome == "catch_up" || outcome == "schedule";
        assert_eq!(
            first["skipped"].as_array().unwrap().len(),
            usize::from(skip)
        );
        assert_eq!(first["fired"].as_array().unwrap().len(), usize::from(fire));
        assert_eq!(starts.len(), usize::from(fire));
        if skip {
            assert_eq!(first["skipped"][0]["skipReason"], "misfire_policy");
            assert_eq!(first["skipped"][0]["scheduledFor"], iso(NOW + due).unwrap());
        }
        if fire {
            assert_eq!(starts[0].definition["revision"], revision);
            assert_eq!(starts[0].run["scheduledFor"], iso(NOW + due).unwrap());
            assert_eq!(starts[0].run["triggerFired"], outcome);
        }
    }
}

fn late(edit: Value, lag: i64, policy: &str, restart: bool) {
    let mut s = Schedule::new(1, policy);
    if !edit.is_null() {
        s.edit(30_000, edit.clone());
    }
    let next = s.next(30_000);
    assert_eq!(next, iso(NOW + MINUTE).unwrap());
    if restart {
        s.restart("Europe/Helsinki");
    }
    let expect = if lag <= 150_000 {
        "schedule"
    } else if policy == "skip" {
        "skip"
    } else {
        "catch_up"
    };
    s.check(
        MINUTE + lag,
        next,
        MINUTE,
        expect,
        if edit.is_null() { 1 } else { 2 },
    );
    if let Some(run) = s.agent.starts.lock().unwrap().first() {
        for field in ["instructions", "name"] {
            if let Some(value) = edit.get(field) {
                assert_eq!(&run.definition[field], value);
            }
        }
    };
}

#[test]
fn unchanged_schedule_handles_both_policies_at_and_after_the_limit() {
    for lag in [150_000, 150_001, 180_000] {
        for policy in ["run_once", "skip"] {
            late(Value::Null, lag, policy, false);
        }
    }
}

#[test]
fn instructions_at_limit() {
    late(
        json!({"instructions":"changed"}),
        150_000,
        "run_once",
        false,
    );
    late(json!({"instructions":"changed"}), 150_000, "skip", false);
}

#[test]
fn instructions_one_millisecond_after_limit() {
    late(
        json!({"instructions":"changed"}),
        150_001,
        "run_once",
        false,
    );
}

#[test]
fn instructions_three_minutes_late() {
    late(
        json!({"instructions":"changed"}),
        180_000,
        "run_once",
        false,
    );
}

#[test]
fn rename_three_minutes_late() {
    late(json!({"name":"renamed"}), 180_000, "run_once", false);
}

#[test]
fn explicit_skip_records_one_missed_occurrence() {
    late(json!({"instructions":"changed"}), 180_000, "skip", false);
    late(json!({"name":"renamed"}), 150_001, "skip", false);
}

#[test]
fn rename_survives_restart() {
    late(json!({"name":"renamed"}), 180_000, "run_once", true);
}

#[test]
fn moving_minute_into_the_past_only_fires_next_hour() {
    let s = Schedule::new(20, "run_once");
    s.edit(80_000, json!({"trigger":hourly(1)}));
    let next = s.next(80_000);
    assert_eq!(next, iso(NOW + 61 * MINUTE).unwrap());
    s.check(85_000, next.clone(), MINUTE, "none", 2);
    s.check(61 * MINUTE, next, 61 * MINUTE, "schedule", 2);
}

#[test]
fn moving_minute_into_the_future_fires_on_time() {
    let s = Schedule::new(20, "run_once");
    s.edit(80_000, json!({"trigger":hourly(2)}));
    let next = s.next(80_000);
    assert_eq!(next, iso(NOW + 2 * MINUTE).unwrap());
    s.check(85_000, next.clone(), 2 * MINUTE, "none", 2);
    s.check(2 * MINUTE, next, 2 * MINUTE, "schedule", 2);
}

#[test]
fn new_schedule_starts_at_save_not_at_first_beat_after_restart() {
    let mut s = Schedule::new(20, "run_once");
    s.edit(80_000, json!({"trigger":hourly(2)}));
    let next = s.next(80_000);
    s.restart("Europe/Helsinki");
    s.check(5 * MINUTE, next, 2 * MINUTE, "catch_up", 2);
}

#[test]
fn saving_exactly_on_the_new_minute_still_starts_in_the_future() {
    let s = Schedule::new(20, "run_once");
    s.edit(MINUTE, json!({"trigger":hourly(1)}));
    let next = s.next(MINUTE);
    assert_eq!(next, iso(NOW + 61 * MINUTE).unwrap());
    s.check(MINUTE + 1, next, MINUTE, "none", 2);
}

#[test]
fn only_the_latest_schedule_edit_is_effective_when_there_is_no_intervening_beat() {
    let mut s = Schedule::new(20, "run_once");
    s.edit(30_000, json!({"trigger":hourly(1)}));
    s.edit(75_000, json!({"trigger":hourly(2)}));
    s.edit(90_000, json!({"name":"final"}));
    s.restart("Europe/Helsinki");
    let next = s.next(90_000);
    assert_eq!(next, iso(NOW + 2 * MINUTE).unwrap());
    s.check(5 * MINUTE, next, 2 * MINUTE, "catch_up", 4);
}

#[test]
fn pausing_across_the_slot_then_resuming_without_a_beat_owes_nothing() {
    let mut s = Schedule::new(1, "run_once");
    s.edit(10_000, json!({"enabled":false}));
    s.edit(30_000, json!({"name":"changed"}));
    s.edit(80_000, json!({"enabled":true}));
    let next = s.next(80_000);
    s.restart("Europe/Helsinki");
    s.check(85_000, next.clone(), MINUTE, "none", 2);
    s.check(61 * MINUTE, next, 61 * MINUTE, "schedule", 2);
}

#[test]
fn edited_task_keeps_the_old_zone_occurrence_across_restart() {
    let mut s = Schedule::new(20, "run_once");
    s.edit(
        5_000,
        json!({"trigger":{"type":"schedule","preset":"daily","time":"10:01"}}),
    );
    s.edit(30_000, json!({"name":"renamed"}));
    let next = s.next(30_000);
    assert_eq!(next, iso(NOW + MINUTE).unwrap());
    s.restart("Europe/London");
    s.check(4 * MINUTE, next, MINUTE, "catch_up", 3);
}

#[test]
fn editing_an_already_started_task_does_not_cancel_or_repeat_it() {
    let s = Schedule::new(1, "run_once");
    *s.agent.running.lock().unwrap() = true;
    let launched = s.beat(MINUTE);
    assert_eq!(launched["fired"].as_array().unwrap().len(), 1);
    let before = s.domain.custody_snapshot().unwrap().active.unwrap();
    s.edit(70_000, json!({"trigger":hourly(2)}));
    s.edit(80_000, json!({"instructions":"changed"}));
    assert_eq!(s.beat(85_000)["fired"], json!([]));
    let after = s.domain.custody_snapshot().unwrap().active.unwrap();
    assert_eq!(before.delivery_id, after.delivery_id);
    assert_eq!(before.definition_fingerprint, after.definition_fingerprint);
    assert!(s.agent.cancels.lock().unwrap().is_empty());
    let starts = s.agent.starts.lock().unwrap();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].definition["revision"], 1);
    assert_eq!(starts[0].run["scheduledFor"], iso(NOW + MINUTE).unwrap());
}

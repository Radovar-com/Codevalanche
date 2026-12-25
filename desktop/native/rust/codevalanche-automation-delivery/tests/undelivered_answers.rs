//! The owner's answer waits only while another automation works in the same folder, and
//! no other delivery starts before it reaches its agent.
use codevalanche_automation_delivery::{
    AnswerAdmissionV1, AuthorityIdV1, AuthorityProjectionV1, AuthorityStateV1, AuthorityStore,
    AutomationDeliveryAuthority, CompletionOutcomeV1, DeliveryLeaseV1, MisfirePolicyV1,
    RetryPolicyV1, RetryStrategyV1, SchedulePresetV1, ScheduleSpecV1, UpsertModeV1, MAX_ANSWER_BYTES,
};

const NOW: i64 = 1_800_000_000_000;

fn definition(name: &str, folder: &str) -> AuthorityProjectionV1 {
    AuthorityProjectionV1 {
        authority_id: AuthorityIdV1::parse(&format!("adv1:{}:atm_{name}", folder.repeat(64))).unwrap(),
        automation_id: format!("atm_{name}"),
        workspace_root_digest: folder.repeat(64),
        revision: 1,
        fingerprint: "f".repeat(64),
        created_at_ms: NOW,
        enabled: true,
        time_zone: "UTC".into(),
        schedule: Some(ScheduleSpecV1 { preset: SchedulePresetV1::Hourly, hour: 0, minute: 0, weekday: None }),
        misfire_policy: MisfirePolicyV1::RunOnce,
        retry_policy: RetryPolicyV1 { strategy: RetryStrategyV1::None, max_attempts: 1, base_delay_ms: 1000, max_delay_ms: 4000, retry_canceled: false },
        cooldown_until_ms: None,
        definition_fingerprint: "d".repeat(64),
    }
}

struct Scheduler {
    authority: AutomationDeliveryAuthority,
    now: i64,
}
impl Scheduler {
    fn new() -> Self {
        Self { authority: AutomationDeliveryAuthority::new(AuthorityStateV1::new("0".repeat(24))), now: NOW }
    }
    fn run(&mut self, name: &str, folder: &str) -> Result<DeliveryLeaseV1, &'static str> {
        let one = definition(name, folder);
        self.now += 1;
        if !self.authority.state().authorities.contains_key(one.authority_id.as_str()) {
            self.authority.upsert_authority(one.clone(), UpsertModeV1::Disabled, self.now).unwrap();
            self.authority.activate_authority(&one.authority_id, one.fingerprint.clone(), &[], self.now).unwrap();
        }
        self.authority.claim_manual(&one.authority_id, &one.fingerprint, "owner", None, self.now).map_err(|error| error.code())
    }
    /// Started, then its agent asks the owner something.
    fn asks(&mut self, name: &str, folder: &str) -> DeliveryLeaseV1 {
        let lease = self.run(name, folder).unwrap();
        self.now += 1;
        assert!(self.authority.park(&lease, self.now).unwrap());
        lease
    }
    fn end(&mut self, lease: &DeliveryLeaseV1) {
        self.now += 1;
        let now = self.now;
        let held = self.authority.state().leases().find(|held| held.delivery_id == lease.delivery_id).unwrap().clone();
        self.authority.on_lease(&held, |a| a.complete_observed(&held, "proof", CompletionOutcomeV1::Success, true, now)).unwrap();
    }
    fn answer(&mut self, lease: &DeliveryLeaseV1, key: &str) -> AnswerAdmissionV1 {
        self.authority.answer_arrives(&lease.delivery_id, key, "yes").unwrap()
    }
    fn goes(&mut self, lease: &DeliveryLeaseV1, key: &str) -> bool {
        self.authority.answer_goes(&lease.delivery_id, key)
    }
}

#[test]
fn an_answer_waits_for_the_one_that_works_in_its_folder_and_goes_before_any_new_one() {
    let mut s = Scheduler::new();
    let waiting = s.asks("asks", "a");
    let working = s.run("works", "a").unwrap();
    assert_eq!(s.answer(&waiting, "q"), AnswerAdmissionV1::Waits);
    assert_eq!(s.answer(&waiting, "q"), AnswerAdmissionV1::Known, "a second click changes nothing");
    assert!(!s.goes(&waiting, "q"));
    s.end(&working);
    // The other one ended: the answer goes first, whatever else is due.
    assert_eq!(s.run("third", "a"), Err("active_lease_exists"));
    assert!(s.goes(&waiting, "q"));
    assert_eq!(s.run("third", "a"), Err("active_lease_exists"), "it is on its way");
    s.authority.answer_done(&waiting.delivery_id, "q", true);
    assert_eq!(s.run("third", "a"), Err("active_lease_exists"), "its agent works");
    assert!(s.authority.state().answers.is_empty());
    s.end(&waiting);
    assert!(s.run("third", "a").is_ok());
}

#[test]
fn an_answer_goes_at_once_when_nothing_works_in_its_folder() {
    let mut s = Scheduler::new();
    let (waiting, forgotten) = (s.asks("asks", "a"), s.asks("forgotten", "a"));
    let elsewhere = s.run("elsewhere", "b").unwrap();
    assert_eq!(s.answer(&waiting, "q"), AnswerAdmissionV1::Goes, "another folder and a forgotten question hold back nothing");
    // It works now, so the one that was forgotten waits for it in turn.
    assert_eq!(s.answer(&forgotten, "q"), AnswerAdmissionV1::Waits);
    s.authority.answer_done(&waiting.delivery_id, "q", true);
    s.end(&elsewhere);
    assert!(!s.goes(&forgotten, "q"));
    s.end(&waiting);
    assert!(s.goes(&forgotten, "q"));
}

/// Both answers came while a third worked: they go one after the other, never at once
/// and never each waiting for the other.
#[test]
fn two_answers_that_waited_go_one_after_the_other() {
    let mut s = Scheduler::new();
    let (one, two) = (s.asks("one", "a"), s.asks("two", "a"));
    let working = s.run("works", "a").unwrap();
    assert_eq!((s.answer(&one, "q"), s.answer(&two, "q")), (AnswerAdmissionV1::Waits, AnswerAdmissionV1::Waits));
    // Neither asks anything any more, so both look like they work.
    for lease in [&one, &two] {
        s.now += 1;
        let held = s.authority.state().leases().find(|held| held.delivery_id == lease.delivery_id).unwrap().clone();
        s.authority.observe_parked(&held, true, true, s.now).unwrap();
    }
    s.end(&working);
    assert!(s.goes(&one, "q"));
    assert!(!s.goes(&two, "q"));
    s.authority.answer_done(&one.delivery_id, "q", true);
    assert!(!s.goes(&two, "q"));
    s.end(&one);
    assert!(s.goes(&two, "q"));
}

#[test]
fn an_answer_not_given_is_kept_and_one_with_nobody_left_holds_back_nothing() {
    let mut s = Scheduler::new();
    let waiting = s.asks("asks", "a");
    assert_eq!(s.answer(&waiting, "first"), AnswerAdmissionV1::Goes);
    s.authority.answer_waits(&waiting.delivery_id, "first");
    assert_eq!(s.answer(&waiting, "second"), AnswerAdmissionV1::Waits, "one delivery's answers keep their order");
    assert!(s.goes(&waiting, "first"));
    s.end(&waiting);
    assert_eq!(s.authority.answer_arrives(&waiting.delivery_id, "q", "yes").unwrap(), AnswerAdmissionV1::Unknown);
    assert!(s.run("other", "a").is_ok(), "what it was for has ended");
}

#[test]
fn a_kept_answer_survives_a_restart_and_a_file_without_any_reads_as_before() {
    let root = std::env::temp_dir().join(format!("undelivered-answers-{}-{NOW}", std::process::id()));
    let store = AuthorityStore::open(&root).unwrap();
    let mut s = Scheduler::new();
    let waiting = s.asks("asks", "a");
    s.run("works", "a").unwrap();
    store.transact_authority(|authority| { *authority = s.authority; Ok(()) }).unwrap();
    let file = root.join("authority-v1.json");
    assert!(!std::fs::read_to_string(&file).unwrap().contains("answers"), "an older app still reads this file");
    store.transact_authority(|authority| authority.answer_arrives(&waiting.delivery_id, "q", "{\"grant\":\"auto\"}")).unwrap();
    let kept = AuthorityStore::open(&root).unwrap().read().unwrap().answers;
    assert_eq!(kept.iter().map(|a| (a.key.as_str(), a.body.as_str(), a.waits)).collect::<Vec<_>>(), [("q", "{\"grant\":\"auto\"}", true)]);
    let long = "x".repeat(MAX_ANSWER_BYTES + 1);
    let refused = store.transact_authority(|authority| authority.answer_arrives(&waiting.delivery_id, "long", &long));
    assert_eq!(refused.unwrap_err().code(), "state_capacity_exhausted");
    std::fs::remove_dir_all(&root).unwrap();
}

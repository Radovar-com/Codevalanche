//! Verificare independenta F04. Fiecare test cere comportamentul din mandat 3.5.
use std::sync::Arc;

use serde_json::json;

use crate::engine::OwnerMessage;
use crate::engine_tests::{args, setup, start, start_isolated, Fake, Gate, WS};
use crate::model::{AgentState, PAUSED_WITH_PROJECT};
use crate::store_tests::open;
use crate::turns::{TurnEnd, TurnOrigin};
use crate::{tools, Missions, Phase};

fn agent(m: &Missions, title: &str) -> crate::Agent {
    m.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap()
}
fn ticks(m: &Missions, fake: &Fake, n: usize) {
    for _ in 0..n {
        fake.advance_for_tests(1_000);
        m.tick(WS).unwrap();
    }
}
fn minutes(m: &Missions, fake: &Fake, n: usize) {
    for _ in 0..n {
        fake.advance_for_tests(60_000);
        m.tick(WS).unwrap();
    }
}
fn phase(fake: &Fake, run: &str) -> Phase {
    fake.w().runs.get(run).unwrap().phase
}
/// Coordonatorul a fost trezit de rezultatul Task 0; intoarce rularea trezirii.
fn woken(m: &Missions, fake: &Fake) -> String {
    start(m, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    fake.finish(&agent(m, "Task 0").run_id.unwrap());
    minutes(m, fake, 4);
    let wake = m.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1", "pregatire: coordonatorul trezit");
    wake
}

// --- pauza

#[test]
fn a01_pauza_opreste_si_tura_pornita_de_trezirea_agentului() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    m.pause_project(WS).unwrap();
    ticks(&m, &fake, 2);
    // wake_after / monitor / mesaj de la alt agent: coada conversatiei porneste o tura fara marcajul omului.
    fake.set("run_timer", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &agent(&m, "Task 0").conversation_id, "run_timer", TurnOrigin::Unknown, None).unwrap();
    ticks(&m, &fake, 3);
    let view = m.pause_view(WS).unwrap().unwrap();
    assert_eq!(phase(&fake, "run_timer"), Phase::Cancelled, "tura pornita singura in pauza merge mai departe; {view}");
}

#[test]
fn a02_trezirea_agentului_in_pauza_nu_il_scoate_de_la_reluare() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    m.pause_project(WS).unwrap();
    ticks(&m, &fake, 2);
    fake.set("run_timer", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &agent(&m, "Task 0").conversation_id, "run_timer", TurnOrigin::Unknown, None).unwrap();
    fake.set("run_timer", Phase::Finished, "The timer fired.", 3);
    ticks(&m, &fake, 2);
    let view = m.pause_view(WS).unwrap().unwrap();
    assert_eq!(view["resumes"].as_array().unwrap().len(), 1, "lucrarea oprita de pauza nu mai e in lista de reluat: {view}");
}

#[test]
fn a03_tura_directa_ajunsa_la_limita_nu_ramane_sa_reporneasca_in_pauza() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    fake.finish(&agent(&m, "Task 0").run_id.unwrap());
    ticks(&m, &fake, 1);
    fake.set("run_owner", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &agent(&m, "Task 0").conversation_id, "run_owner", TurnOrigin::Owner, None).unwrap();
    fake.set("run_owner", Phase::QuotaPaused, "", 2);
    ticks(&m, &fake, 1);
    m.pause_project(WS).unwrap();
    ticks(&m, &fake, 3);
    assert_ne!(phase(&fake, "run_owner"), Phase::QuotaPaused,
        "runtime-ul reia singur orice rulare quota_paused la resetare; {}", m.pause_view(WS).unwrap().unwrap());
}

#[test]
fn a04_dupa_reluare_vestile_trezirii_oprite_ajung_la_coordonator_cand_modelul_fusese_deja_chemat() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().dispatched = true; // raspunsul portului real pentru orice rulare care a ajuns la model
    woken(&m, &fake);
    m.pause_project(WS).unwrap();
    ticks(&m, &fake, 2);
    let before = fake.started_len();
    m.resume_project(WS, &[]).unwrap();
    // Sub 10 minute: altfel porneste reamintirea pentru lucru neverificat, care e alta trezire.
    minutes(&m, &fake, 5);
    let cards = m.store.open_owner_cards(WS).unwrap().len();
    assert_eq!(fake.started_len(), before + 1, "nicio trezire dupa Reia; carduri deschise: {cards}");
}

#[test]
fn a05_dupa_reluare_nu_se_pierde_tacut_trezirea_oprita_la_jumatatea_textului() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().dispatched = true;
    let wake = woken(&m, &fake);
    fake.set(&wake, Phase::Running, "I am looking at", 4);
    m.pause_project(WS).unwrap();
    ticks(&m, &fake, 2);
    let before = fake.started_len();
    m.resume_project(WS, &[]).unwrap();
    minutes(&m, &fake, 5);
    let (starts, cards) = (fake.started_len() - before, m.store.open_owner_cards(WS).unwrap().len());
    assert!(starts + cards > 0, "nici trezire, nici card: vestile oprite de pauza sunt socotite citite");
}

#[test]
fn a06_pauza_in_timpul_copiei_nu_porneste_nimic_iar_reluarea_porneste_o_data() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    m.set_launch_on_poll(true);
    start_isolated(&m, "c1", 1);
    let before = fake.started_len();
    let m = Arc::new(m);
    let gate = Gate::after(0);
    fake.w().gate = Some(("a copy".into(), gate.clone()));
    let pass = { let m = m.clone(); std::thread::spawn(move || m.tick(WS).unwrap()) };
    gate.held();
    m.pause_project(WS).unwrap();
    gate.open();
    pass.join().unwrap();
    minutes(&m, &fake, 5);
    assert_eq!(fake.started_len(), before, "zero porniri in pauza");
    assert!(agent(&m, "Task 0").worktree_path.is_some(), "copia inceputa s-a terminat");
    m.resume_project(WS, &[]).unwrap();
    ticks(&m, &fake, 4);
    assert_eq!(fake.agent_starts_since(before), 1);
}

#[test]
fn a07_pauza_repornire_dependenta_terminata_stop_individual() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 2);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    let first = agent(&m, "Task 0");
    let waits = tools::call(&m, WS, "c2", "missions_start_agents", &args(json!({"agents": [{"title": "After", "instructions": "Then.", "after": [first.agent_id]}]})));
    assert_eq!(waits["ok"], true, "{waits}");
    m.stop_agent(WS, &agent(&m, "Task 1").agent_id, true).unwrap();
    m.pause_project(WS).unwrap();
    let before = fake.started_len();
    fake.set(first.run_id.as_deref().unwrap(), Phase::Finished, "All done.", 9);
    drop(m);
    let m = Missions::new(open(&dir), Arc::new(fake.clone()));
    minutes(&m, &fake, 60);
    assert_eq!(fake.started_len(), before, "zero porniri in pauza");
    m.resume_project(WS, &[]).unwrap();
    ticks(&m, &fake, 5);
    assert_eq!(agent(&m, "Task 1").state, AgentState::Cancelled, "Stop individual ramane");
    assert_ne!(agent(&m, "Task 0").waiting_reason.as_deref(), Some(PAUSED_WITH_PROJECT));
}

// --- Stop

#[test]
fn b01_stop_pastreaza_textul_partial() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let run = agent(&m, "Task 0").run_id.unwrap();
    fake.set(&run, Phase::Running, "Half of it.", 5);
    ticks(&m, &fake, 1);
    m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    ticks(&m, &fake, 2);
    let turn = m.store.turn_of_run(&run).unwrap().unwrap();
    assert_eq!((agent(&m, "Task 0").last_answer.as_deref(), turn.answer.as_deref()), (Some("Half of it."), Some("Half of it.")));
}

#[test]
fn b02_ce_s_a_incheiat_inainte_de_stop_ramane_rezultat() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let run = agent(&m, "Task 0").run_id.unwrap();
    // Rularea s-a incheiat singura; trecerea motorului (2 s) nu a vazut inca; omul apasa Stop.
    ticks(&m, &fake, 1);
    fake.set(&run, Phase::Finished, "All done.", 5);
    fake.w().stubborn.push(run.clone()); // runtime-ul real nu schimba o rulare terminata
    m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    assert_eq!(phase(&fake, &run), Phase::Finished);
    ticks(&m, &fake, 2);
    let turn = m.store.turn_of_run(&run).unwrap().unwrap();
    assert_eq!((turn.end, turn.answer.as_deref()), (Some(TurnEnd::Finished), Some("All done.")), "rezultatul terminat e scris ca oprit, fara raspuns");
}

#[test]
fn b03_stop_pierdut_in_cursa_cu_sfarsitul_pastreaza_raspunsul() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let run = agent(&m, "Task 0").run_id.unwrap();
    // Prima trecere dupa pornire impaca turele deschise; aici ne intereseaza una obisnuita.
    ticks(&m, &fake, 1);
    fake.w().stubborn.push(run.clone());
    m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    assert!(agent(&m, "Task 0").stopping());
    fake.set(&run, Phase::Finished, "All done.", 5);
    ticks(&m, &fake, 2);
    let turn = m.store.turn_of_run(&run).unwrap().unwrap();
    assert_eq!(turn.answer.as_deref(), Some("All done."), "raspunsul complet lipseste din evidenta: {:?}", turn.end);
}

#[test]
fn b04_mesajul_omului_despre_altceva_nu_lasa_coordonatorul_sa_porneasca_agentul_oprit() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    ticks(&m, &fake, 2);
    let at = fake.w().now_for_tests() + 1_000;
    fake.w().owner = Some(OwnerMessage { text: "What time is it?".into(), at_ms: Some(at), replies_since: 0 });
    fake.advance_for_tests(5_000);
    let before = fake.started_len();
    let told = tools::call_in_run(&m, WS, Some("run_coord_1"), "c9", "missions_message_agent",
        &args(json!({"agent": "Task 0", "message": "Proceed with the next step.", "mode": "queue"})));
    ticks(&m, &fake, 2);
    assert_eq!(fake.agent_starts_since(before), 0, "agentul oprit de om a pornit din nou; {told}");
}

#[test]
fn b05_oprirea_supravietuieste_repornirii_si_raportului_vechi() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let run = agent(&m, "Task 0").run_id.unwrap();
    m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    drop(m);
    let m = Missions::new(open(&dir), Arc::new(fake.clone()));
    fake.set(&run, Phase::Finished, "Late.", 50);
    let before = fake.started_len();
    minutes(&m, &fake, 20);
    assert_eq!((fake.agent_starts_since(before), agent(&m, "Task 0").state), (0, AgentState::Cancelled));
}

#[test]
fn b06_o_tura_pornita_singura_dupa_stop_in_chat_nu_reinvie_agentul() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let a = agent(&m, "Task 0");
    fake.set(a.run_id.as_deref().unwrap(), Phase::Cancelled, "Half.", 5); // Stop in chatul agentului
    ticks(&m, &fake, 2);
    assert_eq!(agent(&m, "Task 0").waiting_reason.as_deref(), Some(crate::model::STOPPED_IN_TURN));
    fake.set("run_timer", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &a.conversation_id, "run_timer", TurnOrigin::Unknown, None).unwrap();
    ticks(&m, &fake, 3);
    let now = agent(&m, "Task 0");
    assert_eq!(phase(&fake, "run_timer"), Phase::Cancelled, "agentul oprit lucreaza din nou: {:?}/{:?}", now.state, now.waiting_reason);
}

// --- tura omului in chatul unui agent oprit; preluarea

fn stopped_then_owner_writes(m: &Missions, fake: &Fake) {
    start(m, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    m.stop_agent(WS, &agent(m, "Task 0").agent_id, true).unwrap();
    ticks(m, fake, 2);
    fake.set("run_owner", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &agent(m, "Task 0").conversation_id, "run_owner", TurnOrigin::Owner, None).unwrap();
    ticks(m, fake, 1);
}

#[test]
fn c01_stop_pe_card_opreste_si_tura_scrisa_de_om_agentului_oprit() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    stopped_then_owner_writes(&m, &fake);
    let after = m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    assert_eq!(phase(&fake, "run_owner"), Phase::Cancelled, "cardul spune {:?}/{:?}, tura merge", after.state, after.waiting_reason);
}

#[test]
fn c02_preluarea_nu_porneste_cat_timp_tura_omului_ruleaza_in_vechiul_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    stopped_then_owner_writes(&m, &fake);
    let _ = m.take_over(WS, &agent(&m, "Task 0").agent_id, None, None, None);
    ticks(&m, &fake, 3);
    let working = m.store.agents(WS).unwrap().iter().filter(|a| a.state == AgentState::Working).count();
    assert!(!(phase(&fake, "run_owner") == Phase::Running && working > 0), "doi autori deodata in acelasi dosar");
}

#[test]
fn c03_preluarea_primeste_lucrul_partial_al_agentului_oprit() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let old = agent(&m, "Task 0");
    fake.set(old.run_id.as_deref().unwrap(), Phase::Running, "The total is 795 so far.", 5);
    ticks(&m, &fake, 1);
    m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    ticks(&m, &fake, 2);
    let new = m.store.agents(WS).unwrap().into_iter().find(|a| a.agent_id != old.agent_id).unwrap();
    assert!(new.instructions.contains("795 so far"), "fereastra promite o parte din ultimul raspuns: {}", new.instructions);
}

#[test]
fn c04_pauza_arata_tura_omului_care_merge_mai_departe() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    stopped_then_owner_writes(&m, &fake);
    m.pause_project(WS).unwrap();
    let view = m.pause_view(WS).unwrap().unwrap();
    assert_eq!(view["running"].as_array().unwrap().len(), 1, "ruleaza si nu se spune: {view}");
}

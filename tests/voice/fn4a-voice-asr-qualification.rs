//! One predeclared Windows comparison. Never called by the setup/control tests.
use super::process_control::CurrentProcessGuard;
use super::*;
const PAIRS: usize = 31;
const MASK: usize = 0x55;
const T95_DF30: f64 = 2.042272456301238;
struct Case {
    language: &'static str,
    name: &'static str,
    input: Request,
    expected: Value,
    wav_sha: String,
    ts: Vec<f64>,
    rust: Vec<f64>,
    last_body: Vec<u8>,
}
struct PrewarmTransport {
    body: Vec<u8>,
}
impl Transport for PrewarmTransport {
    fn post(
        &mut self,
        request: &PreparedRequest,
        cancel: &AtomicBool,
    ) -> Result<HttpResponse, TransportFailure> {
        let response = LoopbackTransport.post(request, cancel)?;
        self.body = response.body.clone();
        Ok(response)
    }
}
fn rpc(writer: &mut impl Write, reader: &mut impl BufRead, value: Value) -> Value {
    writeln!(writer, "{value}").unwrap();
    writer.flush().unwrap();
    let mut line = String::new();
    assert!(
        reader.read_line(&mut line).unwrap() > 0,
        "Retained TS child closed output"
    );
    serde_json::from_str(&line).unwrap()
}
fn save(receipt: &Value) {
    std::fs::write(
        root().join("scratchpad/fn4a-whisper-test/transcription-controlled-latency-31.json"),
        serde_json::to_vec_pretty(receipt).unwrap(),
    )
    .unwrap();
}
fn epoch_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs_f64()
        * 1000.
}
fn median(values: &[f64]) -> f64 {
    let mut copy = values.to_vec();
    copy.sort_by(f64::total_cmp);
    copy[copy.len() / 2]
}
fn moments(values: &[f64]) -> Value {
    let mean = values.iter().sum::<f64>() / values.len() as f64;
    let variance = values
        .iter()
        .map(|value| (value - mean).powi(2))
        .sum::<f64>()
        / (values.len() - 1) as f64;
    json!({"meanMs":mean,"medianMs":median(values),"sampleStddevMs":variance.sqrt(),"coefficientOfVariationPercent":100.*variance.sqrt()/mean})
}
fn paired(ts: &[f64], rust: &[f64]) -> Value {
    assert_eq!(ts.len(), PAIRS);
    assert_eq!(rust.len(), PAIRS);
    let deltas: Vec<f64> = ts.iter().zip(rust).map(|(ts, rust)| rust - ts).collect();
    let mean = deltas.iter().sum::<f64>() / PAIRS as f64;
    let variance = deltas
        .iter()
        .map(|delta| (delta - mean).powi(2))
        .sum::<f64>()
        / (PAIRS - 1) as f64;
    let half = T95_DF30 * (variance / PAIRS as f64).sqrt();
    json!({"n":PAIRS,"degreesOfFreedom":30,"t975":T95_DF30,"pairedDifferencesRustMinusTsMs":deltas,"meanPairedDifferenceMs":mean,"descriptiveT95Ms":[mean-half,mean+half],"limitations":"Paired Student-t interval assumes independent approximately normal paired differences; a shared PC may violate this. Descriptive interval does not replace the original sum-of-medians gate or prove equivalence."})
}
fn is_ts(round: usize, language_index: usize, side: usize) -> bool {
    (round + language_index + side) % 2 == 0
}
#[test]
fn predeclared_31_pair_schedule_balances_first_peer_across_languages() {
    let mut ts_first = 0;
    let mut rust_first = 0;
    for round in 0..PAIRS {
        let mut labels = vec![];
        for language in 0..2 {
            if is_ts(round, language, 0) {
                ts_first += 1
            } else {
                rust_first += 1
            }
            for side in 0..2 {
                labels.push(if is_ts(round, language, side) {
                    "A"
                } else {
                    "B"
                });
            }
        }
        assert_eq!(
            labels,
            if round % 2 == 0 {
                vec!["A", "B", "B", "A"]
            } else {
                vec!["B", "A", "A", "B"]
            }
        );
    }
    assert_eq!((ts_first, rust_first), (31, 31));
}
pub(super) fn run_predeclared_comparison() {
    let _lock = WHISPER_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let regime = CurrentProcessGuard::start_four_distinct_physical(MASK).expect(
        "Predeclared four-physical-core regime could not be verified/applied to owned caller",
    );
    assert_eq!(regime.selected_logical_cpus, vec![0, 2, 4, 6]);
    let (server, target, load_ms, assets) = load_whisper_server();
    let (whisper_before, whisper_actual) = regime.configure_child(&server.0).unwrap();
    let mut command =
        Command::new(node());
    command
        .arg("tests/voice/fn4a-voice-transcription-benchmark-worker.mts")
        .current_dir(root())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut peer = OwnedServer(command.spawn().unwrap());
    let (ts_before, ts_actual) = regime.configure_child(&peer.0).unwrap();
    let mut writer = peer.0.stdin.take().unwrap();
    let mut reader = BufReader::new(peer.0.stdout.take().unwrap());
    let ready = rpc(&mut writer, &mut reader, json!({"op":"ready"}));
    assert_eq!(ready["ok"], true);
    assert_eq!(ready["pid"], peer.0.id());
    assert_eq!(ready["node"], "v24.24.0");
    let manifest: Value = serde_json::from_slice(
        &std::fs::read(root().join("scratchpad/fn4a-voice-corpus/manifest.json")).unwrap(),
    )
    .unwrap();
    let oracle: Value = serde_json::from_slice(
        &std::fs::read(root().join("audit/FN-4a/voice-transcription-windows.json"))
            .expect("audit/FN-4a/voice-transcription-windows.json is not in this repository"),
    )
    .unwrap();
    assert_eq!(oracle["modelSha256"], assets["model"]["sha256"]);
    let mut cases = vec![];
    let mut preparations = vec![];
    for (language, name) in [("en", "supertonic-0"), ("ro", "supertonic-2")] {
        let clip = manifest
            .as_array()
            .unwrap()
            .iter()
            .find(|clip| clip["name"] == name)
            .unwrap();
        let input = Request {
            wav: std::fs::read(clip["wav"].as_str().unwrap()).unwrap(),
            language_tag: Some(language.into()),
            vocabulary_hint: None,
            decoding: Some(Decoding {
                response_format: Some("verbose_json".into()),
                audio_ctx: Some(400.),
                temperature_increment: Some(0.),
            }),
        };
        let expected_row = oracle["results"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["name"] == name)
            .unwrap();
        assert_eq!(expected_row["result"]["ok"], true);
        let expected = expected_row["result"]["result"].clone();
        assert_eq!(expected["engine"], target.label);
        let wav_sha = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(&input.wav));
        assert_eq!(clip["sha256"], wav_sha);
        let ack = rpc(
            &mut writer,
            &mut reader,
            json!({"op":"prepare","id":language,"target":target,"input":input}),
        );
        assert_eq!(ack["ok"], true);
        assert_eq!(ack["wavSha256"], wav_sha);
        assert_eq!(ack["wavBytes"], input.wav.len());
        preparations.push(ack);
        cases.push(Case {
            language,
            name,
            input,
            expected,
            wav_sha,
            ts: vec![],
            rust: vec![],
            last_body: vec![],
        });
    }
    let source_head = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(root())
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    let mut receipt = json!({"status":"running","protocol":"PREDECLARED single controlled Windows comparison, exactly 31 pairs EACH English/Romanian, all samples retained with no omitted measured warmup. Fixed EN-then-RO language order per round; even rounds TS/Rust then Rust/TS (ABBA), odd rounds reversed (BAAB). Target/WAV preparation and SHA acknowledgement finish before any prewarm. Before EVERY measured call the Rust driver makes exactly ONE identical untimed actual Whisper request and asserts the already-qualified normalized result, then calls Rust immediately or sends a small TS prepared-id fire RPC. No request capture/copy occurs inside timed Rust transport. Both actual network policies use fresh connections and TCP_NODELAY.","sourceHead":source_head.trim(),"newRegime":"0x55/four distinct physical cores/AboveNormal; historical0xf TS-self-control variance is not reused as this regime's qualification","modelSha256":assets["model"]["sha256"],"whisperLoadUntilListenMs":load_ms,"preparations":preparations,"cases":cases.iter().map(|case|json!({"language":case.language,"name":case.name,"wavSha256":case.wav_sha,"wavBytes":case.input.wav.len(),"expected":case.expected,"expectedSource":"committed ten-clip TS/Rust correctness receipt voice-transcription-windows.json"})).collect::<Vec<_>>(),"setup":{"scope":"Only current generated Rust process and its owned Whisper/Node Child handles. No global power plan, other process, credential or system setting changed.","maskHex":format!("0x{:x}",regime.mask),"selectedLogicalCpus":regime.selected_logical_cpus,"selectedPhysicalCoreIndices":regime.selected_physical_core_indices,"rustCallerBefore":regime.before,"rustCallerActual":regime.actual,"whisperBefore":whisper_before,"whisperActual":whisper_actual,"tsBefore":ts_before,"tsActual":ts_actual},"records":[],"gateDefinition":{"pairsEachLanguage":PAIRS,"allowancePercent":0,"method":"sum(per-language Rust medians) <= sum(per-language TS medians)","noFivePercentAllowanceAccepted":true},"transportDiagnostics":"TS uses actual createCodevalancheOutboundFetch(speech_upload): node:http agent:false, builtin HTTP Agent noDelay=true. Rust test host uses a fresh TCP_NODELAY connection per request. EOF-tail diagnostic was0.0078ms and rejected as a cause; original EOF fixture remains."});
    save(&receipt);
    for round in 0..PAIRS {
        for (language_index, case) in cases.iter_mut().enumerate() {
            for side in 0..2 {
                let ts_side = is_ts(round, language_index, side);
                let peer_label = if ts_side { "TS" } else { "Rust" };
                let mut prewarm_transport = PrewarmTransport { body: vec![] };
                let started = Instant::now();
                let prewarm = transcription::transcribe(
                    &mut prewarm_transport,
                    &target,
                    &case.input,
                    &AtomicBool::new(false),
                );
                let prewarm_ms = started.elapsed().as_secs_f64() * 1000.;
                let warm_finished_epoch = epoch_ms();
                let prewarm = match prewarm {
                    Ok(result) => json!({"ok":true,"result":result}),
                    Err(error) => json!({"ok":false,"error":error}),
                };
                if prewarm["result"] != case.expected {
                    receipt["status"] = json!("prewarm_failed");
                    receipt["records"].as_array_mut().unwrap().push(json!({"round":round,"language":case.language,"peer":peer_label,"prewarmMs":prewarm_ms,"prewarm":prewarm}));
                    save(&receipt);
                    panic!("Predeclared prewarm differed: {prewarm}");
                }
                case.last_body = prewarm_transport.body;
                let measured = if ts_side {
                    let fire = Instant::now();
                    let value = rpc(
                        &mut writer,
                        &mut reader,
                        json!({"op":"fire","id":case.language,"label":"TS"}),
                    );
                    let round_trip = fire.elapsed().as_secs_f64() * 1000.;
                    json!({"ok":value["ok"],"result":value["result"],"error":value["error"],"elapsedMs":value["elapsedMs"],"fetchToHeadersMs":value["fetchToHeadersMs"],"pid":value["pid"],"rootFireRoundTripMs":round_trip,"approximateWallClockWarmToFireGapMs":value["fireStartedEpochMs"].as_f64().map(|at|at-warm_finished_epoch),"preparedId":value["preparedId"]})
                } else {
                    let cancelled = AtomicBool::new(false);
                    let mut transport = MeasuredTransport::default();
                    let gap = epoch_ms() - warm_finished_epoch;
                    let started = Instant::now();
                    let result =
                        transcription::transcribe(&mut transport, &target, &case.input, &cancelled);
                    let elapsed = started.elapsed().as_secs_f64() * 1000.;
                    match result {
                        Ok(result) => {
                            json!({"ok":true,"result":result,"elapsedMs":elapsed,"postUntilBodyMs":transport.post_ms,"pid":std::process::id(),"approximateWallClockWarmToFireGapMs":gap})
                        }
                        Err(error) => {
                            json!({"ok":false,"error":error,"elapsedMs":elapsed,"postUntilBodyMs":transport.post_ms,"pid":std::process::id()})
                        }
                    }
                };
                receipt["records"].as_array_mut().unwrap().push(json!({"round":round,"language":case.language,"peer":peer_label,"orderIndex":side,"prewarmMs":prewarm_ms,"prewarm":prewarm,"warmFinishedEpochMs":warm_finished_epoch,"measured":measured}));
                save(&receipt);
                if measured["ok"] != true || measured["result"] != case.expected {
                    receipt["status"] = json!("measurement_failed");
                    save(&receipt);
                    panic!("Measured result differed: {measured}");
                }
                assert_eq!(
                    measured["pid"],
                    if ts_side {
                        peer.0.id()
                    } else {
                        std::process::id()
                    }
                );
                let elapsed = measured["elapsedMs"].as_f64().unwrap();
                if ts_side {
                    case.ts.push(elapsed)
                } else {
                    case.rust.push(elapsed)
                }
                println!("Controlled31 round {round:02} {} {peer_label}: {elapsed:.3}ms, prewarm {prewarm_ms:.3}ms",case.language);
            }
        }
    }
    let case_stats:Vec<Value>=cases.iter().map(|case|json!({"language":case.language,"name":case.name,"tsMs":case.ts,"rustMs":case.rust,"ts":moments(&case.ts),"rust":moments(&case.rust),"pairedStatistics":paired(&case.ts,&case.rust)})).collect();
    let ts_sum: f64 = cases.iter().map(|case| median(&case.ts)).sum();
    let rust_sum: f64 = cases.iter().map(|case| median(&case.rust)).sum();
    let ts_round_sums: Vec<f64> = (0..PAIRS)
        .map(|round| cases.iter().map(|case| case.ts[round]).sum())
        .collect();
    let rust_round_sums: Vec<f64> = (0..PAIRS)
        .map(|round| cases.iter().map(|case| case.rust[round]).sum())
        .collect();
    receipt["endpoint"] = json!({"cases":case_stats,"aggregateWarmMedianMs":{"ts":ts_sum,"rust":rust_sum},"ratio":rust_sum/ts_sum,"pairedStatistics":paired(&ts_round_sums,&rust_round_sums),"passed":rust_sum<=ts_sum});
    save(&receipt);
    // Preserve the former supplementary wrapper gate without any extra real
    // inference: both peers receive the same body captured in an UNTIMED prewarm.
    let mut wrapper_cases = vec![];
    for (index, case) in cases.iter().enumerate() {
        let mut ts = vec![];
        let mut rust = vec![];
        for trial in 0..100 {
            for side in 0..2 {
                let ts_side = (trial + index + side) % 2 == 0;
                let (result, elapsed) = if ts_side {
                    let value = rpc(
                        &mut writer,
                        &mut reader,
                        json!({"op":"cached","target":target,"input":case.input,"responseBody":case.last_body}),
                    );
                    assert_eq!(value["ok"], true);
                    (
                        value["result"].clone(),
                        value["elapsedMs"].as_f64().unwrap(),
                    )
                } else {
                    let started = Instant::now();
                    let value = transcription::transcribe(
                        &mut MemoryTransport {
                            body: &case.last_body,
                        },
                        &target,
                        &case.input,
                        &AtomicBool::new(false),
                    )
                    .unwrap();
                    let elapsed = started.elapsed().as_secs_f64() * 1000.;
                    (serde_json::to_value(value).unwrap(), elapsed)
                };
                assert_eq!(result, case.expected);
                if ts_side {
                    ts.push(elapsed)
                } else {
                    rust.push(elapsed)
                }
            }
        }
        wrapper_cases.push(json!({"language":case.language,"tsAll100Ms":ts,"rustAll100Ms":rust,"predeclaredWrapperWarmupSamples":1,"tsWarmMedianMs":median(&ts[1..]),"rustWarmMedianMs":median(&rust[1..]),"responseBodySha256":format!("{:x}",<sha2::Sha256 as sha2::Digest>::digest(&case.last_body))}));
    }
    let wrapper_ts: f64 = wrapper_cases
        .iter()
        .map(|case| case["tsWarmMedianMs"].as_f64().unwrap())
        .sum();
    let wrapper_rust: f64 = wrapper_cases
        .iter()
        .map(|case| case["rustWarmMedianMs"].as_f64().unwrap())
        .sum();
    receipt["wrapper"] = json!({"protocol":"Same former supplementary migrated-wrapper comparison, only after all real endpoint samples. No extra real request. One explicitly retained warmup plus99balanced alternating cached-response trials; full multipart serialization in both peers; all100 samples retained. Does not replace the endpoint gate.","cases":wrapper_cases,"aggregateWarmMedianMs":{"ts":wrapper_ts,"rust":wrapper_rust},"passed":wrapper_rust<=wrapper_ts});
    let verified_after = [
        ("rustCaller", regime.inspect_current().unwrap()),
        ("whisper", regime.inspect_child(&server.0).unwrap()),
        ("ts", regime.inspect_child(&peer.0).unwrap()),
    ];
    receipt["verifiedAfter"] = json!({"rustCaller":verified_after[0].1,"whisper":verified_after[1].1,"ts":verified_after[2].1});
    let selected_mask = format!("0x{:x}", regime.mask);
    for (name, actual) in &verified_after {
        if actual.affinity_mask_hex != selected_mask || actual.priority_class != 0x8000 {
            receipt["status"] = json!("owned_process_regime_changed");
            save(&receipt);
        }
        assert_eq!(
            actual.affinity_mask_hex, selected_mask,
            "Owned {name} affinity changed during qualification"
        );
        assert_eq!(
            actual.priority_class, 0x8000,
            "Owned {name} priority changed during qualification"
        );
    }
    writeln!(writer, "{}", json!({"op":"dispose"})).unwrap();
    drop(writer);
    assert!(peer.0.wait().unwrap().success());
    drop(server);
    receipt["restoredRustCaller"] = serde_json::to_value(regime.restore().unwrap()).unwrap();
    receipt["status"] = json!(if rust_sum <= ts_sum && wrapper_rust <= wrapper_ts {
        "passed"
    } else {
        "failed"
    });
    save(&receipt);
    println!("CONTROLLED31_ENDPOINT {}", receipt["endpoint"]);
    println!(
        "CONTROLLED31_WRAPPER {}",
        json!({"ts":wrapper_ts,"rust":wrapper_rust})
    );
    assert!(
        rust_sum <= ts_sum,
        "Predeclared controlled31 endpoint gate failed: Rust {rust_sum} > TS {ts_sum}"
    );
    assert!(
        wrapper_rust <= wrapper_ts,
        "Supplementary migrated-wrapper gate failed"
    );
}

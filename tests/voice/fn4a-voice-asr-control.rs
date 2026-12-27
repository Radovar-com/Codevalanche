//! Predeclared TS-versus-itself assay; this is not a Rust latency qualification.
use super::process_control::CurrentProcessGuard;
use super::*;
fn rpc(writer: &mut impl Write, reader: &mut impl BufRead, value: Value) -> Value {
    writeln!(writer, "{value}").unwrap();
    writer.flush().unwrap();
    let mut line = String::new();
    assert!(
        reader.read_line(&mut line).unwrap() > 0,
        "Retained TS child closed its output"
    );
    serde_json::from_str(&line).unwrap()
}
fn epoch_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs_f64()
        * 1000.
}
fn save(receipt: &Value) {
    std::fs::write(
        root().join("scratchpad/fn4a-whisper-test/asr-reference-self-control.json"),
        serde_json::to_vec_pretty(receipt).unwrap(),
    )
    .unwrap();
}
/// The answer without the engine's scores, which move a little from one request to the next.
fn same_words(result: &Value) -> Value {
    json!({"text":result["text"],"detectedLanguage":result["detectedLanguage"],"engine":result["engine"]})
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
#[test]
fn controlled_windows_reference_vs_itself_seven_pairs_english() {
    let _lock = WHISPER_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let regime = CurrentProcessGuard::start()
        .expect("Owned-process affinity/AboveNormal setup failed; no system changes are attempted");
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
    let clip = manifest
        .as_array()
        .unwrap()
        .iter()
        .find(|clip| clip["language"] == "en" && clip["reference"].is_string())
        .expect("Generate the corpus on a computer with a Windows voice: it has no English sentence");
    let input = Request {
        wav: std::fs::read(clip["wav"].as_str().unwrap()).unwrap(),
        language_tag: Some("en".into()),
        vocabulary_hint: None,
        decoding: Some(Decoding {
            response_format: Some("verbose_json".into()),
            audio_ctx: Some(400.),
            temperature_increment: Some(0.),
        }),
    };
    // What the engine hears once is what every later request has to give back, and it is the sentence spoken.
    let heard = transcription::transcribe(&mut LoopbackTransport, &target, &input, &AtomicBool::new(false))
        .expect("the engine transcribes the generated sentence");
    let expected = same_words(&serde_json::to_value(&heard).unwrap());
    let words = |text: &Value| -> Vec<String> {
        text.as_str().unwrap().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_lowercase).collect()
    };
    assert_eq!(words(&expected["text"]), words(&clip["reference"]));
    assert_eq!((&expected["detectedLanguage"], &expected["engine"]), (&json!("en"), &json!(target.label)));
    let expected_sha = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(&input.wav));
    let mut preparations = vec![];
    for label in ["A", "B"] {
        let ack = rpc(
            &mut writer,
            &mut reader,
            json!({"op":"prepare","id":label,"target":target,"input":input}),
        );
        assert_eq!(ack["ok"], true);
        assert_eq!(ack["wavSha256"], expected_sha);
        assert_eq!(ack["wavBytes"], input.wav.len());
        preparations.push(ack);
    }
    let mut receipt = json!({"status":"running","protocol":"PREDECLARED reference-versus-itself control, exactly seven English pairs. A and B are labels for the SAME actual TS function in the SAME retained process, never Rust-versus-TS. Before every measured call the driver makes exactly ONE identical untimed real Whisper request and asserts its normalized result, then sends only a prepared-id fire RPC. Input/WAV JSON decoding and storage completed before any prewarm. All warmups and measured samples are retained; no sample exclusion or latency gate applies to this control.","doesNotCompareRust":true,"latencyThresholdChanged":false,"sourceHead":String::from_utf8(Command::new("git").args(["rev-parse","HEAD"]).current_dir(root()).output().unwrap().stdout).unwrap().trim(),"modelSha256":assets["model"]["sha256"],"clip":clip["name"],"wavSha256":expected_sha,"whisperLoadUntilListenMs":load_ms,"setup":{"scope":"Only current generated Rust test process and its owned Whisper/Node Child handles; no power plan, global setting, other process or credentials changed. Caller settings restored afterward.","selectedLogicalCpus":regime.selected_logical_cpus,"selectedMaskHex":format!("0x{:x}",regime.mask),"rustCallerBefore":regime.before,"rustCallerActual":regime.actual,"whisperBefore":whisper_before,"whisperActual":whisper_actual,"tsBefore":ts_before,"tsActual":ts_actual},"ready":ready,"preparations":preparations,"records":[],"futureComparativePredeclaration":{"pairsPerLanguage":31,"languages":["en","ro"],"clips":["supertonic-0","supertonic-2"],"order":"Alternating label order by pair parity, fixed same four CPUs and AboveNormal for all three owned processes; prepare before prewarm; exactly one identical untimed request before EVERY measured call","gate":"Original 0% endpoint gate: sum of per-language Rust medians <= sum of per-language TS medians. No 5% allowance has been accepted. No comparison will run before this control is reviewed."}});
    save(&receipt);
    let mut a = vec![];
    let mut b = vec![];
    for pair in 0..7 {
        for side in 0..2 {
            let label = if (pair + side) % 2 == 0 { "A" } else { "B" };
            let warm_started = Instant::now();
            let warm = transcription::transcribe(
                &mut LoopbackTransport,
                &target,
                &input,
                &AtomicBool::new(false),
            );
            let warm_ms = warm_started.elapsed().as_secs_f64() * 1000.;
            let warm_finished_epoch_ms = epoch_ms();
            let warm_result = match warm {
                Ok(result) => json!({"ok":true,"result":result}),
                Err(error) => json!({"ok":false,"error":error}),
            };
            if same_words(&warm_result["result"]) != expected {
                receipt["status"] = json!("prewarm_failed");
                receipt["records"].as_array_mut().unwrap().push(
                    json!({"pair":pair,"label":label,"prewarmMs":warm_ms,"prewarm":warm_result}),
                );
                save(&receipt);
                panic!("Reference self-control prewarm differed: {warm_result}");
            }
            let fire_started = Instant::now();
            let measured = rpc(
                &mut writer,
                &mut reader,
                json!({"op":"fire","id":label,"label":label}),
            );
            let root_round_trip_ms = fire_started.elapsed().as_secs_f64() * 1000.;
            let record = json!({"pair":pair,"label":label,"prewarmMs":warm_ms,"prewarm":warm_result,"warmFinishedEpochMs":warm_finished_epoch_ms,"fireRootRoundTripMs":root_round_trip_ms,"approximateWallClockWarmToFireGapMs":measured["fireStartedEpochMs"].as_f64().map(|started|started-warm_finished_epoch_ms),"measured":measured});
            receipt["records"].as_array_mut().unwrap().push(record);
            save(&receipt);
            assert_eq!(measured["ok"], true, "{measured}");
            assert_eq!(same_words(&measured["result"]), expected);
            assert_eq!(measured["pid"], peer.0.id());
            let elapsed = measured["elapsedMs"].as_f64().unwrap();
            if label == "A" {
                a.push(elapsed);
            } else {
                b.push(elapsed);
            }
            println!("Reference self-control pair {pair} label {label}: {elapsed:.3}ms, prewarm {warm_ms:.3}ms");
        }
    }
    let deltas: Vec<f64> = a.iter().zip(&b).map(|(a, b)| b - a).collect();
    let mean = deltas.iter().sum::<f64>() / 7.;
    let variance = deltas
        .iter()
        .map(|delta| (delta - mean).powi(2))
        .sum::<f64>()
        / 6.;
    let half = 2.4469118511449692 * (variance / 7.).sqrt();
    receipt["summary"] = json!({"labelA":moments(&a),"labelB":moments(&b),"aMs":a,"bMs":b,"medianRatioBOverA":median(&b)/median(&a),"pairedDifferencesBMinusAMs":deltas,"pairedMeanDifferenceMs":mean,"descriptivePairedT95Ms":[mean-half,mean+half],"limitations":"Both labels are the SAME TS function. This reports the measurement regime's variance, does not compare Rust, does not prove equivalence, and does not pass any endpoint gate. Paired Student-t interval assumes approximately normal independent paired differences; shared-PC samples can violate this. Epoch gap is approximate cross-process wall-clock metadata, not an exact timer."});
    receipt["verifiedAfter"] = json!({"rustCaller":regime.inspect_current().unwrap(),"whisper":regime.inspect_child(&server.0).unwrap(),"ts":regime.inspect_child(&peer.0).unwrap()});
    writeln!(writer, "{}", json!({"op":"dispose"})).unwrap();
    drop(writer);
    assert!(peer.0.wait().unwrap().success());
    drop(server);
    receipt["restoredRustCaller"] = serde_json::to_value(regime.restore().unwrap()).unwrap();
    receipt["status"] = json!("complete");
    save(&receipt);
    println!("CONTROL_SUMMARY {}", receipt["summary"]);
}

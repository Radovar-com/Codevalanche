//! The output lane on real owned children (node, stdio only). The bounds are
//! the contract; the measured numbers are printed for the report.
use super::*;
use std::time::{Duration,Instant};

fn node()->std::path::PathBuf {std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap()}

/// Stops its child when the case ends, whatever the case asserted.
struct Owned(Arc<BackendOwnedProcess>);
impl Drop for Owned {fn drop(&mut self){let _=self.0.stop(Duration::from_secs(2));}}
impl std::ops::Deref for Owned {type Target=BackendOwnedProcess;fn deref(&self)->&BackendOwnedProcess{&self.0}}

fn owned(script:&str,slots:Arc<OutputWaitSlots>)->Owned {
    let env=std::collections::BTreeMap::from([("SystemRoot".to_owned(),std::env::var("SystemRoot").unwrap())]);
    let piped=crate::contained_process::create_contained_suspended_piped(&node(),&["-e".into(),script.into()],&std::env::temp_dir(),&env).unwrap();
    let process=BackendOwnedProcess::with_output_wait_slots(piped,Arc::new(AtomicBool::new(false)),slots);
    process.resume().unwrap();Owned(process)
}
const SILENT:&str="setInterval(()=>{},1000)";
const ECHO:&str="process.stdin.on('data',b=>process.stdout.write(b))";

fn io(sequence:u64,command:NativeIoCommand,lane:NativeIoLane)->NativeIoRequest {
    NativeIoRequest {generation:"generation".into(),operation_id:"operation".into(),permit_nonce:"nonce".into(),process_identity:uuid::Uuid::nil(),sequence,command,lane}
}
/// One lane's sequence, kept the way the sidecar keeps it.
#[derive(Clone,Copy)]
struct Lane {lane:NativeIoLane,next:u64}
impl Lane {
    fn output()->Self {Self {lane:NativeIoLane::Output,next:0}}
    fn shared()->Self {Self {lane:NativeIoLane::Shared,next:0}}
    fn send(&mut self,process:&BackendOwnedProcess,command:NativeIoCommand)->(Value,Duration) {
        let started=Instant::now();let reply=process.io(&io(self.next,command,self.lane));self.next+=1;(reply,started.elapsed())
    }
    fn poll(&mut self,process:&BackendOwnedProcess,wait_ms:u64)->(Value,Duration) {self.send(process,NativeIoCommand::Poll {wait_ms})}
    fn write(&mut self,process:&BackendOwnedProcess,text:&str)->(Value,Duration) {
        self.send(process,NativeIoCommand::Write {data_base64:base64::engine::general_purpose::STANDARD.encode(text)})
    }
}
fn text(reply:&Value,stream:&str)->String {
    reply["chunks"].as_array().unwrap().iter().filter(|chunk|chunk["stream"]==stream).filter_map(|chunk|chunk["data"].as_str())
        .map(|data|String::from_utf8(base64::engine::general_purpose::STANDARD.decode(data).unwrap()).unwrap()).collect()
}
/// Output-lane polls until `wanted` has been read on stdout.
fn read_until(process:&BackendOwnedProcess,lane:&mut Lane,wanted:&str) {
    let deadline=Instant::now()+Duration::from_secs(10);let mut seen=String::new();
    while !seen.contains(wanted) {assert!(Instant::now()<deadline,"never read {wanted:?}, only {seen:?}");seen+=&text(&lane.poll(process,250).0,"stdout");}
}
fn ms(duration:Duration)->f64 {duration.as_secs_f64()*1000.0}

#[test]
fn output_lane_poll_waits_its_window_capped_and_the_shared_lane_never_waits() {
    let child=owned(SILENT,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));let mut output=Lane::output();let mut shared=Lane::shared();
    let (reply,took)=output.poll(&child,120);
    assert!(took>=Duration::from_millis(120)&&took<Duration::from_millis(500),"{took:?}");
    assert_eq!(reply["chunks"],json!([]));assert_eq!(reply["waitExpired"],true);assert!(reply["exitCode"].is_null());
    let (reply,took)=output.poll(&child,60_000);
    assert!(took>=Duration::from_millis(OUTPUT_WAIT_MAX_MS)&&took<Duration::from_millis(OUTPUT_WAIT_MAX_MS+400),"capped at {OUTPUT_WAIT_MAX_MS} ms: {took:?}");
    assert_eq!(reply["waitExpired"],true);
    let (reply,took)=output.poll(&child,0);
    assert!(took<Duration::from_millis(100),"{took:?}");assert_eq!(reply["waitExpired"],false);
    let (reply,took)=shared.poll(&child,250);
    assert!(took<Duration::from_millis(100),"a shared-lane poll answers at once, as before: {took:?}");
    let mut keys=reply.as_object().unwrap().keys().cloned().collect::<Vec<_>>();keys.sort();
    assert_eq!(keys,["chunks","contained","exitCode","inputFailed","ok","outputComplete"],"a shared-lane answer keeps the old shape");
}

#[test]
fn a_waiting_poll_wakes_on_the_first_byte_and_never_delays_a_write_or_a_close() {
    let child=owned(ECHO,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));let mut shared=Lane::shared();let mut output=Lane::output();
    assert_eq!(shared.write(&child,"warm\n").0["ok"],true);read_until(&child,&mut output,"warm\n");
    let mut latencies=Vec::new();
    for round in 0..5 {
        let waiter={let process=child.0.clone();let mut lane=output;std::thread::spawn(move||{
            let (reply,took)=lane.poll(&process,250);(reply,took,Instant::now(),lane)})};
        std::thread::sleep(Duration::from_millis(60));
        let (written,write_took)=shared.write(&child,&format!("ping {round}\n"));let wrote_at=Instant::now();
        let (reply,poll_took,answered_at,lane)=waiter.join().unwrap();output=lane;
        assert_eq!(written["ok"],true);
        assert!(write_took<Duration::from_millis(50),"a write is answered while a poll waits on the output lane: {write_took:?}");
        assert_eq!(text(&reply,"stdout"),format!("ping {round}\n"));assert_eq!(reply["waitExpired"],false);
        assert!(poll_took<Duration::from_millis(OUTPUT_WAIT_MAX_MS),"woken by the byte, not by the deadline: {poll_took:?}");
        latencies.push(ms(answered_at.saturating_duration_since(wrote_at)));
    }
    eprintln!("first byte after a 60 ms silence, write answered -> poll answered (ms): {latencies:?}");
    // A close of stdin is answered at once too, and the child's end wakes the wait.
    let waiter={let process=child.0.clone();let mut lane=output;std::thread::spawn(move||{let (reply,took)=lane.poll(&process,250);(reply,took)})};
    std::thread::sleep(Duration::from_millis(60));
    let (closed,close_took)=shared.send(&child,NativeIoCommand::CloseInput);
    assert_eq!(closed["ok"],true);assert!(close_took<Duration::from_millis(50),"{close_took:?}");
    let (reply,took)=waiter.join().unwrap();
    assert_eq!(reply["waitExpired"],false,"the end of the child woke the wait: {reply}");assert!(took<Duration::from_millis(OUTPUT_WAIT_MAX_MS),"{took:?}");
}

#[test]
fn an_exit_ends_a_wait_within_a_slice_while_a_grandchild_keeps_the_pipes_open() {
    // Detached: otherwise Node ends the grandchild together with the root, and nothing keeps the pipes open.
    let script="const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit',detached:true});c.on('spawn',()=>{process.stdout.write('spawned\\n');setTimeout(()=>process.exit(0),120)})";
    let child=owned(script,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));let mut output=Lane::output();
    read_until(&child,&mut output,"spawned\n");
    let (reply,took)=output.poll(&child,OUTPUT_WAIT_MAX_MS);
    eprintln!("exit 120 ms after 'spawned' ended a {OUTPUT_WAIT_MAX_MS} ms wait after {:.1} ms",ms(took));
    assert_eq!(reply["exitCode"],0,"{reply}");assert_eq!(reply["waitExpired"],false);
    assert!(took<Duration::from_millis(OUTPUT_WAIT_MAX_MS-10),"the exit, not the deadline, ended the wait: {took:?}");
    assert_eq!(reply["contained"],true,"the exited root's job, grandchild included, is stopped as before (by the watcher, S40-02)");
    let deadline=Instant::now()+Duration::from_secs(5);let mut last=reply;
    while last["outputComplete"]!=true {assert!(Instant::now()<deadline,"EOF after the stop never came");last=output.poll(&child,OUTPUT_WAIT_MAX_MS).0;}
    assert_eq!(last["contained"],true);
}

/// S40-02: with no watcher, the root exits while its grandchild lives. A
/// poll after the exit answers (it sleeps, it does not spin) and leaves the
/// job as it is: the grandchild is not stopped by a read. Witness: with the
/// watcher (`resume`), the same exit empties the job without any poll.
#[test]
fn n10_s40_02_a_poll_after_the_root_exit_never_stops_the_job() {
    let script="const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit',detached:true});c.on('spawn',()=>{process.stdout.write('spawned\\n');setTimeout(()=>process.exit(0),120)})";
    let env=std::collections::BTreeMap::from([("SystemRoot".to_owned(),std::env::var("SystemRoot").unwrap())]);
    let piped=crate::contained_process::create_contained_suspended_piped(&node(),&["-e".into(),script.into()],&std::env::temp_dir(),&env).unwrap();
    let process=BackendOwnedProcess::with_output_wait_slots(piped,Arc::new(AtomicBool::new(false)),OutputWaitSlots::new(OUTPUT_WAITERS_MAX));
    process.resume_child().unwrap();
    let child=Owned(process);let mut output=Lane::output();
    read_until(&child,&mut output,"spawned\n");
    let deadline=Instant::now()+Duration::from_secs(5);
    while child.exit_code().is_none() {assert!(Instant::now()<deadline,"the root never exited");std::thread::sleep(Duration::from_millis(5));}
    for _ in 0..3 {
        let (reply,took)=output.poll(&child,OUTPUT_WAIT_MAX_MS);
        assert_eq!(reply["exitCode"],0,"{reply}");
        assert_eq!(reply["contained"],false,"a poll stopped the exited root's job (S40-02): {reply}");
        assert!(took>=ROOT_EXIT_SETTLE-Duration::from_millis(5)&&took<Duration::from_millis(OUTPUT_WAIT_MAX_MS+200),"the poll slept for the watcher, never spun: {took:?}");
    }
    assert!(!child.is_empty(),"the grandchild is still in the job");
    // Witness: the watcher, started by `resume`, stops it without a poll.
    let watched=owned(script,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));
    let deadline=Instant::now()+Duration::from_secs(5);
    while !watched.is_empty() {assert!(Instant::now()<deadline,"the root's exit did not end the owned process");std::thread::sleep(Duration::from_millis(5));}
    assert!(watched.exit_code().is_some(),"the watcher acted only after the exit");
}

#[test]
fn a_stop_or_a_cancel_ends_a_wait_within_a_slice_and_no_poll_waits_afterwards() {
    for how in ["cancel","stop"] {
        let child=owned(SILENT,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));
        let waiter={let process=child.0.clone();std::thread::spawn(move||{let mut lane=Lane::output();let (reply,took)=lane.poll(&process,OUTPUT_WAIT_MAX_MS);(reply,took)})};
        std::thread::sleep(Duration::from_millis(50));
        if how=="cancel" {child.cancel();} else {child.stop(Duration::from_secs(2)).unwrap();}
        let (reply,took)=waiter.join().unwrap();
        eprintln!("{how} 50 ms into a {OUTPUT_WAIT_MAX_MS} ms wait: answered after {:.1} ms",ms(took));
        assert_eq!(reply["waitExpired"],false,"{how}");assert!(took<Duration::from_millis(200),"{how}: {took:?}");
        if how=="stop" {assert_eq!(reply["contained"],true);}
        let (again,took)={let started=Instant::now();(child.io(&io(1,NativeIoCommand::Poll {wait_ms:OUTPUT_WAIT_MAX_MS},NativeIoLane::Output)),started.elapsed())};
        assert_eq!(again["waitExpired"],false);assert!(took<Duration::from_millis(50),"after a {how} a poll never waits: {took:?}");
    }
}

#[test]
fn waits_are_bounded_across_processes_and_a_poll_beyond_the_bound_answers_at_once() {
    let slots=OutputWaitSlots::new(1);let first=owned(SILENT,slots.clone());let second=owned(SILENT,slots.clone());
    let waiter={let process=first.0.clone();std::thread::spawn(move||{let mut lane=Lane::output();lane.poll(&process,OUTPUT_WAIT_MAX_MS)})};
    std::thread::sleep(Duration::from_millis(50));
    let mut lane=Lane::output();let (declined,took)=lane.poll(&second,OUTPUT_WAIT_MAX_MS);
    assert_eq!(declined["waitExpired"],false);assert!(took<Duration::from_millis(50),"beyond the bound a poll answers at once: {took:?}");
    let (held,held_took)=waiter.join().unwrap();
    assert_eq!(held["waitExpired"],true);assert!(held_took>=Duration::from_millis(OUTPUT_WAIT_MAX_MS));
    let (waited,took)=lane.poll(&second,100);
    assert_eq!(waited["waitExpired"],true);assert!(took>=Duration::from_millis(100),"the slot came back: {took:?}");
    assert_eq!(slots.held.load(Ordering::Acquire),0,"every slot is returned");
}

#[test]
fn output_lane_keeps_every_byte_in_order_eof_last_and_each_answer_under_the_response_cap() {
    let script="const lines=[];for(let i=0;i<3000;i++)lines.push(`line ${i} ${'x'.repeat(i%211)}\\n`);let i=0;\
        function next(){while(i<lines.length){if(i%400===0)process.stderr.write(`err ${i}\\n`);if(!process.stdout.write(lines[i++])){process.stdout.once('drain',next);return}}}next()";
    let expected_out=(0..3000).map(|i|format!("line {i} {}\n","x".repeat(i%211))).collect::<String>();
    let expected_err=(0..3000).step_by(400).map(|i|format!("err {i}\n")).collect::<String>();
    let child=owned(script,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));let mut output=Lane::output();
    let (mut out,mut err,mut out_closed,mut err_closed,mut polls,mut largest,mut exit)=(Vec::new(),Vec::new(),false,false,0,0,None);
    let deadline=Instant::now()+Duration::from_secs(20);
    loop {
        assert!(Instant::now()<deadline,"the child's output never completed");
        let (reply,_)=output.poll(&child,OUTPUT_WAIT_MAX_MS);polls+=1;
        let size=serde_json::to_vec(&reply).unwrap().len();largest=largest.max(size);
        assert!(size<=16_384,"an answer of {size} bytes exceeds the sidecar's 16 KiB response cap");
        let chunks=reply["chunks"].as_array().unwrap();assert!(chunks.len()<=OUTPUT_POLL_CHUNKS);
        let mut raw=0;
        for chunk in chunks {
            assert!(chunk.get("error").is_none(),"{chunk}");
            let data=chunk["data"].as_str().map(|data|base64::engine::general_purpose::STANDARD.decode(data).unwrap()).unwrap_or_default();raw+=data.len();
            let (bytes,closed)=match chunk["stream"].as_str().unwrap() {"stdout"=>(&mut out,&mut out_closed),"stderr"=>(&mut err,&mut err_closed),other=>panic!("{other}")};
            assert!(!*closed,"nothing follows a stream's EOF");bytes.extend(data);if chunk["closed"]==true {*closed=true;}
        }
        assert!(raw<=OUTPUT_POLL_BYTES,"{raw} bytes in one answer");
        if let Some(code)=reply["exitCode"].as_u64() {exit=Some(code);}
        if reply["contained"]==true&&reply["outputComplete"]==true {break;}
    }
    eprintln!("{} stdout bytes in {polls} output-lane polls, largest answer {largest} bytes",out.len());
    assert!(out_closed&&err_closed);
    // W69: Some(1) on the PC with all 343095 bytes read; the child's own stderr says why.
    assert_eq!(exit,Some(0),"child stderr: {}",String::from_utf8_lossy(&err));
    assert!(String::from_utf8(out).unwrap()==expected_out,"stdout differs");assert_eq!(String::from_utf8(err).unwrap(),expected_err);
}

#[test]
fn each_lane_keeps_its_own_sequence_and_replay_and_the_output_lane_carries_only_polls() {
    use NativeIoCommand::{Poll,Write,CloseInput};use NativeIoLane::{Output,Shared};
    let child=owned(SILENT,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));
    let first=io(0,Poll {wait_ms:0},Output);let answered=child.io(&first);assert_eq!(answered["ok"],true);
    assert_eq!(child.io(&first),answered,"a lost output answer is replayed from the output lane's own cell");
    assert_eq!(child.io(&io(0,Write {data_base64:"aGkK".into()},Shared))["ok"],true,"the shared lane starts its own sequence at 0");
    assert_eq!(child.io(&io(2,Poll {wait_ms:0},Output))["error"],"backend_process_sequence_invalid");
    assert_eq!(child.io(&io(1,CloseInput,Output))["error"],"backend_process_lane_invalid");
    assert_eq!(child.io(&io(1,Write {data_base64:"aGkK".into()},Output))["error"],"backend_process_lane_invalid");
    assert_eq!(child.io(&io(1,Poll {wait_ms:0},Output))["ok"],true,"a refused lane misuse consumed no sequence");
    assert_eq!(child.io(&io(1,Poll {wait_ms:7},Output))["error"],"backend_process_replay_conflict");
    assert_eq!(child.io(&io(1,CloseInput,Shared))["ok"],true);
}

#[test]
fn an_old_sidecar_request_still_parses_and_unknown_fields_are_still_refused() {
    let old=json!({"generation":"g","operationId":"o","permitNonce":"n","processIdentity":uuid::Uuid::nil(),"sequence":0,"command":{"kind":"poll"}});
    let parsed:NativeIoRequest=serde_json::from_value(old.clone()).unwrap();
    assert!(parsed.lane==NativeIoLane::Shared&&matches!(parsed.command,NativeIoCommand::Poll {wait_ms:0}));
    let mut current=old.clone();current["lane"]=json!("output");current["command"]=json!({"kind":"poll","waitMs":250});
    let parsed:NativeIoRequest=serde_json::from_value(current).unwrap();
    assert!(parsed.lane==NativeIoLane::Output&&matches!(parsed.command,NativeIoCommand::Poll {wait_ms:250}));
    for (field,value) in [("lane",json!("input")),("waitMs",json!(1))] {
        let mut refused=old.clone();refused[field]=value;assert!(serde_json::from_value::<NativeIoRequest>(refused).is_err(),"{field}");
    }
    // Poll now has fields, so serde refuses an unknown one; a unit variant such
    // as closeInput ignores extra fields, exactly as Poll did before.
    for command in [json!({"kind":"poll","later":1}),json!({"kind":"poll","waitMs":-1}),json!({"kind":"write","dataBase64":"","waitMs":1})] {
        let mut refused=old.clone();refused["command"]=command.clone();assert!(serde_json::from_value::<NativeIoRequest>(refused).is_err(),"{command}");
    }
}

#[test]
fn the_largest_output_lane_answer_fits_the_sidecar_response_cap() {
    // base64 pads most when a chunk's length is 1 mod 3; the most such chunks the 9 KiB budget admits.
    let mut size=OUTPUT_POLL_BYTES/OUTPUT_POLL_CHUNKS;while size%3!=1 {size-=1;}
    let worst=[vec![vec![0xffu8;size];OUTPUT_POLL_CHUNKS],vec![vec![0xffu8;CHUNK_BYTES];3]];
    for (index,chunks) in worst.into_iter().enumerate() {
        assert!(chunks.iter().map(Vec::len).sum::<usize>()<=OUTPUT_POLL_BYTES&&chunks.len()<=OUTPUT_POLL_CHUNKS);
        let chunks=chunks.into_iter().enumerate().map(|(at,bytes)|if at%2==0 {ProcessOutput::Stdout(bytes)} else {ProcessOutput::Stderr(bytes)}).collect();
        let bytes=serde_json::to_vec(&poll_reply(chunks,Some(u32::MAX),false,false,false,Some(false))).unwrap().len();
        eprintln!("worst-case output-lane answer {index}: {bytes} bytes");
        assert!(bytes<=16_384,"{bytes} bytes exceed the sidecar's 16 KiB response cap");
    }
}

/// F04 probe. The sidecar's pump emulated on a real echo child, before (shared
/// lane, a 10 ms pause after output and 20, 40, then 50 ms after each empty
/// answer) and after (output lane, a 250 ms wait, asked again at once when it
/// expires). Counts the polls in one silent second and times the first byte
/// after a silence, write answered to echo delivered.
#[test]
fn f04_probe_idle_polls_per_second_and_first_byte_latency_before_and_after_the_output_lane() {
    let measure=|long_poll:bool|->(usize,Vec<f64>) {
        let child=owned(ECHO,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));
        // The old sidecar's one `#tail`: a write waits for the poll in flight, never for a pause.
        let shared=Arc::new(Mutex::new(Lane::shared()));let stop=Arc::new(AtomicBool::new(false));
        let polls=Arc::new(Mutex::new(Vec::<Instant>::new()));let (seen,arrivals)=std::sync::mpsc::channel::<(Instant,String)>();
        let pump={let (process,shared,stop,polls)=(child.0.clone(),shared.clone(),stop.clone(),polls.clone());std::thread::spawn(move||{
            let mut output=Lane::output();let mut empty=0u32;
            while !stop.load(Ordering::Acquire) {
                let reply=if long_poll {output.poll(&process,OUTPUT_WAIT_MAX_MS).0} else {shared.lock().unwrap().poll(&process,0).0};
                polls.lock().unwrap().push(Instant::now());
                let stdout=text(&reply,"stdout");let progressed=!stdout.is_empty();
                if progressed {let _=seen.send((Instant::now(),stdout));}
                empty=if progressed {0} else {empty+1};
                let pause=if progressed {10} else if long_poll&&reply["waitExpired"]==true {0} else {(10u64<<empty.min(8)).min(50)};
                if pause>0 {std::thread::sleep(Duration::from_millis(pause));}
            }})};
        let until=|wanted:&str|->Instant {let mut text=String::new();loop {
            let (at,more)=arrivals.recv_timeout(Duration::from_secs(5)).expect("echo");text+=&more;if text.contains(wanted) {return at;}}};
        assert_eq!(shared.lock().unwrap().write(&child,"warm\n").0["ok"],true);until("warm\n");
        std::thread::sleep(Duration::from_millis(300));
        let from=Instant::now();std::thread::sleep(Duration::from_millis(1_000));
        let idle=polls.lock().unwrap().iter().filter(|at|**at>=from&&at.duration_since(from)<Duration::from_secs(1)).count();
        let mut latencies=Vec::new();
        for round in 0..8u64 {
            std::thread::sleep(Duration::from_millis(300+round*7));
            let wrote_at={let mut lane=shared.lock().unwrap();assert_eq!(lane.write(&child,&format!("ping {round}\n")).0["ok"],true);Instant::now()};
            latencies.push(ms(until(&format!("ping {round}\n")).saturating_duration_since(wrote_at)));
        }
        stop.store(true,Ordering::Release);pump.join().unwrap();(idle,latencies)
    };
    let (before_idle,before_latency)=measure(false);let (after_idle,after_latency)=measure(true);
    let worst=|latencies:&[f64]|latencies.iter().cloned().fold(0.0,f64::max);
    eprintln!("F04 before: {before_idle} polls in a silent second; first byte after a silence {before_latency:.1?} ms (worst {:.1})",worst(&before_latency));
    eprintln!("F04 after:  {after_idle} polls in a silent second; first byte after a silence {after_latency:.1?} ms (worst {:.1})",worst(&after_latency));
    assert!(after_idle<=6,"a silent child costs at most ~4 polls a second on the output lane: {after_idle}");
    assert!(worst(&after_latency)<20.0,"the first byte after a silence is delivered as it arrives: {after_latency:?}");
}

/// W84: a root that wrote everything and exited 0 was reported Some(1) about
/// one run in five. Its exit code was read while it was still running its own
/// exit, the watcher stopped the job on that, and the job's stop rewrote the
/// code. The exit counts only once the root has really ended, so a natural
/// exit stays 0 however the watcher's stop lands.
#[test]
fn a_root_that_exits_0_is_reported_0_even_though_the_watcher_stops_its_job() {
    let script="process.stdout.write('x'.repeat(65536));process.stderr.write('done\\n')";
    for run in 0..40 {
        let child=owned(script,OutputWaitSlots::new(OUTPUT_WAITERS_MAX));let mut output=Lane::output();
        let deadline=Instant::now()+Duration::from_secs(10);let mut exit=None;
        loop {
            assert!(Instant::now()<deadline,"run {run}: never ended");
            let (reply,_)=output.poll(&child,OUTPUT_WAIT_MAX_MS);
            if let Some(code)=reply["exitCode"].as_u64() {exit=Some(code);}
            if reply["contained"]==true&&reply["outputComplete"]==true {break;}
        }
        assert_eq!(exit,Some(0),"run {run}");
        assert_eq!(child.exit_code(),Some(0),"run {run}: the code read after the stop");
    }
}

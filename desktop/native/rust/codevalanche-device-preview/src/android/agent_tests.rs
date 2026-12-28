use super::*;
use crate::android::fakes::{self, world, World};
use std::sync::atomic::Ordering;

const IMAGE: &str = "android-35;google_apis;x86_64";

fn args(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap()
}
fn call(world: &World, workspace: &str, arguments: Value, approve: &dyn Fn(&str) -> bool) -> Value {
    let parsed = match parse(&args(arguments)) {
        Ok(parsed) => parsed,
        Err(code) => return json!({"ok": false, "error": code}),
    };
    execute(&world.service, ("tenant", "user", workspace, "conversation"), &parsed, approve, &Cancel::new())
}
fn status(world: &World, workspace: &str) -> Value {
    let scope = world.service.scope("tenant", "user", workspace, "conversation").unwrap();
    serde_json::from_str(&scope.status().render()).unwrap()
}
fn yes(_: &str) -> bool {
    true
}

#[test]
fn arguments_are_checked_before_any_device_is_touched() {
    for (arguments, code) in [
        (json!({}), "android_tool_arguments_invalid"),
        (json!({"action": "reboot"}), "android_tool_arguments_invalid"),
        (json!({"action": "tap", "x": 1}), "android_tool_arguments_invalid"),
        (json!({"action": "tap", "x": 1, "y": 2, "sdk": "/tmp"}), "android_tool_arguments_invalid"),
        (json!({"action": "start", "x": 1}), "android_tool_arguments_invalid"),
        (json!({"action": "install", "apk": "app.zip"}), "android_tool_apk_invalid"),
        (json!({"action": "install", "apk": "-r.apk"}), "android_tool_apk_invalid"),
        (json!({"action": "launch", "component": "not a component"}), "android_tool_arguments_invalid"),
        (json!({"action": "launch", "url": "file:///etc/passwd"}), "android_tool_arguments_invalid"),
        (json!({"action": "key", "key": "Power"}), "android_tool_arguments_invalid"),
    ] {
        assert_eq!(parse(&args(arguments.clone())), Err(code), "{arguments}");
    }
    let tap = parse(&args(json!({"action": "tap", "x": 10, "y": 20}))).unwrap();
    assert_eq!(tap.action, "tap");
    assert_eq!(approval_preview(&tap), None);
    let install = parse(&args(json!({"action": "install", "apk": "app/build/outputs/apk/debug/app-debug.apk"}))).unwrap();
    assert_eq!(approval_preview(&install).unwrap(), "adb install -r app/build/outputs/apk/debug/app-debug.apk");
    let launch = parse(&args(json!({"action": "launch", "component": "com.example.app/.MainActivity"}))).unwrap();
    assert_eq!(approval_preview(&launch).unwrap(), "adb shell am start -n com.example.app/.MainActivity");
    assert_eq!(ACTIONS.len(), 12);
}

#[test]
fn the_tool_is_offered_in_a_mobile_project_or_where_the_device_was_used() {
    let world = world(Some(&[IMAGE]));
    let mobile = world.project("mobile");
    let web = world.project("web");
    assert!(offered(&world.service, "tenant", "user", "mobile", "conversation", &mobile));
    assert!(!offered(&world.service, "tenant", "user", "web", "conversation", &web), "a web project with no device is not offered");
    // The pane's own look at the status never makes the device "used".
    assert_eq!(status(&world, "web")["mobileProject"], false);
    assert!(!offered(&world.service, "tenant", "user", "web", "conversation", &web));
    // Once an agent reached the device of this conversation, it stays offered there.
    assert_eq!(call(&world, "web", json!({"action": "status"}), &yes)["ok"], true);
    assert!(offered(&world.service, "tenant", "user", "web", "conversation", &web));
    assert!(!offered(&world.service, "tenant", "user", "web", "another", &web), "only in that conversation");
    assert_eq!(status(&world, "mobile")["mobileProject"], true);
}

#[test]
fn without_an_sdk_the_answer_says_in_words_to_install_it_from_the_pane_and_the_pane_is_reached() {
    let world = world(None);
    let before = status(&world, "mobile")["agentSeq"].as_u64().unwrap();
    let answer = call(&world, "mobile", json!({"action": "start"}), &yes);
    assert_eq!(answer["ok"], false);
    assert_eq!(answer["error"], "sdk_missing");
    assert!(answer["message"].as_str().unwrap().contains("Simulator pane"));
    assert!(answer["message"].as_str().unwrap().contains("never downloads"));
    let after = status(&world, "mobile");
    assert!(after["agentSeq"].as_u64().unwrap() > before, "the Studio opens the pane when this grows");
    assert_eq!(after["phase"], "idle");
    assert!(world.deps.spawned.lock().unwrap().is_empty(), "nothing was started");
    // A device action without an SDK says the same, not "start first".
    assert_eq!(call(&world, "mobile", json!({"action": "screenshot"}), &yes)["error"], "sdk_missing");
}

#[test]
fn start_boots_the_device_without_java_then_actions_reach_it_and_stop_ends_it() {
    let world = world(Some(&[IMAGE]));
    assert_eq!(call(&world, "mobile", json!({"action": "screenshot"}), &yes)["error"], "unavailable", "not running yet");
    let started = call(&world, "mobile", json!({"action": "start"}), &yes);
    assert_eq!(started["ok"], true, "{started}");
    assert_eq!(started["result"]["phase"], "running");
    assert_eq!(started["result"]["device"], "Pixel 8 · Android 15");
    assert_eq!(started["result"]["sdkInstalled"], true);
    assert_eq!(world.deps.java_asked.load(Ordering::SeqCst), 0, "making the device needs no Java");
    let spawned = world.deps.spawned.lock().unwrap().clone();
    assert_eq!(spawned.len(), 2, "adb server and emulator");
    assert!(spawned[1].1.contains(&"-no-window".to_owned()));
    let shot = call(&world, "mobile", json!({"action": "screenshot"}), &yes);
    assert_eq!(shot["result"]["image"], "data:image/png;base64,iVBORw0KGgoFAKE");
    assert_eq!(shot["result"]["width"], 1080);
    assert_eq!(call(&world, "mobile", json!({"action": "tap", "x": 540, "y": 1200}), &yes)["ok"], true);
    assert_eq!(call(&world, "mobile", json!({"action": "tap", "x": 5000, "y": 1}), &yes)["error"], "input");
    assert!(world.deps.grpc.calls.lock().unwrap().iter().any(|(method, _)| method == "sendTouch"));
    assert_eq!(call(&world, "mobile", json!({"action": "start"}), &yes)["result"]["phase"], "running", "a second start is a no-op");
    let stopped = call(&world, "mobile", json!({"action": "stop"}), &yes);
    assert_eq!(stopped["result"]["phase"], "idle");
    assert!(world.deps.ran("kill"), "adb emu kill");
}

#[test]
fn install_and_launch_ask_first_and_a_refusal_never_reaches_the_device() {
    let world = world(Some(&[IMAGE]));
    let apk = world.project("mobile").join("app-debug.apk");
    std::fs::write(&apk, b"PK fake apk").unwrap();
    assert_eq!(call(&world, "mobile", json!({"action": "start"}), &yes)["ok"], true);
    let asked = std::sync::Mutex::new(Vec::<String>::new());
    let no = |preview: &str| {
        asked.lock().unwrap().push(preview.to_owned());
        false
    };
    let refused = call(&world, "mobile", json!({"action": "install", "apk": "app-debug.apk"}), &no);
    assert_eq!(refused["error"], "denied");
    assert!(!world.deps.ran("install"), "a refusal installs nothing");
    let installed = call(&world, "mobile", json!({"action": "install", "apk": "app-debug.apk"}), &|preview| {
        asked.lock().unwrap().push(preview.to_owned());
        true
    });
    assert_eq!(installed["ok"], true, "{installed}");
    assert!(world.deps.ran("install"));
    let launched = call(&world, "mobile", json!({"action": "launch", "component": "com.example.demo/.MainActivity"}), &|preview| {
        asked.lock().unwrap().push(preview.to_owned());
        true
    });
    assert_eq!(launched["ok"], true);
    assert!(world.deps.ran("com.example.demo/.MainActivity"));
    assert_eq!(
        *asked.lock().unwrap(),
        ["adb install -r app-debug.apk", "adb install -r app-debug.apk", "adb shell am start -n com.example.demo/.MainActivity"]
    );
    assert_eq!(call(&world, "mobile", json!({"action": "install", "apk": "missing.apk"}), &yes)["error"], "apk");
    // Reading the screen or the logs never asks.
    let before = asked.lock().unwrap().len();
    assert_eq!(call(&world, "mobile", json!({"action": "logs"}), &no)["ok"], true);
    assert_eq!(asked.lock().unwrap().len(), before);
}

#[test]
fn acceleration_off_is_answered_with_what_the_person_must_turn_on() {
    let world = world(Some(&[IMAGE]));
    *world.deps.accel.lock().unwrap() = fakes::WHPX_OFF.into();
    let answer = call(&world, "mobile", json!({"action": "start"}), &yes);
    assert_eq!(answer["error"], "acceleration");
    assert!(answer["message"].as_str().unwrap().contains("Windows Hypervisor Platform"));
    assert_eq!(status(&world, "mobile")["phase"], "error");
    assert!(world.deps.spawned.lock().unwrap().is_empty());
}

#[test]
fn the_device_files_are_the_ones_avdmanager_writes_for_a_pixel_8() {
    let world = world(Some(&[IMAGE]));
    assert_eq!(call(&world, "mobile", json!({"action": "start"}), &yes)["ok"], true);
    let devices = world.dir.path().join("profile").join("android").join("devices");
    let device = std::fs::read_dir(&devices).unwrap().next().unwrap().unwrap().path().join("avds");
    let pointer = std::fs::read_dir(&device).unwrap().filter_map(|e| e.ok()).map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "ini")).unwrap();
    let name = pointer.file_stem().unwrap().to_string_lossy().into_owned();
    assert!(name.starts_with("codevalanche_") && name.len() == "codevalanche_".len() + 20);
    let text = std::fs::read_to_string(&pointer).unwrap();
    assert!(text.contains("target=android-35\n"));
    assert!(text.contains(&format!("path={}", device.join(format!("{name}.avd")).to_string_lossy())));
    let config = std::fs::read_to_string(device.join(format!("{name}.avd")).join("config.ini")).unwrap();
    let sep = std::path::MAIN_SEPARATOR;
    for line in [
        format!("AvdId={name}"),
        "abi.type=x86_64".into(),
        "hw.device.name=pixel_8".into(),
        "hw.lcd.width=1080".into(),
        "hw.lcd.height=2400".into(),
        "hw.keyboard=yes".into(),
        "tag.id=google_apis".into(),
        format!("image.sysdir.1=system-images{sep}android-35{sep}google_apis{sep}x86_64{sep}"),
    ] {
        assert!(config.lines().any(|row| row == line), "{line} in\n{config}");
    }
    // The emulator is told this device by name, with the pane's own ports.
    let spawned = world.deps.spawned.lock().unwrap().clone();
    assert_eq!(spawned[1].1[..2], ["-avd".to_owned(), name]);
}

#[test]
fn the_sdk_android_studio_keeps_on_linux_is_found() {
    use crate::android::sdk::{detect, realpath, DetectOptions};
    let dir = tempfile::tempdir().unwrap();
    let studio = dir.path().join("Android").join("Sdk");
    fakes::write_sdk(&studio, &[IMAGE]);
    let options = DetectOptions { windows: cfg!(windows), home: dir.path().to_path_buf(), ..Default::default() };
    let found = detect(&options);
    if cfg!(target_os = "linux") {
        assert_eq!(found.unwrap().root, realpath(&studio).unwrap().to_string_lossy());
    } else {
        assert!(found.is_none(), "this folder is Android Studio's only on Linux");
    }
}

#[test]
fn an_android_studio_sdk_with_a_play_store_image_is_used_when_the_pane_has_none() {
    use crate::android::sdk::{detect, DetectOptions};
    let dir = tempfile::tempdir().unwrap();
    let own = dir.path().join("own");
    // Where Android Studio keeps its SDK: under LOCALAPPDATA on Windows, under the home elsewhere.
    let studio = if cfg!(windows) {
        dir.path().join("Local").join("Android").join("Sdk")
    } else if cfg!(target_os = "linux") {
        dir.path().join("home").join("Android").join("Sdk")
    } else {
        dir.path().join("home").join("Library").join("Android").join("sdk")
    };
    fakes::write_sdk(&own, &[]);
    fakes::write_sdk(&studio, &["android-34;google_apis_playstore;x86_64", "android-35;google_apis;arm64-v8a"]);
    let options = |explicit: &Path| DetectOptions {
        env: [("LOCALAPPDATA".to_owned(), dir.path().join("Local").to_string_lossy().into_owned())].into(),
        windows: cfg!(windows),
        home: dir.path().join("home"),
        explicit: Some(explicit.to_path_buf()),
    };
    let found = detect(&options(&own)).unwrap();
    assert_eq!(found.root, crate::android::sdk::realpath(&studio).unwrap().to_string_lossy());
    let ids: Vec<_> = found.images.iter().map(|image| image.id.as_str()).collect();
    assert_eq!(ids, ["system-images;android-35;google_apis;arm64-v8a", "system-images;android-34;google_apis_playstore;x86_64"]);
    // The pane's own SDK wins as soon as it has an image.
    fakes::write_sdk(&own, &[IMAGE]);
    assert_eq!(detect(&options(&own)).unwrap().root, crate::android::sdk::realpath(&own).unwrap().to_string_lossy());
    // With no image anywhere, the first SDK with an emulator and adb is still reported.
    let empty = tempfile::tempdir().unwrap();
    fakes::write_sdk(&empty.path().join("sdk"), &[]);
    let lonely = DetectOptions { env: Default::default(), windows: cfg!(windows), home: empty.path().join("home"), explicit: Some(empty.path().join("sdk")) };
    assert!(detect(&lonely).unwrap().images.is_empty());
    let image = &found.images[1];
    let config = crate::android::runtime::avd_config("codevalanche_x", image).unwrap();
    assert!(config.contains("PlayStore.enabled=true\n") && config.contains("tag.id=google_apis_playstore\n"));
}

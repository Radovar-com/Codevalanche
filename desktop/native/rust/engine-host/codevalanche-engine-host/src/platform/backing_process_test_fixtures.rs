//! Actual stderr-producing fixture processes; production never imports this.
use std::process::{Child, Command, Stdio};

#[cfg(windows)]
fn diagnostic_command(kind: &str) -> Command {
    let script = match kind {
        "device" => "echo error while handling argument \"--device\": invalid device: Vulkan0 (AMD Radeon RX 7800 XT) 1>&2 && echo second line 1>&2 && exit 1",
        "silent" => "exit 1",
        "template" => "echo common_chat_templates_init: failed to parse chat template: Expected value expression at row 3 1>&2 && echo got exception: {\"code\":500,\"message\":\"my private words\"} 1>&2 && exit 1",
        _ => panic!("unknown diagnostic fixture"),
    };
    let mut command = Command::new("cmd");
    command.args(["/C", script]);
    command
}

#[cfg(not(windows))]
fn diagnostic_command(kind: &str) -> Command {
    let script = match kind {
        "device" => "printf '%s\\n' 'error while handling argument \"--device\": invalid device: Vulkan0 (AMD Radeon RX 7800 XT)' 'second line' >&2; exit 1",
        "silent" => "exit 1",
        "template" => "printf '%s\\n' 'common_chat_templates_init: failed to parse chat template: Expected value expression at row 3' 'got exception: {\"code\":500,\"message\":\"my private words\"}' >&2; exit 1",
        _ => panic!("unknown diagnostic fixture"),
    };
    let mut command = Command::new("/bin/sh");
    command.args(["-c", script]);
    command
}

pub(crate) fn diagnostic(kind: &str) -> Child {
    diagnostic_command(kind)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the fixture child spawns")
}

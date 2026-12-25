//! The turn's processes on Linux. The helper's parent is the turn guardian, a
//! kernel subreaper: whatever the CLI started stays below it, also after the
//! CLI, a shell or a `setsid` in between ended.
use super::{TurnBegan, UNKNOWN};
use std::fs;

/// One process as `/proc/<pid>/stat` shows it; `created` is on [`clock`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Process {
    pid: u32,
    parent: u32,
    created: u64,
}

/// How many times the list is read before the answer is unknown: two reads in
/// a row must agree, so a process that changes parent during a read is seen.
const ROUNDS: usize = 5;

/// Now, on the clock process creation times use: 100 ns units since the boot.
pub fn clock() -> u64 {
    let mut now = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: writes one timespec into the local.
    if unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut now) } != 0 {
        return 0;
    }
    (now.tv_sec as u64).saturating_mul(10_000_000) + now.tv_nsec as u64 / 100
}

/// `None` for a process that ended (a zombie included) or an unreadable line.
fn parse(stat: &str, ticks_per_second: u64) -> Option<Process> {
    let pid = stat.split_whitespace().next()?.parse().ok()?;
    // The name may hold spaces and parentheses; the fields follow the last one.
    let fields: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
    if ["Z", "X", "x"].contains(fields.first()?) {
        return None;
    }
    let ticks: u64 = fields.get(19)?.parse().ok()?;
    Some(Process {
        pid,
        parent: fields.get(1)?.parse().ok()?,
        created: ticks.saturating_mul(10_000_000) / ticks_per_second.max(1),
    })
}

fn all() -> Option<Vec<Process>> {
    // SAFETY: no preconditions.
    let ticks_per_second = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
    let mut found = Vec::new();
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        if !entry.file_name().to_string_lossy().bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        // Bytes: the kernel cuts a name at 15 of them, also inside a letter.
        let stat = fs::read(entry.path().join("stat"));
        if let Some(process) = stat.ok().and_then(|s| parse(&String::from_utf8_lossy(&s), ticks_per_second)) {
            found.push(process);
        }
    }
    Some(found)
}

/// Everything below `top`, in pid order.
fn below(all: &[Process], top: u32) -> Vec<Process> {
    let mut parents = vec![top];
    let mut found = Vec::new();
    while let Some(parent) = parents.pop() {
        for process in all.iter().filter(|p| p.parent == parent && p.pid != parent) {
            parents.push(process.pid);
            found.push(*process);
        }
    }
    found.sort_by_key(|p| p.pid);
    found
}

/// The live processes below `guardian`, other than the helper `me` and its CLI
/// `root`, created since `began`.
fn count_below(mut read: impl FnMut() -> Option<Vec<Process>>, guardian: u32, me: u32, root: u32, began: TurnBegan) -> u32 {
    let mut before = None;
    for _ in 0..ROUNDS {
        let Some(now) = read().map(|all| below(&all, guardian)) else { return UNKNOWN };
        if before.as_ref() != Some(&now) {
            before = Some(now);
            continue;
        }
        // Only the helper's own child is the CLI: once it ended, its pid may
        // name something the agent started.
        let cli = |p: &Process| p.pid == root && p.parent == me;
        let began = super::since_the_cli(began, now.iter().find(|p| cli(p)).map(|p| p.created));
        let others = now.iter().filter(|p| p.pid != me && !cli(p));
        let mut left = 0;
        for process in others {
            if process.created >= began.since {
                left += 1;
            } else if process.created >= began.old_before {
                return UNKNOWN;
            }
        }
        return left;
    }
    UNKNOWN
}

fn is_guardian(pid: u32) -> bool {
    fs::read(format!("/proc/{pid}/cmdline"))
        .is_ok_and(|line| line.split(|b| *b == 0).nth(1) == Some(b"--agent-turn-guardian".as_slice()))
}

/// Without the guardian above it, the helper cannot say what left its tree.
pub fn count(root: u32, began: TurnBegan) -> u32 {
    let guardian = std::os::unix::process::parent_id();
    if !is_guardian(guardian) {
        return UNKNOWN;
    }
    count_below(all, guardian, std::process::id(), root, began)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    const GUARDIAN: u32 = 10;
    const HELPER: u32 = 11;
    const CLI: u32 = 12;

    fn at(pid: u32, parent: u32, created: u64) -> Process {
        Process { pid, parent, created }
    }
    fn count_of(reads: &[&[Process]], began: TurnBegan) -> u32 {
        let mut turn = 0;
        count_below(
            || {
                let now = reads[turn.min(reads.len() - 1)].to_vec();
                turn += 1;
                Some(now)
            },
            GUARDIAN,
            HELPER,
            CLI,
            began,
        )
    }

    #[test]
    fn a_cli_that_ended_and_left_nothing_counts_zero() {
        let only_helper = [at(HELPER, GUARDIAN, 5), at(99, 1, 50)];
        assert_eq!(count_of(&[&only_helper], TurnBegan::at(0)), 0);
    }

    #[test]
    fn a_server_the_agent_left_is_counted_also_after_its_parents_ended() {
        // Adopted by the guardian, with a child of its own.
        let left = [at(HELPER, GUARDIAN, 5), at(30, GUARDIAN, 40), at(31, 30, 41)];
        assert_eq!(count_of(&[&left], TurnBegan::at(0)), 2);
        // Its pid is the CLI's old one: still the agent's.
        let reused = [at(HELPER, GUARDIAN, 5), at(CLI, GUARDIAN, 40)];
        assert_eq!(count_of(&[&reused], TurnBegan::at(0)), 1);
    }

    #[test]
    fn what_ran_before_the_turn_is_not_the_turns() {
        let running = [at(HELPER, GUARDIAN, 5), at(CLI, HELPER, 10), at(20, CLI, 15), at(21, CLI, 60)];
        assert_eq!(count_of(&[&running], TurnBegan::at(50)), 1);
        let unread = TurnBegan { old_before: 12, since: 50 };
        assert_eq!(count_of(&[&running], unread), UNKNOWN);
    }

    #[test]
    fn a_process_that_changes_parent_during_a_read_is_not_missed() {
        // 31's parent ended in the middle of the first read.
        let torn = [at(HELPER, GUARDIAN, 5), at(31, 30, 41)];
        let settled = [at(HELPER, GUARDIAN, 5), at(31, GUARDIAN, 41)];
        assert_eq!(count_of(&[&torn, &settled, &settled], TurnBegan::at(0)), 1);
        // A list that never settles is unknown, never zero.
        let other = [at(HELPER, GUARDIAN, 5)];
        assert_eq!(count_of(&[&settled, &other, &settled, &other, &settled], TurnBegan::at(0)), UNKNOWN);
    }

    #[test]
    fn a_stat_line_is_read_past_a_name_with_parentheses() {
        let rest = "S 7 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1234 0 0";
        assert_eq!(parse(&format!("42 (a) b (c)) {rest}"), 100), Some(at(42, 7, 123_400_000)));
        assert_eq!(parse(&format!("42 (x) {}", rest.replacen('S', "Z", 1)), 100), None);
    }

    #[test]
    fn real_processes_are_placed_on_the_clock() {
        let before = clock();
        let mut child = Command::new("sleep").arg("30").stdin(Stdio::null()).spawn().unwrap();
        let me = std::process::id();
        let mine = below(&all().unwrap(), me).into_iter().find(|p| p.pid == child.id());
        child.kill().unwrap();
        child.wait().unwrap();
        let created = mine.expect("the child is below this process").created;
        assert!(created >= before.saturating_sub(super::super::START_MARGIN) && created <= clock(), "{created} {before}");
        assert!(!is_guardian(me));
    }

    /// The kernel cuts a name at 15 bytes, also in the middle of a letter.
    #[test]
    fn a_process_with_a_cut_name_is_seen() {
        let dir = std::env::temp_dir().join(format!("rev-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let program = dir.join("aaaaaaaaaaaaaaș-server");
        fs::copy("/bin/sleep", &program).unwrap();
        // `spawn` answers once the program runs, so its name is already set.
        let mut child = Command::new(&program).arg("30").spawn().unwrap();
        let seen = below(&all().unwrap(), std::process::id()).iter().any(|p| p.pid == child.id());
        let raw = fs::read(format!("/proc/{}/stat", child.id())).unwrap();
        child.kill().unwrap();
        child.wait().unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert!(seen, "{:?}", String::from_utf8_lossy(&raw[..40]));
    }
}

//! Validation of the variable-length process list returned by a Windows job.

pub(crate) fn process_ids(assigned: u32, listed: u32, ids: &[usize]) -> Option<Vec<u32>> {
    if listed != assigned {
        return None;
    }
    ids.get(..usize::try_from(listed).ok()?)?
        .iter()
        .map(|pid| u32::try_from(*pid).ok())
        .collect()
}

/// A process, named so that a later one with the same number is another one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct ProcessIdentity {
    pub pid: u32,
    pub created: u64,
}

/// What the system says about one listed process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Created {
    At(u64),
    /// It ended after it was listed: no process has that number any more.
    Ended,
    /// It may well be running; it could not be read.
    Unreadable,
}

/// The listed processes that still run, in order. One that ended meanwhile is
/// no part of the command; one that cannot be read leaves all of it unknown.
pub(crate) fn still_running(
    pids: impl IntoIterator<Item = u32>,
    created: impl Fn(u32) -> Created,
) -> Option<Vec<ProcessIdentity>> {
    let mut command = Vec::new();
    for pid in pids {
        match created(pid) {
            Created::At(created) => command.push(ProcessIdentity { pid, created }),
            Created::Ended => {}
            Created::Unreadable => return None,
        }
    }
    command.sort_unstable();
    Some(command)
}

/// Processes start and end while they are listed, and one reading can fall in
/// between. A few more, 40 ms in all, tell that from a list that cannot be read at all.
pub(crate) fn read_again<T>(read: impl Fn() -> Option<T>) -> Option<T> {
    (0..5).find_map(|attempt| {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        read()
    })
}

/// Whether the command that received the Ctrl+C is still the one running.
/// A command is what the shell started itself: its helpers may come and go.
/// Anything unread, ended or added is not proof, so it is not the same command.
pub(crate) fn is_same_command(
    interrupted: Option<&[ProcessIdentity]>,
    running: Option<&[ProcessIdentity]>,
) -> bool {
    match (interrupted, running) {
        (Some(before), Some(now)) => !now.is_empty() && before == now,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::{is_same_command, process_ids, read_again, still_running, Created, ProcessIdentity};

    #[test]
    fn a_process_that_ended_is_skipped_and_one_that_cannot_be_read_is_not() {
        let system = |pid| match pid {
            10 | 11 => Created::At(u64::from(pid)),
            12 => Created::Ended,
            _ => Created::Unreadable,
        };
        let running = [ProcessIdentity { pid: 10, created: 10 }, ProcessIdentity { pid: 11, created: 11 }];
        assert_eq!(still_running([11, 12, 10], system).as_deref(), Some(&running[..]));
        assert_eq!(still_running([12], system), Some(vec![]));
        assert_eq!(still_running([10, 13, 11], system), None);
    }

    #[test]
    fn a_reading_that_fell_between_two_processes_is_made_again() {
        let reads = std::cell::Cell::new(0);
        let read = |good: u32| {
            reads.set(0);
            read_again(|| {
                reads.set(reads.get() + 1);
                (reads.get() == good).then_some(good)
            })
        };
        assert_eq!(read(1), Some(1));
        assert_eq!(read(3), Some(3));
        assert_eq!(read(1000), None);
        assert!(reads.get() < 10, "never without end");
    }

    #[test]
    fn only_the_very_processes_that_got_the_ctrl_c_are_the_same_command() {
        let one = [ProcessIdentity { pid: 10, created: 1 }];
        let reused_number = [ProcessIdentity { pid: 10, created: 2 }];
        let joined = [one[0], ProcessIdentity { pid: 11, created: 3 }];
        assert!(is_same_command(Some(&one), Some(&one)));
        for other in [&reused_number[..], &joined[..], &[]] {
            assert!(!is_same_command(Some(&one), Some(other)));
        }
        assert!(!is_same_command(Some(&[]), Some(&[])));
        assert!(!is_same_command(None, Some(&one)));
        assert!(!is_same_command(Some(&one), None));
        assert!(!is_same_command(None, None));
    }

    #[test]
    fn refuses_an_incomplete_job_even_above_the_capacity_limit() {
        assert_eq!(process_ids(4097, 2, &[10, 11]), None);
    }

    #[test]
    #[cfg(target_pointer_width = "64")]
    fn refuses_a_process_id_that_cannot_fit_in_a_windows_pid() {
        assert_eq!(process_ids(1, 1, &[u32::MAX as usize + 1]), None);
    }

    #[test]
    fn accepts_only_a_complete_list_that_fits_the_storage() {
        assert_eq!(process_ids(2, 2, &[10, 11]), Some(vec![10, 11]));
        assert_eq!(process_ids(0, 0, &[]), Some(vec![]));
        assert_eq!(process_ids(2, 2, &[10]), None);
        assert_eq!(process_ids(2, 1, &[10]), None);
    }
}

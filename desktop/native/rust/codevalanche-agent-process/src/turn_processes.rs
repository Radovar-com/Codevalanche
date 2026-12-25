//! S4 (MANDAT-FINAL, nota 10): the processes of one turn, as the contained
//! helper sees them from inside its own Job.
//!
//! A turn's processes are the members of the helper's Job created at or after
//! the turn began, other than the helper itself and the CLI it started (the
//! actor's root). Membership comes only from the Job's own process list, never
//! from a name; a pid is acted on only while a handle to it is open and the Job
//! still lists it, so a reused pid can never be mistaken for a member (S4.6).
//! Processes created before the turn (the CLI's servers, a preview an earlier
//! turn left) are never touched (S4.5).

use codevalanche_process_supervisor::WINDOWS_COMMAND_PROMPT_FILE_NAME;

/// The request frame kind the owner sends and the helper answers.
pub const FRAME: u8 = 5;

/// When a turn began, on the clock of process creation times (Sol #24,
/// S24-S4-01). A member created at or after `since` is the turn's; one
/// created before `old_before` is surely older than the turn. One created in
/// between cannot be placed (the owner read the turn's start late): the
/// helper cannot say, and the owner closes the whole containment (S4.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TurnBegan {
    pub old_before: u64,
    pub since: u64,
}

impl TurnBegan {
    /// A turn whose start is known exactly (the owner itself wrote its input).
    pub fn at(since: u64) -> Self {
        Self { old_before: since, since }
    }
}

/// The owner's watch for a turn start it learns by reading the CLI's
/// messages (the CLI's init, a server's ready). The CLI may have sent it, and
/// started processes after it, well before the owner reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LateStart {
    quiet: u64,
}

impl LateStart {
    /// `now`: a moment the start was surely not sent yet (the owner had not
    /// even written the turn's input).
    pub fn new(now: u64) -> Self {
        Self { quiet: now }
    }
    /// The owner's queue of the CLI's messages was empty from `at` on (a
    /// wait for the next message timed out): the start was not there yet.
    pub fn queue_was_empty_at(&mut self, at: u64) {
        self.quiet = self.quiet.max(at);
    }
    /// S37-05 (RV1 P1 on S37-03): the last moment the queue was surely
    /// empty. Read when the owner reads a turn's end, it is a time before
    /// the CLI wrote that end, which the moment of the read is not.
    pub fn last_empty(&self) -> u64 {
        self.quiet
    }
    /// The owner reads the start at `now`: what was created before the last
    /// empty queue is surely older; what was created from `now` on is the
    /// turn's; in between, unplaced. No margin below the empty queue (RV2
    /// K1): the CLI's startup servers come just before its init or ready,
    /// and must stay older; a kernel stamp that trails the precise clock
    /// only makes a process look older, and a process of the turn cannot
    /// start within milliseconds of the start (the model is asked first).
    pub fn read_at(&self, now: u64) -> TurnBegan {
        TurnBegan { old_before: self.quiet.min(now), since: now }
    }
}

/// `[0][since: u64 LE][old_before: u64 LE]`; the older `[0][since: u64 LE]`
/// is still read, as a turn known exactly. The first byte was the mode; n10
/// NATIV / B2-curat deleted the mode that ended the turn's processes (a Stop
/// is the CLI's own interrupt), so only 0, count, is asked and answered.
pub fn request(began: TurnBegan) -> Vec<u8> {
    let mut bytes = vec![0u8];
    bytes.extend_from_slice(&began.since.to_le_bytes());
    bytes.extend_from_slice(&began.old_before.to_le_bytes());
    bytes
}

/// S37-02: `request` followed by `[id: u64 LE]`, the number the helper
/// echoes in its reply, so the owner never takes an earlier request's late
/// answer for this one.
pub fn numbered_request(began: TurnBegan, id: u64) -> Vec<u8> {
    let mut bytes = request(began);
    bytes.extend_from_slice(&id.to_le_bytes());
    bytes
}

pub fn parse_request(bytes: &[u8]) -> Option<TurnBegan> {
    parse_numbered_request(bytes).map(|(began, _)| began)
}

/// Any request form; the number is `None` for the forms without one.
pub fn parse_numbered_request(bytes: &[u8]) -> Option<(TurnBegan, Option<u64>)> {
    let (&mode, rest) = bytes.split_first()?;
    let word = |at: usize| rest.get(at..at + 8).and_then(|b| b.try_into().ok()).map(u64::from_le_bytes);
    let (began, id) = match rest.len() {
        8 => (TurnBegan::at(word(0)?), None),
        16 => (TurnBegan { since: word(0)?, old_before: word(8)? }, None),
        24 => (TurnBegan { since: word(0)?, old_before: word(8)? }, Some(word(16)?)),
        _ => return None,
    };
    (mode == 0).then_some((began, id))
}

/// `[ended: u32 LE][left: u32 LE]`; `left == UNKNOWN` when the helper cannot
/// see its Job (not in one, or not Windows): the owner then ends the Job.
pub const UNKNOWN: u32 = u32::MAX;

pub fn reply(ended: u32, left: u32) -> Vec<u8> {
    let mut bytes = ended.to_le_bytes().to_vec();
    bytes.extend_from_slice(&left.to_le_bytes());
    bytes
}

pub fn parse_reply(bytes: &[u8]) -> Option<(u32, u32)> {
    (bytes.len() == 8).then(|| {
        (
            u32::from_le_bytes(bytes[..4].try_into().unwrap()),
            u32::from_le_bytes(bytes[4..].try_into().unwrap()),
        )
    })
}

/// S37-02: `reply` followed by the request's `[id: u64 LE]`.
pub fn numbered_reply(id: u64, ended: u32, left: u32) -> Vec<u8> {
    let mut bytes = reply(ended, left);
    bytes.extend_from_slice(&id.to_le_bytes());
    bytes
}

/// Any reply form: `(id, ended, left)`, the id `None` for a reply without one.
pub fn parse_numbered_reply(bytes: &[u8]) -> Option<(Option<u64>, u32, u32)> {
    match bytes.len() {
        8 => parse_reply(bytes).map(|(ended, left)| (None, ended, left)),
        16 => parse_reply(&bytes[..8]).map(|(ended, left)| (Some(u64::from_le_bytes(bytes[8..].try_into().unwrap())), ended, left)),
        _ => None,
    }
}

/// Now, on the clock process creation times use (Windows FILETIME, UTC).
#[cfg(windows)]
pub fn clock() -> u64 {
    use windows_sys::Win32::{Foundation::FILETIME, System::SystemInformation::GetSystemTimePreciseAsFileTime};
    let mut now = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    // SAFETY: writes one FILETIME into the local.
    unsafe { GetSystemTimePreciseAsFileTime(&mut now) };
    (u64::from(now.dwHighDateTime) << 32) | u64::from(now.dwLowDateTime)
}
#[cfg(target_os = "linux")]
pub use linux::{clock, count};
#[cfg(not(any(windows, target_os = "linux")))]
pub fn clock() -> u64 {
    0
}

/// How much earlier than `clock()` a turn is taken to begin. The kernel
/// stamps a process's creation time from the system clock, which can trail
/// the precise clock read here by up to one timer tick (about 15.6 ms), so a
/// process started right after the turn began could look older than it. Only
/// a process created in this window before the turn is wrongly counted as
/// the turn's, and nothing the turn starts is missed (RV1 F3).
pub const START_MARGIN: u64 = 50 * 10_000; // 50 ms, in 100 ns units

/// The moment a turn begins, for `sweep`'s `since`: now, less `START_MARGIN`.
pub fn turn_start() -> u64 {
    clock().saturating_sub(START_MARGIN)
}

/// S37-03: the start of the turn a run takes over from a parked CLI.
/// `read`: the start of a turn the CLI began by itself while parked, as the
/// owner read it (`LateStart::read_at`). A run that adopts that turn (no
/// input) keeps it. A run that writes its input keeps it only while that
/// turn is still running (`own_turn_running`, S37-05 RV2 R1: the run's Stop
/// interrupts it too, so what it started is this turn's); once the own turn
/// ended, what it left running was left on purpose and the run begins now
/// (F3-V2, RV2 N-a). Otherwise a run that writes its input begins now (less
/// `START_MARGIN`); one that adopts a turn whose start was not read cannot
/// place anything created since the CLI parked (`parked_at`). Never "now"
/// for work the CLI's running turn had already started.
pub fn adopted_start(read: Option<TurnBegan>, own_turn_running: bool, parked_at: u64, now: u64, input_written: bool) -> TurnBegan {
    let read = read.filter(|_| own_turn_running || !input_written);
    match read {
        Some(began) => began,
        None if input_written => TurnBegan::at(now.saturating_sub(START_MARGIN)),
        None => TurnBegan { old_before: parked_at.min(now), since: now },
    }
}

/// The helper's side of one request. S37-05 (RV2 R1): each request is
/// answered on its own thread, so a request whose owner already gave up
/// (a slow count past its 500 ms) never holds back the next one. The reply's
/// first number (processes ended) is always 0. `answered` wakes the helper's
/// loop once the reply is queued: after the CLI exits that loop sleeps for
/// seconds, longer than the owner waits. Returns false for a malformed request.
pub fn serve(
    bytes: &[u8],
    root: u32,
    count: fn(u32, TurnBegan) -> u32,
    answers: &std::sync::mpsc::SyncSender<Vec<u8>>,
    answered: impl FnOnce() + Send + 'static,
) -> bool {
    let Some((began, id)) = parse_numbered_request(bytes) else { return false };
    let answers = answers.clone();
    std::thread::spawn(move || {
        let (ended, left) = (0, count(root, began));
        let _ = answers.send(match id {
            Some(id) => numbered_reply(id, ended, left),
            None => reply(ended, left),
        });
        answered();
    });
    true
}

/// Runs one sweep from inside the Job; `root` is the CLI the helper started.
/// Returns `(ended, left)`: how many turn processes this sweep ended and how
/// many are still alive when it returns (after waiting up to `wait`).
/// n10 NATIV / B2-stop3b (RV1 N1, never end someone else's process): the
/// CLI under an npm `.cmd` shim: the shim's children that are members of
/// the helper's own Job. A pid outside the Job (a reused pid, a process of
/// another program) is never chosen. Empty when the root is not cmd.exe.
/// `all`: (pid, parent pid, executable name) of every process.
pub fn cli_under_shim(all: &[(u32, u32, String)], root: u32, job: &[u32]) -> Vec<u32> {
    let is_shim = all.iter().any(|(pid, _, name)| {
        *pid == root && name.eq_ignore_ascii_case(WINDOWS_COMMAND_PROMPT_FILE_NAME)
    });
    if !is_shim {
        return Vec::new();
    }
    all.iter()
        .filter(|(pid, parent, _)| *parent == root && *pid != root && job.contains(pid))
        .map(|(pid, _, _)| *pid)
        .collect()
}

/// The pids of the helper's own Job (Windows); `None` elsewhere or when the
/// helper cannot read it.
#[cfg(windows)]
pub fn own_job_pids() -> Option<Vec<u32>> {
    windows::job_pids()
}
#[cfg(not(windows))]
pub fn own_job_pids() -> Option<Vec<u32>> {
    None
}

/// How many processes of the turn are alive, read from inside the Job; `root`
/// is the CLI the helper started. [`UNKNOWN`] when the helper cannot say.
#[cfg(windows)]
pub fn count(root: u32, began: TurnBegan) -> u32 {
    windows::count(root, began)
}
#[cfg(not(any(windows, target_os = "linux")))]
pub fn count(_: u32, _: TurnBegan) -> u32 {
    UNKNOWN
}

/// `began`, never before the CLI's own start: what the Job held before the CLI
/// (the helper's console host) was not started by the agent.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
fn since_the_cli(began: TurnBegan, cli: Option<u64>) -> TurnBegan {
    match cli {
        Some(started) if started > began.since => TurnBegan::at(started),
        _ => began,
    }
}

/// What the helper could read of one pid its Job listed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Seen {
    /// The second read of the Job list still holds the pid.
    pub listed_again: bool,
    /// A handle to it could be opened.
    pub opened: bool,
    /// Alive on that handle (meaningless when not opened).
    pub alive: bool,
    /// Its creation time on that handle, if it could be read.
    pub created: Option<u64>,
}

/// Which of `seen` are the turn's live processes; `None` when the helper
/// cannot say (S4-A01): a member the Job still lists that could not be
/// opened, or a live one whose creation time could not be read, may be the
/// turn's, so it is never counted as gone. The owner then closes the Job
/// (S4.2). A pid the second read no longer lists has left the Job.
pub(crate) fn turn_of(seen: &[Seen], began: TurnBegan) -> Option<Vec<usize>> {
    let since = began.since;
    let mut turn = Vec::new();
    for (i, s) in seen.iter().enumerate() {
        if !s.listed_again {
            continue;
        }
        if !s.opened {
            return None;
        }
        if !s.alive {
            continue;
        }
        let created = s.created?;
        if created >= since {
            turn.push(i);
        } else if created >= began.old_before {
            // S24-S4-01: created while the owner had not read the start yet.
            return None;
        }
    }
    Some(turn)
}

/// How many times the helper reads the Job list again when a member it had
/// not seen appears in the confirming read, before it answers unknown.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) const NEW_MEMBER_ROUNDS: usize = 4;

/// What `members_of` reads of the helper's Job: its list of pids, and a held
/// handle per pid (a reused pid can never be mistaken while it is held).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) trait Inventory {
    type Handle;
    fn list(&mut self) -> Option<Vec<u32>>;
    fn open(&mut self, pid: u32) -> Option<Self::Handle>;
    fn alive(&self, handle: &Self::Handle) -> bool;
    fn created(&self, handle: &Self::Handle) -> Option<u64>;
}

/// The turn's live members now, with their held handles; `None` when the
/// helper cannot say. Each member is opened first, then confirmed by a later
/// read of the Job list while its handle is held. Sol #29 (R29-S4-01): a
/// member that appears only in the confirming read (the CLI started it
/// between the two reads) is opened and confirmed in another round, never
/// left out; if new members keep appearing, the answer is unknown.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn members_of<I: Inventory>(inventory: &mut I, me: u32, root: u32, began: TurnBegan) -> Option<Vec<I::Handle>> {
    let eligible = |pid: u32| pid != me && pid != root && pid != 0;
    let mut opened: Vec<(u32, Option<I::Handle>)> = Vec::new();
    let mut listed = inventory.list()?;
    for _ in 0..NEW_MEMBER_ROUNDS {
        for pid in listed.into_iter().filter(|&pid| eligible(pid)) {
            if !opened.iter().any(|(seen, _)| *seen == pid) {
                let handle = inventory.open(pid);
                opened.push((pid, handle));
            }
        }
        let confirmed = inventory.list()?;
        if confirmed.iter().any(|&pid| eligible(pid) && !opened.iter().any(|(seen, _)| *seen == pid)) {
            listed = confirmed;
            continue;
        }
        let seen: Vec<Seen> = opened
            .iter()
            .map(|(pid, handle)| Seen {
                listed_again: confirmed.contains(pid),
                opened: handle.is_some(),
                alive: handle.as_ref().is_some_and(|h| inventory.alive(h)),
                created: handle.as_ref().and_then(|h| inventory.created(h)),
            })
            .collect();
        let turn = turn_of(&seen, began)?;
        return Some(opened.into_iter().enumerate().filter(|(i, _)| turn.contains(i)).filter_map(|(_, (_, h))| h).collect());
    }
    None
}

#[cfg(target_os = "linux")]
#[path = "turn_processes_linux.rs"]
mod linux;

#[cfg(windows)]
mod windows {
    use super::{TurnBegan, UNKNOWN};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, WAIT_TIMEOUT},
        System::{
            JobObjects::{JobObjectBasicProcessIdList, QueryInformationJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST},
            Threading::{
                GetCurrentProcessId, GetProcessTimes, OpenProcess, WaitForSingleObject,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            },
        },
    };

    struct Member {
        handle: HANDLE,
    }
    impl Drop for Member {
        fn drop(&mut self) {
            // SAFETY: owned handle, closed once.
            unsafe { CloseHandle(self.handle) };
        }
    }
    impl Member {
        fn alive(&self) -> bool {
            // SAFETY: the handle is open.
            unsafe { WaitForSingleObject(self.handle, 0) == WAIT_TIMEOUT }
        }
    }

    /// The pids of the calling process's own Job (null handle), with child Jobs.
    pub(super) fn job_pids() -> Option<Vec<u32>> {
        const SLOTS: usize = 8192;
        let header = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
        let bytes = header + SLOTS * std::mem::size_of::<usize>();
        let mut buffer = vec![0usize; bytes.div_ceil(std::mem::size_of::<usize>())];
        // SAFETY: the buffer is writable for `bytes` and aligned for the struct.
        let ok = unsafe {
            QueryInformationJobObject(
                std::ptr::null_mut(),
                JobObjectBasicProcessIdList,
                buffer.as_mut_ptr().cast(),
                bytes as u32,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return None;
        }
        // SAFETY: the call filled the header and `NumberOfProcessIdsInList` slots.
        let list = unsafe { &*(buffer.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST) };
        let count = (list.NumberOfProcessIdsInList as usize).min(SLOTS);
        // SAFETY: `count` slots follow the header inside the buffer.
        let ids = unsafe { std::slice::from_raw_parts(list.ProcessIdList.as_ptr(), count) };
        Some(ids.iter().map(|&id| id as u32).collect())
    }

    fn created(handle: HANDLE) -> Option<u64> {
        let zero = || FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut creation, mut exit, mut kernel, mut user) = (zero(), zero(), zero(), zero());
        // SAFETY: four writable FILETIMEs, an open handle with query rights.
        (unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) } != 0)
            .then(|| (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime))
    }

    /// The helper's own Job, read through held handles.
    struct Job;
    impl super::Inventory for Job {
        type Handle = Member;
        fn list(&mut self) -> Option<Vec<u32>> {
            job_pids()
        }
        fn open(&mut self, pid: u32) -> Option<Member> {
            // SAFETY: plain Win32 call; null is checked.
            // Reading needs only these two rights (S4-A01): a member that
            // refuses to be ended is still seen, and still counted.
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid) };
            (!handle.is_null()).then_some(Member { handle })
        }
        fn alive(&self, member: &Member) -> bool {
            member.alive()
        }
        fn created(&self, member: &Member) -> Option<u64> {
            created(member.handle)
        }
    }

    fn turn_members(root: u32, began: TurnBegan) -> Option<Vec<Member>> {
        // SAFETY: no preconditions.
        let me = unsafe { GetCurrentProcessId() };
        super::members_of(&mut Job, me, root, began)
    }

    /// The helper holds the CLI's handle, so its pid still names it after it exits.
    fn started(root: u32) -> Option<u64> {
        use super::Inventory;
        Job.open(root).and_then(|cli| created(cli.handle))
    }

    pub fn count(root: u32, began: TurnBegan) -> u32 {
        let cli = started(root);
        turn_members(root, super::since_the_cli(began, cli)).map_or(UNKNOWN, |members| members.len() as u32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use codevalanche_process_supervisor::windows_process::windows_command_prompt;
    use std::time::Duration;

    fn seen(listed_again: bool, opened: bool, alive: bool, created: Option<u64>) -> Seen {
        Seen { listed_again, opened, alive, created }
    }

    /// Audit of 22 Dec 2026: "everything the agent left" also counted the
    /// helper's own console host, so nothing left was never the answer.
    #[test]
    fn what_was_there_before_the_cli_is_not_the_agents() {
        let everything = since_the_cli(TurnBegan::at(0), Some(1_000));
        let (host, server) = (seen(true, true, true, Some(900)), seen(true, true, true, Some(1_500)));
        assert_eq!(turn_of(&[host], everything), Some(vec![]));
        assert_eq!(turn_of(&[host, server], everything), Some(vec![1]));
        let turn = TurnBegan { old_before: 1_200, since: 1_400 };
        assert_eq!(since_the_cli(turn, Some(1_000)), turn, "a turn's own start stays");
        assert_eq!(since_the_cli(turn, None), turn);
    }

    /// The ordinary cases: a live turn process counts; one from before the
    /// turn, one that exited, one gone from the Job do not.
    #[test]
    fn n10_s4_r5_turn_of_counts_only_live_turn_members() {
        let since = 1_000;
        let all = [
            seen(true, true, true, Some(1_500)),
            seen(true, true, true, Some(500)),
            seen(true, true, false, Some(1_500)),
            seen(false, true, true, Some(1_500)),
            seen(false, false, false, None),
        ];
        assert_eq!(turn_of(&all, TurnBegan::at(since)), Some(vec![0]));
        assert_eq!(turn_of(&[], TurnBegan::at(since)), Some(vec![]));
    }

    /// S4-A01: a member the Job still lists but that cannot be opened is not
    /// "none left": the helper cannot say, so the owner closes the Job.
    #[test]
    fn n10_s4_r5_a_listed_member_that_cannot_be_opened_is_unknown() {
        assert_eq!(turn_of(&[seen(true, false, false, None)], TurnBegan::at(1_000)), None);
        assert_eq!(turn_of(&[seen(true, true, true, Some(1_500)), seen(true, false, false, None)], TurnBegan::at(1_000)), None);
    }

    /// Sol #29 R29-T02: a Windows probe runs in its own process, alone in a
    /// Job of its own, never the test suite's process. The suite starts this
    /// test binary again for exactly that one test; the probe there joins a
    /// new Job that ends everything in it (the `ping` under `cmd` too) when
    /// the probe process exits, also after a panic. Only that probe's own
    /// children are in the Job, so nothing of a parallel test is counted.
    #[cfg(windows)]
    const PROBE: &str = "N10_R29_T02_PROBE";

    /// In the probe process: a Job of its own, ended on close, that this
    /// process joins. Its handle stays open until the process exits.
    #[cfg(windows)]
    fn join_own_job() {
        use windows_sys::Win32::System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::GetCurrentProcess,
        };
        // SAFETY: plain Win32 calls; results are checked; the handle is
        // deliberately kept until this probe process exits.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            assert!(!job.is_null());
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            assert_ne!(
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ),
                0
            );
            assert_ne!(AssignProcessToJobObject(job, GetCurrentProcess()), 0, "the probe joins its own Job");
        }
    }

    /// In the probe process: turns off SeDebugPrivilege. An elevated account,
    /// such as a hosted CI runner's, can hold it enabled, and with it a
    /// process opens whatever its DACL says, so nothing would refuse.
    #[cfg(windows)]
    fn drop_debug_privilege() {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, HANDLE, LUID},
            Security::{
                AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
            },
            System::Threading::{GetCurrentProcess, OpenProcessToken},
        };
        let name: Vec<u16> = "SeDebugPrivilege\0".encode_utf16().collect();
        // SAFETY: plain Win32 calls; results are checked and the token closed.
        // An account that never held the privilege succeeds with nothing to do.
        unsafe {
            let mut luid: LUID = std::mem::zeroed();
            assert_ne!(LookupPrivilegeValueW(std::ptr::null(), name.as_ptr(), &mut luid), 0);
            let mut token: HANDLE = std::ptr::null_mut();
            assert_ne!(OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token), 0);
            let off = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: 0 }] };
            let adjusted = AdjustTokenPrivileges(token, 0, &off, 0, std::ptr::null_mut(), std::ptr::null_mut());
            CloseHandle(token);
            assert_ne!(adjusted, 0, "the probe gives up SeDebugPrivilege");
        }
    }

    /// What a probe printed after `N10-PROBE `, wherever on its line.
    fn probe_marker(text: &str) -> Option<String> {
        text.lines().find_map(|l| l.split_once("N10-PROBE ")).map(|(_, value)| value.trim_end().to_owned())
    }

    /// PC row 50: libtest writes `test <name> ... ` on the same line before
    /// the probe's own output, so the marker is found anywhere on the line.
    #[test]
    fn n10_pc50_the_probe_marker_is_found_after_libtests_own_words() {
        let out = "\nrunning 1 test\ntest turn_processes::tests::x ... N10-PROBE true 4294967295\nok\n";
        assert_eq!(probe_marker(out).as_deref(), Some("true 4294967295"));
        assert_eq!(probe_marker("N10-PROBE 1 0\n").as_deref(), Some("1 0"));
        assert_eq!(probe_marker("test x ... ok\n"), None);
    }

    /// In the suite: runs `test` alone in a new process of this binary and
    /// returns what its probe printed after `N10-PROBE `.
    #[cfg(windows)]
    fn probe_in_own_process(test: &str) -> String {
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([test, "--exact", "--nocapture", "--test-threads=1"])
            .env(PROBE, "1")
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let line = probe_marker(&text);
        assert!(out.status.success(), "the probe process failed: {text}\n{}", String::from_utf8_lossy(&out.stderr));
        line.unwrap_or_else(|| panic!("the probe printed nothing: {text}"))
    }

    /// S4-A01 on the PC (Windows only, runs there, not in the Linux cloud):
    /// a turn process in the probe's Job whose DACL refuses the sweep is
    /// counted as unknown, never as "none left". Only `Count` is used.
    #[cfg(windows)]
    #[test]
    fn n10_s4_r5_pc_a_turn_process_that_refuses_to_be_read_is_unknown() {
        if std::env::var_os(PROBE).is_none() {
            let out = probe_in_own_process("turn_processes::tests::n10_s4_r5_pc_a_turn_process_that_refuses_to_be_read_is_unknown");
            let (refused, left) = out.split_once(' ').unwrap();
            assert_eq!(refused, "true", "precondition: the child refuses to be read (run without SeDebugPrivilege enabled)");
            assert_eq!(left.parse::<u32>().unwrap(), UNKNOWN, "a turn process that cannot be read is not \"none left\"");
            return;
        }
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{
            Foundation::{CloseHandle, HANDLE},
            Security::{Authorization::{SetSecurityInfo, SE_KERNEL_OBJECT}, InitializeAcl, ACL, ACL_REVISION, DACL_SECURITY_INFORMATION},
            System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE},
        };
        join_own_job();
        drop_debug_privilege();
        let since = turn_start();
        let child = windows_command_prompt().unwrap()
            .args(["/c", "ping", "-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut acl = [0u32; 16];
        // SAFETY: a writable, aligned buffer of 64 bytes for an empty ACL.
        assert_ne!(unsafe { InitializeAcl(acl.as_mut_ptr().cast::<ACL>(), 64, ACL_REVISION) }, 0);
        // SAFETY: our own handle to the child (all access, WRITE_DAC included).
        let set = unsafe {
            SetSecurityInfo(
                child.as_raw_handle() as HANDLE,
                SE_KERNEL_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                acl.as_ptr().cast::<ACL>(),
                std::ptr::null(),
            )
        };
        assert_eq!(set, 0, "the child's DACL now refuses everyone");
        // SAFETY: plain Win32 call; null is checked.
        let probe = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, child.id()) };
        let refused = probe.is_null();
        if !refused {
            // SAFETY: owned handle.
            unsafe { CloseHandle(probe) };
        }
        let left = count(0, TurnBegan::at(since));
        // The Job ends the child and its ping when this process exits.
        println!("N10-PROBE {refused} {left}");
    }

    /// Sol #24, S24-S4-01: the owner read the turn's start late. A live
    /// member created before `old_before` is older than the turn; one created
    /// at or after `since` is the turn's; one in between cannot be placed:
    /// unknown (the owner closes the containment), never "none left".
    #[test]
    fn n10_s24_s4_a_member_created_while_the_start_was_unread_is_unknown() {
        let late = TurnBegan { old_before: 1_000, since: 2_000 };
        assert_eq!(turn_of(&[seen(true, true, true, Some(1_500))], late), None, "created between the two marks");
        assert_eq!(turn_of(&[seen(true, true, true, Some(1_000))], late), None, "at the first mark it is not surely older");
        assert_eq!(turn_of(&[seen(true, true, true, Some(500)), seen(true, true, true, Some(2_500))], late), Some(vec![1]));
        assert_eq!(turn_of(&[seen(true, true, false, Some(1_500))], late), Some(vec![]), "one that exited is gone");
        assert_eq!(turn_of(&[seen(false, true, true, Some(1_500))], late), Some(vec![]), "one that left the Job is gone");
    }

    /// The start read late spans from the last moment the owner's queue was
    /// surely empty (less the creation-stamp margin) to the read itself.
    #[test]
    fn n10_s24_s4_a_start_read_late_spans_from_the_last_empty_queue_to_the_read() {
        let mut watch = LateStart::new(10 * START_MARGIN);
        watch.queue_was_empty_at(20 * START_MARGIN);
        watch.queue_was_empty_at(15 * START_MARGIN);
        let began = watch.read_at(30 * START_MARGIN);
        assert_eq!(began, TurnBegan { old_before: 20 * START_MARGIN, since: 30 * START_MARGIN });
        assert_eq!(LateStart::new(0).read_at(5), TurnBegan { old_before: 0, since: 5 });
    }

    /// RV2 K1: a startup server created just before the queue was last found
    /// empty (the CLI announces init or ready right after it) stays older
    /// than the turn, so an ordinary Stop still ends only the turn (S4.1).
    #[test]
    fn n10_s24_s4_a_startup_server_created_just_before_the_last_empty_queue_is_older() {
        let quiet = 1_000 * START_MARGIN;
        let mut watch = LateStart::new(quiet - START_MARGIN);
        watch.queue_was_empty_at(quiet);
        let began = watch.read_at(quiet + 10_000);
        let server = seen(true, true, true, Some(quiet - 1));
        let tool = seen(true, true, true, Some(quiet + 20_000));
        assert_eq!(turn_of(&[server], began), Some(vec![]), "the server is not the turn's and not unknown");
        assert_eq!(turn_of(&[server, tool], began), Some(vec![1]), "the turn's own process is still the turn's");
    }

    /// The request carries both marks; an older request (one mark) still
    /// reads, as a turn whose start is known exactly.
    #[test]
    fn n10_s24_s4_a_sweep_request_carries_both_marks_and_reads_the_older_form() {
        let late = TurnBegan { old_before: 7, since: 9 };
        assert_eq!(parse_request(&request(late)), Some(late));
        let mut older = vec![0u8];
        older.extend_from_slice(&9u64.to_le_bytes());
        assert_eq!(parse_request(&older), Some(TurnBegan::at(9)));
        assert_eq!(parse_request(&older[..5]), None);
        // n10 NATIV / B2-curat: the deleted "end" mode is not asked any more
        // (regula nativă: Stop nu oprește procesele agentului).
        let mut end = request(late);
        end[0] = 1;
        assert_eq!(parse_request(&end), None, "B2-curat: modul care oprea procesele turei e șters");
    }

    /// S24-S4-01 on the PC (Windows only): a live process of the probe's Job
    /// created between the two marks is unknown to the sweep; with the turn's
    /// start taken as exact (one mark after it), it would look older and the
    /// sweep would say "none left". Only `Count` is used, in the probe's own
    /// process and Job (R29-T02).
    #[cfg(windows)]
    #[test]
    fn n10_s24_s4_pc_a_process_created_while_the_start_was_unread_is_unknown() {
        if std::env::var_os(PROBE).is_none() {
            let out = probe_in_own_process("turn_processes::tests::n10_s24_s4_pc_a_process_created_while_the_start_was_unread_is_unknown");
            let (unplaced, as_exact) = out.split_once(' ').unwrap();
            assert_eq!(as_exact.parse::<u32>().unwrap(), 0, "precondition: with one late mark the child looks older than the turn");
            assert_eq!(unplaced.parse::<u32>().unwrap(), UNKNOWN, "a process created while the start was unread is not \"none left\"");
            return;
        }
        join_own_job();
        let quiet = clock();
        let _child = windows_command_prompt().unwrap()
            .args(["/c", "ping", "-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        // The start read late: after the child already runs.
        let read = clock() + START_MARGIN;
        let late = TurnBegan { old_before: quiet.saturating_sub(START_MARGIN), since: read };
        let unplaced = count(0, late);
        let as_exact = count(0, TurnBegan::at(read));
        // The Job ends the child and its ping when this process exits.
        println!("N10-PROBE {unplaced} {as_exact}");
    }

    /// A scripted Job for `members_of`: each `list` gives the next read, and
    /// a pid opens (alive or not, with its creation time) only when known.
    struct Scripted {
        reads: Vec<Vec<u32>>,
        procs: Vec<(u32, bool, Option<u64>)>,
        opened: Vec<u32>,
    }
    impl Inventory for Scripted {
        type Handle = u32;
        fn list(&mut self) -> Option<Vec<u32>> {
            Some(if self.reads.len() > 1 { self.reads.remove(0) } else { self.reads[0].clone() })
        }
        fn open(&mut self, pid: u32) -> Option<u32> {
            self.opened.push(pid);
            self.procs.iter().any(|p| p.0 == pid).then_some(pid)
        }
        fn alive(&self, pid: &u32) -> bool {
            self.procs.iter().any(|p| p.0 == *pid && p.1)
        }
        fn created(&self, pid: &u32) -> Option<u64> {
            self.procs.iter().find(|p| p.0 == *pid).and_then(|p| p.2)
        }
    }

    const HELPER: u32 = 10;
    const CLI: u32 = 20;
    const P: u32 = 30;

    fn job(reads: &[&[u32]], procs: &[(u32, bool, Option<u64>)]) -> Scripted {
        Scripted { reads: reads.iter().map(|r| r.to_vec()).collect(), procs: procs.to_vec(), opened: vec![] }
    }

    /// Sol #29, R29-S4-01: the first read holds only the helper and the CLI;
    /// the CLI starts the turn's P before the confirming read. P is opened
    /// and confirmed in another round and counted, never "none left".
    #[test]
    fn n10_r29_s4_a_member_new_in_the_confirming_read_is_the_turns() {
        let mut j = job(&[&[HELPER, CLI], &[HELPER, CLI, P]], &[(P, true, Some(1_500))]);
        assert_eq!(members_of(&mut j, HELPER, CLI, TurnBegan::at(1_000)), Some(vec![P]));
        assert_eq!(j.opened, vec![P], "the helper and the CLI are never opened");
    }

    /// The controls of R29-S4-01: nothing new stays zero; a new P that already
    /// exited (or left the Job) is gone; an old P is kept (not the turn's); a
    /// new P that cannot be read is unknown; members that keep appearing
    /// past the rounds are unknown.
    #[test]
    fn n10_r29_s4_controls_for_a_member_new_in_the_confirming_read() {
        let at = TurnBegan::at(1_000);
        assert_eq!(members_of(&mut job(&[&[HELPER, CLI]], &[]), HELPER, CLI, at), Some(vec![]), "L1 = L2: zero");
        let exited = &[&[HELPER, CLI][..], &[HELPER, CLI, P], &[HELPER, CLI]];
        assert_eq!(members_of(&mut job(exited, &[]), HELPER, CLI, at), Some(vec![]), "P exited before it was opened");
        let dead = &[&[HELPER, CLI][..], &[HELPER, CLI, P]];
        assert_eq!(members_of(&mut job(dead, &[(P, false, Some(1_500))]), HELPER, CLI, at), Some(vec![]), "P exited on its handle");
        assert_eq!(members_of(&mut job(dead, &[(P, true, Some(500))]), HELPER, CLI, at), Some(vec![]), "an old P is kept");
        assert_eq!(members_of(&mut job(dead, &[]), HELPER, CLI, at), None, "a listed P that cannot be read is unknown");
        let late = TurnBegan { old_before: 1_000, since: 2_000 };
        assert_eq!(members_of(&mut job(dead, &[(P, true, Some(1_500))]), HELPER, CLI, late), None, "unplaced P is unknown");
        let reads: Vec<Vec<u32>> = (0..=NEW_MEMBER_ROUNDS as u32 + 1).map(|n| (0..=n).map(|i| 100 + i).collect()).collect();
        let procs: Vec<(u32, bool, Option<u64>)> = (100..110).map(|pid| (pid, true, Some(1_500))).collect();
        let mut growing = Scripted { reads, procs, opened: vec![] };
        assert_eq!(members_of(&mut growing, HELPER, CLI, at), None, "members that keep appearing are unknown");
    }

    /// S4-A01: a live member whose creation time cannot be read cannot be
    /// placed before or after the turn: unknown, never dropped.
    #[test]
    fn n10_s4_r5_a_live_member_without_a_creation_time_is_unknown() {
        assert_eq!(turn_of(&[seen(true, true, true, None)], TurnBegan::at(1_000)), None);
    }

    #[test]
    fn n10_s4_turn_sweep_frames_round_trip_and_refuse_garbage() {
        let at = TurnBegan::at(0x0102_0304_0506_0708);
        assert_eq!(parse_request(&request(at)), Some(at));
        assert_eq!(parse_request(&request(TurnBegan::at(7))), Some(TurnBegan::at(7)));
        assert_eq!(parse_request(&[2, 0, 0, 0, 0, 0, 0, 0, 0]), None, "an unknown mode is refused");
        assert_eq!(parse_request(&[1, 0, 0]), None, "a short request is refused");
        assert_eq!(parse_reply(&reply(3, UNKNOWN)), Some((3, UNKNOWN)));
        assert_eq!(parse_reply(&[0; 7]), None);
    }

    /// S37-03 (times in 100 ns, as the creation clock): the CLI parked at
    /// 1 s, the owner's queue was last empty at 1.9 s, it read the CLI's own
    /// init at 2 s, the turn started P at 2.1 s, and its run adopted it at
    /// 5 s. P is the turn's. Without the read, P is unknown. A service from
    /// before the park stays older.
    #[test]
    fn n10_s37_03_an_adopted_turn_keeps_its_own_start_not_the_adoption() {
        const S: u64 = 10_000_000;
        let alive = |created| seen(true, true, true, Some(created));
        let read = LateStart { quiet: 19 * S / 10 }.read_at(2 * S);
        let began = adopted_start(Some(read), true, S, 5 * S, false);
        assert_eq!(turn_of(&[alive(21 * S / 10)], began), Some(vec![0]), "P, started by the turn before its adoption, was taken as older (S37-03)");
        assert_eq!(turn_of(&[alive(9 * S / 10)], began), Some(vec![]), "a service from before the park is older");
        assert_eq!(turn_of(&[alive(195 * S / 100)], began), None, "created while the start was unread: unknown");
        let unread = adopted_start(None, false, S, 5 * S, false);
        assert_eq!(turn_of(&[alive(21 * S / 10)], unread), None, "without the read, P cannot be placed");
        assert_eq!(turn_of(&[alive(9 * S / 10)], unread), Some(vec![]));
        assert_eq!(turn_of(&[alive(5 * S)], unread), Some(vec![0]));
    }

    /// S37-05 (RV2 R1 on S37-03): the CLI began its own turn and started P
    /// before a run took the CLI over WITH its own input. P is the turn's.
    /// Witness: with no turn of the CLI's own on, the run begins when it
    /// writes its input.
    #[test]
    fn n10_s37_05_a_run_that_writes_input_into_the_clis_own_turn_keeps_that_start() {
        const S: u64 = 10_000_000;
        let alive = |created| seen(true, true, true, Some(created));
        let read = LateStart { quiet: 19 * S / 10 }.read_at(2 * S);
        let began = adopted_start(Some(read), true, S, 5 * S, true);
        assert_eq!(turn_of(&[alive(21 * S / 10)], began), Some(vec![0]), "P, started by the CLI's own turn, was taken as older (S37-05)");
        assert_eq!(turn_of(&[alive(9 * S / 10)], began), Some(vec![]));
        let fresh = adopted_start(None, false, S, 5 * S, true);
        assert_eq!(fresh, TurnBegan::at(5 * S - START_MARGIN));
        assert_eq!(turn_of(&[alive(21 * S / 10)], fresh), Some(vec![]), "with no turn of its own on, older work stays older");
    }

    /// F3-V2 (RV2 N-a on S37-05): the CLI's own turn began at 2 s and ENDED
    /// (its result came), held for its run; at 5 s an owner prompt takes the
    /// CLI over with its input. The prompt's turn begins at 5 s: what the own
    /// turn left running on purpose (P at 2.1 s) stays older, so the prompt's
    /// Stop never ends it. Witness: adopting that same finished turn without
    /// input keeps its start.
    #[test]
    fn n10_f3_v2_an_owner_prompt_after_the_clis_own_turn_ended_begins_now() {
        const S: u64 = 10_000_000;
        let alive = |created| seen(true, true, true, Some(created));
        let read = LateStart { quiet: 19 * S / 10 }.read_at(2 * S);
        let prompt = adopted_start(Some(read), false, S, 5 * S, true);
        assert_eq!(prompt, TurnBegan::at(5 * S - START_MARGIN), "the prompt inherited the finished own turn's start (RV2 N-a)");
        assert_eq!(turn_of(&[alive(21 * S / 10)], prompt), Some(vec![]), "work the finished own turn left is older");
        let adopted = adopted_start(Some(read), false, S, 5 * S, false);
        assert_eq!(adopted, read, "the run of the finished own turn itself keeps that turn's start");
    }

    /// S37-05 (RV1 P1): the CLI wrote the previous turn's result at 1.5 s,
    /// the owner's queue was last empty at 1.4 s and it read the result at
    /// 1.8 s. With the park taken at the last empty queue (not at the read),
    /// a process created at 1.6 s, after the CLI's result, is unplaced
    /// rather than older.
    #[test]
    fn n10_s37_05_the_park_is_taken_before_the_cli_wrote_its_result() {
        const S: u64 = 10_000_000;
        let alive = |created| seen(true, true, true, Some(created));
        let mut late = LateStart::new(S);
        late.queue_was_empty_at(14 * S / 10);
        let parked_at = late.last_empty();
        assert_eq!(parked_at, 14 * S / 10);
        let began = adopted_start(None, false, parked_at, 5 * S, false);
        assert_eq!(turn_of(&[alive(16 * S / 10)], began), None, "created after the CLI's result: unplaced, not older");
        assert_eq!(turn_of(&[alive(13 * S / 10)], began), Some(vec![]), "before the last empty queue: older");
    }

    /// S37-05 (RV2 R1): a count its owner gave up on is still being read
    /// when the next request arrives. The next one is answered at once, not
    /// after the first.
    #[test]
    fn n10_s37_05_an_abandoned_count_never_holds_back_the_next_request() {
        fn slow_count(_: u32, began: TurnBegan) -> u32 {
            if began == TurnBegan::at(1) {
                std::thread::sleep(Duration::from_millis(800));
            }
            0
        }
        let (answers, answered) = std::sync::mpsc::sync_channel(64);
        let started = std::time::Instant::now();
        assert!(serve(&numbered_request(TurnBegan::at(1), 1), 7, slow_count, &answers, || {}));
        assert!(serve(&numbered_request(TurnBegan::at(2), 2), 7, slow_count, &answers, || {}));
        let first = answered.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(parse_numbered_reply(&first), Some((Some(2), 0, 0)), "the next request waited for the abandoned count (S37-05 R1)");
        assert!(started.elapsed() < Duration::from_millis(400), "the next request took {:?}", started.elapsed());
        assert_eq!(parse_numbered_reply(&answered.recv_timeout(Duration::from_secs(5)).unwrap()), Some((Some(1), 0, 0)));
        assert!(!serve(&[9, 9], 7, slow_count, &answers, || {}), "a malformed request is refused");
    }

    /// S37-02: a request carries its number and the reply echoes it; the
    /// forms without a number are still read, as unnumbered.
    #[test]
    fn n10_s37_02_a_sweep_request_and_its_reply_carry_the_same_number() {
        let late = TurnBegan { old_before: 7, since: 9 };
        let asked = numbered_request(late, 41);
        assert_eq!(parse_numbered_request(&asked), Some((late, Some(41))));
        assert_eq!(parse_request(&asked), Some(late));
        assert_eq!(parse_numbered_request(&request(late)), Some((late, None)));
        assert_eq!(parse_numbered_request(&asked[..asked.len() - 1]), None);
        assert_eq!(parse_numbered_reply(&numbered_reply(41, 2, 0)), Some((Some(41), 2, 0)));
        assert_eq!(parse_numbered_reply(&reply(2, UNKNOWN)), Some((None, 2, UNKNOWN)));
        assert_eq!(parse_numbered_reply(&[0; 12]), None);
    }

    #[cfg(windows)]
    #[test]
    fn n10_s4_turn_clock_moves_forward_on_the_process_creation_clock() {
        let a = clock();
        std::thread::sleep(Duration::from_millis(20));
        let b = clock();
        // FILETIME counts 100 ns since 1601: today is far past 1.3e17.
        assert!(a > 130_000_000_000_000_000 && b > a, "{a} {b}");
    }

    /// RV1 F3: a process started just after the turn began counts as the
    /// turn's even when its kernel creation stamp trails the precise clock.
    #[cfg(windows)]
    #[test]
    fn n10_s4_turn_start_keeps_a_margin_for_the_kernel_creation_stamp() {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::{Foundation::FILETIME, System::Threading::GetProcessTimes};
        let mut older_than_clock = 0;
        for _ in 0..20 {
            let before = clock();
            let since = turn_start();
            assert!(since + START_MARGIN >= before && since < before, "{since} {before}");
            let mut child = windows_command_prompt().unwrap()
                .args(["/c", "exit", "0"])
                .spawn()
                .unwrap();
            let zero = || FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c, mut e, mut k, mut u) = (zero(), zero(), zero(), zero());
            // SAFETY: the child's handle is open; four writable FILETIMEs.
            assert!(unsafe { GetProcessTimes(child.as_raw_handle() as _, &mut c, &mut e, &mut k, &mut u) } != 0);
            let created = (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime);
            older_than_clock += usize::from(created < before);
            assert!(created >= since, "a process started after the turn began looks older than it: {created} < {since}");
            let _ = child.wait();
        }
        // How often the margin was needed (stamp earlier than the precise clock).
        eprintln!("n10_s4 F3: {older_than_clock} of 20 processes were stamped before the precise clock read");
    }
}

#[cfg(test)]
#[path = "turn_processes_shim_tests.rs"]
mod n10_nativ_shim_tests;

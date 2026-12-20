//! A short callback tracks held external inputs and filters ONLY unsafe own ups.
//! Never logs text or suppresses the person's or another accessibility tool's input.
use crate::control::NativeControl;
use crate::input_ownership::{InputCode, InputTransition};
use crate::windows_input_state::{InputStateSnapshot, KeyState};
use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use windows::Win32::Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage,
    UnhookWindowsHookEx, KBDLLHOOKSTRUCT, LLKHF_EXTENDED, LLKHF_INJECTED, LLKHF_LOWER_IL_INJECTED,
    MSG, MSLLHOOKSTRUCT, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SYSKEYDOWN,
    WM_SYSKEYUP, WM_MOUSEMOVE, LLMHF_INJECTED,
};

#[derive(Default)]
struct Data {
    uncertain: bool,
    tracking_lost: bool,
    external: BTreeSet<InputCode>,
    own_down: BTreeSet<InputCode>,
    filtered: BTreeSet<InputTransition>,
}
fn os_state(snapshot: &InputStateSnapshot, code: InputCode) -> KeyState {
    if !snapshot.readable {
        return KeyState::Unknown;
    }
    let key = match code {
        InputCode::Button(1) => {
            if snapshot.swapped {
                2
            } else {
                1
            }
        }
        InputCode::Button(2) => {
            if snapshot.swapped {
                1
            } else {
                2
            }
        }
        InputCode::Button(3) => 4,
        InputCode::Button(_) => return KeyState::Unknown,
        InputCode::Unicode(_) => 0xe7,
        InputCode::Key(key) | InputCode::ExtendedKey(key) => {
            let sides = match key {
                0x10 => Some([0xa0, 0xa1]),
                0x11 => Some([0xa2, 0xa3]),
                0x12 => Some([0xa4, 0xa5]),
                _ => None,
            };
            if let Some(sides) = sides {
                let [left, right] =
                    sides.map(|key| snapshot.keys.get(key).copied().unwrap_or(KeyState::Unknown));
                return if left == KeyState::Down || right == KeyState::Down {
                    KeyState::Down
                } else if left == KeyState::Up && right == KeyState::Up {
                    KeyState::Up
                } else {
                    KeyState::Unknown
                };
            }
            usize::from(key)
        }
    };
    snapshot.keys.get(key).copied().unwrap_or(KeyState::Unknown)
}
fn reconcile_external(data: &mut Data, snapshot: &InputStateSnapshot) {
    data.uncertain = !snapshot.readable || snapshot.keys.contains(&KeyState::Unknown);
    data.external
        .retain(|code| os_state(snapshot, *code) != KeyState::Up);
    if !snapshot.readable {
        return;
    }
    for key in 1..=255u16 {
        if matches!(key, 0x10..=0x12)
            || snapshot.keys.get(usize::from(key)) != Some(&KeyState::Down)
        {
            continue;
        }
        let code = match key {
            1 => InputCode::Button(if snapshot.swapped { 2 } else { 1 }),
            2 => InputCode::Button(if snapshot.swapped { 1 } else { 2 }),
            4 => InputCode::Button(3),
            _ => InputCode::Key(key),
        };
        // Async VK state is aggregate for main/keypad keys sharing a VK.
        let own = external_set_held(&data.own_down, code)
            || key == 0xe7
                && data
                    .own_down
                    .iter()
                    .any(|code| matches!(code, InputCode::Unicode(_)));
        if !own || data.tracking_lost {
            data.external.insert(code);
        }
    }
}
pub(crate) struct HumanInputView {
    external: BTreeSet<InputCode>,
    uncertain: bool,
}
impl HumanInputView {
    pub fn human_held(&self, code: InputCode) -> bool {
        self.uncertain || external_set_held(&self.external, code)
    }
    pub fn any_human_held(&self) -> bool {
        self.uncertain || !self.external.is_empty()
    }
    pub fn uncertain(&self) -> bool {
        self.uncertain
    }
}
pub(crate) struct InputMonitor {
    tag: usize,
    data: Mutex<Data>,
    alive: AtomicBool,
    revision: AtomicU64,
    probe: Option<Arc<dyn Fn() -> InputStateSnapshot + Send + Sync>>,
    /// External key/button presses and physical mouse movement, never our cursor.
    human_presses: AtomicU64,
    authority: Authority,
}
/// Whose withdrawal stops the host's own input at this monitor.
enum Authority {
    /// The process monitor the hooks report to: the one authority the host
    /// registered for this process, read when each event arrives.
    Process,
    /// A monitor a unit test builds answers only to the authority the test
    /// gives it, never to a backend another test built in the same process.
    #[cfg(test)]
    Bound(Option<NativeControl>),
}
static STATE: OnceLock<Result<Arc<InputMonitor>, &'static str>> = OnceLock::new();
static STARTED: OnceLock<Result<(), &'static str>> = OnceLock::new();
static CONTROL: OnceLock<NativeControl> = OnceLock::new();

pub(crate) fn register_control(control: NativeControl) -> Result<(), ComputerUseError> {
    if let Some(existing) = CONTROL.get() {
        return if existing.host_epoch() == control.host_epoch() {
            Ok(())
        } else {
            Err(unavailable("input authority already registered"))
        };
    }
    CONTROL
        .set(control)
        .map_err(|_| unavailable("input authority registration raced"))
}
pub(crate) fn input_authority_active() -> bool {
    CONTROL.get().is_some_and(NativeControl::permits_own_input)
}

impl InputMonitor {
    #[cfg(test)]
    fn new(tag: usize) -> Self {
        Self::build(tag, None, Authority::Bound(None))
    }
    #[cfg(test)]
    fn bound_to(tag: usize, control: NativeControl) -> Self {
        Self::build(tag, None, Authority::Bound(Some(control)))
    }
    #[cfg(test)]
    fn with_probe(
        tag: usize,
        probe: impl Fn() -> InputStateSnapshot + Send + Sync + 'static,
    ) -> Self {
        Self::build(tag, Some(Arc::new(probe)), Authority::Bound(None))
    }
    fn for_process(tag: usize) -> Self {
        Self::build(
            tag,
            Some(Arc::new(crate::windows_input_state::sample_os_input)),
            Authority::Process,
        )
    }
    fn build(
        tag: usize,
        probe: Option<Arc<dyn Fn() -> InputStateSnapshot + Send + Sync>>,
        authority: Authority,
    ) -> Self {
        Self {
            tag,
            data: Mutex::new(Data::default()),
            alive: AtomicBool::new(true),
            revision: AtomicU64::new(0),
            probe,
            human_presses: AtomicU64::new(0),
            authority,
        }
    }
    fn authority(&self) -> Option<&NativeControl> {
        match &self.authority {
            Authority::Process => CONTROL.get(),
            #[cfg(test)]
            Authority::Bound(control) => control.as_ref(),
        }
    }
    pub fn tag(&self) -> usize {
        self.tag
    }
    /// Count external presses and physical mouse movement. A stopped monitor
    /// returns `None` because the current state is unknown.
    pub fn human_epoch(&self) -> Option<u64> {
        self.alive
            .load(Ordering::Acquire)
            .then(|| self.human_presses.load(Ordering::Acquire))
    }
    pub fn human_held(&self, code: InputCode) -> bool {
        self.reconciled_view().human_held(code)
    }
    pub fn any_human_held(&self) -> bool {
        self.reconciled_view().any_human_held()
    }
    pub fn reconciled_view(&self) -> HumanInputView {
        let before = self.revision.load(Ordering::Acquire);
        // Never hold the hook's data mutex during token/desktop/OS queries.
        let sample = self.probe.as_ref().map(|probe| probe());
        let Ok(mut data) = self.data.lock() else {
            return HumanInputView {
                external: BTreeSet::new(),
                uncertain: true,
            };
        };
        if let Some(sample) = sample {
            data.tracking_lost = !self.alive.load(Ordering::Acquire);
            if self.revision.load(Ordering::Acquire) == before {
                reconcile_external(&mut data, &sample);
            } else {
                data.uncertain = true;
            } // a newer callback/sample wins over stale OS up
            self.revision.fetch_add(1, Ordering::Release);
        } else if !self.alive.load(Ordering::Acquire) {
            data.uncertain = true;
        }
        HumanInputView {
            external: data.external.clone(),
            uncertain: data.uncertain,
        }
    }
    pub fn begin_batch(&self) {
        if let Ok(mut data) = self.data.lock() {
            data.filtered.clear()
        }
    }
    pub fn was_filtered(&self, event: InputTransition) -> bool {
        self.data
            .lock()
            .map_or(true, |data| data.filtered.contains(&event))
    }
    // true means suppress this own event. External input always returns false.
    fn observe(&self, code: InputCode, down: bool, tag: usize) -> bool {
        if tag != self.tag && down {
            self.human_presses.fetch_add(1, Ordering::AcqRel);
        }
        let Ok(mut data) = self.data.lock() else {
            return tag == self.tag;
        };
        if tag != self.tag {
            if down {
                data.external.insert(code);
            } else {
                data.external.remove(&code);
            }
            self.revision.fetch_add(1, Ordering::Release);
            if let Some(control) = self.authority() {
                control.wake_cleanup();
            }
            return false;
        }
        let code = canonical(code);
        let event = if down {
            InputTransition::Down(code)
        } else {
            InputTransition::Up(code)
        };
        if external_held(&data, code)
            || (!down && !data.own_down.contains(&code))
            || (down
                && self
                    .authority()
                    .is_some_and(|control| !control.permits_own_input()))
        {
            data.filtered.insert(event);
            self.revision.fetch_add(1, Ordering::Release);
            return true;
        }
        if down {
            data.own_down.insert(code);
        } else {
            data.own_down.remove(&code);
        }
        self.revision.fetch_add(1, Ordering::Release);
        false
    }
    fn observe_motion(&self, tag: usize, physical: bool) -> bool {
        if physical {
            self.human_presses.fetch_add(1, Ordering::AcqRel);
            return false;
        }
        if tag != self.tag {
            return false;
        }
        let rejected = self
            .authority()
            .is_some_and(|control| !control.permits_own_input())
            || self
                .data
                .lock()
                .map_or(true, |data| data.uncertain || !data.external.is_empty());
        if rejected {
            if let Ok(mut data) = self.data.lock() {
                data.filtered.insert(InputTransition::None);
            }
        }
        rejected
    }
}

fn physical_keyboard_code(vk: u16, scan: u16, extended: bool, own_unicode: bool) -> InputCode {
    if own_unicode {
        InputCode::Unicode(scan)
    } else if extended {
        InputCode::ExtendedKey(vk)
    } else {
        InputCode::Key(vk)
    }
}
fn canonical(code: InputCode) -> InputCode {
    match code {
        InputCode::Key(0x10 | 0xa0 | 0xa1) | InputCode::ExtendedKey(0x10 | 0xa0 | 0xa1) => {
            InputCode::Key(0x10)
        }
        InputCode::Key(0x11 | 0xa2 | 0xa3) | InputCode::ExtendedKey(0x11 | 0xa2 | 0xa3) => {
            InputCode::Key(0x11)
        }
        InputCode::Key(0x12 | 0xa4 | 0xa5) | InputCode::ExtendedKey(0x12 | 0xa4 | 0xa5) => {
            InputCode::Key(0x12)
        }
        _ => code,
    }
}
fn external_held(data: &Data, code: InputCode) -> bool {
    data.uncertain || external_set_held(&data.external, code)
}
fn external_set_held(external: &BTreeSet<InputCode>, code: InputCode) -> bool {
    let matches = |candidate| {
        external.contains(&InputCode::Key(candidate))
            || external.contains(&InputCode::ExtendedKey(candidate))
    };
    match canonical(code) {
        InputCode::Key(0x10) => [0x10, 0xa0, 0xa1].into_iter().any(matches),
        InputCode::Key(0x11) => [0x11, 0xa2, 0xa3].into_iter().any(matches),
        InputCode::Key(0x12) => [0x12, 0xa4, 0xa5].into_iter().any(matches),
        InputCode::Unicode(_) => matches(0xe7),
        InputCode::Key(vk) | InputCode::ExtendedKey(vk) => matches(vk),
        code => external.contains(&code),
    }
}

/// The tag the host writes into the extra info of its own input. Windows hands
/// a mouse button's extra info back to low-level hooks cut to 32 bits, so a
/// 64-bit tag made every own click look like the person's and the host yielded
/// in the middle of its own batch. The tag is therefore 32 bits wide.
fn process_tag(entropy: [u8; 4]) -> usize {
    (u32::from_ne_bytes(entropy) | 1) as usize
}
pub(crate) fn existing() -> Option<Arc<InputMonitor>> {
    STATE.get().and_then(|state| state.as_ref().ok()).cloned()
}
pub(crate) fn ensure() -> Result<Arc<InputMonitor>, ComputerUseError> {
    let state = STATE
        .get_or_init(|| {
            let mut bytes = [0u8; 4];
            getrandom::fill(&mut bytes).map_err(|_| "input tag entropy unavailable")?;
            Ok(Arc::new(InputMonitor::for_process(process_tag(bytes))))
        })
        .as_ref()
        .map_err(|reason| unavailable(reason))?
        .clone();
    STARTED
        .get_or_init(|| {
            let (ready, wait) = std::sync::mpsc::sync_channel(1);
            std::thread::Builder::new()
                .name("computer-use-input-monitor".into())
                // SAFETY: This dedicated thread owns both hooks and its MSG buffer. The callbacks match the Win32 ABI, module handle remains loaded, and both hooks are uninstalled before the thread exits.
                .spawn(move || unsafe {
                    let setup = (|| {
                        let module = GetModuleHandleW(None)
                            .map_err(|_| "input monitor module unavailable")?;
                        let keyboard = SetWindowsHookExW(
                            WH_KEYBOARD_LL,
                            Some(keyboard_hook),
                            Some(HINSTANCE(module.0)),
                            0,
                        )
                        .map_err(|_| "keyboard monitor unavailable")?;
                        let mouse = match SetWindowsHookExW(
                            WH_MOUSE_LL,
                            Some(mouse_hook),
                            Some(HINSTANCE(module.0)),
                            0,
                        ) {
                            Ok(mouse) => mouse,
                            Err(_) => {
                                let _ = UnhookWindowsHookEx(keyboard);
                                return Err("mouse monitor unavailable");
                            }
                        };
                        // Seed already-held input, not only transitions after installation.
                        if let Some(state) = existing() {
                            let _ = state.reconciled_view();
                        }
                        Ok((keyboard, mouse))
                    })();
                    match setup {
                        Ok((keyboard, mouse)) => {
                            let _ = ready.send(Ok(()));
                            let mut message = MSG::default();
                            while GetMessageW(&mut message, None, 0, 0).0 > 0 {
                                let _ = TranslateMessage(&message);
                                DispatchMessageW(&message);
                            }
                            if let Some(state) = existing() {
                                mark_monitor_stopped(&state, CONTROL.get());
                            }
                            let _ = UnhookWindowsHookEx(mouse);
                            let _ = UnhookWindowsHookEx(keyboard);
                        }
                        Err(error) => {
                            let _ = ready.send(Err(error));
                        }
                    }
                })
                .map_err(|_| "input monitor thread unavailable")?;
            wait.recv_timeout(Duration::from_secs(2))
                .map_err(|_| "input monitor startup unconfirmed")?
        })
        .as_ref()
        .map_err(|reason| unavailable(reason))?;
    if !state.alive.load(Ordering::Acquire) {
        return Err(unavailable("input monitor exited"));
    }
    Ok(state)
}

/// # Safety
/// Must be invoked with the low-level keyboard-hook arguments guaranteed by Win32.
unsafe extern "system" fn keyboard_hook(code: i32, message: WPARAM, event: LPARAM) -> LRESULT {
    // SAFETY: Win32 invokes this registered low-level hook with a live KBDLLHOOKSTRUCT when code >= 0. The callback reads it only for recognized keyboard messages and forwards the unchanged parameters to CallNextHookEx.
    unsafe {
        if code >= 0 {
            let Ok(message_id) = u32::try_from(message.0) else {
                return CallNextHookEx(None, code, message, event);
            };
            if [WM_KEYDOWN, WM_SYSKEYDOWN, WM_KEYUP, WM_SYSKEYUP].contains(&message_id) {
                let raw_event = event;
                let event = &*(event.0 as *const KBDLLHOOKSTRUCT);
                if let Some(state) = existing() {
                    if let Some(control) = CONTROL.get() {
                        observe_escape(
                            control,
                            event.vkCode,
                            [WM_KEYDOWN, WM_SYSKEYDOWN].contains(&message_id),
                            event.flags.contains(LLKHF_INJECTED)
                                || event.flags.contains(LLKHF_LOWER_IL_INJECTED),
                            event.dwExtraInfo,
                            state.tag,
                        );
                    }
                    let (Ok(vk_code), Ok(scan_code)) =
                        (u16::try_from(event.vkCode), u16::try_from(event.scanCode))
                    else {
                        return CallNextHookEx(None, code, message, raw_event);
                    };
                    let input = physical_keyboard_code(
                        vk_code,
                        scan_code,
                        event.flags.contains(LLKHF_EXTENDED),
                        event.dwExtraInfo == state.tag && event.vkCode == 0xe7,
                    );
                    if state.observe(
                        input,
                        [WM_KEYDOWN, WM_SYSKEYDOWN].contains(&message_id),
                        event.dwExtraInfo,
                    ) {
                        return LRESULT(1);
                    }
                }
            }
        }
        CallNextHookEx(None, code, message, event)
    }
}
/// # Safety
/// Must be invoked with the low-level mouse-hook arguments guaranteed by Win32.
unsafe extern "system" fn mouse_hook(code: i32, message: WPARAM, event: LPARAM) -> LRESULT {
    // SAFETY: Win32 invokes this registered low-level hook with a live MSLLHOOKSTRUCT when code >= 0; the structure is borrowed only during this callback and the original parameters are forwarded unchanged.
    unsafe {
        if code >= 0 {
            let transition = match u32::try_from(message.0).ok() {
                Some(WM_LBUTTONDOWN) => Some((1, true)),
                Some(WM_LBUTTONUP) => Some((1, false)),
                Some(WM_RBUTTONDOWN) => Some((2, true)),
                Some(WM_RBUTTONUP) => Some((2, false)),
                Some(WM_MBUTTONDOWN) => Some((3, true)),
                Some(WM_MBUTTONUP) => Some((3, false)),
                _ => None,
            };
            if let Some(state) = existing() {
                let event = &*(event.0 as *const MSLLHOOKSTRUCT);
                let reject = if let Some((button, down)) = transition {
                    state.observe(InputCode::Button(button), down, event.dwExtraInfo)
                } else {
                    let physical = message.0 == WM_MOUSEMOVE as usize
                        && event.flags & LLMHF_INJECTED == 0;
                    state.observe_motion(event.dwExtraInfo, physical)
                };
                if reject {
                    return LRESULT(1);
                }
            }
        }
        CallNextHookEx(None, code, message, event)
    }
}
fn observe_escape(
    control: &NativeControl,
    key: u32,
    down: bool,
    injected: bool,
    tag: usize,
    own_tag: usize,
) {
    if key == 0x1b && down && !injected && tag != own_tag {
        control.latch_physical_escape();
    }
}
fn mark_monitor_stopped(state: &InputMonitor, control: Option<&NativeControl>) {
    state.alive.store(false, Ordering::Release);
    if let Some(control) = control {
        control.latch_monitor_failure();
    }
}
fn unavailable(reason: &str) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::Unavailable, reason, false)
}

#[cfg(test)]
#[cfg_attr(
    windows,
    expect(
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
mod tests {
    use super::*;
    #[test]
    fn v202_hook_keeps_e0_and_unicode_and_canonical_modifier_aliases() {
        assert_eq!(
            physical_keyboard_code(0x0d, 0x1c, false, false),
            InputCode::Key(0x0d)
        );
        assert_eq!(
            physical_keyboard_code(0x0d, 0x1c, true, false),
            InputCode::ExtendedKey(0x0d)
        );
        assert_eq!(
            physical_keyboard_code(0xe7, 0x0103, true, true),
            InputCode::Unicode(0x0103)
        );
        assert_eq!(
            canonical(InputCode::ExtendedKey(0xa3)),
            InputCode::Key(0x11)
        );
        assert_eq!(
            canonical(InputCode::ExtendedKey(0x11)),
            InputCode::Key(0x11)
        );
    }
    #[test]
    fn v202_aggregate_seed_and_human_e0_protect_both_enter_locations() {
        let mut data = Data::default();
        data.external.insert(InputCode::Key(0x0d));
        assert!(external_held(&data, InputCode::ExtendedKey(0x0d)));
        data.external.clear();
        data.external.insert(InputCode::ExtendedKey(0x0d));
        assert!(external_held(&data, InputCode::Key(0x0d)));
        data.external.clear();
        data.external.insert(InputCode::ExtendedKey(0xa3));
        assert!(external_held(&data, InputCode::Key(0x11)));
    }
    #[test]
    fn v202_v201_reconcile_keeps_unknown_and_does_not_misclassify_owned_e0() {
        let mut data = Data::default();
        data.own_down.insert(InputCode::ExtendedKey(0x0d));
        let mut os = InputStateSnapshot::up();
        os.keys[0x0d] = KeyState::Down;
        reconcile_external(&mut data, &os);
        assert!(data.external.is_empty());
        data.external.insert(InputCode::ExtendedKey(0x0d));
        os.keys[0x0d] = KeyState::Up;
        os.readable = false;
        reconcile_external(&mut data, &os);
        assert!(external_held(&data, InputCode::ExtendedKey(0x0d)));
        os.readable = true;
        reconcile_external(&mut data, &os);
        assert!(data.external.is_empty());
        assert!(data.own_down.contains(&InputCode::ExtendedKey(0x0d)));
        data.tracking_lost = true;
        os.keys[0x0d] = KeyState::Down;
        reconcile_external(&mut data, &os);
        assert!(external_held(&data, InputCode::ExtendedKey(0x0d)));
    }
    #[test]
    fn v201_lost_modifier_ups_are_reconciled_without_changing_agent_ownership() {
        let mut data = Data::default();
        data.external
            .extend([InputCode::Key(0xa2), InputCode::Key(0xa4)]);
        data.own_down.insert(InputCode::Button(1));
        reconcile_external(&mut data, &InputStateSnapshot::up());
        assert!(
            data.external.is_empty(),
            "known OS up retires missed Ctrl/Alt key-up"
        );
        assert_eq!(data.own_down, BTreeSet::from([InputCode::Button(1)]));
    }
    #[test]
    fn v201_silent_hook_loss_does_not_leave_a_stale_win_key_forever() {
        let mut data = Data::default();
        data.external.insert(InputCode::Key(0x5b));
        reconcile_external(&mut data, &InputStateSnapshot::up());
        assert!(data.external.is_empty());
    }
    #[test]
    fn v201_unavailable_desktop_zero_never_proves_a_human_release() {
        let mut data = Data::default();
        data.external.insert(InputCode::Key(0xa2));
        let mut state = InputStateSnapshot::up();
        state.readable = false;
        reconcile_external(&mut data, &state);
        assert!(data.uncertain);
        assert!(external_held(&data, InputCode::Key(0x11)));
        state.readable = true;
        reconcile_external(&mut data, &state);
        assert!(!data.uncertain);
        assert!(data.external.is_empty());
    }
    #[test]
    fn v201_seed_and_reconcile_mouse_use_physical_to_logical_swap_mapping() {
        for swapped in [false, true] {
            let mut data = Data::default();
            let mut state = InputStateSnapshot::up();
            state.swapped = swapped;
            state.keys[1] = KeyState::Down;
            reconcile_external(&mut data, &state);
            assert_eq!(
                data.external,
                BTreeSet::from([InputCode::Button(if swapped { 2 } else { 1 })])
            );
            state.keys[1] = KeyState::Up;
            reconcile_external(&mut data, &state);
            assert!(data.external.is_empty());
        }
    }
    #[test]
    fn v201_other_modifier_side_remains_protected_after_a_missed_up() {
        let mut data = Data::default();
        data.external
            .extend([InputCode::Key(0xa2), InputCode::Key(0xa3)]);
        let mut state = InputStateSnapshot::up();
        state.keys[0xa3] = KeyState::Down;
        reconcile_external(&mut data, &state);
        assert_eq!(data.external, BTreeSet::from([InputCode::Key(0xa3)]));
        assert!(external_held(&data, InputCode::Key(0x11)));
    }
    #[test]
    fn v201_os_down_of_our_modifier_does_not_become_external_ownership() {
        let mut data = Data::default();
        data.own_down.insert(InputCode::Key(0x11));
        let mut state = InputStateSnapshot::up();
        state.keys[0xa2] = KeyState::Down;
        reconcile_external(&mut data, &state);
        assert!(data.external.is_empty());
        assert!(data.own_down.contains(&InputCode::Key(0x11)));
    }
    #[test]
    fn v201_real_decision_methods_query_fake_os_and_recover_after_desktop_returns() {
        let os = Arc::new(Mutex::new(InputStateSnapshot::up()));
        let source = os.clone();
        let monitor = InputMonitor::with_probe(7, move || source.lock().unwrap().clone());
        monitor.observe(InputCode::Key(0xa2), true, 0); // key-up lost while unavailable
        os.lock().unwrap().readable = false;
        assert!(monitor.human_held(InputCode::Key(0x11)));
        assert!(monitor.any_human_held());
        os.lock().unwrap().readable = true;
        assert!(!monitor.human_held(InputCode::Key(0x11)));
        assert!(!monitor.any_human_held());
    }
    #[test]
    fn v201_dead_hook_can_reconcile_external_state_for_owned_cleanup_only() {
        let monitor = InputMonitor::with_probe(7, InputStateSnapshot::up);
        monitor.observe(InputCode::Key(0x5b), true, 0);
        monitor.alive.store(false, Ordering::Release);
        assert!(!monitor.human_held(InputCode::Key(0x5b)));
        assert!(
            !monitor.alive.load(Ordering::Acquire),
            "reconciliation never re-arms a dead monitor"
        );
    }
    #[test]
    fn v201_dead_hook_does_not_assume_a_down_is_only_the_agents() {
        let mut state = InputStateSnapshot::up();
        state.keys[0xa2] = KeyState::Down;
        let monitor = InputMonitor::with_probe(7, move || state.clone());
        monitor
            .data
            .lock()
            .unwrap()
            .own_down
            .insert(InputCode::Key(0x11));
        monitor.alive.store(false, Ordering::Release);
        assert!(monitor.human_held(InputCode::Key(0x11)));
        assert!(monitor
            .data
            .lock()
            .unwrap()
            .own_down
            .contains(&InputCode::Key(0x11)));
    }
    #[test]
    fn v201_unknown_os_state_cannot_release_an_owned_key() {
        use crate::input_ownership::InputOwnership;
        let mut state = InputStateSnapshot::up();
        state.readable = false;
        let monitor = InputMonitor::with_probe(7, move || state.clone());
        let mut ledger = InputOwnership::default();
        ledger.record_accepted(&[InputTransition::Down(InputCode::Key(0x11))], 1, |_| false);
        let view = monitor.reconciled_view();
        assert!(view.uncertain());
        assert!(ledger.cleanup_plan(|code| view.human_held(code)).is_empty());
        assert!(ledger
            .validate(&[InputTransition::Up(InputCode::Key(0x11))], |code| view
                .human_held(code))
            .is_err());
        assert_eq!(ledger.pending_count(), 1);
    }
    #[test]
    fn v201_other_accessibility_tag_remains_protected_until_os_up_is_known() {
        let os = Arc::new(Mutex::new(InputStateSnapshot::up()));
        os.lock().unwrap().keys[0xa3] = KeyState::Down;
        let source = os.clone();
        let monitor = InputMonitor::with_probe(7, move || source.lock().unwrap().clone());
        monitor
            .data
            .lock()
            .unwrap()
            .own_down
            .insert(InputCode::Key(0x11));
        assert!(!monitor.observe(InputCode::Key(0xa3), true, 99));
        assert!(monitor.human_held(InputCode::Key(0x11)));
        assert!(monitor.observe(InputCode::Key(0x11), false, 7));
        os.lock().unwrap().keys[0xa3] = KeyState::Up;
        assert!(!monitor.human_held(InputCode::Key(0x11)));
        assert!(!monitor.observe(InputCode::Key(0x11), false, 7));
    }
    #[test]
    fn v201_callback_during_os_query_wins_over_a_stale_up_sample() {
        let pointer: Arc<OnceLock<std::sync::Weak<InputMonitor>>> = Arc::new(OnceLock::new());
        let source = pointer.clone();
        let monitor = Arc::new(InputMonitor::with_probe(7, move || {
            source
                .get()
                .unwrap()
                .upgrade()
                .unwrap()
                .observe(InputCode::Key(0xa3), true, 99);
            InputStateSnapshot::up()
        }));
        pointer.set(Arc::downgrade(&monitor)).unwrap();
        assert!(monitor.human_held(InputCode::Key(0x11)));
        assert!(monitor
            .data
            .lock()
            .unwrap()
            .external
            .contains(&InputCode::Key(0xa3)));
    }
    #[test]
    fn priority_control_monitor_loss_withdraws_without_fabricating_physical_escape() {
        let port = NativeControl::new("fake-monitor-loss".into(), || {
            crate::OwnedInputCleanup::Complete
        });
        let ticket = port.begin_owner("run", "turn").unwrap();
        let monitor = InputMonitor::new(7);
        mark_monitor_stopped(&monitor, Some(&port));
        assert!(monitor.human_held(InputCode::Key(0x11)));
        assert!(
            ticket.check().is_err(),
            "monitor loss must fence the running native generation independently"
        );
        assert!(!port.physical_escape_pending(ticket.generation));
        assert_eq!(
            port.withdrawal_reason(ticket.generation),
            Some(crate::StopReason::OwnerExited)
        );
    }
    #[test]
    fn priority_control_escape_only_physical_down_latches_and_never_clears_on_up() {
        let port = NativeControl::new("fake-hook".into(), || crate::OwnedInputCleanup::Complete);
        let owner = port.begin_owner("run", "turn").unwrap();
        observe_escape(&port, 0x1b, true, true, 7, 7); // own SendInput
        observe_escape(&port, 0x1b, true, true, 99, 7); // external accessibility
        observe_escape(&port, 0x41, true, false, 0, 7);
        observe_escape(&port, 0x1b, false, false, 0, 7);
        assert!(owner.check().is_ok());
        observe_escape(&port, 0x1b, true, false, 0, 7);
        observe_escape(&port, 0x1b, false, false, 0, 7);
        assert!(owner.check().is_err());
        assert!(port.physical_escape_pending(owner.generation));
    }
    #[test]
    fn physical_motion_yields_without_suppressing_the_person() {
        let monitor = InputMonitor::new(7);
        assert!(!monitor.observe_motion(7, false));
        assert_eq!(monitor.human_epoch(), Some(0));
        assert!(!monitor.observe_motion(0, true));
        assert_eq!(monitor.human_epoch(), Some(1));
    }

    #[test]
    fn the_hosts_own_click_stays_its_own_when_windows_cuts_its_tag_to_32_bits() {
        for entropy in [[0xff; 4], [0x09, 0x8e, 0xd4, 0x95], [0; 4]] {
            let tag = process_tag(entropy);
            let monitor = InputMonitor::new(tag);
            let reported = (tag as u64 & 0xffff_ffff) as usize;
            monitor.observe(InputCode::Button(1), true, reported);
            monitor.observe(InputCode::Button(1), false, reported);
            assert_eq!(monitor.human_epoch(), Some(0), "own click with tag {tag:#x}");
            assert_ne!(tag, 0, "a zero tag would match untagged input");
        }
    }

    #[test]
    fn only_presses_that_are_not_the_hosts_own_advance_the_human_epoch() {
        let state = InputMonitor::new(7);
        assert_eq!(state.human_epoch(), Some(0));
        state.observe(InputCode::Key(0x41), true, 7);
        state.observe(InputCode::Key(0x41), false, 7);
        assert_eq!(state.human_epoch(), Some(0), "the host's own tagged input");
        state.observe(InputCode::Key(0x41), true, 0);
        assert_eq!(state.human_epoch(), Some(1), "the person's key press");
        state.observe(InputCode::Key(0x41), false, 0);
        assert_eq!(state.human_epoch(), Some(1), "a release is not a new press");
        state.observe(InputCode::Button(1), true, 42);
        assert_eq!(
            state.human_epoch(),
            Some(2),
            "another tool's untagged input counts too"
        );
        state.alive.store(false, Ordering::Release);
        assert_eq!(
            state.human_epoch(),
            None,
            "a stopped monitor is unknown, not quiet"
        );
    }
    #[test]
    fn owned_input_hook_never_swallows_human_or_other_accessibility_events() {
        let state = InputMonitor::new(7);
        assert!(!state.observe(InputCode::Key(0xa2), true, 0));
        assert!(!state.observe(InputCode::Key(0xa3), true, 99));
        assert!(state.human_held(InputCode::Key(0x11)));
        assert!(state.observe(InputCode::Key(0x11), true, 7));
        assert!(state.observe(InputCode::Key(0x11), false, 7));
        assert!(!state.observe(InputCode::Key(0xa2), false, 0));
        assert!(
            state.human_held(InputCode::Key(0x11)),
            "other held side still owns Ctrl"
        );
        assert!(!state.observe(InputCode::Key(0xa3), false, 99));
        assert!(!state.human_held(InputCode::Key(0x11)));
    }
    #[test]
    fn owned_input_hook_suppresses_own_input_whenever_its_authority_has_no_admitted_owner() {
        let port = NativeControl::new("monitor-authority".into(), || {
            crate::OwnedInputCleanup::Complete
        });
        let state = InputMonitor::bound_to(7, port.clone());
        assert!(
            state.observe(InputCode::Key(0x41), true, 7),
            "no admitted owner: the host's own press is suppressed"
        );
        assert!(state.observe_motion(7, false));
        let owner = port.begin_owner("run", "turn").unwrap();
        assert!(!state.observe(InputCode::Key(0x41), true, 7));
        assert!(!state.observe(InputCode::Key(0x41), false, 7));
        assert!(!state.observe_motion(7, false));
        port.latch_physical_escape();
        assert!(owner.check().is_err());
        assert!(
            state.observe(InputCode::Key(0x42), true, 7),
            "withdrawal wins over the next own press"
        );
        assert!(state.observe_motion(7, false));
        assert!(
            !state.observe(InputCode::Key(0x43), true, 0),
            "the person's press is never suppressed"
        );
    }
    #[test]
    fn owned_input_hook_quarantines_own_up_during_a_new_human_gesture() {
        let state = InputMonitor::new(7);
        assert!(!state.observe(InputCode::Button(1), true, 7));
        assert!(!state.observe(InputCode::Button(1), true, 0));
        assert!(state.observe(InputCode::Button(1), false, 7));
        assert!(state.was_filtered(InputTransition::Up(InputCode::Button(1))));
        assert!(!state.observe(InputCode::Button(1), false, 0));
        state.begin_batch();
        assert!(!state.observe(InputCode::Button(1), false, 7));
        assert!(!state.was_filtered(InputTransition::Up(InputCode::Button(1))));
        assert!(
            state.observe(InputCode::Button(1), false, 7),
            "an unowned up is suppressed"
        );
    }
}

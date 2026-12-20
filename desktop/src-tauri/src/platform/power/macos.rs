//! IOKit system-power notifications on an owned CoreFoundation run loop.
//! The sleep notification is acknowledged after the callback snapshots work.
use super::{EventCallback, NativePowerEvent, OrderedPowerDispatcher};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;
use std::time::Duration;

const CAN_SYSTEM_SLEEP: u32 = 0xe000_0270;
const SYSTEM_WILL_SLEEP: u32 = 0xe000_0280;
const SYSTEM_WILL_NOT_SLEEP: u32 = 0xe000_0290;
const SYSTEM_HAS_POWERED_ON: u32 = 0xe000_0300;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IORegisterForSystemPower(
        context: *mut c_void,
        port: *mut *mut c_void,
        callback: unsafe extern "C" fn(*mut c_void, u32, u32, *mut c_void),
        notifier: *mut u32,
    ) -> u32;
    fn IOAllowPowerChange(root: u32, notification: isize) -> i32;
    fn IODeregisterForSystemPower(notifier: *mut u32) -> i32;
    fn IONotificationPortGetRunLoopSource(port: *mut c_void) -> *mut c_void;
    fn IONotificationPortDestroy(port: *mut c_void);
    fn IOServiceClose(connection: u32) -> i32;
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFRunLoopDefaultMode: *const c_void;
    fn CFRunLoopGetCurrent() -> *mut c_void;
    fn CFRunLoopAddSource(run_loop: *mut c_void, source: *mut c_void, mode: *const c_void);
    fn CFRunLoopRemoveSource(run_loop: *mut c_void, source: *mut c_void, mode: *const c_void);
    fn CFRunLoopRunInMode(mode: *const c_void, seconds: f64, return_after_source: u8) -> i32;
}

struct Context {
    root: u32,
    dispatcher: OrderedPowerDispatcher,
}

unsafe extern "C" fn notification(
    context: *mut c_void,
    _service: u32,
    message: u32,
    argument: *mut c_void,
) {
    // Context stays boxed on this run-loop thread until deregistration and
    // notification-port destruction have completed. No callback crosses it.
    let context = unsafe { &*(context as *const Context) };
    let event = match message {
        SYSTEM_WILL_SLEEP => Some(NativePowerEvent::WillSleep),
        SYSTEM_HAS_POWERED_ON => Some(NativePowerEvent::DidWake),
        SYSTEM_WILL_NOT_SLEEP => Some(NativePowerEvent::SleepCancelled),
        _ => None,
    };
    let acknowledge = || {
        if message == CAN_SYSTEM_SLEEP || message == SYSTEM_WILL_SLEEP {
            unsafe { IOAllowPowerChange(context.root, argument as isize) };
        }
    };
    if let Some(event) = event {
        // One ordered worker preserves suspend/resume order even if a previous
        // callback exceeded its budget. The OS run loop always acknowledges.
        if !context
            .dispatcher
            .dispatch(event, acknowledge, Duration::from_secs(3))
        {
            eprintln!("native_power_notification_unconfirmed");
        }
    } else {
        acknowledge();
    }
}

pub struct NativePowerMonitor {
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}
impl NativePowerMonitor {
    pub fn shutdown(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
impl Drop for NativePowerMonitor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn start_native_monitor(
    callback: EventCallback,
    initialize: impl FnOnce(),
) -> Option<NativePowerMonitor> {
    initialize();
    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = Arc::clone(&stop);
    let (ready, result) = mpsc::sync_channel(1);
    let worker = std::thread::Builder::new()
        .name("codevalanche-native-power".into())
        .spawn(move || {
            let mut context = Box::new(Context {
                root: 0,
                dispatcher: OrderedPowerDispatcher::new(callback),
            });
            let mut port = std::ptr::null_mut();
            let mut notifier = 0;
            // All raw IOKit/CF objects stay on this worker, including their cleanup.
            let root = unsafe {
                IORegisterForSystemPower(
                    (&mut *context as *mut Context).cast(),
                    &mut port,
                    notification,
                    &mut notifier,
                )
            };
            if root == 0 || port.is_null() {
                let _ = ready.send(false);
                return;
            }
            context.root = root;
            let source = unsafe { IONotificationPortGetRunLoopSource(port) };
            if source.is_null() {
                unsafe {
                    IODeregisterForSystemPower(&mut notifier);
                    IOServiceClose(root);
                    IONotificationPortDestroy(port);
                }
                let _ = ready.send(false);
                return;
            }
            let run_loop = unsafe { CFRunLoopGetCurrent() };
            unsafe {
                CFRunLoopAddSource(run_loop, source, kCFRunLoopDefaultMode);
            }
            let _ = ready.send(true);
            while !worker_stop.load(Ordering::Acquire) {
                unsafe {
                    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.25, 1);
                }
            }
            unsafe {
                CFRunLoopRemoveSource(run_loop, source, kCFRunLoopDefaultMode);
                IODeregisterForSystemPower(&mut notifier);
                IOServiceClose(root);
                IONotificationPortDestroy(port);
            }
        })
        .ok()?;
    if result.recv_timeout(Duration::from_secs(3)) != Ok(true) {
        stop.store(true, Ordering::Release);
        return None;
    }
    Some(NativePowerMonitor {
        stop,
        worker: Some(worker),
    })
}

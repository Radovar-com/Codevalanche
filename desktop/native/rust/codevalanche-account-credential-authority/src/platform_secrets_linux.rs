//! Secret Service via libsecret. Missing library, bus, collection or authorization
//! is an error. No basic_text/peanuts key and no secret is written to a file.
//!
//! libsecret's calls are synchronous D-Bus calls. On a desktop with no keyring
//! daemon, the bus can sit on the service's activation for its own timeout
//! (25 s a call, several calls a save): saving a connector then hung for more
//! than a minute. Every keyring round runs on its own thread and is given up
//! after [`SECRET_SERVICE_TIMEOUT`] as `secret_custody_service_timeout`; the
//! secret is then not saved anywhere.
//!
//! A keyring that answers but is locked is another case: the Secret Service
//! shows the person an unlock prompt (Unlock, then Prompt.Completed), and
//! typing a password takes longer than 5 s. A round that finds the default
//! collection Locked asks for the unlock itself and waits up to
//! [`UNLOCK_TIMEOUT`]; meanwhile [`wait_for_unlock_prompt`] tells the page it
//! is waiting for the person. A dismissed prompt is
//! `secret_custody_unlock_dismissed`; no unlock in time is
//! `secret_custody_unlock_timeout`, the prompt is cancelled, and an unlock
//! that still lands later stores nothing (the round's commit gate).
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

/// How long the keyring may take to answer (open and look at the default
/// collection), and then to find or store the key once it is unlocked.
const SECRET_SERVICE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a person has to unlock a locked keyring in its prompt.
const UNLOCK_TIMEOUT: Duration = Duration::from_secs(90);
/// Keyring rounds given up on that have not returned yet.
static STUCK_ROUNDS: AtomicUsize = AtomicUsize::new(0);

/// Cancels a keyring call in flight from another thread (its prompt closes).
type Canceller = Box<dyn Fn() + Send>;

/// The keyring operations custody needs; the Secret Service in production.
trait Keyring {
    /// Whether that collection exists yet; without one nothing was ever saved.
    fn exists(&self) -> Result<bool, String>;
    /// Whether the collection the key lives in is Locked.
    fn locked(&self) -> Result<bool, String>;
    /// Shows the unlock prompt and waits for it: `true` unlocked, `false`
    /// dismissed by the person.
    fn unlock(&self) -> Result<bool, String>;
    fn canceller(&self) -> Canceller;
    fn find(&self, profile: &CStr) -> Result<Option<String>, String>;
    fn add(&self, profile: &CStr, password: &CStr) -> Result<(), String>;
}

/// Rounds now waiting for a person to unlock the keyring, and how many rounds
/// have ended; the page's wait ([`wait_for_unlock_prompt`]) watches both.
static UNLOCK_STATE: (Mutex<(usize, u64)>, std::sync::Condvar) =
    (Mutex::new((0, 0)), std::sync::Condvar::new());

fn unlock_state() -> std::sync::MutexGuard<'static, (usize, u64)> {
    UNLOCK_STATE.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Waits up to `timeout` for a save to need the person: `true` once a round
/// is waiting for the keyring to be unlocked, `false` when a round ended
/// without that or the time ran out.
pub(super) fn wait_for_unlock_prompt(timeout: Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    let mut state = unlock_state();
    let ended = state.1;
    loop {
        if state.0 > 0 {
            return true;
        }
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if state.1 != ended || left.is_zero() {
            return false;
        }
        state = UNLOCK_STATE
            .1
            .wait_timeout(state, left)
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .0;
    }
}

/// Counts the round as waiting for the person while it lives.
struct WaitingForPerson;
impl WaitingForPerson {
    fn new() -> Self {
        unlock_state().0 += 1;
        UNLOCK_STATE.1.notify_all();
        Self
    }
}
impl Drop for WaitingForPerson {
    fn drop(&mut self) {
        unlock_state().0 -= 1;
    }
}

fn round_ended() {
    unlock_state().1 += 1;
    UNLOCK_STATE.1.notify_all();
}

#[repr(C)]
struct Attribute {
    name: *const c_char,
    kind: c_int,
}
#[repr(C)]
struct Schema {
    name: *const c_char,
    flags: c_int,
    attributes: [Attribute; 32],
    reserved: c_int,
    reserved_ptrs: [*mut c_void; 7],
}
#[repr(C)]
struct GError {
    domain: u32,
    code: c_int,
    message: *mut c_char,
}
type Lookup =
    unsafe extern "C" fn(*const Schema, *mut c_void, *mut *mut GError, ...) -> *mut c_char;
type Store = unsafe extern "C" fn(
    *const Schema,
    *const c_char,
    *const c_char,
    *const c_char,
    *mut c_void,
    *mut *mut GError,
    ...
) -> c_int;
type Search = unsafe extern "C" fn(
    *const Schema,
    c_int,
    *mut c_void,
    *mut *mut GError,
    ...
) -> *mut c_void;
type ServiceGet = unsafe extern "C" fn(c_int, *mut c_void, *mut *mut GError) -> *mut c_void;
type CollectionForAlias = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    c_int,
    *mut c_void,
    *mut *mut GError,
) -> *mut c_void;
type CollectionCreate = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    *const c_char,
    c_int,
    *mut c_void,
    *mut *mut GError,
) -> *mut c_void;
type Unlock = unsafe extern "C" fn(
    *mut c_void,
    *mut c_void,
    *mut c_void,
    *mut *mut c_void,
    *mut *mut GError,
) -> c_int;
struct SecretService {
    library: *mut c_void,
    lookup: Lookup,
    search: Search,
    list_free_full: unsafe extern "C" fn(*mut c_void, unsafe extern "C" fn(*mut c_void)),
    store: Store,
    free: unsafe extern "C" fn(*mut c_char),
    error_free: unsafe extern "C" fn(*mut GError),
    service_get: ServiceGet,
    collection_for_alias: CollectionForAlias,
    collection_get_locked: unsafe extern "C" fn(*mut c_void) -> c_int,
    collection_create: CollectionCreate,
    unlock: Unlock,
    list_append: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void,
    list_free: unsafe extern "C" fn(*mut c_void),
    object_ref: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
    object_unref: unsafe extern "C" fn(*mut c_void),
    cancellable_cancel: unsafe extern "C" fn(*mut c_void),
    /// Every call of this round takes it, so cancelling it ends the round's
    /// pending call (and closes its prompt).
    cancellable: *mut c_void,
    /// The service proxy and the default collection, once looked up.
    service: std::cell::Cell<*mut c_void>,
    collection: std::cell::Cell<*mut c_void>,
}

/// A reference to the round's cancellable, usable from the waiting thread.
struct CancelHandle {
    cancellable: *mut c_void,
    cancel: unsafe extern "C" fn(*mut c_void),
    unref: unsafe extern "C" fn(*mut c_void),
}
// SAFETY: GCancellable is thread-safe; g_cancellable_cancel and
// g_object_unref may be called from any thread on a held reference.
unsafe impl Send for CancelHandle {}
impl CancelHandle {
    fn cancel_now(&self) {
        // SAFETY: `cancellable` is the reference this handle holds until its drop;
        // g_cancellable_cancel is thread-safe.
        unsafe { (self.cancel)(self.cancellable) }
    }
}
impl Drop for CancelHandle {
    fn drop(&mut self) {
        // SAFETY: `cancellable` is the reference `canceller` took for this handle, given
        // back here once; g_object_unref may run on any thread.
        unsafe { (self.unref)(self.cancellable) }
    }
}
impl SecretService {
    fn open() -> Result<Self, String> {
        // SAFETY: the names are NUL-terminated literals, every symbol is checked
        // for null before use, and each is given the signature libsecret and
        // GLib document for it. The library is never unloaded from the process.
        unsafe {
            // libsecret registers process-global GTypes and callback pointers.
            // GObject can call them after this wrapper drops, so unloading the
            // library between operations would leave dangling code pointers.
            let library = libc::dlopen(
                c"libsecret-1.so.0".as_ptr(),
                libc::RTLD_NOW | libc::RTLD_LOCAL | libc::RTLD_NODELETE,
            );
            if library.is_null() {
                return Err("secret_custody_service_unavailable".into());
            }
            let symbol = |name: &CStr| {
                let found = libc::dlsym(library, name.as_ptr());
                if found.is_null() {
                    Err("secret_custody_service_unavailable".to_owned())
                } else {
                    Ok(found)
                }
            };
            let loaded = (|| {
                Ok(Self {
                    library,
                    lookup: std::mem::transmute::<*mut c_void, Lookup>(symbol(
                        c"secret_password_lookup_sync",
                    )?),
                    search: std::mem::transmute::<*mut c_void, Search>(symbol(
                        c"secret_password_search_sync",
                    )?),
                    list_free_full: std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*mut c_void, unsafe extern "C" fn(*mut c_void)),
                    >(symbol(c"g_list_free_full")?),
                    store: std::mem::transmute::<*mut c_void, Store>(symbol(
                        c"secret_password_store_sync",
                    )?),
                    free: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut c_char)>(
                        symbol(c"secret_password_free")?,
                    ),
                    error_free: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut GError)>(
                        symbol(c"g_error_free")?,
                    ),
                    service_get: std::mem::transmute::<*mut c_void, ServiceGet>(symbol(
                        c"secret_service_get_sync",
                    )?),
                    collection_for_alias: std::mem::transmute::<*mut c_void, CollectionForAlias>(
                        symbol(c"secret_collection_for_alias_sync")?,
                    ),
                    collection_get_locked: std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*mut c_void) -> c_int,
                    >(symbol(c"secret_collection_get_locked")?),
                    collection_create: std::mem::transmute::<*mut c_void, CollectionCreate>(symbol(
                        c"secret_collection_create_sync",
                    )?),
                    unlock: std::mem::transmute::<*mut c_void, Unlock>(symbol(
                        c"secret_service_unlock_sync",
                    )?),
                    list_append: std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void,
                    >(symbol(c"g_list_append")?),
                    list_free: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut c_void)>(
                        symbol(c"g_list_free")?,
                    ),
                    object_ref: std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*mut c_void) -> *mut c_void,
                    >(symbol(c"g_object_ref")?),
                    object_unref: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut c_void)>(
                        symbol(c"g_object_unref")?,
                    ),
                    cancellable_cancel: std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*mut c_void),
                    >(symbol(c"g_cancellable_cancel")?),
                    cancellable: std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn() -> *mut c_void,
                    >(symbol(c"g_cancellable_new")?)(),
                    service: std::cell::Cell::new(std::ptr::null_mut()),
                    collection: std::cell::Cell::new(std::ptr::null_mut()),
                })
            })();
            if loaded.is_err() {
                libc::dlclose(library);
            }
            loaded
        }
    }
    fn schema() -> Schema {
        let mut schema = Schema {
            name: c"com.codevalanche.Desktop.Secrets.v1".as_ptr(),
            flags: 0,
            attributes: std::array::from_fn(|_| Attribute {
                name: std::ptr::null(),
                kind: 0,
            }),
            reserved: 0,
            reserved_ptrs: [std::ptr::null_mut(); 7],
        };
        schema.attributes[0].name = c"application".as_ptr();
        schema.attributes[1].name = c"profile".as_ptr();
        schema
    }
    fn find(&self, profile: &CStr) -> Result<Option<String>, String> {
        // SAFETY: the schema and strings outlive the synchronous call, the
        // attribute list ends in the null it requires, and the value and error
        // it returns are read only when not null and freed once.
        unsafe {
            let mut error = std::ptr::null_mut();
            let value = (self.lookup)(
                &Self::schema(),
                self.cancellable,
                &mut error,
                c"application".as_ptr(),
                c"creator-desktop".as_ptr(),
                c"profile".as_ptr(),
                profile.as_ptr(),
                std::ptr::null::<c_char>(),
            );
            if !error.is_null() {
                (self.error_free)(error);
                if !value.is_null() {
                    (self.free)(value);
                }
                return Err("secret_custody_service_unavailable".into());
            }
            if value.is_null() {
                return absent_unless_locked(self.holds_locked(profile)?);
            }
            let owned = CStr::from_ptr(value)
                .to_str()
                .map(str::to_owned)
                .map_err(|_| "secret_custody_key_malformed".to_owned());
            (self.free)(value);
            owned.map(Some)
        }
    }
    /// Whether the key is there although it could not be read. The search asks
    /// nobody to unlock anything.
    fn holds_locked(&self, profile: &CStr) -> Result<bool, String> {
        const SECRET_SEARCH_NONE: c_int = 0;
        // SAFETY: as in `find`; the list it returns holds objects this call
        // owns, freed once together with their own release function.
        unsafe {
            let mut error = std::ptr::null_mut();
            let found = (self.search)(
                &Self::schema(),
                SECRET_SEARCH_NONE,
                self.cancellable,
                &mut error,
                c"application".as_ptr(),
                c"creator-desktop".as_ptr(),
                c"profile".as_ptr(),
                profile.as_ptr(),
                std::ptr::null::<c_char>(),
            );
            if !found.is_null() {
                (self.list_free_full)(found, self.object_unref);
            }
            if !error.is_null() {
                (self.error_free)(error);
                return Err("secret_custody_service_unavailable".into());
            }
            Ok(!found.is_null())
        }
    }
    fn add(&self, profile: &CStr, password: &CStr) -> Result<(), String> {
        // SAFETY: the schema, the literals and `profile`/`password` are NUL-terminated and
        // outlive the call, the attribute list ends in null, and `error` is freed once.
        unsafe {
            let mut error = std::ptr::null_mut();
            let ok = (self.store)(
                &Self::schema(),
                c"default".as_ptr(),
                c"Codevalanche Desktop secret custody".as_ptr(),
                password.as_ptr(),
                self.cancellable,
                &mut error,
                c"application".as_ptr(),
                c"creator-desktop".as_ptr(),
                c"profile".as_ptr(),
                profile.as_ptr(),
                std::ptr::null::<c_char>(),
            );
            if !error.is_null() {
                (self.error_free)(error);
            }
            if ok == 0 || !error.is_null() {
                Err("secret_custody_service_unavailable".into())
            } else {
                Ok(())
            }
        }
    }
}
/// A keyring that stayed locked answers a lookup like one without the key.
/// Taking that for "no key" would drop the saved accounts, or put a new key
/// over the one every secret is sealed with.
pub(super) fn absent_unless_locked(locked: bool) -> Result<Option<String>, String> {
    if locked {
        Err("secret_custody_service_unavailable".into())
    } else {
        Ok(None)
    }
}
impl SecretService {
    /// The default collection, looked up once: null when there is none.
    fn default_collection(&self) -> Result<*mut c_void, String> {
        if !self.collection.get().is_null() {
            return Ok(self.collection.get());
        }
        // SAFETY: both calls get this service's live cancellable and a local error slot,
        // freed once; the returned references are kept until drop.
        unsafe {
            let mut error = std::ptr::null_mut();
            let service = (self.service_get)(0, self.cancellable, &mut error);
            if !error.is_null() || service.is_null() {
                if !error.is_null() {
                    (self.error_free)(error);
                }
                return Err("secret_custody_service_unavailable".into());
            }
            self.service.set(service);
            let collection =
                (self.collection_for_alias)(service, c"default".as_ptr(), 0, self.cancellable, &mut error);
            if !error.is_null() {
                (self.error_free)(error);
                return Err("secret_custody_service_unavailable".into());
            }
            self.collection.set(collection);
            Ok(collection)
        }
    }
}
impl Keyring for SecretService {
    fn exists(&self) -> Result<bool, String> {
        Ok(!self.default_collection()?.is_null())
    }
    fn locked(&self) -> Result<bool, String> {
        let collection = self.default_collection()?;
        // No default collection yet: creating it asks the person for a new
        // password in a prompt, like an unlock.
        // SAFETY: `collection` is non-null here and this service holds it until drop.
        Ok(collection.is_null() || unsafe { (self.collection_get_locked)(collection) } != 0)
    }
    fn unlock(&self) -> Result<bool, String> {
        let collection = self.default_collection()?;
        if collection.is_null() {
            // SAFETY: the proxy and cancellable are held by this service, the names are
            // NUL-terminated literals, and `error` and `created` are each freed at most once.
            unsafe {
                let mut error = std::ptr::null_mut();
                let created = (self.collection_create)(
                    self.service.get(),
                    c"Login".as_ptr(),
                    c"default".as_ptr(),
                    0,
                    self.cancellable,
                    &mut error,
                );
                if !error.is_null() {
                    (self.error_free)(error);
                    if !created.is_null() {
                        (self.object_unref)(created);
                    }
                    return Err("secret_custody_service_unavailable".into());
                }
                // A dismissed prompt creates nothing.
                self.collection.set(created);
                return Ok(!created.is_null());
            }
        }
        // SAFETY: `collection` is non-null and held by this service; the list made here
        // lives through the call, and `error` is a local slot freed once.
        unsafe {
            let objects = (self.list_append)(std::ptr::null_mut(), collection);
            let mut error = std::ptr::null_mut();
            let unlocked = (self.unlock)(
                self.service.get(),
                objects,
                self.cancellable,
                std::ptr::null_mut(),
                &mut error,
            );
            (self.list_free)(objects);
            if !error.is_null() {
                (self.error_free)(error);
                return Err("secret_custody_service_unavailable".into());
            }
            // Prompt.Completed with dismissed = true unlocks nothing.
            Ok(unlocked > 0)
        }
    }
    fn canceller(&self) -> Canceller {
        let handle = CancelHandle {
            // SAFETY: `cancellable` is held by this service; the reference taken here belongs
            // to the handle, which gives it back on drop.
            cancellable: unsafe { (self.object_ref)(self.cancellable) },
            cancel: self.cancellable_cancel,
            unref: self.object_unref,
        };
        Box::new(move || handle.cancel_now())
    }
    fn find(&self, profile: &CStr) -> Result<Option<String>, String> {
        SecretService::find(self, profile)
    }
    fn add(&self, profile: &CStr, password: &CStr) -> Result<(), String> {
        SecretService::add(self, profile, password)
    }
}
impl Drop for SecretService {
    fn drop(&mut self) {
        // SAFETY: each non-null object is a reference this service owns, released once;
        // nothing it loaded from `library` is called after the dlclose.
        unsafe {
            for object in [self.collection.get(), self.service.get(), self.cancellable] {
                if !object.is_null() {
                    (self.object_unref)(object);
                }
            }
            libc::dlclose(self.library);
        }
    }
}

pub(super) fn master_key(profile_path: &Path, create: bool) -> Result<[u8; 32], String> {
    master_key_with(profile_path, create, SecretService::open, Timeouts::PRODUCTION)
}

#[derive(Clone, Copy)]
struct Timeouts {
    /// For the keyring to answer, and for the find or store after an unlock.
    service: Duration,
    /// For the person to unlock a locked keyring.
    unlock: Duration,
}
impl Timeouts {
    const PRODUCTION: Self = Self { service: SECRET_SERVICE_TIMEOUT, unlock: UNLOCK_TIMEOUT };
}

fn master_key_with<K: Keyring + 'static>(
    profile_path: &Path,
    create: bool,
    open: fn() -> Result<K, String>,
    timeout: Timeouts,
) -> Result<[u8; 32], String> {
    let profile = CString::new(format!(
        "{:x}",
        Sha256::digest(profile_path.as_os_str().as_encoded_bytes())
    ))
    .map_err(|_| "secret_custody_profile_invalid")?;
    let profile_path = profile_path.to_owned();
    // The lock is held by the round itself, so a round given up on still
    // keeps other creators out until its store has really ended.
    // A guest's start reads too: a profile that never made a key has none to
    // unlock a locked keyring for.
    if !create && !has_made_a_key(&profile_path) {
        return Err("secret_custody_key_unavailable".into());
    }
    let encoded = bounded(timeout, move |progress: &Progress| {
        let _lock = if create { Some(creation_lock(&profile_path)?) } else { None };
        let keyring = open()?;
        // Only a save may ask the person to create a keyring; a read (the app
        // reads at every start) finds nothing in one that is not there.
        if !create && !keyring.exists()? {
            return Err("secret_custody_key_unavailable".into());
        }
        let locked = keyring.locked()?;
        progress.answered(locked, keyring.canceller());
        if locked {
            let _waiting = WaitingForPerson::new();
            if !keyring.unlock()? {
                return Err("secret_custody_unlock_dismissed".into());
            }
        }
        // A round the save already gave up on stores nothing: its key would
        // belong to no secret (the gate is passed just before the store).
        keyring_key(&keyring, &profile, create, &|| progress.commit())
    })?;
    STANDARD
        .decode(encoded)
        .map_err(|_| "secret_custody_key_malformed")?
        .try_into()
        .map_err(|_| "secret_custody_key_malformed".into())
}

/// What a round tells the save waiting for it.
enum Step {
    /// The keyring answered: whether it is locked, and how to cancel.
    Answered(bool, Canceller),
    Done(Result<String, String>),
}

/// The round's side of the hand-off with the waiting save.
struct Progress {
    steps: mpsc::Sender<Step>,
    /// (committing, given up on), settled under one lock.
    state: Arc<Mutex<(bool, bool)>>,
}
impl Progress {
    fn answered(&self, locked: bool, cancel: Canceller) {
        let _ = self.steps.send(Step::Answered(locked, cancel));
    }
    /// Passes the gate after which the round stores, unless the save gave up.
    fn commit(&self) -> Result<(), String> {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.1 {
            return Err("secret_custody_unlock_timeout".into());
        }
        state.0 = true;
        Ok(())
    }
}

/// Runs one keyring round on its own thread. The keyring has `service` to
/// answer; a locked one then has `unlock` for the person; the find or store
/// after that has `service` again. A round given up on is left to end by
/// itself (its pending call cancelled); until it has, later rounds are
/// refused at once instead of piling more blocked threads on the keyring.
fn bounded(
    timeouts: Timeouts,
    round: impl FnOnce(&Progress) -> Result<String, String> + Send + 'static,
) -> Result<String, String> {
    const TIMED_OUT: &str = "secret_custody_service_timeout";
    if STUCK_ROUNDS.load(Ordering::Acquire) > 0 {
        return Err(TIMED_OUT.into());
    }
    let (steps, answers) = mpsc::channel();
    let state = Arc::new(Mutex::new((false, false)));
    let progress = Progress { steps, state: state.clone() };
    // Whether the round has ended, settled with "given up on" under its lock.
    let ended = Arc::new(Mutex::new((false, false)));
    let worker_ended = ended.clone();
    std::thread::Builder::new()
        .name("secret-service".into())
        .spawn(move || {
            let result = round(&progress);
            let mut ended = worker_ended.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            ended.0 = true;
            if ended.1 {
                STUCK_ROUNDS.fetch_sub(1, Ordering::AcqRel);
            }
            drop(ended);
            round_ended();
            let _ = progress.steps.send(Step::Done(result));
        })
        .map_err(|_| "secret_custody_service_unavailable")?;
    let give_up = |code: &str, cancel: Option<&Canceller>| -> Result<String, String> {
        // From here the round may no longer start storing.
        state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).1 = true;
        let mut ended_now = ended.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !ended_now.0 {
            ended_now.1 = true;
            STUCK_ROUNDS.fetch_add(1, Ordering::AcqRel);
        }
        drop(ended_now);
        if let Some(cancel) = cancel {
            cancel();
        }
        Err(code.into())
    };
    let started = std::time::Instant::now();
    let (locked, cancel) = match answers.recv_timeout(timeouts.service) {
        Ok(Step::Done(result)) => return result,
        Ok(Step::Answered(locked, cancel)) => (locked, cancel),
        Err(mpsc::RecvTimeoutError::Disconnected) => return Err("secret_custody_service_unavailable".into()),
        Err(mpsc::RecvTimeoutError::Timeout) => return give_up(TIMED_OUT, None),
    };
    let wait = if locked { timeouts.unlock } else { timeouts.service.saturating_sub(started.elapsed()) };
    match answers.recv_timeout(wait) {
        Ok(Step::Done(result)) => result,
        Ok(Step::Answered(..)) | Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("secret_custody_service_unavailable".into())
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            let mut gate = state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if gate.0 {
                // Already storing: its answer is a few calls away.
                drop(gate);
                return match answers.recv_timeout(timeouts.service) {
                    Ok(Step::Done(result)) => result,
                    _ => give_up(TIMED_OUT, Some(&cancel)),
                };
            }
            drop(gate);
            give_up(
                if locked { "secret_custody_unlock_timeout" } else { TIMED_OUT },
                Some(&cancel),
            )
        }
    }
}

const CREATION_LOCK: &str = ".secret-custody.lock";

/// Every key is made under the creation lock, whose file then stays: without
/// it this profile has no key in any keyring. Doubt counts as a key.
fn has_made_a_key(profile_path: &Path) -> bool {
    profile_path.join(CREATION_LOCK).try_exists().unwrap_or(true)
}

/// Serializes creators in both shell and sidecar before libsecret's replace-
/// matching store. The file contains no key; owner/mode/link checks prevent
/// an inherited or linked lock from becoming a permission/identity shortcut.
fn creation_lock(profile_path: &Path) -> Result<std::fs::File, String> {
    std::fs::create_dir_all(profile_path).map_err(|_| "secret_custody_key_unavailable")?;
    let lock = codevalanche_fs_atomic::atomic::open_with_options(
        &profile_path.join(CREATION_LOCK),
        |options| {
            options
                .read(true)
                .write(true)
                .create(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
        },
    )
    .map_err(|_| "secret_custody_key_unavailable")?;
    let metadata = lock
        .metadata()
        .map_err(|_| "secret_custody_key_unavailable")?;
    if !metadata.is_file()
        // SAFETY: geteuid takes no arguments, touches no memory and cannot fail.
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
    {
        return Err("secret_custody_key_unavailable".into());
    }
    // SAFETY: `lock` is an open file for the whole call, so its descriptor is valid.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } != 0 {
        return Err("secret_custody_key_unavailable".into());
    }
    Ok(lock)
}

/// The profile's encoded key from the keyring, created there on first use.
fn keyring_key(
    keyring: &impl Keyring,
    profile: &CStr,
    create: bool,
    commit: &dyn Fn() -> Result<(), String>,
) -> Result<String, String> {
    match keyring.find(profile)? {
        Some(value) => Ok(value),
        None if !create => Err("secret_custody_key_unavailable".into()),
        None => {
            let mut key = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut key);
            let encoded = STANDARD.encode(key);
            key.fill(0);
            let password = CString::new(encoded).map_err(|_| "secret_custody_key_malformed")?;
            commit()?;
            keyring.add(profile, &password)?;
            // Verify storage before producing any ciphertext.
            keyring
                .find(profile)?
                .ok_or_else(|| "secret_custody_key_unavailable".into())
        }
    }
}

#[cfg(test)]
#[path = "platform_secrets_linux_tests.rs"]
mod tests;

//! Secret Service via libsecret. Missing library, bus, collection or authorization
//! is an error. No basic_text/peanuts key and no secret is written to a file.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::io::AsRawFd;
use std::path::Path;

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
struct SecretService {
    library: *mut c_void,
    lookup: Lookup,
    store: Store,
    free: unsafe extern "C" fn(*mut c_char),
    error_free: unsafe extern "C" fn(*mut GError),
}
impl SecretService {
    fn open() -> Result<Self, String> {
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
                    store: std::mem::transmute::<*mut c_void, Store>(symbol(
                        c"secret_password_store_sync",
                    )?),
                    free: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut c_char)>(
                        symbol(c"secret_password_free")?,
                    ),
                    error_free: std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut GError)>(
                        symbol(c"g_error_free")?,
                    ),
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
        unsafe {
            let mut error = std::ptr::null_mut();
            let value = (self.lookup)(
                &Self::schema(),
                std::ptr::null_mut(),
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
                return Ok(None);
            }
            let owned = CStr::from_ptr(value)
                .to_str()
                .map(str::to_owned)
                .map_err(|_| "secret_custody_key_malformed".to_owned());
            (self.free)(value);
            owned.map(Some)
        }
    }
    fn add(&self, profile: &CStr, password: &CStr) -> Result<(), String> {
        unsafe {
            let mut error = std::ptr::null_mut();
            let ok = (self.store)(
                &Self::schema(),
                c"default".as_ptr(),
                c"Codevalanche Desktop secret custody".as_ptr(),
                password.as_ptr(),
                std::ptr::null_mut(),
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
impl Drop for SecretService {
    fn drop(&mut self) {
        unsafe {
            libc::dlclose(self.library);
        }
    }
}

pub(super) fn master_key(profile_path: &Path, create: bool) -> Result<[u8; 32], String> {
    let service = SecretService::open()?;
    let profile = CString::new(format!(
        "{:x}",
        Sha256::digest(profile_path.as_os_str().as_encoded_bytes())
    ))
    .map_err(|_| "secret_custody_profile_invalid")?;
    // Serialize creators in both shell and sidecar before libsecret's replace-
    // matching store. The file contains no key; owner/mode/link checks prevent
    // an inherited or linked lock from becoming a permission/identity shortcut.
    let _lock = if create {
        std::fs::create_dir_all(profile_path).map_err(|_| "secret_custody_key_unavailable")?;
        let lock = codevalanche_fs_journal::atomic::open_with_options(
            &profile_path.join(".secret-custody.lock"),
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
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
            || metadata.nlink() != 1
        {
            return Err("secret_custody_key_unavailable".into());
        }
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } != 0 {
            return Err("secret_custody_key_unavailable".into());
        }
        Some(lock)
    } else {
        None
    };
    let encoded = match service.find(&profile)? {
        Some(value) => value,
        None if !create => return Err("secret_custody_key_unavailable".into()),
        None => {
            let mut key = [0u8; 32];
            rand::rngs::OsRng.fill_bytes(&mut key);
            let encoded = STANDARD.encode(key);
            key.fill(0);
            let password = CString::new(encoded).map_err(|_| "secret_custody_key_malformed")?;
            service.add(&profile, &password)?;
            // Verify storage before producing any ciphertext.
            service
                .find(&profile)?
                .ok_or("secret_custody_key_unavailable")?
        }
    };
    STANDARD
        .decode(encoded)
        .map_err(|_| "secret_custody_key_malformed")?
        .try_into()
        .map_err(|_| "secret_custody_key_malformed".into())
}

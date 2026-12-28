//! Windows-only integration tests. The browser directories and shell are
//! fixtures. Every registry operation goes under a newly created GUID key.
//! No global environment changes, registry overrides or application launches.
use super::{key, read, set, vendor_key, wide, Registration, CONFLICT};
use crate::install::{
    detect, install, open_extensions, uninstall, BROWSERS, HOST_MISSING, MISSING, UNSUPPORTED,
    WRITE,
};
use crate::ORIGIN;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    fs,
    path::{Path, PathBuf},
    ptr::{null, null_mut},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS},
    System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegOpenKeyExW, HKEY_CURRENT_USER, KEY_READ,
        KEY_WRITE, REG_CREATED_NEW_KEY, REG_OPTION_NON_VOLATILE,
    },
};

thread_local! {
    static AREA:RefCell<Option<(Uuid,PathBuf)>>=const{RefCell::new(None)};
}
fn location() -> (Uuid, PathBuf) {
    AREA.with(|a| {
        a.borrow()
            .clone()
            .expect("Test registry and paths require an isolated fixture")
    })
}
pub(in crate::install) fn directory(key: &str) -> Option<PathBuf> {
    match key {
        "ProgramW6432" | "ProgramFiles" | "ProgramFiles(x86)" | "LOCALAPPDATA" => {
            Some(location().1.join(key))
        }
        _ => None,
    }
}
pub(in crate::install) fn host() -> PathBuf {
    location().1.join("Codevalanche test.exe")
}
fn prefix(id: Uuid) -> String {
    format!(r"Software\CodevalancheBrowserProbe-{id}")
}
pub(super) fn redirect(original: &str) -> String {
    format!(r"{}\{original}", prefix(location().0))
}
fn absent(path: &str) -> bool {
    let mut handle = null_mut();
    // SAFETY: null-terminated test subkey and a writable handle slot.
    unsafe {
        let status = RegOpenKeyExW(
            HKEY_CURRENT_USER,
            wide(path).as_ptr(),
            0,
            KEY_READ,
            &mut handle,
        );
        if status == ERROR_SUCCESS {
            RegCloseKey(handle);
        }
        matches!(status, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND)
    }
}
struct Sandbox(Uuid);
impl Sandbox {
    fn new(root: &Path) -> Self {
        let id = Uuid::new_v4();
        let name = wide(&prefix(id));
        let mut handle = null_mut();
        let mut disposition = 0;
        // SAFETY: a private random test name, no imported class or ACL pointers.
        // Never claim, write or clean up any pre-existing key.
        unsafe {
            assert_eq!(
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    name.as_ptr(),
                    0,
                    null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_READ | KEY_WRITE,
                    null(),
                    &mut handle,
                    &mut disposition
                ),
                ERROR_SUCCESS
            );
            RegCloseKey(handle);
        }
        assert_eq!(disposition, REG_CREATED_NEW_KEY);
        let scope = Self(id);
        AREA.with(|a| assert!(a.replace(Some((id, root.to_path_buf()))).is_none()));
        scope
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        AREA.with(|a| {
            a.take();
        });
        // SAFETY: only the freshly created GUID key held by this guard. Even
        // on a panic, no vendor path is supplied as a deletion target.
        unsafe {
            RegDeleteTreeW(HKEY_CURRENT_USER, wide(&prefix(self.0)).as_ptr());
        }
    }
}
fn fixture(test: impl FnOnce()) {
    let folder = tempfile::Builder::new()
        .prefix("browser probă ")
        .tempdir()
        .unwrap();
    let area = Sandbox::new(folder.path());
    let owner = prefix(area.0);
    assert!(!absent(&owner));
    fs::write(host(), b"test only").unwrap();
    test();
    drop(area);
    assert!(absent(&owner));
    let path = folder.path().to_owned();
    folder.close().unwrap();
    assert!(!path.exists());
}
fn browser_file(browser: &str) -> PathBuf {
    let (base, child) = match browser {
        "chrome" => ("ProgramW6432", "Google/Chrome/Application/chrome.exe"),
        "edge" => ("ProgramFiles(x86)", "Microsoft/Edge/Application/msedge.exe"),
        "brave" => (
            "LOCALAPPDATA",
            "BraveSoftware/Brave-Browser/Application/brave.exe",
        ),
        _ => unreachable!(),
    };
    let path = directory(base).unwrap().join(child);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"test only").unwrap();
    path
}
fn status(browser: &str, detected: bool, installed: bool, diagnostic: Option<&str>) {
    let list = detect();
    assert_eq!(list.len(), BROWSERS.len());
    let actual = list
        .into_iter()
        .find(|row| row["browser"] == browser)
        .unwrap();
    assert_eq!(
        actual,
        json!({"browser":browser,"detected":detected,"installed":installed,"diagnostic":diagnostic})
    );
}

#[test]
fn isolated_windows_detection_install_repair_reinstall_and_cleanup() {
    fixture(|| {
        assert_eq!(install("unsupported").unwrap_err(), UNSUPPORTED);
        assert_eq!(
            open_extensions("chrome://other", |_| unreachable!()).unwrap_err(),
            UNSUPPORTED
        );
        for browser in BROWSERS {
            status(browser, false, false, Some(MISSING));
            assert_eq!(install(browser).unwrap_err(), MISSING);
            assert_eq!(
                open_extensions(browser, |_| unreachable!()).unwrap_err(),
                MISSING
            );
            browser_file(browser);
            open_extensions(browser, |family| {
                assert_eq!(family, browser);
                assert_eq!(
                    crate::chromium_settings::extension_page(family),
                    Some(format!("{browser}://extensions/").as_str())
                );
                Ok(())
            })
            .unwrap();
            status(browser, true, false, Some(HOST_MISSING));
            let registration = Registration::new(browser).unwrap();
            let redirected = redirect(&vendor_key(&registration));
            assert!(redirected.starts_with(&format!(r"{}\", prefix(location().0))));
            assert!(absent(&redirected));
            for _ in 0..2 {
                install(browser).unwrap();
                status(browser, true, true, None);
                let key = key(&registration);
                assert_eq!(read(&key, "").unwrap().as_ref(), Some(&registration.path));
                assert_eq!(read(&key, "CodevalancheOwner").unwrap(), Some(host()));
                let manifest: Value =
                    serde_json::from_slice(&fs::read(&registration.path).unwrap()).unwrap();
                assert_eq!(
                    manifest,
                    json!({"name":registration.name,"type":"stdio","path":host(),
                    "description":"Codevalanche browser connection","allowed_origins":[ORIGIN]})
                );
            }
            fs::remove_file(&registration.path).unwrap();
            status(browser, true, false, Some(HOST_MISSING));
            install(browser).unwrap();
            status(browser, true, true, None);
        }
        for (i, browser) in BROWSERS.into_iter().enumerate() {
            let registration = Registration::new(browser).unwrap();
            for _ in 0..2 {
                uninstall(browser).unwrap();
                status(browser, true, false, Some(HOST_MISSING));
                assert!(absent(&redirect(&vendor_key(&registration))));
                assert!(!registration.path.exists());
                for other in BROWSERS.iter().skip(i + 1) {
                    status(other, true, true, None);
                }
            }
            install(browser).unwrap();
            status(browser, true, true, None);
            uninstall(browser).unwrap();
            assert!(absent(&redirect(&vendor_key(&registration))));
        }
    })
}

#[test]
fn isolated_windows_diagnoses_absent_or_foreign_targets_without_replacing_them() {
    fixture(|| {
        let browser = "chrome";
        let executable = browser_file(browser);
        let item = Registration::new(browser).unwrap();
        let k = key(&item);
        fs::remove_file(host()).unwrap();
        assert_eq!(install(browser).unwrap_err(), HOST_MISSING);
        fs::write(host(), b"test only").unwrap();
        install(browser).unwrap();
        fs::remove_file(&executable).unwrap();
        status(browser, false, true, Some(MISSING));
        browser_file(browser);
        let other = location().1.join("Other.exe");
        for (name, original) in [("CodevalancheOwner", host()), ("", item.path.clone())] {
            set(&k, name, &other).unwrap();
            status(browser, true, false, Some(CONFLICT));
            assert_eq!(install(browser).unwrap_err(), CONFLICT);
            assert_eq!(uninstall(browser).unwrap_err(), CONFLICT);
            assert_eq!(read(&k, name).unwrap().as_ref(), Some(&other));
            assert!(item.owns_file().unwrap());
            set(&k, name, &original).unwrap();
        }
        let saved = fs::read(&item.path).unwrap();
        fs::write(&item.path, b"other installation").unwrap();
        status(browser, true, false, Some(CONFLICT));
        assert_eq!(install(browser).unwrap_err(), CONFLICT);
        assert_eq!(uninstall(browser).unwrap_err(), CONFLICT);
        assert_eq!(fs::read(&item.path).unwrap(), b"other installation");
        assert_eq!(read(&k, "").unwrap().as_ref(), Some(&item.path));
        fs::write(&item.path, saved).unwrap();
        uninstall(browser).unwrap();
        // A non-directory in the target location cannot leave a dangling key.
        let directory = item.path.parent().unwrap();
        fs::remove_dir(directory).unwrap();
        fs::write(directory, b"fixture").unwrap();
        let error = install(browser).unwrap_err();
        assert!(error == WRITE || error == CONFLICT);
        assert!(absent(&redirect(&vendor_key(&item))));
    })
}

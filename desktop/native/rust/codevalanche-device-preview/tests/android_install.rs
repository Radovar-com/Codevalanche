//! What installing the Android SDK promises: Google's catalogue read exactly, nothing fetched or
//! written before the person accepts, a download that resumes and is checked, and packages moved into
//! place without touching what is already there. The network and the machine are fakes; the archives
//! and the disk are real.
use codevalanche_device_preview::android::{
    contracts::{Failure, Result},
    deps::{Cancel, Deps, Discovery, Env, Grpc, Java, Ports, Process, Snapshot},
    install::{create_plan, download_archive, local_package_xml, parse_catalogue, Fetch, InstallPlan, Package, Reply, SdkInstaller, Target},
    service::{Acceptance, Installer, Plan},
};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use zip::{write::SimpleFileOptions, ZipWriter};

const BASE: &str = "https://dl.google.com/android/repository/";
const IDS: [&str; 4] = ["cmdline-tools;latest", "platform-tools", "emulator", "system-images;android-37.0;google_apis;x86_64"];
const BYTES: &[u8] = b"official fixture archive";
const LICENCE: &str = "Fixture Google licence text. Accept personally.";

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Google's catalogue as it is shipped for one host.
fn catalogue(host: &str) -> String {
    let packages: String = IDS
        .iter()
        .map(|id| {
            format!(
                "<remotePackage path=\"{id}\"><type-details xsi:type=\"g:genericDetailsType\"/><revision><major>1</major></revision><display-name>{id}</display-name><channelRef ref=\"channel-0\"/><uses-license ref=\"sdk\"/><archives><archive>{host}<complete><size>{}</size><checksum type=\"sha256\">{}</checksum><url>{}.zip</url></complete></archive></archives></remotePackage>",
                BYTES.len(),
                hex(&Sha256::digest(BYTES)),
                id.split(';').next().unwrap()
            )
        })
        .collect();
    format!("<repository xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xmlns:g=\"http://schemas.android.com/repository/android/generic/02\"><license id=\"sdk\">Full licence &amp; terms\nAccept personally.</license>{packages}</repository>")
}

fn windows() -> Vec<Package> {
    parse_catalogue(&catalogue("<host-os>windows</host-os>"), BASE, "windows", "x86_64").unwrap()
}

/// Answers each address with its archive, and keeps what was asked.
#[derive(Default)]
struct Shelf {
    archives: HashMap<String, Vec<u8>>,
    asked: Mutex<Vec<(String, Option<u64>)>>,
    /// Ignores the range, as a server that cannot resume does.
    whole: bool,
}
impl Fetch for Shelf {
    fn get(&self, url: &str, range_from: Option<u64>, _: &Cancel) -> Result<Reply> {
        self.asked.lock().unwrap().push((url.to_owned(), range_from));
        let bytes = self.archives.get(url).unwrap_or_else(|| panic!("unexpected network request: {url}")).clone();
        Ok(match range_from.filter(|_| !self.whole) {
            Some(from) => Reply {
                status: 206,
                content_range: Some(format!("bytes {from}-{}/{}", bytes.len() - 1, bytes.len())),
                body: Box::new(Cursor::new(bytes[from as usize..].to_vec())),
            },
            None => Reply { status: 200, content_range: None, body: Box::new(Cursor::new(bytes)) },
        })
    }
}

struct Disk(u64);
impl Deps for Disk {
    fn free_bytes(&self, _: &Path) -> Result<u64> {
        Ok(self.0)
    }
    fn private_directory(&self, directory: &Path) -> Result<()> {
        std::fs::create_dir_all(directory).map_err(|_| Failure::Other)
    }
    fn run(&self, _: &str, _: &[String], _: &Env, _: Option<&Cancel>, _: &str) -> Result<String> {
        panic!("an install runs no program")
    }
    fn spawn(&self, _: &str, _: &[String], _: &Env) -> Arc<dyn Process> {
        panic!("an install starts no program")
    }
    fn allocate(&self) -> Result<Ports> {
        panic!("an install opens no port")
    }
    fn discovery(&self, _: u32, _: u32, _: &str, _: &Cancel) -> Result<Discovery> {
        panic!("an install looks for no emulator")
    }
    fn verify(&self, _: &[u32], _: &Ports) -> Result<bool> {
        panic!("an install checks no port")
    }
    fn connect(&self, _: u32, _: &str, _: &Path) -> Result<Arc<dyn Grpc>> {
        panic!("an install connects to no emulator")
    }
    fn java(&self, _: &Cancel) -> Result<Option<Java>> {
        panic!("an install asks for no Java")
    }
    fn sleep(&self, _: f64, _: Option<&Cancel>) -> Result<()> {
        panic!("an install waits for nothing")
    }
    fn snapshot_apk(&self, _: &Path, _: &Path, _: &str, _: &Path, _: &Cancel) -> Result<Snapshot> {
        panic!("an install copies no app")
    }
}

struct Scene {
    _dir: tempfile::TempDir,
    sdk: PathBuf,
    plan: InstallPlan,
    shelf: Arc<Shelf>,
    installer: SdkInstaller,
    held: Plan,
    /// Every file the packages bring, with its text.
    files: Vec<(PathBuf, String)>,
}

fn scene(free: u64) -> Scene {
    let dir = tempfile::tempdir().unwrap();
    let sdk = dir.path().join("sdk");
    let inner = [
        ("cmdline-tools/bin/sdkmanager", "fixture sdkmanager\n", 0o755),
        ("platform-tools/adb", "fixture adb\n", 0o755),
        ("emulator/emulator", "fixture emulator\n", 0o755),
        ("x86_64/source.properties", "AndroidVersion.ApiLevel=37\n", 0o644),
    ];
    let mut shelf = Shelf::default();
    let mut files = vec![];
    let packages: Vec<Package> = IDS
        .iter()
        .zip(inner)
        .enumerate()
        .map(|(index, (id, (file, text, mode)))| {
            let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
            zip.start_file(file, SimpleFileOptions::default().unix_permissions(mode)).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
            let bytes = zip.finish().unwrap().into_inner();
            let url = format!("{BASE}fixture-{index}.zip");
            files.push((home(&sdk, id).join(file.split_once('/').unwrap().1), text.to_owned()));
            let package_xml = local_package_xml(
                "<repository xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xmlns:g=\"http://schemas.android.com/repository/android/generic/02\">",
                "<type-details xsi:type=\"g:genericDetailsType\"/><revision><major>1</major></revision>",
                id,
                id,
                LICENCE,
                "android-sdk-license",
            )
            .unwrap();
            let item = Package { id: (*id).into(), name: (*id).into(), url: url.clone(), bytes: bytes.len() as u64, algorithm: "sha256", sha: hex(&Sha256::digest(&bytes)), licence: LICENCE.into(), licence_id: "android-sdk-license".into(), package_xml };
            shelf.archives.insert(url, bytes);
            item
        })
        .collect();
    let plan = create_plan(&packages, &sdk, "plan-1".into()).unwrap();
    let shelf = Arc::new(shelf);
    let installer = SdkInstaller::new(Arc::new(Disk(free)), shelf.clone(), Target { host: "windows", arm64: false }, Box::new(|| "unused".into()));
    let held = installer.remember(plan.clone(), free, None);
    Scene { _dir: dir, sdk, plan, shelf, installer, held, files }
}

fn home(sdk: &Path, id: &str) -> PathBuf {
    id.split(';').fold(sdk.to_path_buf(), |path, part| path.join(part))
}

impl Scene {
    fn accepted(&self) -> Acceptance {
        Acceptance { plan_id: self.plan.id.clone(), accepted: true, licences: self.held.licences.clone() }
    }
    fn install(&self) -> Result<()> {
        self.installer.install(&self.held, &self.accepted(), &|_, _, _| {}, &Cancel::new())
    }
    fn asked(&self) -> usize {
        self.shelf.asked.lock().unwrap().len()
    }
    fn nothing_installed(&self) {
        for id in IDS {
            assert!(!home(&self.sdk, id).exists(), "{id}");
        }
        assert!(!self.sdk.join("licenses").exists());
        for left in std::fs::read_dir(self.sdk.join(".downloads")).into_iter().flatten() {
            assert!(left.unwrap().file_name().to_string_lossy().ends_with(".part"), "a cancelled install left unpacked files");
        }
    }
}

const PLENTY: u64 = 100_000_000_000;

#[test]
fn googles_catalogue_gives_exact_sizes_checksums_and_the_full_licence() {
    let packages = windows();
    assert_eq!(packages.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), IDS);
    for item in &packages {
        assert_eq!(item.licence, "Full licence & terms\nAccept personally.");
        assert_eq!(item.sha, hex(&Sha256::digest(BYTES)));
        assert_eq!(item.bytes, BYTES.len() as u64);
        assert!(item.url.starts_with(BASE), "{}", item.url);
    }
}

#[test]
fn googles_x64_name_for_the_host_is_installable_on_windows_and_intel_macs() {
    for host in ["windows", "macosx"] {
        let xml = catalogue(&format!("<host-os>{host}</host-os><host-arch>x64</host-arch>"));
        let packages = parse_catalogue(&xml, BASE, host, "x86_64").unwrap();
        assert_eq!(create_plan(&packages, &std::env::temp_dir(), "p".into()).unwrap().packages.len(), 4, "{host}");
    }
}

#[test]
fn nothing_is_fetched_or_written_before_consent_and_every_licence() {
    let scene = scene(PLENTY);
    let every = scene.held.licences.clone();
    for (plan_id, accepted, licences, code) in [("plan-1", false, vec![], "consent"), ("plan-1", true, vec![], "licence"), ("different", true, every, "consent")] {
        let acceptance = Acceptance { plan_id: plan_id.into(), accepted, licences };
        assert_eq!(scene.installer.install(&scene.held, &acceptance, &|_, _, _| {}, &Cancel::new()), Err(Failure::new(code)));
        assert_eq!(scene.asked(), 0);
        assert!(!scene.sdk.exists());
    }
}

#[test]
fn a_disk_without_room_is_refused_before_any_fetch() {
    for free in [1, scene(PLENTY).plan.required_bytes - 1] {
        let scene = scene(free);
        assert_eq!(scene.install(), Err(Failure::new("space")), "{free}");
        assert_eq!(scene.asked(), 0);
        assert!(!scene.sdk.exists());
    }
}

#[test]
fn a_download_resumes_and_a_wrong_hash_length_or_address_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("archive.part");
    let item = windows().remove(0);
    let mut shelf = Shelf::default();
    shelf.archives.insert(item.url.clone(), BYTES.to_vec());
    let go = |item: &Package, shelf: &Shelf| download_archive(item, &file, shelf, &Cancel::new(), &|_| {});

    std::fs::write(&file, &BYTES[..5]).unwrap();
    assert_eq!(go(&item, &shelf), Ok(()));
    assert_eq!(*shelf.asked.lock().unwrap(), [(item.url.clone(), Some(5))]);
    assert_eq!(std::fs::read(&file).unwrap(), BYTES);

    // A server that sends the whole file again: the first part is not kept twice.
    let whole = Shelf { archives: shelf.archives.clone(), whole: true, ..Shelf::default() };
    std::fs::write(&file, &BYTES[..5]).unwrap();
    assert_eq!(go(&item, &whole), Ok(()));
    assert_eq!(std::fs::read(&file).unwrap(), BYTES);

    let elsewhere = Package { url: "https://example.com/emulator.zip".into(), ..item.clone() };
    assert_eq!(go(&elsewhere, &shelf), Err(Failure::new("catalogue")));
    let forged = Package { sha: "0".repeat(64), ..item.clone() };
    assert_eq!(go(&forged, &shelf), Err(Failure::new("checksum")));
    assert!(!file.exists(), "a file with the wrong hash is not kept");
    let longer = Package { bytes: item.bytes - 1, ..item.clone() };
    assert_eq!(go(&longer, &shelf), Err(Failure::new("checksum")));
    std::fs::remove_file(&file).unwrap();
    let shorter = Package { bytes: item.bytes + 1, ..item };
    assert_eq!(go(&shorter, &shelf), Err(Failure::new("download")));
}

#[test]
fn an_accepted_install_puts_every_package_in_place_with_its_licence_receipt() {
    let scene = scene(PLENTY);
    std::fs::create_dir(&scene.sdk).unwrap();
    std::fs::write(scene.sdk.join("user-note.txt"), "keep my SDK file").unwrap();
    assert_eq!(scene.install(), Ok(()));
    for (file, text) in &scene.files {
        assert_eq!(&std::fs::read_to_string(file).unwrap(), text, "{}", file.display());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let executable = std::fs::metadata(file).unwrap().permissions().mode() & 0o111 != 0;
            assert_eq!(executable, !file.ends_with("source.properties"), "{}", file.display());
        }
    }
    for item in &scene.plan.packages {
        assert_eq!(std::fs::read_to_string(home(&scene.sdk, &item.id).join("package.xml")).unwrap(), item.package_xml);
    }
    assert_eq!(scene.asked(), 4);
    assert_eq!(std::fs::read_to_string(scene.sdk.join("user-note.txt")).unwrap(), "keep my SDK file");
    assert_eq!(std::fs::read_to_string(scene.sdk.join("licenses/android-sdk-license")).unwrap(), hex(&Sha1::digest(LICENCE)) + "\n");
    assert_eq!(std::fs::read_dir(scene.sdk.join(".downloads")).unwrap().count(), 0);
}

#[test]
fn a_package_already_there_is_neither_fetched_nor_changed() {
    let scene = scene(PLENTY);
    let tools = scene.sdk.join("platform-tools");
    std::fs::create_dir_all(&tools).unwrap();
    std::fs::write(tools.join("adb"), "user's existing adb").unwrap();
    std::fs::write(tools.join("user-config.txt"), "user configuration").unwrap();
    assert_eq!(scene.install(), Ok(()));
    assert_eq!(std::fs::read_to_string(tools.join("adb")).unwrap(), "user's existing adb");
    assert_eq!(std::fs::read_to_string(tools.join("user-config.txt")).unwrap(), "user configuration");
    assert_eq!(scene.asked(), 3);
    assert!(scene.shelf.asked.lock().unwrap().iter().all(|(url, _)| *url != scene.plan.packages[1].url));
    for (file, text) in scene.files.iter().filter(|(file, _)| !file.starts_with(&tools)) {
        assert_eq!(&std::fs::read_to_string(file).unwrap(), text);
    }
}

#[test]
fn an_install_cancelled_before_it_starts_fetches_and_writes_nothing() {
    let scene = scene(PLENTY);
    let cancel = Cancel::new();
    cancel.abort();
    assert_eq!(scene.installer.install(&scene.held, &scene.accepted(), &|_, _, _| {}, &cancel), Err(Failure::Other));
    assert_eq!(scene.asked(), 0);
    scene.nothing_installed();
}

#[test]
fn a_cancel_after_the_download_was_checked_unpacks_and_installs_nothing() {
    let scene = scene(PLENTY);
    let cancel = Cancel::new();
    let steps = Mutex::new(Vec::<String>::new());
    let progress = |step: &str, _: u64, _: u64| {
        steps.lock().unwrap().push(step.to_owned());
        if step == "extract" {
            cancel.abort();
        }
    };
    assert_eq!(scene.installer.install(&scene.held, &scene.accepted(), &progress, &cancel), Err(Failure::Other));
    assert_eq!(*steps.lock().unwrap(), ["download", "verify", "extract"]);
    assert_eq!(scene.asked(), 1);
    scene.nothing_installed();
}

//! `lib/desktop/codevalancheDesktopConnectionLoginProfiles.ts`: what the login
//! flow does to an `acct_*` profile. Resolving and recovering its binding,
//! creating it (capacity check, home, provenance file, alias, identity), the
//! official launch in its home, and the readback that decides the sign-in.
use super::{
    login::{Binding, Deps},
    setup_sources::claude_dir,
};
use crate::{
    accounts::{claude, codex_home, login_launch, owned_login::OwnedLoginControl, process, profiles::{self, Provider}},
    configured::{
        authentication::{self, Observer, Target},
        fsx,
        identity::{self, Env},
        managed,
    },
    Context,
};
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc},
};

const PROVENANCE_FILE: &str = "codevalanche-login-profile.json";
const LIMIT: usize = 10;

fn provider(harness: &str) -> Provider {
    if harness == "codex" { Provider::Codex } else { Provider::Claude }
}
fn root_name(harness: &str) -> &'static str {
    identity::HARNESSES.iter().find(|(h, _)| *h == harness).map(|(_, r)| *r).unwrap_or("")
}

pub struct LoginProfiles {
    base: Context,
    env: Env,
    observer: Observer,
    authority: Option<Arc<crate::connections_runtime::RuntimeAuthority>>,
    /// `process.cwd()`: where the Claude sign-in is started from.
    cwd: PathBuf,
}
impl LoginProfiles {
    pub fn new(base: Context, observer: Observer, authority: Option<Arc<crate::connections_runtime::RuntimeAuthority>>, cwd: Option<PathBuf>) -> Self {
        let env = Env::new(base.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
        let cwd = cwd.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| base.user_data.clone()));
        Self { base, env, observer, authority, cwd }
    }

    fn root(&self, harness: &str) -> Option<PathBuf> {
        Some(fsx::join(&self.env.absolute()?, root_name(harness)))
    }
    fn binding_for(&self, harness: &'static str, profile: &str) -> Option<Binding> {
        identity::read_account(&self.env, harness, profile).map(|connection_id| Binding { connection_id, profile_id: profile.to_owned(), harness })
    }
    fn current(&self, binding: &Binding) -> bool {
        self.base.secret_authority_current() && identity::read_account(&self.env, binding.harness, &binding.profile_id).as_deref() == Some(binding.connection_id.as_str())
    }
    /// `ownedHome`: the profile's home, still the real directory the identity names.
    fn owned_home(&self, binding: &Binding) -> Result<PathBuf, ()> {
        if !self.current(binding) {
            return Err(());
        }
        let root = self.root(binding.harness).ok_or(())?;
        if !super::login::profile_id(&binding.profile_id) {
            return Err(());
        }
        let home = fsx::join(&root, &binding.profile_id);
        if binding.harness == "codex" {
            codex_home::validate_write_home(&self.base.user_data, &home).map_err(|_| ())?;
        }
        if !fsx::real_directory(&home) {
            return Err(());
        }
        Ok(home)
    }
    /// `officialEnv`: the profile's home is the CLI's only home.
    fn official(&self, binding: &Binding) -> Result<(Context, PathBuf), ()> {
        let home = self.owned_home(binding)?;
        let mut ctx = self.base.clone();
        ctx.now_ms = fsx::now_ms() as i64;
        let mode = match self.base.env("NODE_ENV") {
            Some(mode @ ("development" | "test")) => mode.to_owned(),
            _ => "production".to_owned(),
        };
        ctx.env.insert("NODE_ENV".into(), mode);
        ctx.env.retain(|k, _| !matches!(k.to_uppercase().as_str(), "CODEX_HOME" | "CODEVALANCHE_DESKTOP_CODEX_HOME" | "CLAUDE_CONFIG_DIR"));
        if binding.harness == "codex" {
            codex_home::set_write_home(&mut ctx.env, &home).map_err(|_| ())?;
        } else {
            ctx.env.insert("CLAUDE_CONFIG_DIR".into(), home.to_string_lossy().into_owned());
        }
        Ok((ctx, home))
    }

    /// The profiles of a harness the person still has: every profile home but a detached connection's.
    fn attached_profiles(&self, harness: &'static str) -> usize {
        let Some(root) = self.root(harness) else { return 0 };
        if !fsx::lstat(&root).is_ok_and(|s| s.dir && !s.link) {
            return 0;
        }
        let Ok(entries) = std::fs::read_dir(&root) else { return 0 };
        entries
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|name| super::login::profile_id(name))
            .filter(|name| fsx::lstat(&fsx::join(&root, name)).is_ok_and(|s| s.dir && !s.link))
            .filter(|name| match identity::read_account(&self.env, harness, name) {
                Some(id) => !managed::is_detached(&self.env, &id),
                None => true,
            })
            .count()
    }
    /// `countCodevalancheDesktopConnectionLoginApiPeers`: native configured API peers, never ambient keys.
    fn api_peers(&self, harness: &str) -> Option<usize> {
        let (state, inventory) = crate::configured::runtime_view::public_inventory(self.authority.as_ref()?);
        let inventory = inventory.filter(|_| state == "current")?;
        // Codex' account driver is OpenAI's brand and Claude Code's is Anthropic's.
        let wanted = if harness == "codex" { "openai" } else { "anthropic" };
        Some(inventory.connections.iter().filter(|row| row.get("providerId").and_then(|v| v.as_str()) == Some(wanted)).count())
    }
    fn reserved_connections(&self, harness: &str) -> Option<usize> {
        let peers = self.api_peers(harness)?;
        if harness == "codex" {
            let present = authentication::codex_primary_present(&self.base);
            return Some(usize::from(present) + peers);
        }
        let present = claude_dir(&self.base).is_some_and(|home| claude::detect(&self.base, &home).present);
        Some(usize::from(present) + peers)
    }

    /// `createCodevalancheDesktop{Codex,Claude}AccountProfile`: an empty home ready for a CLI sign-in.
    fn create_home(&self, harness: &'static str, profile: &str, reserved: usize) -> Option<()> {
        if self.attached_profiles(harness) + reserved >= LIMIT {
            return None;
        }
        let root = self.root(harness)?;
        let home = fsx::join(&root, profile);
        if harness == "codex" {
            codex_home::validate_write_home(&self.base.user_data, &home).ok()?;
        }
        if !fsx::exists(&root).ok()? {
            std::fs::create_dir_all(&root).ok()?;
        }
        if !fsx::lstat(&root).is_ok_and(|s| s.dir && !s.link) {
            return None;
        }
        if !super::login::profile_id(profile) {
            return None;
        }
        std::fs::create_dir(home).ok()
    }
    fn remove_home(&self, harness: &'static str, profile: &str) {
        if let Some(root) = self.root(harness) {
            let home = fsx::join(&root, profile);
            if fsx::lstat(&root).is_ok_and(|s| s.dir && !s.link) && fsx::lstat(&home).is_ok_and(|s| s.dir && !s.link) {
                let _ = std::fs::remove_dir_all(home);
            }
        }
    }
}

impl Deps for LoginProfiles {
    fn resolve_profile(&self, harness: &'static str, connection_id: &str) -> Option<Binding> {
        identity::configured_profiles(&self.env, harness)
            .into_iter()
            .find(|row| row.configured_connection_id == connection_id)
            .map(|row| Binding { connection_id: row.configured_connection_id, profile_id: row.profile_id, harness })
    }
    fn recover_profile(&self, harness: &'static str, profile_id: &str, owner_hash: &str, request_id: &str) -> Option<Binding> {
        let binding = self.binding_for(harness, profile_id)?;
        let file = fsx::join(&self.owned_home(&binding).ok()?, PROVENANCE_FILE);
        let before = fsx::lstat(&file).ok()?;
        if !before.file || before.link || before.nlink != 1 || before.size > 4096 {
            return None;
        }
        let handle = fsx::open_nofollow(&file).ok()?;
        let opened = fsx::fstat(&handle).ok()?;
        if opened.dev != before.dev || opened.ino != before.ino || opened.nlink != 1 {
            return None;
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut &handle, &mut bytes).ok()?;
        let document: serde_json::Value = serde_json::from_str(std::str::from_utf8(&bytes).ok()?).ok()?;
        let object = document.as_object()?;
        let exact = object.len() == 4
            && object.get("schemaVersion").and_then(|v| v.as_f64()) == Some(1.0)
            && object.get("ownerHash").and_then(|v| v.as_str()).is_some_and(super::store::is_hash)
            && object.get("requestId").and_then(|v| v.as_str()).is_some_and(crate::configured::schema::zod_uuid)
            && object.get("profileId").and_then(|v| v.as_str()).is_some_and(super::login::profile_id);
        let after = fsx::lstat(&file).ok()?;
        let same = exact
            && object["ownerHash"] == owner_hash
            && object["requestId"] == request_id
            && object["profileId"] == profile_id
            && after.dev == opened.dev
            && after.ino == opened.ino
            && after.nlink == 1;
        (same && self.current(&binding)).then_some(binding)
    }
    fn create_profile(&self, harness: &'static str, profile_id: &str, owner_hash: &str, request_id: &str, alias: Option<&str>) -> Result<Option<Binding>, ()> {
        if !self.base.secret_authority_current() {
            return Ok(None);
        }
        let Some(reserved) = self.reserved_connections(harness) else { return Ok(None) };
        if self.create_home(harness, profile_id, reserved).is_none() {
            return Ok(None);
        }
        if identity::ensure_account(&self.env, harness, profile_id).is_none() {
            self.remove_home(harness, profile_id);
            return Ok(None);
        }
        let Some(binding) = self.binding_for(harness, profile_id) else { return Ok(None) };
        let file = fsx::join(&self.owned_home(&binding)?, PROVENANCE_FILE);
        let mut handle = fsx::create_exclusive(&file).map_err(|_| ())?;
        handle.write_all(format!("{{\"schemaVersion\":1,\"ownerHash\":\"{owner_hash}\",\"requestId\":\"{request_id}\",\"profileId\":\"{profile_id}\"}}\n").as_bytes()).map_err(|_| ())?;
        handle.sync_all().map_err(|_| ())?;
        drop(handle);
        if let Some(alias) = alias {
            if !profiles::alias(&self.base, provider(harness), profile_id, alias) {
                return Ok(None);
            }
        }
        Ok(self.current(&binding).then_some(binding))
    }
    fn is_current(&self, binding: &Binding) -> bool {
        self.current(binding)
    }
    fn launch(&self, binding: &Binding, hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>) -> bool {
        if !self.base.secret_authority_current() || managed::is_detached(&self.env, &binding.connection_id) {
            return false;
        }
        let Ok((scoped, home)) = self.official(binding) else { return false };
        if binding.harness == "codex" {
            // The default branch performs the bundled runtime pin, binary inspection and identity-at-spawn checks.
            let launch = login_launch::codex(&scoped, &home, hook);
            return launch.ok && launch.launched;
        }
        let Some(command) = process::executable(&scoped, Provider::Claude) else { return false };
        login_launch::claude_from(&scoped, &command, true, &self.cwd, hook).is_ok()
    }
    fn probe(&self, binding: &Binding, abort: &Arc<AtomicBool>) -> bool {
        if abort.load(Ordering::Acquire) || !self.current(binding) || !self.base.secret_authority_current() {
            return false;
        }
        let Ok((scoped, home)) = self.official(binding) else { return false };
        let target = Target::Managed { harness: binding.harness, profile_id: binding.profile_id.clone(), connection_id: binding.connection_id.clone() };
        let (held, flag) = (binding.clone(), abort.clone());
        let cwd = self.cwd.clone();
        let view = LoginView { base: self.base.clone(), env: self.env.clone() };
        let probe: authentication::StatusProbe = Arc::new(move |current| {
            if flag.load(Ordering::Acquire) || !view.current(&held) {
                return None;
            }
            let verified = if held.harness == "codex" {
                authentication::codex_status(&scoped, &current.home, &home)?
            } else {
                claude::probe_for_run_in(&scoped, &current.home, &cwd).0.signed_in()
            };
            (!flag.load(Ordering::Acquire) && view.current(&held)).then_some(verified)
        });
        if !self.observer.observe_checked(&self.base, &target, None, Some(abort.clone()), probe) || abort.load(Ordering::Acquire) || !self.current(binding) {
            return false;
        }
        let mut ctx = self.base.clone();
        ctx.now_ms = fsx::now_ms() as i64;
        profiles::list(&ctx, provider(binding.harness)).iter().any(|row| row["profileId"] == binding.profile_id && row["accountRef"].is_string())
    }
}
/// The part of the profiles a probe closure needs.
struct LoginView {
    base: Context,
    env: Env,
}
impl LoginView {
    fn current(&self, binding: &Binding) -> bool {
        self.base.secret_authority_current() && identity::read_account(&self.env, binding.harness, &binding.profile_id).as_deref() == Some(binding.connection_id.as_str())
    }
}
#[allow(dead_code)]
fn _unused(_: &Path) {}

#[cfg(test)]
mod tests {
    use super::super::login::Deps;
    use crate::{connections_runtime::RuntimeAuthority, Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    use std::{collections::BTreeMap, fs, sync::Arc};

    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("creating a profile asks no server")
        }
    }
    impl SecretCustody for Offline {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("absent".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("absent".into())
        }
    }

    /// A sign-in gets a new folder of its own, inside the app's: it never joins
    /// an account already there, a name cannot lead out of the folder, and a
    /// provider holds ten connections, the ones no longer listed left out.
    #[test]
    fn a_new_sign_in_never_reuses_a_profile_leaves_the_apps_folder_or_passes_ten() {
        let temp = tempfile::tempdir().unwrap();
        let root = crate::configured::fsx::realpath(temp.path()).unwrap();
        let profile = root.join("profile");
        fs::create_dir_all(&profile).unwrap();
        let text = |path: &std::path::Path| path.to_string_lossy().into_owned();
        let env = BTreeMap::from([("HOME".into(), text(&root)), ("USERPROFILE".into(), text(&root)), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), text(&profile))]);
        let ctx = Context::new(profile.clone(), env, 1_700_000_000_000, Arc::new(Offline), Arc::new(Offline)).unwrap();
        let authority = Arc::new(RuntimeAuthority::new());
        let inventory = format!(r#"{{"operation":"inventory","incarnationId":"{}","storeEpoch":"fixture","storeRevision":0,"metadataRevision":0,"connections":[]}}"#, authority.incarnation());
        assert_eq!(authority.publish_bytes(inventory.as_bytes()).status, 200);
        let profiles = super::LoginProfiles::new(ctx, super::Observer::new(crate::configured::observation::Catalog::new(60_000, 3_000, Arc::new(|| 1_700_000_000_000))), Some(authority), Some(root.clone()));
        for (harness, folder) in [("codex", "codex-account-profiles"), ("claude-code", "claude-account-profiles")] {
            let create = |id: &str| profiles.create_profile(harness, id, &"a".repeat(64), "accbd137-ed57-46cf-8c52-909744d6e300", None).unwrap();
            assert_eq!(create("acct_aabbccdd").unwrap().profile_id, "acct_aabbccdd");
            let home = profile.join(folder).join("acct_aabbccdd");
            fs::write(home.join("kept"), "the first sign-in").unwrap();
            assert!(create("acct_aabbccdd").is_none(), "{harness}: an account already there is not reused");
            assert_eq!(fs::read_to_string(home.join("kept")).unwrap(), "the first sign-in");
            assert!(create("../outside").is_none());
            assert!(!profile.join("outside").exists());
            for index in 0..9 {
                assert!(create(&format!("acct_{index:08x}")).is_some(), "{harness}: connection {}", index + 2);
            }
            assert!(create("acct_ffffffff").is_none(), "{harness}: an eleventh connection");
        }
    }
}

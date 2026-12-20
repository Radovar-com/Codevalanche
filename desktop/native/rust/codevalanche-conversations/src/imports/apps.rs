//! On-demand Settings discovery. Never enumerate home, PATH or the registry.
use super::{
    sources::{source_kind, Detection},
    ImportService,
};
use codevalanche_harness_registry::qa_profile;
use std::path::{Path, PathBuf};

fn plain_file(base: &Path, relative: &str) -> bool {
    if !base.is_absolute() || !source_kind(base, true) {
        return false;
    }
    let mut path = base.to_owned();
    let mut parts = Path::new(relative).iter().peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        if !source_kind(&path, parts.peek().is_some()) {
            return false;
        }
    }
    true
}

const ZCODE_DB: &str = ".zcode/cli/db/db.sqlite";
const T3_DB: &str = ".t3/userdata/statev2.sqlite";
pub(super) const T3_APP: (&str, &str, Option<&str>, &str) =
    ("t3-code", "T3 Code", Some(T3_DB), "t3code");

impl ImportService {
    fn discovery_home(&self) -> Option<&Path> {
        let projects = &self.ctx.projects;
        (projects.home_dir.is_absolute() && qa_profile::agent_home(&projects.profile_dir).is_none())
            .then_some(projects.home_dir.as_path())
    }

    pub(super) fn zcode_db(&self) -> Option<PathBuf> {
        self.discovery_home()
            .filter(|home| plain_file(home, ZCODE_DB))
            .map(|home| home.join(ZCODE_DB))
    }

    pub(super) fn t3_db(&self) -> Option<PathBuf> {
        self.discovery_home()
            .filter(|home| plain_file(home, T3_DB))
            .map(|home| home.join(T3_DB))
    }

    pub(super) fn discover_apps(&self, sources: &mut Vec<Detection>) {
        let Some(home) = self.discovery_home() else {
            return;
        };
        for (id, name, profile, linux) in [
            ("zcode", "ZCode", Some(ZCODE_DB), "zcode"),
            T3_APP,
            ("orca", "Orca", None, "orca-ide"),
            (
                "synara",
                "Synara",
                Some(".synara/userdata/state.sqlite"),
                "synara",
            ),
            ("cursor", "Cursor", None, "cursor"),
        ] {
            let installed = executable(home, name, linux);
            if id == "cursor" {
                if let Some(cursor) = sources.iter_mut().find(|row| row.source_id == id) {
                    cursor.installed |= installed;
                }
                continue;
            }
            // T3 retains the pre-v2 database for rollback. Both files describe one profile.
            let data = profile.is_some_and(|path| plain_file(home, path))
                || (id == "t3-code" && plain_file(home, ".t3/userdata/state.sqlite"));
            if !installed && !data {
                continue;
            }
            sources.push(Detection {
                source_id: id.into(),
                label: name.into(),
                installed,
                available: false,
                unavailable_reason: Some(
                    if id == "zcode" && data {
                        "preview"
                    } else if data {
                        "shared-profile"
                    } else {
                        "detection-only"
                    }
                    .into(),
                ),
                conversation_count: 0,
                storage_path: None,
            });
        }
    }
}

fn executable(home: &Path, name: &str, linux: &str) -> bool {
    if cfg!(windows) {
        let programs = home.join("AppData/Local/Programs");
        let matches = |root: &Path| {
            plain_file(root, &format!("{name}/{name}.exe"))
                || (name == "T3 Code"
                    && (plain_file(root, "T3Code/T3 Code.exe")
                        || plain_file(root, "T3Code/T3 Code (Nightly).exe")))
                || (name == "Synara" && plain_file(root, "synara-desktop/Synara.exe"))
        };
        matches(&programs)
            || std::env::var_os("ProgramFiles").is_some_and(|root| matches(Path::new(&root)))
    } else if cfg!(target_os = "macos") {
        let file = format!("{name}.app/Contents/MacOS/{name}");
        plain_file(Path::new("/Applications"), &file)
            || plain_file(&home.join("Applications"), &file)
    } else {
        plain_file(Path::new("/usr/bin"), linux)
            || plain_file(Path::new("/usr/local/bin"), linux)
            || plain_file(&home.join(".local/bin"), linux)
            || plain_file(Path::new("/opt"), &format!("{name}/{linux}"))
    }
}

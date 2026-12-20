use std::{collections::BTreeMap, path::{Component, PathBuf}};

pub const PROFILE_NAME: &str = "creator-desktop-test";
pub const LANE_CAPABILITY: &str = "CODEVALANCHE_PLAYLIST_FOUR_LANES_V1";
const LANE_PROFILES: [&str; 4] = [
    "creator-desktop-test-1", "creator-desktop-test-2", "creator-desktop-test-3", "creator-desktop-test-4",
];
pub const CAPABILITY: &str = "CODEVALANCHE_PLAYLIST_TEST_MODE_V1";

#[derive(Clone, Debug)]
pub struct Config {
    pub profile_name: &'static str,
    pub lane: Option<usize>,
    pub root: PathBuf,
    pub profile: PathBuf,
    pub run_id: String,
    pub cdp_port: u16,
    pub mission_scenario: Option<String>,
    pub chaos_scenario: Option<String>,
}

impl Config {
    pub fn simulated_scenario(&self) -> Option<&str> {
        self.mission_scenario.as_deref().or(self.chaos_scenario.as_deref())
    }

    pub fn agent_home(&self) -> Option<PathBuf> {
        self.lane.map(|_| self.root.join("agent-home"))
    }

    /// The Codex home of every test profile, lane or not (Ș4, 28 Nov 2026):
    /// a test profile never signs in with the person's own `~/.codex`.
    pub fn codex_home(&self) -> PathBuf {
        self.root.join("agent-home").join(".codex")
    }

    pub fn codex_environment(&self) -> [(&'static str, PathBuf); 4] {
        let home = self.codex_home();
        [
            ("CODEX_HOME", home.clone()),
            ("CODEVALANCHE_DESKTOP_CODEX_HOME", home.clone()),
            ("CODEVALANCHE_IMPORT_CODEX_SESSIONS_DIR", home.join("sessions")),
            ("CODEVALANCHE_NATIVE_FN4_HOME_DIR", self.root.join("agent-home")),
        ]
    }

    pub fn project_agent_user_profile(&self, environment: &mut BTreeMap<String, String>) {
        codevalanche_ai_connections::accounts::environment::scrub_qa_provider_environment(environment);
        let home = self.root.join("agent-home").to_string_lossy().into_owned();
        environment.retain(|name, _| {
            !name.eq_ignore_ascii_case("USERPROFILE") && !name.eq_ignore_ascii_case("HOME")
        });
        environment.insert("USERPROFILE".into(), home.clone());
        environment.insert("HOME".into(), home);
    }

    pub fn browser_arguments(&self) -> String {
        format!(
            "--remote-debugging-address=127.0.0.1 --remote-debugging-port={} --force-prefers-reduced-motion",
            self.cdp_port
        )
    }
}

pub fn parse(args: &[String], app_data: PathBuf, rehearsal: bool) -> Result<Option<Config>, &'static str> {
    let enabled = args
        .iter()
        .filter(|arg| arg.as_str() == "--test-mode")
        .count();
    if enabled == 0 {
        return if args.iter().any(|arg| arg.starts_with("--test-")) {
            Err("playlist_mode_required")
        } else {
            Ok(None)
        };
    }
    if enabled != 1 {
        return Err("playlist_mode_argument_invalid");
    }
    let raw = app_data.to_string_lossy();
    if !app_data.is_absolute()
        || raw.starts_with(r"\\")
        || app_data.components().any(|part| {
            let name = part.as_os_str().to_string_lossy().to_lowercase();
            matches!(part, Component::ParentDir)
                || LANE_PROFILES.contains(&name.as_str())
                || [
                    "creator-desktop",
                    PROFILE_NAME,
                    "codevalanchedesktop",
                    "codevalanche desktop",
                ]
                .contains(&name.as_str())
        })
    {
        return Err("playlist_profile_invalid");
    }
    let mut run_id = None;
    let mut port = None;
    let mut lane = None;
    let mut mission_scenario = None;
    let mut chaos_scenario = None;
    for arg in args.iter().skip(1) {
        if arg == "--test-mode" {
            continue;
        } else if let Some(value) = arg.strip_prefix("--test-run-id=") {
            if run_id.is_some()
                || value.is_empty()
                || value.len() > 80
                || !value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            {
                return Err("playlist_run_id_invalid");
            }
            run_id = Some(value.to_owned());
        } else if let Some(value) = arg.strip_prefix("--test-lane=") {
            if lane.is_some() || !matches!(value, "1" | "2" | "3" | "4") {
                return Err("playlist_lane_invalid");
            }
            lane = Some(value.parse::<usize>().map_err(|_| "playlist_lane_invalid")?);
        } else if let Some(value) = arg.strip_prefix("--test-missions=") {
            let valid = matches!(value.as_bytes(), [b'T', b'4', b'0', b'1'..=b'9']
                | [b'T', b'4', b'1', b'0'..=b'9'] | b"T420");
            if !rehearsal || !valid || mission_scenario.is_some() || chaos_scenario.is_some() {
                return Err("playlist_mission_scenario_refused");
            }
            mission_scenario = Some(value.to_owned());
        } else if let Some(value) = arg.strip_prefix("--test-chaos=") {
            if !rehearsal || !matches!(value, "T801" | "T802" | "T803")
                || chaos_scenario.is_some() || mission_scenario.is_some()
            {
                return Err("playlist_chaos_scenario_refused");
            }
            chaos_scenario = Some(value.to_owned());
        } else if let Some(value) = arg.strip_prefix("--test-cdp-port=") {
            let value = value.parse::<u16>().map_err(|_| "playlist_port_invalid")?;
            if port.is_some() || (value != 0 && (value < 1024 || value == 3000)) {
                return Err("playlist_port_invalid");
            }
            port = Some(value);
        } else {
            return Err("playlist_mode_argument_invalid");
        }
    }
    let profile_name = if let Some(number) = lane {
        if port != Some(49220 + number as u16) {
            return Err("playlist_port_invalid");
        }
        LANE_PROFILES[number - 1]
    } else {
        PROFILE_NAME
    };
    if mission_scenario.is_some() && (!matches!(lane, Some(3 | 4)) || run_id.is_none()) {
        return Err("playlist_mission_lane_required");
    }
    if chaos_scenario.is_some() && (!matches!(lane, Some(3 | 4)) || run_id.is_none()) {
        return Err("playlist_chaos_lane_required");
    }
    let root = app_data.join(profile_name);
    Ok(Some(Config {
        profile_name,
        lane,
        profile: root.join("live"),
        root,
        run_id: run_id.unwrap_or_else(|| "manual".into()),
        cdp_port: port.unwrap_or(0),
        mission_scenario,
        chaos_scenario,
    }))
}

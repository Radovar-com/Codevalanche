//! Capabilities of the selected Claude CLI. Replay support alone is insufficient
//! to exclude a workspace file from native instruction discovery.

use super::{read_help, ModelReservation, ReplaySupport};
use std::{path::Path, time::Duration};

/// Whether a `--help` text offers `--replay-user-messages`
/// (`/(?:^|\s)--replay-user-messages(?:\s|[,<[]|$)/m`).
pub fn help_offers_replay(help: &str) -> bool {
    const FLAG: &str = "--replay-user-messages";
    help.match_indices(FLAG).any(|(at, _)| {
        let before = help[..at].chars().next_back();
        let after = help[at + FLAG.len()..].chars().next();
        before.is_none_or(char::is_whitespace)
            && after.is_none_or(|c| c.is_whitespace() || matches!(c, ',' | '<' | '['))
    })
}

fn help_capabilities(help: &str) -> (bool, bool) {
    let replay = help_offers_replay(help);
    let exact = replay
        && [
            "--system-prompt-snapshot",
            "--settings",
            "--setting-sources",
            "--append-system-prompt",
        ]
        .iter()
        .all(|flag| {
            help.lines()
                .any(|line| line.split_whitespace().next() == Some(*flag))
        });
    (replay, exact)
}

impl ReplaySupport {
    // Only the Windows distribution measured with this version, vocabulary and size.
    // Ask after the usual --help, once per bound image. A failed probe keeps both sources.
    pub(super) fn supports_exact_exclusion(
        &self,
        launch: &codevalanche_agent_runtime::ports::LaunchMaterial,
    ) -> bool {
        use codevalanche_ai_connections::accounts::claude::fingerprint;
        let exe = &launch.executable;
        if !cfg!(windows)
            || launch.args != ["--version"]
            || !std::fs::metadata(exe).is_ok_and(|m| m.len() == 378_655_904)
        {
            return false;
        }
        let Some(current) = stamp(exe) else {
            return false;
        };
        if !self.cache.lock().is_ok_and(
            |cache| matches!(cache.get(exe), Some((saved, _, true)) if saved == &current),
        ) {
            return false;
        }
        let Some(identity) = fingerprint(exe) else {
            return false;
        };
        let Ok(mut cache) = self.exact_exclusion.lock() else {
            return false;
        };
        if let Some((stamp, answer)) = &*cache {
            if *stamp == identity {
                return *answer;
            }
        }
        let Some(version) = read_help(
            exe,
            &launch.args,
            &launch.cwd,
            &launch.environment,
            Duration::from_millis(500),
        ) else {
            return false;
        };
        if fingerprint(exe).as_ref() != Some(&identity) {
            return false;
        }
        let answer = version.trim() == "2.1.336 (Claude Code)";
        *cache = Some((identity, answer));
        answer
    }

    pub fn supported(&self, model: &dyn ModelReservation) -> bool {
        let Ok(launch) = model.launch_material(&["--help".into()]) else {
            return false;
        };
        let Some(stamp) = stamp(&launch.executable) else {
            return false;
        };
        if let Some((cached, value, _)) = self
            .cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&launch.executable)
        {
            if *cached == stamp {
                return *value;
            }
        }
        let Some(help) = read_help(
            &launch.executable,
            &launch.args,
            &launch.cwd,
            &launch.environment,
            Duration::from_secs(10),
        ) else {
            return false;
        };
        let (value, exact) = help_capabilities(&help);
        self.cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(launch.executable, (stamp, value, exact));
        value
    }
}

fn stamp(path: &Path) -> Option<String> {
    if !path.is_absolute() {
        return None;
    }
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file())?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    Some(format!("{}:{}", meta.len(), modified.as_nanos()))
}

#[cfg(test)]
mod tests {
    use super::help_capabilities;

    #[test]
    fn exact_exclusion_requires_every_advertised_option_and_replay() {
        let flags = [
            "--replay-user-messages",
            "--system-prompt-snapshot",
            "--settings",
            "--setting-sources",
            "--append-system-prompt",
        ];
        let help = flags.join("\r\n  ");
        assert_eq!(help_capabilities(&help), (true, true));
        for (index, flag) in flags.into_iter().enumerate() {
            let partial = help.replace(flag, &format!("{flag}-old"));
            assert_eq!(help_capabilities(&partial), (index != 0, false), "{flag}");
        }
        let description = help.replace("--settings", "See --settings");
        assert_eq!(help_capabilities(&description), (true, false));
    }
}

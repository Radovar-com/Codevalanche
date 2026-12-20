//! Which release is running, as the install outcome compares it (22 Oct 2026).

/// The packaged build reports `<version>-<buildLabel>` (for example
/// `1.0.1-stable-9ad060323d65`), while the install intent names the public
/// release `1.0.1`. The same release with its build label is a success; any
/// other version, including a prerelease of it, is still a mismatch.
pub(super) fn is_running_release(current_version: &str, release: &str) -> bool {
    if current_version == release {
        return true;
    }
    let Some(label) = current_version
        .strip_prefix(release)
        .and_then(|rest| rest.strip_prefix('-'))
    else {
        return false;
    };
    let Some((channel, commit)) = label.rsplit_once('-') else {
        return false;
    };
    !channel.is_empty()
        && channel.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && commit.len() >= 7
        && commit.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// The channel the RUNNING build was made for, read from its build label
/// (`1.0.1-stable-9ad060323d65` -> `stable`, `1.0.1-dev-<sha>` -> `dev`).
///
/// The unpinned handoff (no publisher pins compiled into this shell) used to
/// call itself `unsigned_dev_channel` whatever build ran it, so a stable build
/// shipped without embedded pins audited its stable update as a dev one. The
/// path is chosen by the missing pins, not by the channel; its audit reason and
/// detail now name the pins that are missing and the channel actually running.
/// A version without a well-formed label reads as `unlabelled`.
pub(crate) fn running_build_channel(current_version: &str) -> &str {
    let Some((_, label)) = current_version.split_once('-') else {
        return "unlabelled";
    };
    let Some((channel, commit)) = label.rsplit_once('-') else {
        return "unlabelled";
    };
    let channel_ok = !channel.is_empty()
        && channel.len() <= 32
        && channel.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    let commit_ok = commit.len() >= 7 && commit.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    if channel_ok && commit_ok {
        channel
    } else {
        "unlabelled"
    }
}

/// Audit reason of the unpinned handoff: `unpinned_<channel>_channel`.
pub(crate) fn unpinned_channel_reason(current_version: &str) -> String {
    format!("unpinned_{}_channel", running_build_channel(current_version))
}

/// Human detail of the unpinned verification, naming the running channel.
pub(crate) fn unpinned_verification_detail(current_version: &str, effect: &str) -> String {
    let channel = running_build_channel(current_version);
    format!("{channel} build without embedded publisher pins: size and SHA-512 match the {channel} feed; {effect}")
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_release_running_with_its_build_label_is_the_installed_release() {
        assert!(super::is_running_release("1.0.1", "1.0.1"));
        assert!(super::is_running_release("1.0.1-stable-9ad060323d65", "1.0.1"));
        assert!(!super::is_running_release("1.0.10-stable-9ad060323d65", "1.0.1"));
        assert!(!super::is_running_release("1.0.1-rc.1", "1.0.1"));
        assert!(!super::is_running_release("1.0.0-stable-9ad060323d65", "1.0.1"));
        assert!(!super::is_running_release("1.0.1-stable-", "1.0.1"));
    }

    #[test]
    fn the_unpinned_handoff_names_the_running_channel_not_dev() {
        assert_eq!(super::running_build_channel("1.0.1-stable-9ad060323d65"), "stable");
        assert_eq!(super::unpinned_channel_reason("1.1.0-stable-0123456789ab"), "unpinned_stable_channel");
        assert_eq!(super::unpinned_channel_reason("1.1.0-dev-0123456789ab"), "unpinned_dev_channel");
        assert_eq!(super::unpinned_channel_reason("1.1.0"), "unpinned_unlabelled_channel");
        assert_eq!(super::unpinned_channel_reason("1.1.0-rc.1"), "unpinned_unlabelled_channel");
        assert_eq!(super::unpinned_channel_reason("1.1.0-STABLE-0123456789ab"), "unpinned_unlabelled_channel");
        let detail = super::unpinned_verification_detail("1.1.0-stable-0123456789ab", "x");
        assert!(detail.starts_with("stable build without embedded publisher pins"), "{detail}");
        assert!(!detail.contains("dev"), "{detail}");
    }
}

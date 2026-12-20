//! Version comparison — the exact semantics of `compareCodevalancheDesktopVersions`.

fn normalize_version_label(version: &str) -> String {
    let trimmed = version.trim();
    let defaulted = if trimmed.is_empty() { "0.0.0" } else { trimmed };
    let stripped = defaulted
        .strip_prefix('v')
        .or_else(|| defaulted.strip_prefix('V'))
        .unwrap_or(defaulted);
    if stripped.is_empty() {
        "0.0.0".to_string()
    } else {
        stripped.to_string()
    }
}

fn normalize_version_parts(version: &str) -> Vec<u64> {
    normalize_version_label(version)
        .split('.')
        .map(|part| {
            // Mirror of the TS dev-stamp fold: the leading all-digit dash
            // groups of a part, AT MOST TWO (date, time), fold into one number
            // (`20260901-211107-827a` -> 20260901211107). Without such groups
            // the part's leading digit run is used.
            let mut folded = String::new();
            for (count, group) in part.split('-').enumerate() {
                if count >= 2 || !is_ascii_digits(group) {
                    break;
                }
                folded.push_str(group);
            }
            let digits: String = if folded.is_empty() {
                part.chars().take_while(char::is_ascii_digit).collect()
            } else {
                folded
            };
            if digits.is_empty() {
                0
            } else {
                // Documented deviation from JS: a run that overflows u64
                // saturates instead of becoming an imprecise double.
                digits.parse::<u64>().unwrap_or(u64::MAX)
            }
        })
        .collect()
}

fn is_ascii_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

fn is_ascii_hex(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*`
fn is_dotted_identifiers(value: &str) -> bool {
    value.split('.').all(|part| {
        !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// `0|[1-9][0-9]*`
fn is_semver_number(value: &str) -> bool {
    is_ascii_digits(value) && (value == "0" || !value.starts_with('0'))
}

/// Length of a leading `[0-9]+\.[0-9]+\.[0-9]+` (leading zeros allowed, as in
/// the TS regexes that run before the strict SemVer match).
fn numeric_core_len(label: &str) -> Option<usize> {
    let bytes = label.as_bytes();
    let mut index = 0;
    for field in 0..3 {
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        if field < 2 {
            if bytes.get(index) != Some(&b'.') {
                return None;
            }
            index += 1;
        }
    }
    Some(index)
}

/// `^[0-9]+\.[0-9]+\.[0-9]+-dev\.[0-9]{8}-[0-9]{6}-[0-9a-f]+$` (case-insensitive):
/// a historical dev stamp, which keeps its date/time digit-fold ordering.
fn is_historical_dev_stamp(label: &str) -> bool {
    let Some(core) = numeric_core_len(label) else {
        return false;
    };
    let rest = &label[core..];
    let Some(prefix) = rest.get(..5) else {
        return false;
    };
    if !prefix.eq_ignore_ascii_case("-dev.") {
        return false;
    }
    let groups: Vec<&str> = rest[5..].split('-').collect();
    groups.len() == 3
        && groups[0].len() == 8
        && is_ascii_digits(groups[0])
        && groups[1].len() == 6
        && is_ascii_digits(groups[1])
        && is_ascii_hex(groups[2])
}

/// `label.replace(/^([0-9]+\.[0-9]+\.[0-9]+)-(?:stable|test|dev)-[0-9a-f]{7,40}(?=\+|$)/iu, "$1")`:
/// packaged artifact identities are not SemVer prereleases.
fn strip_artifact_identity(label: &str) -> String {
    let Some(core) = numeric_core_len(label) else {
        return label.to_string();
    };
    let rest = &label[core..];
    for channel in ["-stable-", "-test-", "-dev-"] {
        let Some(prefix) = rest.get(..channel.len()) else {
            continue;
        };
        if !prefix.eq_ignore_ascii_case(channel) {
            continue;
        }
        let tail = &rest[channel.len()..];
        let hex_end = tail.find('+').unwrap_or(tail.len());
        let hex = &tail[..hex_end];
        if (7..=40).contains(&hex.len()) && is_ascii_hex(hex) {
            return format!("{}{}", &label[..core], &tail[hex_end..]);
        }
    }
    label.to_string()
}

struct DesktopSemver {
    core: [String; 3],
    prerelease: Option<Vec<String>>,
}

/// Mirror of `parseDesktopSemver` (A2-F4, commit 877184948).
fn parse_desktop_semver(version: &str) -> Option<DesktopSemver> {
    let label = normalize_version_label(version);
    if is_historical_dev_stamp(&label) {
        return None;
    }
    let label = strip_artifact_identity(&label);
    let (without_build, build) = match label.split_once('+') {
        Some((head, build)) => (head, Some(build)),
        None => (label.as_str(), None),
    };
    if let Some(build) = build {
        if !is_dotted_identifiers(build) {
            return None;
        }
    }
    let (core_text, prerelease) = match without_build.split_once('-') {
        Some((head, pre)) => (head, Some(pre)),
        None => (without_build, None),
    };
    let core: Vec<&str> = core_text.split('.').collect();
    if core.len() != 3 || !core.iter().all(|part| is_semver_number(part)) {
        return None;
    }
    let prerelease = match prerelease {
        None => None,
        Some(pre) => {
            if !is_dotted_identifiers(pre) {
                return None;
            }
            let parts: Vec<String> = pre.split('.').map(str::to_string).collect();
            if parts
                .iter()
                .any(|part| is_ascii_digits(part) && part.len() > 1 && part.starts_with('0'))
            {
                return None;
            }
            Some(parts)
        }
    };
    Some(DesktopSemver {
        core: [
            core[0].to_string(),
            core[1].to_string(),
            core[2].to_string(),
        ],
        prerelease,
    })
}

/// Arbitrary-precision comparison of two all-digit strings (the TS `BigInt`
/// comparison): 1 when `latest` is larger, -1 when smaller, 0 when equal.
fn compare_numeric_identifier(current: &str, latest: &str) -> i8 {
    let left = current.trim_start_matches('0');
    let right = latest.trim_start_matches('0');
    match right.len().cmp(&left.len()).then_with(|| right.cmp(left)) {
        std::cmp::Ordering::Greater => 1,
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
    }
}

fn compare_desktop_semver(current: &DesktopSemver, latest: &DesktopSemver) -> i8 {
    for index in 0..3 {
        let difference = compare_numeric_identifier(&current.core[index], &latest.core[index]);
        if difference != 0 {
            return difference;
        }
    }
    let (current, latest) = match (&current.prerelease, &latest.prerelease) {
        (None, None) => return 0,
        // A final release ranks above any prerelease of the same core.
        (None, Some(_)) => return -1,
        (Some(_), None) => return 1,
        (Some(current), Some(latest)) => (current, latest),
    };
    for index in 0..current.len().max(latest.len()) {
        let (left, right) = match (current.get(index), latest.get(index)) {
            (None, _) => return 1,
            (_, None) => return -1,
            (Some(left), Some(right)) => (left, right),
        };
        if left == right {
            continue;
        }
        let left_numeric = is_ascii_digits(left);
        let right_numeric = is_ascii_digits(right);
        if left_numeric && right_numeric {
            return compare_numeric_identifier(left, right);
        }
        if left_numeric != right_numeric {
            return if left_numeric { 1 } else { -1 };
        }
        return if right > left { 1 } else { -1 };
    }
    0
}

/// Returns 1 when `latest` is strictly newer than `current`, -1 when strictly
/// older, 0 when the two normalise equal — the same signature and semantics as
/// `compareCodevalancheDesktopVersions(currentVersion, latestVersion)`,
/// including the A2-F4 SemVer prerelease ordering (a prerelease ranks below
/// its final release) and the digit-fold fallback for non-SemVer labels and
/// historical `-dev.YYYYMMDD-HHMMSS-<hash>` stamps.
#[must_use]
pub fn compare_codevalanche_desktop_versions(current: &str, latest: &str) -> i8 {
    if let (Some(current_release), Some(latest_release)) =
        (parse_desktop_semver(current), parse_desktop_semver(latest))
    {
        return compare_desktop_semver(&current_release, &latest_release);
    }
    let current_parts = normalize_version_parts(current);
    let latest_parts = normalize_version_parts(latest);
    let length = current_parts.len().max(latest_parts.len());
    for index in 0..length {
        let current_part = current_parts.get(index).copied().unwrap_or(0);
        let latest_part = latest_parts.get(index).copied().unwrap_or(0);
        if latest_part > current_part {
            return 1;
        }
        if latest_part < current_part {
            return -1;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    // -- version comparison, mirrored vectors ------------------------------

    #[test]
    fn version_comparison_matches_the_typescript_semantics() {
        // Strictly newer.
        assert_eq!(compare_codevalanche_desktop_versions("0.1.32", "0.1.33"), 1);
        // Numeric, not lexicographic.
        assert_eq!(compare_codevalanche_desktop_versions("0.1.9", "0.1.10"), 1);
        // Equal.
        assert_eq!(compare_codevalanche_desktop_versions("0.1.32", "0.1.32"), 0);
        // Downgrade.
        assert_eq!(compare_codevalanche_desktop_versions("0.2.0", "0.1.9"), -1);
        // Leading v is stripped, as in normalizeVersionLabel.
        assert_eq!(compare_codevalanche_desktop_versions("v1.2.3", "1.2.3"), 0);
        assert_eq!(compare_codevalanche_desktop_versions("1.2.3", "v1.2.4"), 1);
        // A2-F4: "0.1.32-dev.20260806" is a SemVer prerelease of 0.1.32, so it
        // ranks BELOW plain "0.1.32" — exactly what the TS comparator answers.
        assert_eq!(
            compare_codevalanche_desktop_versions("0.1.32", "0.1.32-dev.20260806"),
            -1
        );
        // Non-digit parts collapse to 0.
        assert_eq!(compare_codevalanche_desktop_versions("1.a.3", "1.0.3"), 0);
        // Empty and missing parts are 0, and "" normalises to "0.0.0".
        assert_eq!(compare_codevalanche_desktop_versions("", "0.0.0"), 0);
        assert_eq!(compare_codevalanche_desktop_versions("1.2", "1.2.0"), 0);
        assert_eq!(compare_codevalanche_desktop_versions("1.2", "1.2.1"), 1);
    }

    // -- A2-F4 prerelease ordering (tests/codevalanche-a2-f4-prerelease-proof) --

    #[test]
    fn a2_f4_final_release_supersedes_its_prerelease() {
        assert_eq!(
            compare_codevalanche_desktop_versions("1.1.0-rc.1", "1.1.0"),
            1
        );
        assert_eq!(
            compare_codevalanche_desktop_versions("1.1.0", "1.1.0-rc.1"),
            -1
        );
        assert_eq!(compare_codevalanche_desktop_versions("1.0.1", "1.1.0"), 1);
        assert_eq!(compare_codevalanche_desktop_versions("1.1.0", "1.0.1"), -1);
    }

    #[test]
    fn a2_f4_prerelease_identifiers_follow_numeric_and_lexical_precedence() {
        let ordered = [
            "1.1.0-alpha",
            "1.1.0-alpha.1",
            "1.1.0-alpha.beta",
            "1.1.0-beta",
            "1.1.0-beta.2",
            "1.1.0-beta.11",
            "1.1.0-rc.1",
            "1.1.0-rc.2",
            "1.1.0-rc.10",
            "1.1.0",
        ];
        for pair in ordered.windows(2) {
            assert_eq!(
                compare_codevalanche_desktop_versions(pair[0], pair[1]),
                1,
                "{}",
                pair[1]
            );
            assert_eq!(
                compare_codevalanche_desktop_versions(pair[1], pair[0]),
                -1,
                "{}",
                pair[0]
            );
        }
        assert_eq!(
            compare_codevalanche_desktop_versions(
                "1.1.0-9007199254740992",
                "1.1.0-9007199254740993"
            ),
            1
        );
        assert_eq!(
            compare_codevalanche_desktop_versions("1.1.0-rc.1", "1.1.1-alpha"),
            1
        );
        // An artifact-looking suffix inside a genuine prerelease remains meaningful.
        assert_eq!(
            compare_codevalanche_desktop_versions("1.1.0-rc.1", "1.1.0-rc.1-stable-0123456789ab"),
            1
        );
    }

    #[test]
    fn a2_f4_build_metadata_and_artifact_labels_do_not_change_ordering() {
        assert_eq!(
            compare_codevalanche_desktop_versions("1.1.0+build.12", "1.1.0+build.99"),
            0
        );
        assert_eq!(
            compare_codevalanche_desktop_versions("v1.1.0-rc.1+build.12", "1.1.0-rc.1+other.99"),
            0
        );
        for channel in ["stable", "test", "dev"] {
            let artifact = format!("1.1.0-{channel}-0123456789ab");
            assert_eq!(compare_codevalanche_desktop_versions(&artifact, "1.1.0"), 0);
            assert_eq!(
                compare_codevalanche_desktop_versions("1.1.0-rc.1", &artifact),
                1
            );
        }
    }

    #[test]
    fn a2_f4_historical_dev_stamps_keep_their_date_time_ordering() {
        // Same date, later time: the two-group fold sees the time too.
        assert_eq!(
            compare_codevalanche_desktop_versions(
                "0.2.0-dev.20260901-211107-827abc",
                "0.2.0-dev.20260901-221107-111111"
            ),
            1
        );
        // A historical stamp still ranks above its plain core (old rule kept).
        assert_eq!(
            compare_codevalanche_desktop_versions("0.2.0", "0.2.0-dev.20260901-211107-827abc"),
            1
        );
        // An all-digit sha never swamps the date (fold bound of two groups).
        assert_eq!(
            compare_codevalanche_desktop_versions(
                "0.2.0-dev.20260101-000000-999999999999",
                "0.2.0-dev.20260901-000000-abcdef"
            ),
            1
        );
    }
}

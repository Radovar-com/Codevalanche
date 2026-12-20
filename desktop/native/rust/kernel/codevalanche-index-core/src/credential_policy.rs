//! The credential and internal-path floor, ported from the incumbent.
//!
//! # Why this is a port and not a design
//!
//! The authority for "may this path be read" is
//! `lib/codevalanche/workspace/workspacePathPolicyShared.ts`, and it is enforced on
//! file editing, workspace export and the local agent's path policy. Any Rust
//! that reads workspace files must refuse exactly what that predicate refuses,
//! or the Rust path becomes a way to obtain content the TypeScript path denies —
//! which is not a performance improvement, it is a hole with a benchmark
//! attached.
//!
//! The first version of this floor was a list of twenty-three globs written from
//! memory of what secrets look like. Audited against the real predicate it was
//! missing, among others: the `.git` directory (whose `config` carries
//! `insteadOf` credential rewrites), `.creator` and `.codex-run` internal state,
//! `.azure`, `.envrc`, `.pypirc`, `.git-credentials`, `.gitconfig`, all five
//! multi-segment paths such as `.config/gcloud` and `.kube/config`, and the
//! `secret.json` / `credentials.yaml` file forms. It was also compiled
//! case-SENSITIVELY, so on the case-insensitive filesystem this product actually
//! ships on, `.ENV` and `ID_RSA` named the same protected files and matched
//! nothing.
//!
//! The authority has since grown, and this port follows it: `.credentials.json`
//! is a credential file name wherever it appears, and four more sequences are
//! refused — `.claude/.credentials.json`, `.codex/auth.json`,
//! `mobile-bridge/devices.json` and `.creator-bridge/devices.json` (the app's own
//! paired-device registries). A bare `devices.json` is ordinary project data on
//! both sides; only the remote browser floor in
//! `desktop/bridge/browser/securityPolicy.mjs` refuses it, on purpose.
//!
//! Globs were the wrong shape for the job: two of the incumbent's rules are not
//! expressible as one (an ordered multi-segment sequence anywhere in the path,
//! and an exception that applies only to the LAST segment). So this is a direct
//! port of the algorithm, in the same order, and the ordering is pinned by a
//! corpus that both languages check against the same checked-in verdicts.
//!
//! # The one deliberate difference
//!
//! There is none. Where the incumbent permits `.env.example`, `.env.sample` and
//! `.env.template` as the final segment, so does this. Being stricter than the
//! authority sounds safe and is not: it would mean a Rust-backed search silently
//! returns fewer results than the TypeScript one for a file the product treats
//! as ordinary, and a difference nobody can predict is a difference nobody can
//! trust. Divergence in either direction is a defect here.

/// Path segments that mark Codevalanche's own state rather than the user's work.
const INTERNAL_SEGMENTS: &[&str] = &[".git", ".creator", ".codex-run"];

/// Directory names that hold credentials by convention, at any depth.
const CREDENTIAL_DIRECTORY_SEGMENTS: &[&str] =
    &["secrets", "credentials", ".ssh", ".aws", ".azure", ".gnupg"];

/// File names that are credential stores wherever they appear.
const CREDENTIAL_FILE_NAMES: &[&str] = &[
    ".envrc",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".gitconfig",
    ".credentials.json",
];

/// `.env` variants that are documentation rather than secrets — but only as the
/// final segment. A DIRECTORY called `.env.example` is still a credential path.
const ALLOWED_ENV_TEMPLATE_NAMES: &[&str] = &[".env.example", ".env.sample", ".env.template"];

/// Ordered segment runs that identify a credential file only in combination.
/// `config` alone is meaningless; `.kube/config` is a cluster credential.
/// Likewise a bare `devices.json` is ordinary project data (IoT and config
/// repositories use the name); only the app's own paired-device registries,
/// `mobile-bridge/devices.json` and `.creator-bridge/devices.json`, are refused.
const CREDENTIAL_PATH_SEQUENCES: &[&[&str]] = &[
    &[".claude", ".credentials.json"],
    &[".codex", "auth.json"],
    &["mobile-bridge", "devices.json"],
    &[".creator-bridge", "devices.json"],
    &[".config", "gcloud"],
    &[".config", "gh"],
    &[".docker", "config.json"],
    &[".kube", "config"],
    &[".terraform.d", "credentials.tfrc.json"],
];

/// Extensions that are private-key material regardless of file name.
const KEY_MATERIAL_EXTENSIONS: &[&str] =
    &["pem", "key", "p12", "pfx", "p8", "jks", "keystore"];

/// Stems that make a dotted file name a secret bundle: `secret.json`,
/// `secrets.yaml`, `credentials.tfrc.json`.
const SECRET_BUNDLE_STEMS: &[&str] = &["secret", "secrets", "credentials"];

/// SSH key basenames, with or without a `_suffix` discriminator.
const SSH_KEY_STEMS: &[&str] = &["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];

/// Why a path was refused. Returned instead of a bare `bool` so the verdict can
/// say which rule fired: "your file is missing from the index" is answerable
/// only if the answer names the rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialRule {
    InternalSegment,
    CredentialDirectory,
    CredentialPathSequence,
    DotEnv,
    CredentialFileName,
    SecretBundle,
    SshKey,
    TerraformState,
    KeyMaterial,
}

impl CredentialRule {
    /// Stable identifier for the verdict text. Kept in kebab-case so it reads as
    /// a rule name where an ignore-file rule would otherwise appear.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InternalSegment => "internal-segment",
            Self::CredentialDirectory => "credential-directory",
            Self::CredentialPathSequence => "credential-path-sequence",
            Self::DotEnv => "dot-env",
            Self::CredentialFileName => "credential-file-name",
            Self::SecretBundle => "secret-bundle",
            Self::SshKey => "ssh-key",
            Self::TerraformState => "terraform-state",
            Self::KeyMaterial => "key-material",
        }
    }
}

/// Normalise the way the incumbent does: backslashes become slashes, runs of
/// separators collapse, leading `./` is stripped, and every segment is
/// lowercased.
///
/// The lowercasing is the whole reason this function exists separately. The
/// product ships on a filesystem where `.Env` and `.env` are the same file, and
/// a policy that compares them as different strings is a policy that can be
/// bypassed by holding the shift key.
fn segments(path: &str) -> Vec<String> {
    path.trim()
        .replace('\\', "/")
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .map(|segment| segment.to_lowercase())
        .collect()
}

/// True when `needle` appears as a contiguous run inside `haystack`.
fn contains_sequence(haystack: &[String], needle: &[&str]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|window| window.iter().zip(needle).all(|(have, want)| have == want))
}

/// Does this segment look like `secret.json` / `credentials.tfrc.json`?
///
/// The incumbent's regex is `^(secret|secrets|credentials)(\.[^/]+)+$`: a known
/// stem followed by at least one dotted suffix. A bare `secrets` file with no
/// extension is NOT matched here — it is caught by the directory rule when it is
/// a directory, and is deliberately allowed when it is a plain file, because
/// that is what the authority does.
fn is_secret_bundle(segment: &str) -> bool {
    let Some((stem, rest)) = segment.split_once('.') else {
        return false;
    };
    if !SECRET_BUNDLE_STEMS.contains(&stem) {
        return false;
    }
    // `(\.[^/]+)+` collapses to `\.[^/]+`: the class `[^/]` also matches dots, so only a
    // bare stem plus a dot (`secret.`) fails. `secret..json`, `secret.json.` and `secrets..`
    // DO match and are refused, exactly as the authority does (UF-UR-09; an earlier version
    // of this comment claimed the opposite and the code followed it).
    !rest.is_empty()
}

/// Does this segment look like `id_ed25519` or `id_rsa_work`?
///
/// The incumbent's regex is `^id_(rsa|ed25519|ecdsa|dsa)(_[^./]+)?$`. Note what
/// it does NOT match: `id_rsa.pub` is a public key and is readable.
fn is_ssh_key(segment: &str) -> bool {
    for stem in SSH_KEY_STEMS {
        if segment == *stem {
            return true;
        }
        if let Some(rest) = segment.strip_prefix(stem) {
            if let Some(discriminator) = rest.strip_prefix('_') {
                if !discriminator.is_empty()
                    && !discriminator.contains('.')
                    && !discriminator.contains('/')
                {
                    return true;
                }
            }
        }
    }
    false
}

/// `foo.tfstate` and `foo.tfstate.backup` carry provisioned secrets in plain
/// text and are refused by suffix.
fn is_terraform_state(segment: &str) -> bool {
    segment.ends_with(".tfstate") || segment.ends_with(".tfstate.backup")
}

/// A private-key extension, matched on the final dotted component.
///
/// The incumbent's regex is `/\.(pem|key|...)$/` with no left anchor, so a file
/// named exactly `.pem` IS key material to it. An earlier version of this port
/// required a non-empty stem, which quietly allowed `.pem`, `.key` and their
/// siblings through — three cases out of three hundred and forty-two, found by
/// the corpus and by nothing else.
fn is_key_material(segment: &str) -> bool {
    KEY_MATERIAL_EXTENSIONS
        .iter()
        .any(|extension| segment.len() > extension.len() && segment.ends_with(&format!(".{extension}")))
}

/// The floor: is this path a credential store or Codevalanche's own internal state?
///
/// Evaluated in the incumbent's order. Returns the rule that refused it, or
/// `None` when the path is ordinary.
pub fn credential_or_internal_rule(path: &str) -> Option<CredentialRule> {
    let segments = segments(path);
    if segments.is_empty() {
        return None;
    }

    for segment in &segments {
        if INTERNAL_SEGMENTS.contains(&segment.as_str()) {
            return Some(CredentialRule::InternalSegment);
        }
        if CREDENTIAL_DIRECTORY_SEGMENTS.contains(&segment.as_str()) {
            return Some(CredentialRule::CredentialDirectory);
        }
    }

    for sequence in CREDENTIAL_PATH_SEQUENCES {
        if contains_sequence(&segments, sequence) {
            return Some(CredentialRule::CredentialPathSequence);
        }
    }

    let last_index = segments.len() - 1;
    for (index, segment) in segments.iter().enumerate() {
        let is_last = index == last_index;

        if segment == ".env" || segment.starts_with(".env.") {
            // A template name is only a template when it is the file itself. As
            // a directory component it is just a folder full of who-knows-what.
            if !is_last || !ALLOWED_ENV_TEMPLATE_NAMES.contains(&segment.as_str()) {
                return Some(CredentialRule::DotEnv);
            }
            continue;
        }
        if CREDENTIAL_FILE_NAMES.contains(&segment.as_str()) {
            return Some(CredentialRule::CredentialFileName);
        }
        if is_secret_bundle(segment) {
            return Some(CredentialRule::SecretBundle);
        }
        if is_ssh_key(segment) {
            return Some(CredentialRule::SshKey);
        }
        if is_terraform_state(segment) {
            return Some(CredentialRule::TerraformState);
        }
        if is_key_material(segment) {
            return Some(CredentialRule::KeyMaterial);
        }
    }

    None
}

/// Convenience for callers that only need the answer.
pub fn is_credential_or_internal_path(path: &str) -> bool {
    credential_or_internal_rule(path).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refused(path: &str) -> bool {
        is_credential_or_internal_path(path)
    }

    #[test]
    fn internal_state_directories_are_refused_at_any_depth() {
        assert!(refused(".git/config"));
        assert!(refused("nested/.git/config"));
        assert!(refused(".creator/state.json"));
        assert!(refused(".codex-run/log.txt"));
        // The `.git` case is the one the glob floor missed entirely, and it is
        // the one that matters most: `.git/config` carries `insteadOf` rewrites
        // with credentials embedded in the URL.
        assert!(refused("a/b/.git/config"));
    }

    #[test]
    fn the_floor_is_case_insensitive() {
        // Every one of these names the same file as its lowercase form on the
        // filesystem this product ships on.
        assert!(refused(".ENV"));
        assert!(refused(".Env"));
        assert!(refused("ID_RSA"));
        assert!(refused("Secrets/token.txt"));
        assert!(refused(".AWS/credentials"));
        assert!(refused("app/PRIVATE.PEM"));
        assert!(refused(".Git/config"));
        assert!(refused(".Config/GCloud/creds.db"));
    }

    #[test]
    fn multi_segment_credential_paths_are_refused() {
        assert!(refused(".config/gcloud/credentials.db"));
        assert!(refused(".config/gh/hosts.yml"));
        assert!(refused(".docker/config.json"));
        assert!(refused(".kube/config"));
        assert!(refused(".terraform.d/credentials.tfrc.json"));
        assert!(refused("home/user/.kube/config"));
        // Either half alone is ordinary.
        assert!(!refused(".config/settings.toml"));
        assert!(!refused("app/config"));
        assert!(!refused("gcloud/readme.md"));
    }

    #[test]
    fn harness_and_paired_device_stores_are_refused_but_bare_devices_json_is_not() {
        assert!(refused(".credentials.json"));
        assert!(refused("x/.claude/.credentials.json"));
        assert!(refused(".codex/auth.json"));
        assert!(refused("mobile-bridge/devices.json"));
        assert!(refused(".Creator-Bridge/Devices.json"));
        // `devices.json` is a common project file name (IoT, device configs);
        // only the app's own registry folders make it a credential store.
        assert!(!refused("devices.json"));
        assert!(!refused("config/devices.json"));
        assert!(!refused("auth.json"));
        assert!(!refused("codex/auth.json"));
        assert_eq!(
            credential_or_internal_rule(".credentials.json"),
            Some(CredentialRule::CredentialFileName)
        );
        assert_eq!(
            credential_or_internal_rule("mobile-bridge/devices.json"),
            Some(CredentialRule::CredentialPathSequence)
        );
    }

    #[test]
    fn env_templates_are_readable_but_only_as_the_file_itself() {
        assert!(!refused(".env.example"));
        assert!(!refused("docs/.env.sample"));
        assert!(!refused("packages/app/.env.template"));
        assert!(refused(".env"));
        assert!(refused(".env.local"));
        assert!(refused(".env.production"));
        // A directory with a template's name is not a template.
        assert!(refused(".env.example/real-secret"));
    }

    #[test]
    fn secret_bundles_need_a_dotted_suffix() {
        assert!(refused("secret.json"));
        assert!(refused("secrets.yaml"));
        assert!(refused("credentials.tfrc.json"));
        // A bare file called `secrets` is allowed by the authority; matching it
        // here would be stricter than the incumbent, which is also a defect.
        assert!(!refused("notes/secretsummary.md"));
        assert!(!refused("secretive.md"));
    }

    #[test]
    fn ssh_keys_are_refused_but_public_halves_are_not() {
        assert!(refused("id_rsa"));
        assert!(refused("id_ed25519"));
        assert!(refused("id_ecdsa"));
        assert!(refused("id_dsa"));
        assert!(refused("id_rsa_work"));
        // `.pub` is a public key. The incumbent's regex excludes any dot in the
        // discriminator, and so does this.
        assert!(!refused("id_rsa.pub"));
        assert!(!refused("id_rsawork"));
    }

    #[test]
    fn key_material_and_state_files_are_refused() {
        for name in ["a.pem", "a.key", "a.p12", "a.pfx", "a.p8", "a.jks", "a.keystore"] {
            assert!(refused(name), "{name} was not refused");
        }
        assert!(refused("infra/main.tfstate"));
        assert!(refused("infra/main.tfstate.backup"));
        assert!(!refused("a.pemx"));
        assert!(!refused("keystore"));
    }

    #[test]
    fn ordinary_source_files_are_untouched() {
        for name in [
            "src/main.rs",
            "lib/codevalanche/workspace/index.ts",
            "README.md",
            "package.json",
            ".gitignore",
            ".github/workflows/ci.yml",
        ] {
            assert!(!refused(name), "{name} was refused");
        }
    }

    #[test]
    fn separators_and_prefixes_normalise_before_matching() {
        assert!(refused("nested\\.ssh\\id_rsa"));
        assert!(refused("./.env"));
        assert!(refused("a//.env"));
        assert!(refused("  .env  "));
    }

    #[test]
    fn the_rule_name_identifies_which_clause_refused() {
        assert_eq!(credential_or_internal_rule(".git/config"), Some(CredentialRule::InternalSegment));
        assert_eq!(credential_or_internal_rule(".ssh/known_hosts"), Some(CredentialRule::CredentialDirectory));
        assert_eq!(credential_or_internal_rule(".kube/config"), Some(CredentialRule::CredentialPathSequence));
        assert_eq!(credential_or_internal_rule(".env.local"), Some(CredentialRule::DotEnv));
        assert_eq!(credential_or_internal_rule(".npmrc"), Some(CredentialRule::CredentialFileName));
        assert_eq!(credential_or_internal_rule("secret.json"), Some(CredentialRule::SecretBundle));
        assert_eq!(credential_or_internal_rule("id_rsa"), Some(CredentialRule::SshKey));
        assert_eq!(credential_or_internal_rule("x.tfstate"), Some(CredentialRule::TerraformState));
        assert_eq!(credential_or_internal_rule("x.pem"), Some(CredentialRule::KeyMaterial));
        assert_eq!(credential_or_internal_rule("src/main.rs"), None);
    }

    #[test]
    fn an_empty_or_dot_only_path_is_not_a_credential() {
        assert!(!refused(""));
        assert!(!refused("."));
        assert!(!refused("./"));
        assert!(!refused("   "));
    }
}

/// The parity pin.
///
/// Everything above this point is a port, and a port is only as good as the
/// evidence that it still matches. The corpus is generated from the TypeScript
/// authority by `scripts/generate-credential-path-parity-corpus.mjs` and carries
/// that predicate's own verdicts, so this test compares Rust against the
/// product rather than against its author's memory of the product.
///
/// It is deliberately in the same file as the implementation: a reader deciding
/// whether to add a rule here needs to see, in the same screenful, that the rule
/// has to exist on the other side too.
#[cfg(test)]
mod parity {
    use super::*;
    use std::path::PathBuf;

    #[derive(serde::Deserialize)]
    struct Case {
        path: String,
        refused: bool,
    }

    #[derive(serde::Deserialize)]
    struct Corpus {
        #[serde(rename = "corpusVersion")]
        corpus_version: String,
        cases: Vec<Case>,
    }

    fn corpus_path() -> PathBuf {
        // codevalanche-index-core -> kernel -> rust -> native -> desktop -> repo root
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../../tests/fixtures/credential-path-parity.json")
    }

    #[test]
    fn the_rust_floor_agrees_with_the_typescript_authority_on_every_case() {
        let path = corpus_path();
        let text = std::fs::read_to_string(&path).unwrap_or_else(|error| {
            panic!(
                "the parity corpus is missing at {}: {error}. Regenerate it with \
                 `node scripts/generate-credential-path-parity-corpus.mjs`.",
                path.display()
            )
        });
        let corpus: Corpus =
            serde_json::from_str(&text).expect("the parity corpus is valid JSON");
        assert_eq!(corpus.corpus_version, "1.0.0", "the corpus format changed; update this test");
        assert!(corpus.cases.len() >= 300, "the corpus shrank; a smaller corpus proves less");

        let mut divergences = Vec::new();
        for case in &corpus.cases {
            let ours = is_credential_or_internal_path(&case.path);
            if ours != case.refused {
                divergences.push(format!(
                    "{:?}: TypeScript {}, Rust {}",
                    case.path,
                    if case.refused { "REFUSES" } else { "allows" },
                    if ours { "REFUSES" } else { "allows" },
                ));
            }
        }

        assert!(
            divergences.is_empty(),
            "the Rust floor and the product authority disagree on {} of {} paths:\n{}",
            divergences.len(),
            corpus.cases.len(),
            divergences.join("\n"),
        );
    }

    #[test]
    fn the_corpus_exercises_both_answers() {
        // A corpus that is all-refusals would pass against a floor that refuses
        // everything, and a corpus that is all-allows would pass against one
        // that refuses nothing. Both halves have to be substantial.
        let text = std::fs::read_to_string(corpus_path()).expect("corpus readable");
        let corpus: Corpus = serde_json::from_str(&text).expect("corpus parses");
        let refused = corpus.cases.iter().filter(|case| case.refused).count();
        let allowed = corpus.cases.len() - refused;
        assert!(refused >= 100, "only {refused} refusal cases");
        assert!(allowed >= 100, "only {allowed} allow cases");
    }
}

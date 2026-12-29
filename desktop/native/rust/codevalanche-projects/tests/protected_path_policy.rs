//! Which project paths are open and which stay closed, by name alone.
use codevalanche_projects::{files, fs};
use serde_json::Value;

/// The shared list also held by the interface's rule and by the index: same names, same answers.
#[test]
fn the_project_door_agrees_with_the_shared_list_of_credential_paths() {
    let corpus: Value =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/credential-path-parity.json")).unwrap();
    let cases = corpus["cases"].as_array().unwrap();
    assert!(cases.len() >= 300, "the list shrank");
    let different: Vec<_> = cases
        .iter()
        .filter(|case| Some(files::is_protected_path(case["path"].as_str().unwrap())) != case["refused"].as_bool())
        .collect();
    assert!(different.is_empty(), "{different:#?}");
}

#[test]
fn private_files_of_the_person_and_of_the_app_are_closed_at_any_depth() {
    for path in [
        ".env", ".env.local", ".env.production.local", ".envrc", "secrets/token.txt", "apps/web/.env.local",
        "packages/api/secrets/token.txt", "config/credentials.json", "config/credentials/token.txt",
        "nested/secrets.local", "nested/secret.txt", ".npmrc", "apps/web/.npmrc", ".pypirc",
        "packages/python/.pypirc", ".netrc", "nested/.git-credentials", ".gitconfig", ".ssh/id_ed25519",
        "apps/api/.ssh/config", ".aws/credentials", "packages/api/.azure/accessTokens.json",
        ".config/gcloud/application_default_credentials.json", "nested/.config/gh/hosts.yml",
        ".docker/config.json", ".kube/config", ".terraform.d/credentials.tfrc.json", "keys/id_rsa",
        "keys/id_ed25519_company", "certs/client.pem", "tls/private.key", "signing/client.p12",
        ".git/config", "nested/.git/index", ".creator/workspace.json", "nested/.creator/workspace.json",
        "packages/api/.creator/state.json", ".codex-run/external-agent/leases.jsonl", "nested/.codex-run/run.json",
        "nested\\secrets\\provider.key",
    ] {
        assert!(files::is_protected_path(path), "{path} is open");
    }
    for path in [
        ".env.example", ".env.sample", ".env.template", "apps/web/.env.example", "certs/public.crt",
        "src/key-manager.ts", "config/aws.ts", "src/domain/payment.ts", "cmd/server/main.go", "README.md",
        "package.json", "next.config.ts", "tsconfig.json", ".gitignore", "next-env.d.ts",
        "docs/specs/requirements.md", "components/Button.tsx", "app\\page.tsx", "src/.creator-ui/theme.ts",
    ] {
        assert!(!files::is_protected_path(path), "{path} is closed");
    }
}

#[test]
fn a_path_that_leaves_the_project_or_hides_its_name_is_refused() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let long = format!("app/{}.tsx", "a".repeat(260));
    for path in [
        "", "../outside.ts", "app/../outside.ts", "app\\..\\outside.ts", "/etc/passwd", "C:/absolute.txt",
        "C:\\secret\\file.ts", "\\\\server\\share\\file.ts",
        "app/\0secret.ts", "app/trailing-dot./page.tsx", "app/trailing-space /page.tsx", &long,
    ] {
        for write in [false, true] {
            assert!(fs::checked_path(&root, path, write).is_err(), "{path:?}, write {write}");
        }
    }
    // Percent signs are not decoded here: these are plain names, and they stay inside the project.
    for path in ["app/%2e%2e/secret.ts", "app/%2f/secret.ts"] {
        assert!(fs::checked_path(&root, path, true).unwrap().starts_with(root.join("app")), "{path:?}");
    }
    for path in ["app/page.tsx", "./app/page.tsx", "app\\page.tsx", "docs/specs/brief.md", "components/ui/Button.tsx"] {
        assert!(fs::checked_path(&root, path, true).is_ok(), "{path:?}");
    }
}

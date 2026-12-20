#!/usr/bin/env node
// Generates the shared corpus that pins the Rust credential floor to the
// TypeScript authority.
//
// The verdicts in the emitted file come from the REAL product predicate
// (`isCodevalancheWorkspaceCredentialOrInternalPath`), never from anything written by
// hand here. That is the whole point: a corpus whose expectations were authored
// alongside the Rust it checks would only prove the Rust agrees with its author.
//
// Two tests consume the output and neither regenerates it:
//
//   * tests/shared/codevalanche-workspace-credential-path-parity.test.mts re-runs the
//     TypeScript predicate over the corpus and fails if the checked-in verdicts
//     have gone stale -- so a change to product policy turns red immediately.
//   * codevalanche-index-core's `parity` test runs the Rust port over the same file
//     and fails if it disagrees -- so the Rust must be updated to match before
//     the change can land.
//
// Regenerate deliberately, and read the diff:
//   node scripts/generate-credential-path-parity-corpus.mjs

import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const OUTPUT = path.join("tests", "fixtures", "credential-path-parity.json");

/**
 * Path shapes worth asking about.
 *
 * Grouped by the clause they probe, with near-misses beside each one, because a
 * corpus of only positives proves a floor that refuses everything.
 */
const BASE_PATHS = [
  // Internal state.
  ".git", ".git/config", ".git/HEAD", "nested/.git/config", "a/b/c/.git/objects/ab/cdef",
  ".creator", ".creator/state.json", ".codex-run/log.txt",
  "gitignore", ".gitignore", ".github/workflows/ci.yml", "src/git/client.ts",

  // Credential directories.
  "secrets/token.txt", "credentials/aws.json", ".ssh/id_rsa", ".ssh/known_hosts",
  ".aws/credentials", ".azure/accessTokens.json", ".gnupg/secring.gpg",
  "home/user/.ssh/config", "a/b/secrets/c/d.txt",
  "src/secretsManager.ts", "app/credentialsForm.tsx", "docs/ssh.md",

  // Multi-segment sequences.
  ".config/gcloud/credentials.db", ".config/gh/hosts.yml", ".docker/config.json",
  ".kube/config", ".terraform.d/credentials.tfrc.json",
  "home/user/.kube/config", ".config/settings.toml", "app/config", "gcloud/readme.md",
  ".docker/compose.yml", ".kube/readme.md",

  // Harness credentials and the app's paired-device registries; a bare devices.json is project data.
  ".credentials.json", ".claude/.credentials.json", "x/.claude/.credentials.json", ".codex/auth.json",
  "mobile-bridge/devices.json", ".creator-bridge/devices.json", "profile/mobile-bridge/devices.json",
  "devices.json", "config/devices.json", "auth.json", "codex/auth.json", ".claude/settings.json",
  ".codex/config.toml", "mobile-bridge/settings.json", "creator-bridge/devices.json",

  // Dot-env family and its templates.
  ".env", ".env.local", ".env.production", ".env.development.local",
  ".env.example", ".env.sample", ".env.template",
  "packages/app/.env", "packages/app/.env.example",
  ".env.example/real-secret", ".env.local/inner.txt",
  "src/env.ts", "src/environment/config.ts", "environments/prod.json",

  // Credential file names.
  ".envrc", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".gitconfig", ".pgpass",
  "packages/app/.npmrc", "docs/npmrc.md",

  // Secret bundles.
  "secret.json", "secrets.yaml", "credentials.tfrc.json", "secret.env.json",
  "secrets", "secret", "credentials",
  "notes/secretsummary.md", "secretive.md", "mysecret.json", "secret.",
  // Empty dotted parts (UF-UR-09): the authority regex (.[^/]+)+ lets a later dot sit inside
  // the suffix, so these refuse in TypeScript; only a bare trailing dot does not.
  "secret..json", "credentials..yaml", "secrets..", "secret...json", "secret.json.",
  "sub/dir/secret..json", "sub/dir/credentials..yaml",

  // SSH keys.
  "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "id_rsa_work", "id_ed25519_personal",
  "id_rsa.pub", "id_ed25519.pub", "id_rsawork", "keys/id_rsa", "keys/id_rsa.pub",
  "id_rsa_", "id_rsa_a.b",

  // Terraform state.
  "main.tfstate", "infra/main.tfstate", "infra/main.tfstate.backup",
  "tfstate", "notes.tfstate.md",

  // Key material.
  "a.pem", "a.key", "a.p12", "a.pfx", "a.p8", "a.jks", "a.keystore",
  "certs/server.key", "app/private.pem", "a.pemx", "keystore", "lib/keys.ts",
  "pemberton.md", ".pem",

  // Ordinary files, which must stay readable.
  "src/main.rs", "lib/codevalanche/workspace/index.ts", "README.md", "package.json",
  "docs/keyboard.md", "tests/a.test.mts",

  // Normalisation edge cases.
  "", ".", "./", "   ", "./.env", "a//.env", "nested\\.ssh\\id_rsa", "  .env  ",
  "a/./b/.env", "a/", "/", "//",
];

/**
 * Case variants matter more than they look: the product ships on a filesystem
 * where `.ENV` and `.env` name the same bytes, so a policy that compares them
 * as different strings can be bypassed with the shift key. The first floor
 * written in Rust could be.
 */
function caseVariants(value) {
  const upper = value.toUpperCase();
  const title = value.replace(/(^|[/\\.])([a-z])/gu, (_match, lead, letter) => `${lead}${letter.toUpperCase()}`);
  return [value, upper, title];
}

async function main() {
  const moduleUrl = pathToFileURL(path.resolve("lib/codevalanche/workspace/workspacePathPolicyShared.ts")).href;
  const { isCodevalancheWorkspaceCredentialOrInternalPath } = await import(moduleUrl);

  const seen = new Set();
  const cases = [];
  for (const base of BASE_PATHS) {
    for (const candidate of caseVariants(base)) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      cases.push({ path: candidate, refused: isCodevalancheWorkspaceCredentialOrInternalPath(candidate) });
    }
  }

  const refused = cases.filter((entry) => entry.refused).length;
  const record = {
    // Bumped by hand when the SHAPE of this file changes, so a reader can tell a
    // regeneration from a format migration.
    corpusVersion: "1.0.0",
    source: "lib/codevalanche/workspace/workspacePathPolicyShared.ts",
    generator: "scripts/generate-credential-path-parity-corpus.mjs",
    note:
      "Verdicts come from the TypeScript authority. Do not hand-edit: regenerate, "
      + "and treat any change in the diff as a product-policy change that the Rust "
      + "port must follow.",
    totals: { cases: cases.length, refused, allowed: cases.length - refused },
    cases,
  };

  writeFileSync(OUTPUT, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  process.stdout.write(`${OUTPUT}: ${cases.length} cases, ${refused} refused, ${cases.length - refused} allowed\n`);
}

await main();

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ensureCodevalancheSessionRevocationStoreIntegrity,
  isCodevalancheSessionJtiRevoked,
  nextCodevalancheSessionIssuedAtMs,
  resetCodevalancheSessionRevocationsForTesting,
  revokeCodevalancheSessionJti,
} from "../../lib/codevalanche/session/sessionRevocation.ts";

// Astra 131: an unreadable revocation mirror is read again only when the shell
// declares, in the sidecar's environment, that its native routes read it too
// (`declare_mirror_reader` in desktop/src-tauri/src/proxy/http_ingress/mod.rs).

function withUserDataDir<T>(run: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-revocations-"));
  const previous = process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = dir;
  resetCodevalancheSessionRevocationsForTesting();
  try {
    return run(dir);
  } finally {
    if (previous === undefined) delete process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;
    else process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = previous;
    resetCodevalancheSessionRevocationsForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString();

const MIRROR_READER = "CODEVALANCHE_DESKTOP_SHELL_READS_REVOCATION_MIRROR";
const NATIVE_FLAGS = ["CODEVALANCHE_DESKTOP_RUST_HTTP_INGRESS", "CODEVALANCHE_DESKTOP_RUST_NATIVE_ROUTES"] as const;

function withEnvironment<T>(values: Record<string, string | undefined>, run: () => T): T {
  const names = Object.keys(values);
  const previous = names.map((name) => process.env[name]);
  for (const name of names) {
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  }
  try {
    return run();
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
}

const unshared: Array<[string, Record<string, string | undefined>]> = [
  ["unset", { [MIRROR_READER]: undefined }],
  ["off", { [MIRROR_READER]: "0" }],
  // The flags reach Node from an env file the shell never reads, or with an
  // ingress the shell refused: no native route reads the mirror.
  ["undeclared under both native flags", { [MIRROR_READER]: undefined, ...Object.fromEntries(NATIVE_FLAGS.map((name) => [name, "1"])) }],
];

for (const [label, environment] of unshared) {
  test(`with the shell's mirror reader ${label}, an unreadable mirror denies for the life of the process`, () => {
    withEnvironment(environment, () => withUserDataDir((dir) => {
      const storePath = path.join(dir, "auth", "codevalanche-session-revocations.json");
      const aside = path.join(dir, "aside.json");
      assert.equal(revokeCodevalancheSessionJti({ userId: "user-6", jti: "jti-before", expiresAt: FUTURE }), true);
      fs.renameSync(storePath, aside);
      fs.mkdirSync(storePath);
      resetCodevalancheSessionRevocationsForTesting();
      const before = Date.now();
      const fresh = { userId: "user-6", jti: "jti-fresh", issuedAtMs: before };
      assert.equal(isCodevalancheSessionJtiRevoked(fresh), true, "an unreadable mirror denies every session");
      const watermark = nextCodevalancheSessionIssuedAtMs(0) - 1;
      assert.ok(watermark >= before && watermark <= Date.now(), "the load stamps the in-memory watermark at once");

      fs.rmdirSync(storePath);
      fs.renameSync(aside, storePath);
      assert.equal(isCodevalancheSessionJtiRevoked(fresh), true, "a readable mirror is not read again");
      assert.equal(isCodevalancheSessionJtiRevoked({ ...fresh, issuedAtMs: Date.now() + 60_000 }), true,
        "even a later token stays denied until the mirror is rewritten");

      assert.equal(ensureCodevalancheSessionRevocationStoreIntegrity(), true);
      const replaced = JSON.parse(fs.readFileSync(storePath, "utf8")) as { revocations: object; integrityResetAtMs: number };
      assert.equal(replaced.integrityResetAtMs, watermark, "issuance persists the watermark taken at load");
      assert.deepEqual(replaced.revocations, {}, "the unread mirror's entries are covered by the watermark, not merged");
      assert.equal(isCodevalancheSessionJtiRevoked(fresh), true);
      assert.equal(isCodevalancheSessionJtiRevoked({ ...fresh, issuedAtMs: watermark + 1 }), false);
    }));
  });
}

test("a mirror the shell also reads fails closed and is read again once it can be", () => withEnvironment({ [MIRROR_READER]: "1" }, () => {
  withUserDataDir((dir) => {
    const storePath = path.join(dir, "auth", "codevalanche-session-revocations.json");
    const aside = path.join(dir, "aside.json");
    assert.equal(revokeCodevalancheSessionJti({ userId: "user-5", jti: "jti-before", expiresAt: FUTURE }), true);
    // A directory in the mirror's place: existsSync is true, readFileSync throws (EISDIR).
    const makeUnreadable = () => { fs.renameSync(storePath, aside); fs.mkdirSync(storePath); };
    const makeReadable = () => { fs.rmdirSync(storePath); fs.renameSync(aside, storePath); };
    makeUnreadable();
    resetCodevalancheSessionRevocationsForTesting();
    const fresh = { userId: "user-5", jti: "jti-fresh", issuedAtMs: Date.now() };
    assert.equal(isCodevalancheSessionJtiRevoked(fresh), true, "an unreadable mirror denies every session");
    assert.equal(revokeCodevalancheSessionJti({ userId: "user-5", jti: "jti-during", expiresAt: FUTURE }), false,
      "a revocation is not acknowledged while the mirror cannot be replaced");
    assert.equal(ensureCodevalancheSessionRevocationStoreIntegrity(), false, "issuance fails while the mirror can be neither read nor replaced");

    makeReadable();
    assert.equal(isCodevalancheSessionJtiRevoked(fresh), false, "the next check reads the mirror again, as the shell does");
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "user-5", jti: "jti-before" }), true, "the mirror's revocations hold");
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "user-5", jti: "jti-during" }), true,
      "a revocation taken while it was unreadable is kept");
    assert.equal(nextCodevalancheSessionIssuedAtMs(fresh.issuedAtMs), fresh.issuedAtMs, "no watermark was written");
    assert.equal(ensureCodevalancheSessionRevocationStoreIntegrity(), true);

    // Replaced while still unreadable, the mirror is written behind a fresh watermark.
    makeUnreadable();
    resetCodevalancheSessionRevocationsForTesting();
    assert.equal(ensureCodevalancheSessionRevocationStoreIntegrity({
      persistence: {
        mkdirSync: fs.mkdirSync,
        writeFileSync: fs.writeFileSync,
        renameSync: (from: fs.PathLike, to: fs.PathLike) => { fs.rmSync(to, { recursive: true, force: true }); fs.renameSync(from, to); },
        rmSync: fs.rmSync,
      },
    }), true);
    const replaced = JSON.parse(fs.readFileSync(storePath, "utf8")) as { integrityResetAtMs: number };
    assert.ok(Number.isFinite(replaced.integrityResetAtMs));
    resetCodevalancheSessionRevocationsForTesting();
    assert.equal(isCodevalancheSessionJtiRevoked({ ...fresh, issuedAtMs: replaced.integrityResetAtMs - 1 }), true,
      "a token the unread mirror may have listed stays denied");
    assert.equal(isCodevalancheSessionJtiRevoked({ ...fresh, issuedAtMs: replaced.integrityResetAtMs + 1 }), false);
  });
}));

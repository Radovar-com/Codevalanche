import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isCodevalancheSessionJtiRevoked,
  nextCodevalancheSessionIssuedAtMs,
  resetCodevalancheSessionRevocationsForTesting,
  revokeCodevalancheSessionJti,
} from "../../lib/codevalanche/session/sessionRevocation.ts";

// FN-7: the shell's account authority (desktop/src-tauri/src/fn7_host/auth/store.rs)
// writes revocations into the same mirror while this process is running. A
// check here sees them, and this process's next write keeps them.

function withUserDataDir(run: (mirror: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fn7-revocations-"));
  const previous = process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = dir;
  resetCodevalancheSessionRevocationsForTesting();
  try {
    fs.mkdirSync(path.join(dir, "auth"), { recursive: true });
    run(path.join(dir, "auth", "codevalanche-session-revocations.json"));
  } finally {
    if (previous === undefined) delete process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR;
    else process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = previous;
    resetCodevalancheSessionRevocationsForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const FUTURE_MS = Date.now() + 60 * 60 * 1000;
const FUTURE = new Date(FUTURE_MS).toISOString();

function shellWrites(mirror: string, revocations: Record<string, number>, integrityResetAtMs: number | null = null) {
  const temporary = `${mirror}.shell.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ version: 2, revocations, integrityResetAtMs }), { mode: 0o600 });
  fs.renameSync(temporary, mirror);
}

test("a revocation the shell wrote after this process loaded the mirror is seen and kept", () => {
  withUserDataDir((mirror) => {
    assert.equal(revokeCodevalancheSessionJti({ userId: "node-user", jti: "a", expiresAt: FUTURE }), true);
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "shell-user", jti: "b", issuedAtMs: Date.now() }), false);
    const onDisk = JSON.parse(fs.readFileSync(mirror, "utf8"));
    shellWrites(mirror, { ...onDisk.revocations, "shell-user:b": FUTURE_MS });
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "shell-user", jti: "b", issuedAtMs: Date.now() }), true);
    // Node's next write does not drop the shell's entry.
    assert.equal(revokeCodevalancheSessionJti({ userId: "node-user", jti: "c", expiresAt: FUTURE }), true);
    const written = JSON.parse(fs.readFileSync(mirror, "utf8"));
    assert.deepEqual(Object.keys(written.revocations).sort(), ["node-user:a", "node-user:c", "shell-user:b"]);
  });
});

test("an entry the shell writes between two Node writes survives the second one", () => {
  withUserDataDir((mirror) => {
    assert.equal(revokeCodevalancheSessionJti({ userId: "node-user", jti: "a", expiresAt: FUTURE }), true);
    const onDisk = JSON.parse(fs.readFileSync(mirror, "utf8"));
    shellWrites(mirror, { ...onDisk.revocations, "shell-user:z": FUTURE_MS });
    assert.equal(revokeCodevalancheSessionJti({ userId: "node-user", jti: "b", expiresAt: FUTURE }), true);
    const written = JSON.parse(fs.readFileSync(mirror, "utf8"));
    assert.equal(written.revocations["shell-user:z"], FUTURE_MS);
  });
});

test("the shell's integrity watermark is adopted for checks and issuance", () => {
  withUserDataDir((mirror) => {
    const issuedBefore = Date.now() - 1000;
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "u", jti: "j", issuedAtMs: issuedBefore }), false);
    const watermark = Date.now();
    shellWrites(mirror, {}, watermark);
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "u", jti: "j", issuedAtMs: issuedBefore }), true);
    assert.ok(nextCodevalancheSessionIssuedAtMs(watermark - 5) > watermark);
  });
});

test("a mirror that no longer parses is not absorbed: the in-memory view stays", () => {
  withUserDataDir((mirror) => {
    assert.equal(revokeCodevalancheSessionJti({ userId: "node-user", jti: "a", expiresAt: FUTURE }), true);
    fs.writeFileSync(mirror, "{broken");
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "node-user", jti: "a", issuedAtMs: Date.now() }), true);
    assert.equal(isCodevalancheSessionJtiRevoked({ userId: "other", jti: "x", issuedAtMs: Date.now() }), false);
  });
});

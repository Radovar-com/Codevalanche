import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resetCodevalancheSessionRevocationsForTesting } from "../../lib/codevalanche/session/sessionRevocation.ts";
import {
  revokeCodevalancheSessionToken,
  signCodevalancheSession,
  verifyCodevalancheSession,
  verifyCodevalancheSessionSync,
} from "../../lib/codevalanche/session/sessionCrypto.ts";

// CV-005: a legacy two-part token (bare claims, no JTI) can never be revoked,
// so it is refused at the gate; the current envelope keeps working and stays
// revocable.

const SECRET = "cv005-legacy-token-test-session-secret-".padEnd(64, "0");

async function withSessionStore<T>(run: () => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-cv005-"));
  const previous = { dir: process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, secret: process.env.CODEVALANCHE_SESSION_SECRET };
  process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = dir;
  process.env.CODEVALANCHE_SESSION_SECRET = SECRET;
  resetCodevalancheSessionRevocationsForTesting();
  try {
    return await run();
  } finally {
    for (const [key, value] of [["CODEVALANCHE_DESKTOP_USER_DATA_DIR", previous.dir], ["CODEVALANCHE_SESSION_SECRET", previous.secret]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetCodevalancheSessionRevocationsForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const claims = () => ({
  tenantId: "local-dev",
  userId: "local-user",
  displayName: "Local Codevalanche",
  email: null,
  avatarUrl: null,
  groups: [],
  provider: "codevalanche-desktop",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  source: "local-dev",
  sourceVersion: null,
});

function signRaw(payloadObject: unknown): string {
  const payload = Buffer.from(JSON.stringify(payloadObject)).toString("base64url");
  return `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;
}

test("CV-005: a correctly signed legacy token without a JTI is refused at the gate", async () => {
  await withSessionStore(async () => {
    const legacy = signRaw(claims());
    assert.equal(await verifyCodevalancheSession(legacy), null);
    assert.equal(verifyCodevalancheSessionSync(legacy), null);
    // An envelope with an empty or missing JTI is the same legacy shape.
    assert.equal(verifyCodevalancheSessionSync(signRaw({ claims: claims(), jti: "", issuedAtMs: Date.now() })), null);
    assert.equal(verifyCodevalancheSessionSync(signRaw({ claims: claims(), issuedAtMs: Date.now() })), null);
    // Nothing live is left to revoke, so sign-out reports success instead of a stuck failure.
    assert.equal(revokeCodevalancheSessionToken(legacy), true);
  });
});

test("CV-005: the current envelope still verifies and is revocable", async () => {
  await withSessionStore(async () => {
    const token = await signCodevalancheSession(claims());
    assert.equal((await verifyCodevalancheSession(token))?.userId, "local-user");
    const handMinted = signRaw({ claims: claims(), jti: "c3c9f4f2-0f0b-4c55-9a43-0d6c2f6b7a11", issuedAtMs: Date.now() });
    assert.equal(verifyCodevalancheSessionSync(handMinted)?.tenantId, "local-dev", "the shell's and the bridge's envelope shape still verifies");
    assert.equal(revokeCodevalancheSessionToken(token), true);
    assert.equal(await verifyCodevalancheSession(token), null);
  });
});

#!/usr/bin/env node
// Generates the Sign in with Apple client secret: an ES256 JWT signed with the
// operator's Apple private key (.p8). Apple caps validity at 6 months, so the
// secret must be regenerated periodically. The tool prints ONLY the derived
// JWT (that is its purpose); the private key never leaves the given path.
//
// Usage:
//   node scripts/generate-apple-client-secret.mjs \
//     --key AuthKey_ABC123.p8 --team-id 1A2B3C4D5E \
//     --key-id ABC123DEFG --client-id com.radovar.codevalanche.web [--days 180]
import crypto from "node:crypto";
import fs from "node:fs";

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= process.argv.length) return null;
  return process.argv[index + 1];
}

const keyPath = argValue("key");
const teamId = argValue("team-id");
const keyId = argValue("key-id");
const clientId = argValue("client-id");
const days = Number(argValue("days") ?? "180");

if (!keyPath || !teamId || !keyId || !clientId) {
  console.error(
    "usage: node scripts/generate-apple-client-secret.mjs --key <AuthKey.p8> "
    + "--team-id <team> --key-id <kid> --client-id <services-id> [--days 180]",
  );
  process.exit(2);
}
if (!Number.isFinite(days) || days <= 0 || days > 180) {
  console.error("generate-apple-client-secret: --days must be 1..180 (Apple caps the secret at 6 months)");
  process.exit(2);
}

let privateKey;
try {
  privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, "utf8"));
} catch (error) {
  console.error(`generate-apple-client-secret: could not load the private key: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(3);
}
if (privateKey.asymmetricKeyType !== "ec") {
  console.error("generate-apple-client-secret: the Apple key must be an EC (ES256) .p8 key");
  process.exit(3);
}

const b64url = (value) => Buffer.from(value).toString("base64url");
const nowSeconds = Math.floor(Date.now() / 1000);
const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
const payload = b64url(JSON.stringify({
  iss: teamId,
  iat: nowSeconds,
  exp: nowSeconds + days * 24 * 60 * 60,
  aud: "https://appleid.apple.com",
  sub: clientId,
}));
const signature = crypto
  .sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  })
  .toString("base64url");

process.stdout.write(`${header}.${payload}.${signature}\n`);
console.error(`expires: ${new Date((nowSeconds + days * 86400) * 1000).toISOString()} (regenerate before then)`);

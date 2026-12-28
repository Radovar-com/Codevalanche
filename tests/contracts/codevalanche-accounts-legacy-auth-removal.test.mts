import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const RUNTIME_ROOTS = ["app", "lib", "desktop", "scripts"];
const RUNTIME_EXTENSIONS = new Set([".ts", ".tsx", ".cjs", ".mjs", ".mts", ".js"]);
// The artifact secret scanner references the forbidden string on purpose — it
// is the tool that bans it from packaged builds.
const EXEMPT_FILES = new Set([path.join("scripts", "verify-codevalanche-accounts-artifact.mjs")]);

function* walkRuntimeFiles(root: string): Generator<string> {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name.startsWith(".")) continue;
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walkRuntimeFiles(fullPath);
    } else if (RUNTIME_EXTENSIONS.has(path.extname(entry.name))) {
      yield fullPath;
    }
  }
}

test("legacy demo and Google-direct auth routes are gone", () => {
  for (const removed of [
    path.join("app", "api", "codevalanche", "auth", "email"),
    path.join("app", "api", "codevalanche", "auth", "phone"),
    path.join("app", "api", "codevalanche", "auth", "google"),
    path.join("lib", "codevalanche", "session", "loginStore.ts"),
  ]) {
    assert.equal(fs.existsSync(path.join(process.cwd(), removed)), false, `${removed} must not exist`);
  }
});

test("no runtime code references the legacy Google secret or demo dev-mode flag", () => {
  const offenders: string[] = [];
  for (const root of RUNTIME_ROOTS) {
    for (const file of walkRuntimeFiles(path.join(process.cwd(), root))) {
      const relativePath = path.relative(process.cwd(), file);
      if (EXEMPT_FILES.has(relativePath)) continue;
      const content = fs.readFileSync(file, "utf8");
      if (content.includes("GOOGLE_CLIENT_SECRET") || content.includes("CODEVALANCHE_AUTH_DEV_MODE")) {
        offenders.push(relativePath);
      }
    }
  }
  assert.deepEqual(offenders, [], "runtime code must not reference removed auth surfaces");
});

test("the identity source vocabulary no longer contains the removed demo sources", () => {
  // The names the app admits, and the list its screens are typed with.
  const names = (file: string, from: string, to: string) => {
    const source = fs.readFileSync(file, "utf8");
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `${file} no longer has the list this test reads`);
    return [...source.slice(start, end).replace(/\/\/.*$/gm, "").matchAll(/"([^"]+)"/g)].map(match => match[1]);
  };
  const admitted = names("desktop/src-tauri/src/proxy/http_ingress/session.rs", "pub fn name(self)", "pub struct AdmittedSession");
  const typed = names("lib/codevalanche/session/sessionTypes.ts", "export type IdentityClaimsSource =", "\n\n");
  assert.ok(admitted.includes("supabase-account") && typed.includes("supabase-account"));
  for (const removed of ["google-oauth", "dev-phone", "dev-email"]) {
    assert.equal([...admitted, ...typed].includes(removed), false, `${removed} must be gone from the session sources`);
  }
});

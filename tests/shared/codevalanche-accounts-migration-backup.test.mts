import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CODEVALANCHE_ACCOUNTS_BACKUP_SPACE_FLOOR_BYTES,
  CODEVALANCHE_ACCOUNTS_EMPTINESS_PROBE_SQL,
  CODEVALANCHE_ACCOUNTS_PENDING_SWEEP_MIN_AGE_MS,
  CodevalancheAccountsMigrationBackupRefusal,
  interpretCodevalancheAccountsEmptinessProbeRows,
  probeCodevalancheAccountsDatabaseEmptiness,
  sweepCodevalancheAccountsMigrationBackupPending,
  captureCodevalancheAccountsMigrationBackup,
  migrateCodevalancheAccountsWithBackup,
  clearCodevalancheAccountsMigrationIntent,
  computeCodevalancheAccountsBackupRequiredBytes,
  getCodevalancheAccountsMigrationIntentPath,
  listCodevalancheAccountsMigrationBackups,
  planCodevalancheAccountsMigrationBackup,
  probeCodevalancheAccountsBackupFreeBytes,
  pruneCodevalancheAccountsMigrationBackups,
  readCodevalancheAccountsMigrationIntent,
  recordCodevalancheAccountsMigrationApplied,
  resolveCodevalancheAccountsMigrationResumePlan,
  restoreCodevalancheAccountsMigrationBackup,
  verifyCodevalancheAccountsMigrationBackup,
  writeCodevalancheAccountsMigrationIntent,
  type CodevalancheAccountsMigrationIntent,
} from "../../lib/codevalanche/accounts/migrationBackup.ts";
import {
  computeCodevalancheAccountsMigrationChecksum,
  runCodevalancheAccountsMigrations,
} from "../../lib/codevalanche/accounts/migrationRunner.ts";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function tempRoot(label: string): Promise<string> {
  return await fsp.mkdtemp(path.join(os.tmpdir(), `codevalanche-accounts-${label}-`));
}

/** A dump body big enough to span multiple stream chunks. */
function dumpBody(seed: string): string {
  return `-- codevalanche accounts dump ${seed}\n${`INSERT INTO app_user VALUES ('${seed}');\n`.repeat(4000)}`;
}

async function captureFixture(input: {
  backupRoot: string;
  seed: string;
  recordedMigrations?: string[];
  createdAt?: string;
}) {
  const body = dumpBody(input.seed);
  const result = await captureCodevalancheAccountsMigrationBackup({
    backupRoot: input.backupRoot,
    databaseLabel: "creator_accounts@local",
    recordedMigrations: input.recordedMigrations ?? ["0001_accounts_core.sql"],
    estimatedDumpBytes: Buffer.byteLength(body),
    freeBytes: Number.MAX_SAFE_INTEGER,
    now: input.createdAt ? () => new Date(input.createdAt!) : undefined,
    capture: async (dumpPath) => {
      await fsp.writeFile(dumpPath, body, "utf8");
    },
  });
  return { result, body };
}

function canonicalizeFixture(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeFixture);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, nested]) => [key, canonicalizeFixture(nested)]),
  );
}

function hashCanonicalFixture(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeFixture(value)), "utf8")
    .digest("hex");
}

// ---------------------------------------------------------------------------
// 1. Backup -> restore round-trips CONTENT into a fresh location.
// ---------------------------------------------------------------------------

test("a backup restores into a fresh location with byte-identical content", async (t) => {
  const root = await tempRoot("roundtrip");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  const { result, body } = await captureFixture({ backupRoot, seed: "alpha" });
  assert.match(result.backupId, /^cambk_[a-f0-9]{32}$/);
  assert.equal(result.manifest.schemaVersion, "0001_accounts_core.sql");
  assert.equal(result.manifest.bytes, Buffer.byteLength(body));

  // The restore target is somewhere the capture never touched.
  const destination = path.join(root, "fresh", "restored.sql");
  const restored = await restoreCodevalancheAccountsMigrationBackup({
    backupRoot,
    backupId: result.backupId,
    destinationPath: destination,
  });

  const restoredBytes = await fsp.readFile(destination);
  assert.equal(
    restoredBytes.equals(Buffer.from(body, "utf8")),
    true,
    "restored file must be byte-identical to the captured content, not merely present",
  );
  assert.equal(restored.sha256, createHash("sha256").update(body, "utf8").digest("hex"));
  assert.equal(restored.bytes, Buffer.byteLength(body));

  // A second restore into the same place refuses rather than overwriting.
  await assert.rejects(
    restoreCodevalancheAccountsMigrationBackup({
      backupRoot,
      backupId: result.backupId,
      destinationPath: destination,
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "restore_destination_occupied",
  );
});

test("a pre-rename backup manifest remains listable, verifiable, and restorable", async (t) => {
  const root = await tempRoot("legacy-backup-format");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  const { result, body } = await captureFixture({ backupRoot, seed: "legacy-backup" });
  const manifestPath = path.join(backupRoot, result.backupId, "manifest.json");
  const legacyManifest = {
    ...result.manifest,
    format: "creator-accounts-migration-backup/v1",
  };
  const { manifestSha256: _oldSeal, ...legacyUnsigned } = legacyManifest;
  await fsp.writeFile(
    manifestPath,
    `${JSON.stringify({
      ...legacyUnsigned,
      manifestSha256: hashCanonicalFixture(legacyUnsigned),
    }, null, 2)}\n`,
    "utf8",
  );

  const listed = await listCodevalancheAccountsMigrationBackups(backupRoot);
  assert.deepEqual(listed.map((entry) => entry.backupId), [result.backupId]);
  const verified = await verifyCodevalancheAccountsMigrationBackup({
    backupRoot,
    backupId: result.backupId,
  });
  assert.equal(verified.format, "codevalanche-accounts-migration-backup/v1");

  const destinationPath = path.join(root, "legacy-restored.sql");
  await restoreCodevalancheAccountsMigrationBackup({
    backupRoot,
    backupId: result.backupId,
    destinationPath,
  });
  assert.equal(await fsp.readFile(destinationPath, "utf8"), body);
});

// ---------------------------------------------------------------------------
// 2. Insufficient space refuses BEFORE anything is written.
// ---------------------------------------------------------------------------

test("insufficient space refuses before a single byte or directory is created", async (t) => {
  const root = await tempRoot("space");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  await assert.rejects(
    captureCodevalancheAccountsMigrationBackup({
      backupRoot,
      databaseLabel: "creator_accounts@local",
      recordedMigrations: [],
      estimatedDumpBytes: 10 * 1024 * 1024,
      freeBytes: 1024,
      capture: async () => {
        throw new Error("capture must never run when space was refused");
      },
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "backup_insufficient_space",
  );
  assert.equal(fs.existsSync(backupRoot), false, "refusal must leave the filesystem untouched");

  // The requirement carries headroom for the migration itself, not just the dump.
  assert.ok(
    computeCodevalancheAccountsBackupRequiredBytes(1024 * 1024 * 1024) > 1024 * 1024 * 1024,
    "required space must exceed the raw dump size",
  );
  assert.equal(
    computeCodevalancheAccountsBackupRequiredBytes(0),
    CODEVALANCHE_ACCOUNTS_BACKUP_SPACE_FLOOR_BYTES,
    "a tiny database still requires the floor",
  );

  // The real probe is exercised, not only the injected number.
  const free = await probeCodevalancheAccountsBackupFreeBytes(path.join(root, "does", "not", "exist"));
  assert.ok(free > 0, "free-space probe must read the nearest existing ancestor");
  await assert.rejects(
    planCodevalancheAccountsMigrationBackup({
      backupRoot: path.join(root, "backups"),
      estimatedDumpBytes: Number.MAX_SAFE_INTEGER / 4,
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "backup_insufficient_space",
  );
});

// ---------------------------------------------------------------------------
// 3. A corrupted backup refuses instead of restoring garbage.
// ---------------------------------------------------------------------------

test("a tampered dump or manifest refuses and writes nothing to the destination", async (t) => {
  const root = await tempRoot("corrupt");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  const { result } = await captureFixture({ backupRoot, seed: "beta" });
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: result.backupId });

  // Flip one byte in the middle of the dump: same length, different content.
  const dumpPath = path.join(backupRoot, result.backupId, "dump.sql");
  const bytes = await fsp.readFile(dumpPath);
  bytes[Math.floor(bytes.length / 2)] ^= 0x20;
  await fsp.writeFile(dumpPath, bytes);

  const destination = path.join(root, "fresh", "restored.sql");
  await assert.rejects(
    restoreCodevalancheAccountsMigrationBackup({
      backupRoot,
      backupId: result.backupId,
      destinationPath: destination,
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "backup_digest_mismatch",
  );
  assert.equal(fs.existsSync(destination), false, "a corrupt backup must not reach the destination");

  // A hand-edited manifest cannot re-bless the tampered dump.
  const manifestPath = path.join(backupRoot, result.backupId, "manifest.json");
  const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
  manifest.sha256 = createHash("sha256").update(bytes).digest("hex");
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  await assert.rejects(
    verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: result.backupId }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "backup_manifest_invalid",
  );
  assert.deepEqual(
    (await listCodevalancheAccountsMigrationBackups(backupRoot)).map((entry) => entry.backupId),
    [],
    "a backup with a broken seal is not listed as restorable",
  );
});

test("a failed or empty capture publishes nothing", async (t) => {
  const root = await tempRoot("capture-fail");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  await assert.rejects(
    captureCodevalancheAccountsMigrationBackup({
      backupRoot,
      databaseLabel: "creator_accounts@local",
      recordedMigrations: [],
      estimatedDumpBytes: 1024,
      freeBytes: Number.MAX_SAFE_INTEGER,
      capture: async () => {
        throw new Error("pg_dump exited 1");
      },
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "backup_capture_failed",
  );
  await assert.rejects(
    captureCodevalancheAccountsMigrationBackup({
      backupRoot,
      databaseLabel: "creator_accounts@local",
      recordedMigrations: [],
      estimatedDumpBytes: 1024,
      freeBytes: Number.MAX_SAFE_INTEGER,
      capture: async (dumpPath) => {
        await fsp.writeFile(dumpPath, "", "utf8");
      },
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal && error.code === "backup_empty",
  );
  assert.deepEqual(await listCodevalancheAccountsMigrationBackups(backupRoot), []);
  assert.deepEqual(
    (await fsp.readdir(backupRoot)).filter((entry) => !entry.startsWith(".pending-")),
    [],
    "no published backup may survive a failed capture",
  );
});

// ---------------------------------------------------------------------------
// 4. Retention prunes, and never prunes the only copy.
// ---------------------------------------------------------------------------

test("retention prunes the oldest backups and never removes the only copy", async (t) => {
  const root = await tempRoot("retention");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  const first = await captureFixture({ backupRoot, seed: "one", createdAt: "2026-08-01T00:00:00.000Z" });
  const second = await captureFixture({ backupRoot, seed: "two", createdAt: "2026-08-02T00:00:00.000Z" });
  const third = await captureFixture({ backupRoot, seed: "three", createdAt: "2026-08-03T00:00:00.000Z" });

  const pruned = await pruneCodevalancheAccountsMigrationBackups({ backupRoot, keep: 2 });
  assert.deepEqual(pruned.pruned, [first.result.backupId], "retention must actually delete");
  assert.deepEqual(pruned.kept, [second.result.backupId, third.result.backupId]);
  assert.equal(fs.existsSync(path.join(backupRoot, first.result.backupId)), false);
  // The survivors are still restorable, not merely still on disk.
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: third.result.backupId });

  // Down to one copy, retention becomes a no-op no matter what is asked for.
  await pruneCodevalancheAccountsMigrationBackups({ backupRoot, keep: 1 });
  const onlyLeft = await listCodevalancheAccountsMigrationBackups(backupRoot);
  assert.deepEqual(onlyLeft.map((entry) => entry.backupId), [third.result.backupId]);
  const noop = await pruneCodevalancheAccountsMigrationBackups({ backupRoot, keep: 1 });
  assert.deepEqual(noop.pruned, [], "the only copy is never pruned");
  assert.equal(fs.existsSync(path.join(backupRoot, third.result.backupId)), true);

  await assert.rejects(
    pruneCodevalancheAccountsMigrationBackups({ backupRoot, keep: 0 }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "retention_keep_invalid",
    "keep=0 would leave zero copies and must refuse",
  );
  assert.equal(fs.existsSync(path.join(backupRoot, third.result.backupId)), true);
  assert.equal(second.result.backupId !== third.result.backupId, true);
});

// ---------------------------------------------------------------------------
// 5. An interrupted migration leaves a recorded, resumable intent.
// ---------------------------------------------------------------------------

const migrationNames = ["0001_a.sql", "0002_b.sql", "0003_c.sql"];

function fakeClient(failOn?: string) {
  const calls: string[] = [];
  return {
    calls,
    async query(text: string) {
      calls.push(text);
      if (/SELECT name, checksum FROM schema_migrations/.test(text)) {
        return { rows: [] as Array<Record<string, unknown>>, rowCount: 0 };
      }
      if (failOn && text.includes(failOn)) throw new Error(`simulated failure in ${failOn}`);
      return { rows: [] as Array<Record<string, unknown>>, rowCount: 0 };
    },
  };
}

async function seedIntent(backupRoot: string, backupId: string, backupSha256: string) {
  const intent: CodevalancheAccountsMigrationIntent = {
    format: "codevalanche-accounts-migration-intent/v1",
    status: "in-flight",
    backupId,
    backupSha256,
    fromSchemaVersion: "0000_empty",
    pending: [...migrationNames],
    applied: [],
    createdAt: new Date().toISOString(),
  };
  await writeCodevalancheAccountsMigrationIntent({ backupRoot, intent });
}

test("a pre-rename migration intent remains resumable", async (t) => {
  const root = await tempRoot("legacy-intent-format");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  const { result } = await captureFixture({ backupRoot, seed: "legacy-intent", recordedMigrations: [] });
  await fsp.writeFile(
    getCodevalancheAccountsMigrationIntentPath(backupRoot),
    `${JSON.stringify({
      format: "creator-accounts-migration-intent/v1",
      status: "in-flight",
      backupId: result.backupId,
      backupSha256: result.manifest.sha256,
      fromSchemaVersion: "0000_empty",
      pending: migrationNames,
      applied: [migrationNames[0]],
      createdAt: "2026-09-01T00:00:00.000Z",
    }, null, 2)}\n`,
    "utf8",
  );

  const read = await readCodevalancheAccountsMigrationIntent(backupRoot);
  assert.equal(read.status, "present");
  if (read.status !== "present") throw new Error("legacy intent was not recovered");
  assert.equal(read.intent.format, "codevalanche-accounts-migration-intent/v1");
  assert.deepEqual(
    resolveCodevalancheAccountsMigrationResumePlan({ intent: read.intent, migrationNames }).remaining,
    ["0002_b.sql", "0003_c.sql"],
  );
});

test("a migration that fails midway leaves a resumable intent naming exactly what landed", async (t) => {
  const root = await tempRoot("resume");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  const { result } = await captureFixture({ backupRoot, seed: "resume", recordedMigrations: [] });
  await seedIntent(backupRoot, result.backupId, result.manifest.sha256);

  const client = fakeClient("BODY_0002");
  await assert.rejects(
    runCodevalancheAccountsMigrations({
      client,
      migrations: [
        { name: "0001_a.sql", sql: "BODY_0001" },
        { name: "0002_b.sql", sql: "BODY_0002" },
        { name: "0003_c.sql", sql: "BODY_0003" },
      ],
      onMigrationApplied: async (name) => {
        await recordCodevalancheAccountsMigrationApplied({ backupRoot, name });
      },
    }),
    /simulated failure/,
  );

  const read = await readCodevalancheAccountsMigrationIntent(backupRoot);
  assert.equal(read.status, "present");
  if (read.status !== "present") throw new Error("unreachable");
  assert.equal(read.intent.status, "in-flight", "an interrupted run is not 'applied'");
  assert.deepEqual(read.intent.applied, ["0001_a.sql"]);
  assert.equal(read.intent.backupId, result.backupId);

  const resume = resolveCodevalancheAccountsMigrationResumePlan({
    intent: read.intent,
    migrationNames,
  });
  assert.deepEqual(resume.remaining, ["0002_b.sql", "0003_c.sql"]);
  assert.equal(resume.complete, false);

  // The backup named by the intent is still restorable, so the operator can go
  // either direction: forward by resuming, or back by restoring.
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: read.intent.backupId });

  // A completed run clears the ledger.
  const ok = fakeClient();
  await runCodevalancheAccountsMigrations({
    client: ok,
    migrations: [
      { name: "0002_b.sql", sql: "BODY_0002" },
      { name: "0003_c.sql", sql: "BODY_0003" },
    ],
    onMigrationApplied: async (name) => {
      await recordCodevalancheAccountsMigrationApplied({ backupRoot, name });
    },
  });
  const finished = await readCodevalancheAccountsMigrationIntent(backupRoot);
  assert.equal(finished.status === "present" && finished.intent.status, "applied");
  await clearCodevalancheAccountsMigrationIntent(backupRoot);
  assert.deepEqual(await readCodevalancheAccountsMigrationIntent(backupRoot), { status: "absent" });
});

test("a corrupt intent reads as unfinished, and a diverged ledger refuses", async (t) => {
  const root = await tempRoot("intent-guard");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  const { result } = await captureFixture({ backupRoot, seed: "guard", recordedMigrations: [] });
  await seedIntent(backupRoot, result.backupId, result.manifest.sha256);

  const read = await readCodevalancheAccountsMigrationIntent(backupRoot);
  assert.equal(read.status, "present");
  if (read.status !== "present") throw new Error("unreachable");
  await assert.rejects(
    async () =>
      resolveCodevalancheAccountsMigrationResumePlan({
        intent: read.intent,
        migrationNames: ["0001_a.sql", "0002_RENAMED.sql", "0003_c.sql"],
      }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "migration_intent_diverged",
  );
  await assert.rejects(
    recordCodevalancheAccountsMigrationApplied({ backupRoot, name: "0003_c.sql" }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "migration_intent_diverged",
    "recording a migration out of order must refuse",
  );

  await fsp.writeFile(getCodevalancheAccountsMigrationIntentPath(backupRoot), "{ not json", "utf8");
  assert.deepEqual(await readCodevalancheAccountsMigrationIntent(backupRoot), { status: "corrupt" });
  await assert.rejects(
    recordCodevalancheAccountsMigrationApplied({ backupRoot, name: "0001_a.sql" }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "migration_intent_corrupt",
  );
});

// ---------------------------------------------------------------------------
// 6. A real process death, not a simulated one.
// ---------------------------------------------------------------------------

test("killing the process mid-migration leaves the ledger naming what committed", async (t) => {
  const root = await tempRoot("kill");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  const { result } = await captureFixture({ backupRoot, seed: "kill", recordedMigrations: [] });
  await seedIntent(backupRoot, result.backupId, result.manifest.sha256);

  const runnerUrl = pathToFileURL(
    path.join(repoRoot, "lib", "codevalanche", "accounts", "migrationRunner.ts"),
  ).href;
  const backupUrl = pathToFileURL(
    path.join(repoRoot, "lib", "codevalanche", "accounts", "migrationBackup.ts"),
  ).href;
  const childPath = path.join(root, "child.mts");
  await fsp.writeFile(
    childPath,
    [
      `import { runCodevalancheAccountsMigrations } from ${JSON.stringify(runnerUrl)}`,
      `import { recordCodevalancheAccountsMigrationApplied } from ${JSON.stringify(backupUrl)}`,
      `const backupRoot = ${JSON.stringify(backupRoot)}`,
      "const client = {",
      "  async query(text) {",
      "    if (/SELECT name, checksum FROM schema_migrations/.test(text)) return { rows: [], rowCount: 0 }",
      "    if (text.includes('BODY_0002')) await new Promise(() => {})",
      "    return { rows: [], rowCount: 0 }",
      "  },",
      "}",
      "await runCodevalancheAccountsMigrations({",
      "  client,",
      "  migrations: [",
      "    { name: '0001_a.sql', sql: 'BODY_0001' },",
      "    { name: '0002_b.sql', sql: 'BODY_0002' },",
      "  ],",
      "  onMigrationApplied: async (name) => {",
      "    await recordCodevalancheAccountsMigrationApplied({ backupRoot, name })",
      "    process.stdout.write('COMMITTED:' + name + '\\n')",
      "  },",
      "})",
    ].join("\n"),
    "utf8",
  );

  const child = spawn(process.execPath, ["--experimental-strip-types", childPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const killed = await new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("child never reported a commit"));
    }, 30_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (chunk.includes("COMMITTED:0001_a.sql")) {
        clearTimeout(timer);
        child.kill("SIGKILL");
        resolve(true);
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  await new Promise<void>((resolve) => child.on("exit", () => resolve()));
  assert.equal(killed, true);

  const read = await readCodevalancheAccountsMigrationIntent(backupRoot);
  assert.equal(read.status, "present", "process death must leave a readable ledger, not a half-state");
  if (read.status !== "present") throw new Error("unreachable");
  assert.deepEqual(read.intent.applied, ["0001_a.sql"]);
  assert.equal(read.intent.status, "in-flight");
  assert.deepEqual(
    resolveCodevalancheAccountsMigrationResumePlan({
      intent: read.intent,
      migrationNames,
    }).remaining,
    ["0002_b.sql", "0003_c.sql"],
  );
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: read.intent.backupId });
});

// ---------------------------------------------------------------------------
// 7. Backup BEFORE migrate — the ordering, proven rather than asserted.
// ---------------------------------------------------------------------------

const guardedMigrations = [
  { name: "0001_a.sql", sql: "BODY_0001" },
  { name: "0002_b.sql", sql: "BODY_0002" },
];

/**
 * A client that reports exactly the migrations the caller claims are recorded,
 * so the runner's own skip decision and the ledger's applied prefix are driven
 * by one truth rather than two.
 */
function ddlSpy(recorded: string[] = [], options: { userRelations?: unknown } = {}) {
  const ddl: string[] = [];
  const emptinessProbes: string[] = [];
  const rows = recorded.map((name) => ({
    name,
    checksum: computeCodevalancheAccountsMigrationChecksum(
      guardedMigrations.find((migration) => migration.name === name)!.sql,
    ),
  }));
  return {
    ddl,
    emptinessProbes,
    async query(text: string) {
      if (/^BODY_/.test(text.trim())) ddl.push(text.trim());
      if (/SELECT name, checksum FROM schema_migrations/.test(text)) {
        return { rows: rows as Array<Record<string, unknown>>, rowCount: rows.length };
      }
      if (text === CODEVALANCHE_ACCOUNTS_EMPTINESS_PROBE_SQL) {
        emptinessProbes.push(text);
        // bigint arrives from node-postgres as a string, as it does live.
        const relations = options.userRelations ?? "0";
        return {
          rows: [{ user_relations: relations }] as Array<Record<string, unknown>>,
          rowCount: 1,
        };
      }
      return { rows: [] as Array<Record<string, unknown>>, rowCount: 0 };
    },
  };
}

test("no migration SQL runs until a backup exists and has been read back", async (t) => {
  const root = await tempRoot("ordering");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  // Capture fails: the sequence must stop before the first DDL statement.
  const failing = ddlSpy(["0001_a.sql"]);
  await assert.rejects(
    migrateCodevalancheAccountsWithBackup({
      backupRoot,
      client: failing,
      migrations: guardedMigrations,
      recordedMigrations: ["0001_a.sql"],
      databaseLabel: "creator_accounts",
      estimatedDumpBytes: 4096,
      keep: 3,
      freeBytes: Number.MAX_SAFE_INTEGER,
      capture: async () => {
        throw new Error("pg_dump not found");
      },
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "backup_capture_failed",
  );
  assert.deepEqual(failing.ddl, [], "a failed backup must leave the schema untouched");
  assert.deepEqual(await listCodevalancheAccountsMigrationBackups(backupRoot), []);
  assert.deepEqual(await readCodevalancheAccountsMigrationIntent(backupRoot), { status: "absent" });

  // No space: same refusal, and the backup root is never even created.
  const starved = ddlSpy(["0001_a.sql"]);
  await assert.rejects(
    migrateCodevalancheAccountsWithBackup({
      backupRoot: path.join(root, "starved"),
      client: starved,
      migrations: guardedMigrations,
      recordedMigrations: ["0001_a.sql"],
      databaseLabel: "creator_accounts",
      estimatedDumpBytes: 4096,
      keep: 3,
      freeBytes: 1,
      capture: async () => {
        throw new Error("capture must not run");
      },
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "backup_insufficient_space",
  );
  assert.deepEqual(starved.ddl, []);
  assert.equal(fs.existsSync(path.join(root, "starved")), false);

  // Happy path: backup lands, DDL runs, ledger is cleared.
  const ok = ddlSpy(["0001_a.sql"]);
  const result = await migrateCodevalancheAccountsWithBackup({
    backupRoot,
    client: ok,
    migrations: guardedMigrations,
    recordedMigrations: ["0001_a.sql"],
    databaseLabel: "creator_accounts",
    estimatedDumpBytes: 4096,
    keep: 3,
    freeBytes: Number.MAX_SAFE_INTEGER,
    capture: async (dumpPath) => {
      await fsp.writeFile(dumpPath, dumpBody("guarded"), "utf8");
    },
  });
  assert.deepEqual(ok.ddl, ["BODY_0002"], "only the pending migration runs");
  assert.deepEqual(result.applied, ["0002_b.sql"]);
  assert.ok(result.backupId);
  assert.deepEqual(result.retainedBackups, [result.backupId]);
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: result.backupId! });
  assert.deepEqual(
    await readCodevalancheAccountsMigrationIntent(backupRoot),
    { status: "absent" },
    "a completed migration leaves no intent behind",
  );
});

test("an unreadable intent refuses before any migration SQL is issued", async (t) => {
  const root = await tempRoot("ordering-intent");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  await fsp.mkdir(backupRoot, { recursive: true });
  await fsp.writeFile(getCodevalancheAccountsMigrationIntentPath(backupRoot), "{{{", "utf8");

  const client = ddlSpy(["0001_a.sql"]);
  await assert.rejects(
    migrateCodevalancheAccountsWithBackup({
      backupRoot,
      client,
      migrations: guardedMigrations,
      recordedMigrations: ["0001_a.sql"],
      databaseLabel: "creator_accounts",
      estimatedDumpBytes: 4096,
      keep: 3,
      freeBytes: Number.MAX_SAFE_INTEGER,
      capture: async () => {
        throw new Error("capture must not run");
      },
    }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "migration_intent_corrupt",
  );
  assert.deepEqual(client.ddl, []);
});

test("a database with no schema_migrations relation migrates without a backup, and says so", async (t) => {
  const root = await tempRoot("fresh");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  const client = ddlSpy();
  const result = await migrateCodevalancheAccountsWithBackup({
    backupRoot,
    client,
    migrations: guardedMigrations,
    recordedMigrations: null,
    databaseLabel: "creator_accounts",
    estimatedDumpBytes: 0,
    keep: 3,
    capture: async () => {
      throw new Error("a fresh database has nothing to back up");
    },
  });
  assert.deepEqual(client.ddl, ["BODY_0001", "BODY_0002"]);
  assert.equal(result.backupId, null);
  assert.equal(result.backupSkippedReason, "fresh_database_nothing_to_lose");
  // The skip is only legal because a probe OBSERVED an empty database.
  assert.deepEqual(result.emptinessProbe, { empty: true, userRelations: 0 });
  assert.equal(client.emptinessProbes.length, 1, "the skip must be backed by a probe");
  assert.equal(fs.existsSync(backupRoot), false, "a skipped backup creates nothing");
});

test("retention refuses when every backup it would keep is unrestorable", async (t) => {
  const root = await tempRoot("retention-corrupt");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  const good = await captureFixture({ backupRoot, seed: "good", createdAt: "2026-08-01T00:00:00.000Z" });
  const rotten = await captureFixture({ backupRoot, seed: "rotten", createdAt: "2026-08-02T00:00:00.000Z" });

  // The NEWEST copy is silently damaged; a count-only retention would keep it
  // and delete the last good one.
  const rottenDump = path.join(backupRoot, rotten.result.backupId, "dump.sql");
  const bytes = await fsp.readFile(rottenDump);
  bytes[10] ^= 0x40;
  await fsp.writeFile(rottenDump, bytes);

  await assert.rejects(
    pruneCodevalancheAccountsMigrationBackups({ backupRoot, keep: 1 }),
    (error: unknown) =>
      error instanceof CodevalancheAccountsMigrationBackupRefusal
      && error.code === "retention_would_remove_only_copy",
  );
  assert.equal(
    fs.existsSync(path.join(backupRoot, good.result.backupId)),
    true,
    "the last restorable copy must survive a retention pass",
  );
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: good.result.backupId });
});

// ---------------------------------------------------------------------------
// 9. The emptiness check cannot be fooled.
//
// "Fresh database, nothing to lose" is the one branch that skips the backup
// entirely, so it is the branch an attacker probes. An empty schema_migrations
// ledger is NOT evidence of an empty database: a DELETE, a data-only restore or
// a botched manual repair all produce exactly that shape.
// ---------------------------------------------------------------------------

test("an emptied ledger cannot talk the migrator out of a backup", async (t) => {
  const root = await tempRoot("emptiness-lie");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  // The ledger says "no migrations recorded". The database says "42 relations".
  const client = ddlSpy([], { userRelations: "42" });
  let captured = false;
  const result = await migrateCodevalancheAccountsWithBackup({
    backupRoot,
    client,
    migrations: guardedMigrations,
    recordedMigrations: [],
    databaseLabel: "creator_accounts",
    estimatedDumpBytes: 4096,
    keep: 3,
    freeBytes: Number.MAX_SAFE_INTEGER,
    capture: async (dumpPath) => {
      captured = true;
      await fsp.writeFile(dumpPath, dumpBody("not-actually-fresh"), "utf8");
    },
  });

  assert.equal(captured, true, "a populated database must be backed up even with an empty ledger");
  assert.ok(result.backupId, "the run must name the backup it took");
  assert.equal(result.backupSkippedReason, null);
  assert.deepEqual(result.emptinessProbe, { empty: false, userRelations: 42 });
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: result.backupId! });
});

test("a dropped ledger cannot talk the migrator out of a backup either", async (t) => {
  const root = await tempRoot("emptiness-null");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");

  // recordedMigrations === null is "no schema_migrations relation at all",
  // which is also what a dropped ledger and a search_path that resolves
  // schema_migrations somewhere else both look like.
  const client = ddlSpy([], { userRelations: "7" });
  let captured = false;
  const result = await migrateCodevalancheAccountsWithBackup({
    backupRoot,
    client,
    migrations: guardedMigrations,
    recordedMigrations: null,
    databaseLabel: "creator_accounts",
    estimatedDumpBytes: 4096,
    keep: 3,
    freeBytes: Number.MAX_SAFE_INTEGER,
    capture: async (dumpPath) => {
      captured = true;
      await fsp.writeFile(dumpPath, dumpBody("dropped-ledger"), "utf8");
    },
  });
  assert.equal(captured, true, "a dropped ledger over a populated database still needs a backup");
  assert.equal(result.backupSkippedReason, null);
  assert.deepEqual(result.emptinessProbe, { empty: false, userRelations: 7 });
});

test("an unusable emptiness answer is never read as empty", async (t) => {
  const root = await tempRoot("emptiness-fail-closed");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Every shape that is not an honest count must refuse rather than round to 0.
  for (const raw of [undefined, null, "", "abc", -1, 1.5, "1e3", {}, [], "0x10", " 0"]) {
    assert.throws(
      () => interpretCodevalancheAccountsEmptinessProbeRows([{ user_relations: raw }]),
      (error: unknown) =>
        error instanceof CodevalancheAccountsMigrationBackupRefusal
        && error.code === "emptiness_probe_unusable",
      `user_relations=${JSON.stringify(raw)} must not be read as a count`,
    );
  }
  // A probe that returns no row, or more than one, is equally unusable.
  for (const rows of [[], [{ user_relations: "0" }, { user_relations: "0" }]]) {
    assert.throws(
      () => interpretCodevalancheAccountsEmptinessProbeRows(rows),
      (error: unknown) =>
        error instanceof CodevalancheAccountsMigrationBackupRefusal
        && error.code === "emptiness_probe_unusable",
    );
  }
  // Honest counts still parse, in both the string and number shapes.
  assert.deepEqual(interpretCodevalancheAccountsEmptinessProbeRows([{ user_relations: "0" }]), {
    empty: true,
    userRelations: 0,
  });
  assert.deepEqual(interpretCodevalancheAccountsEmptinessProbeRows([{ user_relations: 3 }]), {
    empty: false,
    userRelations: 3,
  });

  // A probe that THROWS reports not-empty: the cost of a wrong "not empty" is a
  // spare backup, the cost of a wrong "empty" is the user's database.
  const exploding = {
    async query() {
      throw new Error("permission denied for pg_class");
    },
  };
  assert.deepEqual(
    await probeCodevalancheAccountsDatabaseEmptiness({ client: exploding }),
    { empty: false, userRelations: Number.NaN },
  );

  // ...and the composed migration takes a backup when the probe cannot answer.
  const backupRoot = path.join(root, "backups");
  const blind = {
    ddl: [] as string[],
    async query(text: string) {
      if (/^BODY_/.test(text.trim())) blind.ddl.push(text.trim());
      if (text === CODEVALANCHE_ACCOUNTS_EMPTINESS_PROBE_SQL) throw new Error("probe denied");
      return { rows: [] as Array<Record<string, unknown>>, rowCount: 0 };
    },
  };
  let captured = false;
  const result = await migrateCodevalancheAccountsWithBackup({
    backupRoot,
    client: blind,
    migrations: guardedMigrations,
    recordedMigrations: null,
    databaseLabel: "creator_accounts",
    estimatedDumpBytes: 4096,
    keep: 3,
    freeBytes: Number.MAX_SAFE_INTEGER,
    capture: async (dumpPath) => {
      captured = true;
      await fsp.writeFile(dumpPath, dumpBody("blind"), "utf8");
    },
  });
  assert.equal(captured, true, "an unanswerable probe must not authorise skipping the backup");
  assert.equal(result.backupSkippedReason, null);
});

test("the emptiness probe SQL is pinned", () => {
  // A change here changes which databases are allowed to skip their backup.
  assert.equal(
    CODEVALANCHE_ACCOUNTS_EMPTINESS_PROBE_SQL,
    "SELECT count(*)::bigint AS user_relations\n"
    + "FROM pg_catalog.pg_class c\n"
    + "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n"
    + "WHERE c.relkind IN ('r', 'p', 'm', 'f', 'v', 'S')\n"
    + "  AND n.nspname <> 'information_schema'\n"
    + "  AND left(n.nspname, 3) <> 'pg_'",
  );
  // Tables, partitioned tables, matviews, foreign tables, views and sequences
  // all count as something to lose; indexes and toast do not.
  for (const relkind of ["'r'", "'p'", "'m'", "'f'", "'v'", "'S'"]) {
    assert.ok(
      CODEVALANCHE_ACCOUNTS_EMPTINESS_PROBE_SQL.includes(relkind),
      `relkind ${relkind} must participate in the emptiness decision`,
    );
  }
});

// ---------------------------------------------------------------------------
// 10. Crashed captures are swept.
// ---------------------------------------------------------------------------

test("abandoned .pending captures are swept, live ones and the intent are not", async (t) => {
  const root = await tempRoot("sweep");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  await fsp.mkdir(backupRoot, { recursive: true });

  const stale = path.join(backupRoot, `.pending-cambk_${"a".repeat(32)}`);
  const fresh = path.join(backupRoot, `.pending-cambk_${"b".repeat(32)}`);
  for (const directory of [stale, fresh]) {
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, "dump.sql"), "-- half written\n", "utf8");
  }
  // The intent's atomic-write staging file shares the `.pending-` prefix and
  // must survive: sweeping it would delete a ledger mid-write.
  const intentStaging = path.join(backupRoot, ".pending-9f1c0f0e-0000-4000-8000-000000000000.json");
  await fsp.writeFile(intentStaging, "{}", "utf8");
  // A published backup obviously must survive too.
  const published = await captureFixture({ backupRoot, seed: "published" });

  const old = new Date(Date.now() - 6 * 60 * 60 * 1000);
  await fsp.utimes(stale, old, old);

  const swept = await sweepCodevalancheAccountsMigrationBackupPending({ backupRoot });
  assert.deepEqual(swept.swept, [path.basename(stale)], "only the abandoned capture is removed");
  assert.deepEqual(swept.retained, [path.basename(fresh)], "a capture in flight is left alone");
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(intentStaging), true, "the intent staging file must never be swept");
  assert.equal(fs.existsSync(path.join(backupRoot, published.result.backupId)), true);

  // The default window is generous enough that a slow capture is never a victim.
  assert.ok(CODEVALANCHE_ACCOUNTS_PENDING_SWEEP_MIN_AGE_MS >= 60 * 60 * 1000);
  // A missing root is not an error, and is not created by looking at it.
  assert.deepEqual(
    await sweepCodevalancheAccountsMigrationBackupPending({ backupRoot: path.join(root, "absent") }),
    { swept: [], retained: [] },
  );
  assert.equal(fs.existsSync(path.join(root, "absent")), false);
});

test("a migration run sweeps leftovers from captures that crashed before it", async (t) => {
  const root = await tempRoot("sweep-composed");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "backups");
  await fsp.mkdir(backupRoot, { recursive: true });

  const abandoned = path.join(backupRoot, `.pending-cambk_${"c".repeat(32)}`);
  await fsp.mkdir(abandoned, { recursive: true });
  await fsp.writeFile(path.join(abandoned, "dump.sql"), "-- crashed\n", "utf8");
  const old = new Date(Date.now() - 6 * 60 * 60 * 1000);
  await fsp.utimes(abandoned, old, old);

  const client = ddlSpy(["0001_a.sql"]);
  const result = await migrateCodevalancheAccountsWithBackup({
    backupRoot,
    client,
    migrations: guardedMigrations,
    recordedMigrations: ["0001_a.sql"],
    databaseLabel: "creator_accounts",
    estimatedDumpBytes: 4096,
    keep: 3,
    freeBytes: Number.MAX_SAFE_INTEGER,
    capture: async (dumpPath) => {
      await fsp.writeFile(dumpPath, dumpBody("sweeping"), "utf8");
    },
  });
  assert.deepEqual(result.sweptPendingCaptures, [path.basename(abandoned)]);
  assert.equal(fs.existsSync(abandoned), false, "leftovers must not survive the next migration");
  assert.ok(result.backupId);
  // The run's own backup is untouched by its sweep.
  await verifyCodevalancheAccountsMigrationBackup({ backupRoot, backupId: result.backupId! });
});

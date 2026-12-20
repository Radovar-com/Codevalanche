/**
 * Declares this process a test runtime, as its FIRST side effect.
 *
 * WHY THIS IS NEEDED. `node --test` does not set NODE_ENV. A Codevalanche test process
 * is therefore indistinguishable from any other process that never declared what
 * it is — and Codevalanche's gates now require an explicit positive declaration that a
 * development runtime is intended, because an UNSET NODE_ENV satisfying
 * `!== "production"` was the fence behind a live authentication bypass (PLB-2).
 * See lib/codevalanche/runtimeMode.ts.
 *
 * Tests that drive real request paths under the local-dev identity adapter used
 * to be granted an owner tenant context purely because nobody had set NODE_ENV.
 * That is the defect they were unknowingly relying on. Importing this module is
 * the test saying "I am a test", which is a declaration, not an accident.
 *
 * IMPORT IT FIRST. ESM evaluates imports in source order and hoists them above
 * statements, so a bare `process.env.NODE_ENV = "test"` written in the test body
 * runs AFTER every application module has already been evaluated. As the first
 * import, this module's side effect lands before any of them load.
 *
 * `??=` rather than `=`: a run that deliberately sets NODE_ENV (a production
 * matrix case, a child process probing a specific runtime) keeps what it chose.
 */
/**
 * Written through a mutable view because `@types/node` declares `NODE_ENV`
 * read-only. The cast is the narrowest one that expresses what this line is: a
 * process-level declaration made once, before anything reads it.
 *
 * This file was never typechecked until it was imported by test files inside the
 * typecheck configs' include globs — the thirteen earlier importers all sat
 * outside them. The error was latent, not new.
 */
const mutableEnv = process.env as Record<string, string | undefined>
mutableEnv.NODE_ENV ??= "test"

export const CODEVALANCHE_DECLARED_TEST_RUNTIME = process.env.NODE_ENV

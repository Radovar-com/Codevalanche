/**
 * The browser-safe half of the sample project: the one name the renderer needs.
 *
 * WHY A SEPARATE FILE. `codevalancheOnboardingSampleProject.ts` writes the
 * folder with `node:fs/promises`, so it can only live on the server. The
 * onboarding walk (a client component tree) needs nothing from it but the
 * folder name, to recognise a sample project by its last path segment; importing
 * the writer for that one string dragged `node:fs` into the Studio client graph
 * and broke the production build (2026-09-05, build 4 of the night wave). The
 * client-graph guard, `tests/codevalanche-studio-client-graph-server-only-imports.test.mts`,
 * pins this boundary.
 */

export const CODEVALANCHE_ONBOARDING_SAMPLE_PROJECT_DIRNAME = "Codevalanche Sample"

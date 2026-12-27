import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { codevalancheRoutePath } from "../../lib/generated/contracts/workspace-routes/index.ts";

const modal = fs.readFileSync(
  path.join(process.cwd(), "app", "_components", "LoginModal.tsx"),
  "utf8",
);
const source = modal + "\n" + fs.readFileSync(
  path.join(process.cwd(), "app", "_components", "CodevalancheWelcomeView.tsx"),
  "utf8",
);

/**
 * The refusal table moved out of the dialog in W2-BOOT: the persistent account
 * notice a failed boot restore now leaves in the sidebar has to name the same
 * reason with the same words, and the dialog is the surface that cannot always
 * be reached — it renders nothing once the user has chosen Guest. Every
 * assertion this file made about the table is made against the module that now
 * holds it, and the dialog is pinned to READ that module rather than keep a
 * copy of it.
 */
const errorMessages = fs.readFileSync(
  path.join(process.cwd(), "lib", "codevalanche", "session", "codevalancheAccountAuthErrorMessages.ts"),
  "utf8",
);

test("the login dialog carries modal semantics and manages focus", () => {
  assert.match(source, /<DialogSurface\b[\s\S]{0,100}dismissible=\{false\}/);
  assert.doesNotMatch(source, /role="dialog"/);
  assert.match(source, /aria-labelledby="codevalanche-welcome-title"/);
  assert.match(source, /id="codevalanche-welcome-title"/);
  assert.match(source, /primaryActionRef\.current\?\.focus\(\)/, "initial focus must land inside the dialog");
  assert.match(source, /previous\.focus\(\)/, "focus must be restored when the dialog closes");
  assert.match(source, /role="alert"/);
  assert.match(source, /role="status"/);
});

test("native IPC failures are surfaced instead of being swallowed", () => {
  assert.match(errorMessages, /export function describeCodevalancheAccountAuthError/);
  assert.ok(
    source.includes('from "@/lib/codevalanche/session/codevalancheAccountAuthErrorMessages"'),
    "the dialog reads the shared table rather than keeping a copy",
  );
  assert.match(source, /result\?\.ok === true[\s\S]*?applyAuthState\(result\.state\)/);
  assert.match(source, /state\.phase === "error"[\s\S]*?describeCodevalancheAccountAuthError\(state\.errorCode\)/);
  assert.match(source, /applyBridgeResult/);
  for (const errorCode of ["account_auth_not_ready", "unauthorized_sender", "idp_misconfigured"]) {
    assert.ok(errorMessages.includes(errorCode), `${errorCode} needs actionable copy`);
  }
});

test("a refusal that is not the account service's is never reported as a rejected sign-in", async () => {
  const { describeCodevalancheAccountAuthError: describe } = await import("../../lib/codevalanche/session/codevalancheAccountAuthErrorMessages.ts");
  assert.equal(describe("credential_store_unavailable"), "studio.account.error.secureStorageUnavailable");
  assert.equal(describe("browser_open_failed"), "studio.account.error.browserOpenFailed");
  assert.equal(describe("sign_in_cancelled"), "studio.account.error.signInCancelled");
  // A saved sign-in that ended or can no longer be opened: sign in again.
  for (const code of ["invalid_grant", "account_session_revoked", "decrypt_failed", "corrupted"]) {
    assert.equal(describe(code), "studio.account.error.sessionExpired", code);
  }
});

test("cancel remains reachable while native exchange or admission is in flight", () => {
  assert.match(source, /data-testid="welcome-cancel-sign-in"/);
  assert.match(
    source,
    /\{isWaiting \|\| isFinishing \? \([\s\S]*?data-testid="welcome-cancel-sign-in"/,
    "cancel must render for both waiting and finishing phases",
  );
});

test("the renderer never handles login grants or credential material", () => {
  assert.ok(!source.includes("grantCode"), "the grant must not exist in renderer code at all");
  assert.ok(!/refreshToken|idToken|accessToken/.test(source), "no token material may appear in the renderer");
  assert.ok(!source.includes("/api/codevalanche/auth/oidc/session"));
});

test("missing Electron bridge falls back to real web login and account creation", async () => {
  // Exercise the dialog's own dispatch with the generated route resolver.
  // A URL in a comment or an unused table must not satisfy this contract.
  const tree = ts.createSourceFile("LoginModal.tsx", modal, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const required = ["webAuthRoute", "bridge", "nativeConfigured", "startAccountAuth"];
  const declarations: string[] = [];
  function collect(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && required.includes(node.name.getText(tree))) {
      declarations.push("const " + node.getText(tree));
    }
    if (ts.isFunctionDeclaration(node) && required.includes(node.name?.text ?? "")) declarations.push(node.getText(tree));
    ts.forEachChild(node, collect);
  }
  collect(tree);
  assert.equal(declarations.length, required.length);
  const program = ts.transpileModule([...declarations, "startAccountAuth(mode)"].join(";\n"), {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText;
  for (const mode of ["signin", "signup", "google", "apple", "github"]) {
    for (const native of [false, true]) {
      const actions: string[][] = [];
      const accountAuth = { start: async (arg: string) => actions.push(["native", arg]) };
      await runInNewContext(program, {
        mode, codevalancheRoutePath,
        window: {
          location: { assign: (url: string) => actions.push(["web", url]) },
          ...(native ? { codevalancheDesktop: { accountAuth } } : {}),
        },
        authState: { capabilities: { accounts: "configured" } },
        authRevisionRef: { current: 0 },
        setLocalError: (value: unknown) => assert.equal(value, null),
        applyBridgeResult: () => {},
      }, { timeout: 2000 });
      assert.deepEqual(actions, [native ? ["native", mode] : ["web", "/api/codevalanche/auth/web/start?mode=" + mode]]);
    }
  }
  assert.match(source, /studio\.account\.logInWithProvider/);
  assert.match(source, /studio\.core\.createAccount/);
  assert.doesNotMatch(source, /desktopBridgeMissing/);
  assert.doesNotMatch(source, /Account sign-in needs the Codevalanche Desktop app/);
  assert.doesNotMatch(source, /Accounts are turned off on this install/);
});

test("the initial choice is explicit and local Guest identity cannot dismiss it automatically", () => {
  assert.match(source, /studio\.account\.continueAsGuest/)
  assert.match(source, /isCodevalancheRealAccountSession/)
  assert.doesNotMatch(source, /if \(isLoading \|\| session\) return null/)
  assert.match(source, /codevalanche-account-choice/)
})

test("successful Guest continuation reloads once after the native cookie is installed", () => {
  assert.match(
    source,
    /state\.phase === "success" && state\.mode === "skip"[\s\S]*?localStorage\.setItem\(CODEVALANCHE_ACCOUNT_CHOICE_KEY, "guest"\)[\s\S]*?reloadedRef\.current = true[\s\S]*?window\.location\.reload\(\)/,
  )
})

/**
 * A BOOT RESTORE THAT GAVE UP IS AN ANSWER, NOT SILENCE.
 *
 * `AccountAuthAuthorityImpl::restore_at_boot` publishes an `error` frame with
 * `mode: "restore"` when the stored session cannot be re-established, and the
 * dialog's existing `phase === "error"` branch turns its `errorCode` into copy.
 * Every code the restore can carry therefore needs a mapping, split the way the
 * shell splits them: the three transient classes it retries say "check your
 * connection", the permanent ones say the attempt was rejected. An unmapped
 * code falls back to "sign-in could not be started", which is wrong for a
 * restore nobody started.
 */
test("a failed boot restore maps every code it can carry to actionable copy", () => {
  const messages = errorMessages.match(/CODEVALANCHE_ACCOUNT_AUTH_ERROR_MESSAGES[\s\S]*?\n\}/);
  assert.ok(messages);
  for (const transient of ["sidecar_unreachable", "network_error", "idp_unavailable"]) {
    assert.match(
      messages[0],
      new RegExp(`${transient}: "studio\\.account\\.error\\.unreachable"`),
      `${transient} is retried by the shell and must read as temporary`,
    );
  }
  for (const [permanent, copy] of Object.entries({
    exchange_invalid: "rejected",
    invalid_grant: "sessionExpired",
    offline_snapshot_invalid: "rejected",
    credential_store_unavailable: "secureStorageUnavailable",
    restore_failed: "rejected",
  })) {
    assert.match(
      messages[0],
      new RegExp(`${permanent}: "studio\\.account\\.error\\.${copy}"`),
      `${permanent} is permanent and must not read as an outage that passes by itself`,
    );
  }
});

test("error copy never reveals whether an account exists or leaks provider internals", () => {
  const messages = errorMessages.match(/CODEVALANCHE_ACCOUNT_AUTH_ERROR_MESSAGES[\s\S]*?\n\}/);
  assert.ok(messages);
  for (const forbidden of [/no such (user|account)/i, /not found/i, /unknown email/i, /already registered/i]) {
    assert.doesNotMatch(messages[0], forbidden);
  }
  assert.doesNotMatch(source, /error\.message/);
});

/**
 * The welcome mark has to survive BOTH themes, and be THE mark.
 *
 * TWO defects live here, found five weeks apart.
 *
 * The first: the dialog paints itself on `--ui-bg-page`, near-black in dark and
 * near-white in light, and the logo shipped with its main gradient hardcoded to
 * `#FFFFFF -> #E6E9F2` — white on white — so on a light theme the "C" and the
 * lower square disappeared and a first run showed a lone purple dot floating
 * above the title. The fix then was `currentColor`.
 *
 * The second (2026-09-05): drawing the mark HERE at all was the mistake. The
 * inline copy kept its own accent gradient, `#7C61FF -> #5A72FF`, a blue-violet
 * that appears in no Codevalanche palette — BRAND-SPEC-20260905 section 1 fixes
 * the accent at `#6C5CFF` — so the sign-in screen and the taskbar icon beside
 * it wore different purples. A component that renders a generated asset cannot
 * drift: the tile is pinned to the canonical mark by hash in
 * `tests/codevalanche-brand-assets.test.mts`, and it carries its own `#0B1020`
 * ground, which is what makes the first defect impossible rather than merely
 * fixed.
 *
 * So this test now asserts the mechanism: no drawing in the .tsx, and the tile
 * that the icon gallery and the window ICO both come from.
 */
test("the welcome mark is the generated default tile, not a drawing in the .tsx", () => {
  const logo = source.match(/function CodevalancheWelcomeLogo[\s\S]*?\n\}/)
  assert.ok(logo, "the welcome logo must still be a named component")
  const markup = logo[0]

  assert.match(
    markup,
    /src="\/app-icons\/codevalanche-app-icon-default\.svg"/,
    "the mark must be the generated default tile",
  )
  assert.ok(
    fs.existsSync(path.join(process.cwd(), "public", "app-icons", "codevalanche-app-icon-default.svg")),
    "…and that file must exist for the src to resolve",
  )
  for (const drawing of [/<path\b/, /<linearGradient\b/, /stopColor=/, /\bd="M\d/]) {
    assert.doesNotMatch(markup, drawing, "the sign-in surface must not draw its own copy of the mark")
  }
  assert.doesNotMatch(source, /#7C61FF|#5A72FF/i, "off-palette accent (BRAND-SPEC section 1)")
})

/**
 * H95 — THE WELCOME SCREEN MAY NOT RELOAD ITSELF FOREVER.
 *
 * On the owner's installed 0.2.7774 (22 Sep 09:27–09:29), a sidecar restart put
 * the window on this screen and it never settled: three
 * `accountAuth.getState` reads and one refused `/api/codevalanche-desktop/settings`
 * every ~500 ms, 109 of the latter in 55 s. The cause was here — the dialog
 * reloads the document 400 ms after a `success` frame with no session, and the
 * only guard was `reloadedRef`, a ref inside the document the reload destroys.
 * `success` is the shell's TERMINAL phase after a boot restore, so the next
 * document read the same frame and scheduled the same reload.
 *
 * The decision now lives in `codevalancheAccountAuthReloadBackoff.ts` with a
 * streak in `sessionStorage` — the only storage that survives a reload and dies
 * with the window. These two tests pin both halves: the dialog asks the module,
 * and the module bounds the loop on a fake clock.
 */
test("the welcome screen's reload is bounded across documents, not by a ref alone", () => {
  assert.ok(
    source.includes('from "@/lib/codevalanche/session/codevalancheAccountAuthReloadBackoff.ts"'),
    "the dialog must read the shared bound rather than keep its own timing",
  )
  assert.match(source, /decideCodevalancheAccountAuthReload\(\{[\s\S]*?streak: readCodevalancheAccountReloadStreak/)
  assert.match(source, /writeCodevalancheAccountReloadStreak\(reloadStreakStorage\(\), decision\.streak\)/)
  assert.match(source, /window\.setTimeout\(\(\) => window\.location\.reload\(\), decision\.delayMs\)/)
  // The streak has to outlive the document, so it cannot be localStorage (which
  // outlives the window) nor a ref (which does not outlive the reload).
  assert.match(source, /window\.sessionStorage/)
  // OLD (0.2.7774): `window.setTimeout(() => window.location.reload(), 400)` on
  // every `success` frame with no session. NEW: the same call, with the delay
  // and the permission coming from the bounded decision above.
  assert.doesNotMatch(
    source,
    /state\.phase === "success" && !isLoading && !reloadedRef\.current\)[\s\S]{0,400}?window\.location\.reload\(\), 400\)/,
    "the unbounded 400 ms reload must be gone from the success arm",
  )
})

test("the reload backoff doubles, caps at ten seconds and then leaves the screen alone", async () => {
  const {
    CODEVALANCHE_ACCOUNT_RELOAD_ATTEMPTS,
    CODEVALANCHE_ACCOUNT_RELOAD_FIRST_DELAY_MS,
    CODEVALANCHE_ACCOUNT_RELOAD_MAX_DELAY_MS,
    CODEVALANCHE_ACCOUNT_RELOAD_SETTLE_ALLOWANCE_MS,
    CODEVALANCHE_ACCOUNT_RELOAD_STREAK_KEY,
    decideCodevalancheAccountAuthReload,
    readCodevalancheAccountReloadStreak,
    writeCodevalancheAccountReloadStreak,
  } = await import("../../lib/codevalanche/session/codevalancheAccountAuthReloadBackoff.ts")

  // A fake window: one clock, one sessionStorage, and a counter for how many
  // times a fresh document would have been loaded.
  let nowMs = 1_000
  const cells = new Map<string, string>()
  const storage = {
    getItem: (key: string) => cells.get(key) ?? null,
    setItem: (key: string, value: string) => void cells.set(key, value),
  }
  const reloadsAt: number[] = []
  const delays: number[] = []

  /** One document: it reads the streak, decides, and (if allowed) reloads. */
  const runDocument = (): boolean => {
    const decision = decideCodevalancheAccountAuthReload({
      streak: readCodevalancheAccountReloadStreak(storage),
      nowMs,
    })
    if (!decision.reload) return false
    writeCodevalancheAccountReloadStreak(storage, decision.streak)
    delays.push(decision.delayMs)
    // The document waits its delay and the replacement takes 100 ms to come up
    // and read the same refused session.
    nowMs += decision.delayMs + 100
    reloadsAt.push(nowMs)
    return true
  }

  while (runDocument()) {
    if (reloadsAt.length > 50) break
  }

  assert.equal(
    reloadsAt.length,
    CODEVALANCHE_ACCOUNT_RELOAD_ATTEMPTS,
    "the streak reloaded a different number of times than it is allowed",
  )
  assert.deepEqual(delays, [400, 800, 1_600, 3_200, 6_400, 10_000])
  assert.equal(delays[0], CODEVALANCHE_ACCOUNT_RELOAD_FIRST_DELAY_MS, "the first try must stay fast")
  assert.ok(
    delays.every((delay) => delay <= CODEVALANCHE_ACCOUNT_RELOAD_MAX_DELAY_MS),
    "a delay ran past the cap",
  )
  // THE NUMBER THE DEFECT IS ABOUT. The owner's window reloaded ~110 times in
  // 55 s; the whole bounded streak costs six reloads and ~22 s, after which the
  // screen — which names the expiry and offers a sign-in — is left alone.
  assert.ok(nowMs - 1_000 > 20_000 && nowMs - 1_000 < 25_000, `streak took ${nowMs - 1_000} ms`)
  assert.equal(decideCodevalancheAccountAuthReload({ streak: readCodevalancheAccountReloadStreak(storage), nowMs }).reload, false)

  // A LATER SITUATION IS NOT THIS ONE. Past the settle allowance the streak is
  // over, so a user who leaves the window open and comes back gets the fast
  // first retry again rather than a spent budget.
  nowMs += CODEVALANCHE_ACCOUNT_RELOAD_MAX_DELAY_MS + CODEVALANCHE_ACCOUNT_RELOAD_SETTLE_ALLOWANCE_MS + 1
  const afterTheGap = decideCodevalancheAccountAuthReload({
    streak: readCodevalancheAccountReloadStreak(storage),
    nowMs,
  })
  assert.equal(afterTheGap.reload, true)
  assert.equal(afterTheGap.reload && afterTheGap.delayMs, CODEVALANCHE_ACCOUNT_RELOAD_FIRST_DELAY_MS)

  // A storage that answers nothing, or throws, costs the reader nothing but the
  // bound: the decision is still made and the screen still renders.
  assert.equal(readCodevalancheAccountReloadStreak(null), null)
  assert.equal(readCodevalancheAccountReloadStreak({
    getItem: () => { throw new Error("blocked") },
    setItem: () => {},
  }), null)
  assert.equal(readCodevalancheAccountReloadStreak({
    getItem: () => "not json",
    setItem: () => {},
  }), null)
  writeCodevalancheAccountReloadStreak({
    getItem: () => null,
    setItem: () => { throw new Error("blocked") },
  }, { attempts: 1, lastReloadAtMs: nowMs })
  assert.equal(typeof CODEVALANCHE_ACCOUNT_RELOAD_STREAK_KEY, "string")
})

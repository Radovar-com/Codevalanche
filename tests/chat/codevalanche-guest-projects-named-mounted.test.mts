import assert from "node:assert/strict"
import test from "node:test"

import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  CODEVALANCHE_ICON_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

/**
 * An account that opens its own list while Guest has projects too must be told
 * so. After going back to an earlier version the account's list is no longer
 * the one it used to see: a row under the projects says where the others are.
 * Real row, account menu and log out dialog.
 */
const nothing = (name: string) => `exports.${name}=()=>null;`

test("an account is told where Guest's projects are, and how to see them", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { CodevalancheStudioGuestProjectsRow } from "@/app/studio/_components/CodevalancheStudioGuestProjectsRow";
      import { CodevalancheStudioSidebarAccountMenu } from "@/app/studio/_components/CodevalancheStudioSidebarAccountMenu";
      import { CodevalancheLogoutConfirmDialog } from "@/app/studio/_components/CodevalancheLogoutConfirmDialog";
      const account = { tenantId: "acct-" + Array.from({ length: 16 }, (_, index) => index.toString(16)).join(""), userId: "ada", email: "ada@example.test", displayName: "Ada", authProvider: "codevalanche-desktop", identitySource: "supabase-account", identityAdapter: "desktop-cookie" };
      globalThis.fetch = async () => new Response(null, { status: 503 });
      function App({ guestProjects }) {
        globalThis.__session = { ...account, guestProjects };
        const [open, setOpen] = React.useState(false);
        return <>
          <CodevalancheStudioGuestProjectsRow onOpen={() => setOpen(true)} />
          <CodevalancheStudioSidebarAccountMenu onOpenSettingsSection={() => {}} onLogout={() => setOpen(true)} />
          <CodevalancheLogoutConfirmDialog open={open} onOpenChange={setOpen} />
        </>;
      }
      const root = createRoot(document.getElementById("root"));
      globalThis.__mount = (guestProjects) => root.render(<App key={String(guestProjects)} guestProjects={guestProjects} />);
      globalThis.__ready = true;
    `,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/session/useCodevalancheSession": "exports.useCodevalancheSession=()=>({session:globalThis.__session,isLoading:false});",
      "lib/codevalanche/session/codevalancheDesktopAccountAnalytics": "exports.recordDesktopAccountEvent=async()=>{};",
      "app/studio/_components/CodevalancheStudioAccountRestoreNotice": nothing("CodevalancheStudioAccountRestoreNotice"),
      "app/studio/_components/CodevalancheStudioSidebarUpdateNotice": nothing("CodevalancheStudioSidebarUpdateNotice"),
      "app/studio/_components/CodevalancheStudioSidebarSetupNotice": nothing("CodevalancheStudioSidebarSetupNotice"),
      "app/studio/_components/CodevalancheStudioSidebarHostPressureNotice": nothing("CodevalancheStudioSidebarHostPressureNotice"),
      "app/studio/_components/codevalancheHostLoadForceStop": "exports.forceStopCodevalancheHostLoadRun=()=>{};exports.useCodevalancheHostLoadStopTarget=()=>null;",
      "app/studio/_components/useCodevalancheMobileBridgeStatus": 'exports.useCodevalancheMobileBridgeStatus=()=>({presence:"off"});',
      "app/studio/_components/useCodevalanchePhoneCompanionFeature": "exports.useCodevalanchePhoneCompanionEnabled=()=>false;",
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const mount = (value?: string) => page.evaluate((said) => (globalThis as unknown as { __mount: (said?: string) => void }).__mount(said), value)
  const row = page.getByTestId("codevalanche-sidebar-guest-projects")
  const trigger = page.getByTestId("codevalanche-sidebar-account-trigger")
  const inMenu = page.getByRole("menuitem", { name: "See Guest projects" })
  const dialog = page.getByTestId("logout-confirm-dialog")
  const where = "Your Guest projects are in a separate list on this computer."

  // The account used to open them: said under the projects, and in the menu.
  await mount("wasOpen")
  await row.click()
  assert.match(await dialog.innerText(), new RegExp(where))
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "detached" })

  // Always two lists: only the menu names the other one.
  await mount("apart")
  await trigger.click()
  assert.equal(await row.count(), 0)
  await inMenu.click()
  assert.match(await dialog.innerText(), new RegExp(where))
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "detached" })

  // Guest has nothing here: nothing to say.
  await mount()
  await trigger.click()
  await page.getByRole("menuitem", { name: "Log out" }).waitFor()
  assert.deepEqual([await row.count(), await inMenu.count()], [0, 0])
  await page.getByRole("menuitem", { name: "Log out" }).click()
  assert.doesNotMatch(await dialog.innerText(), /Guest/)
  assert.deepEqual(errors, [])
})

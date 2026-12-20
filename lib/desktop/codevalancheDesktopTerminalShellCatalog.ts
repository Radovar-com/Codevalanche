/**
 * Codevalanche Desktop — the vocabulary of interactive shells, and what to do
 * with a stored preference.
 *
 * RENDERER-SAFE BY CONSTRUCTION. No `node:` import, no filesystem, no
 * environment read. The Studio terminal surface imports this to decide which
 * shell a new session asks for, and a Node builtin here would end up in the
 * browser bundle. The half that actually looks at the machine lives in
 * `codevalancheDesktopTerminalShellDetection.ts`, which only ever runs on the
 * server and hands its findings across as plain data.
 *
 * The PTY plan authority governs the three Windows shells and the native Mac
 * zsh/bash login shells. Detection supplies only installed shells for the
 * current platform. WSL is absent: its executable does not prove a distribution
 * is installed, so its presence would not establish a working shell.
 */

import type { CodevalancheDesktopShellKind } from "./codevalancheDesktopTerminalTypes.ts"
import type { CodevalancheDesktopIntegratedShellPreference } from "./codevalancheDesktopSettings.ts"
import { CODEVALANCHE_DESKTOP_SHELLS, CODEVALANCHE_DESKTOP_SHELL_LABELS } from "./platform/terminal.ts"

export { CODEVALANCHE_DESKTOP_SHELL_LABELS } from "./platform/terminal.ts"

export type CodevalancheDesktopDetectedShell = {
  readonly shell: CodevalancheDesktopShellKind
  /** Human label for the option row. */
  readonly label: string
  /** The exact executable the detection matched. Evidence, not a guess. */
  readonly executablePath: string
}

/**
 * Preference order when the user has not chosen.
 *
 * PowerShell first because it is the PTY authority's own default, so "Auto" on
 * an ordinary Windows install resolves to exactly the shell Codevalanche opened
 * before this setting existed.
 */
const CODEVALANCHE_DESKTOP_SHELL_AUTO_ORDER: readonly CodevalancheDesktopShellKind[] = CODEVALANCHE_DESKTOP_SHELLS

export type CodevalancheDesktopIntegratedShellResolution = {
  /** The shell a new interactive session should ask the host to plan, or null when none exists. */
  readonly shell: CodevalancheDesktopShellKind | null
  /**
   * Why this shell and not another. `preference_not_detected` is the honest
   * arm: the user's choice is no longer installed, so Auto answered instead and
   * the UI must SAY so rather than silently pretending the pick still holds.
   */
  readonly reason: "auto" | "preference" | "preference_not_detected" | "none_detected"
  /** The preference that could not be honoured, when `reason` says so. */
  readonly unavailablePreference: CodevalancheDesktopShellKind | null
}

/**
 * Turns a stored preference plus live detection into the shell to launch.
 *
 * Never invents a shell. When the stored choice is gone this reports Auto's
 * answer AND names the choice it could not honour, because the alternative —
 * refusing to open a terminal at all — punishes the user for uninstalling
 * something unrelated, and substituting in silence would leave them believing
 * they are typing into a shell they are not.
 *
 * An EMPTY `detected` list is treated as "nothing is known", which resolves to
 * `shell: null`. Callers must read that as "fall back to your own default",
 * never as "refuse to open a terminal": detection can be empty simply because
 * the probe has not answered yet.
 */
export function resolveCodevalancheDesktopIntegratedShell(input: {
  readonly preference: CodevalancheDesktopIntegratedShellPreference
  readonly detected: readonly CodevalancheDesktopDetectedShell[]
}): CodevalancheDesktopIntegratedShellResolution {
  const detectedKinds = input.detected.map((entry) => entry.shell)
  const auto = CODEVALANCHE_DESKTOP_SHELL_AUTO_ORDER.find((shell) => detectedKinds.includes(shell)) ?? null

  if (input.preference === "auto") {
    return {
      shell: auto,
      reason: auto ? "auto" : "none_detected",
      unavailablePreference: null,
    }
  }
  if (detectedKinds.includes(input.preference)) {
    return { shell: input.preference, reason: "preference", unavailablePreference: null }
  }
  return {
    shell: auto,
    reason: auto ? "preference_not_detected" : "none_detected",
    unavailablePreference: input.preference,
  }
}

export type CodevalancheDesktopIntegratedShellOption = {
  readonly value: CodevalancheDesktopIntegratedShellPreference
  readonly label: string
}

/**
 * The rows the Settings selector renders: Auto, then one row per DETECTED
 * shell. Nothing else can appear, which is the whole point — a shell that is
 * not on this machine is never offered.
 *
 * `autoLabel` comes from the caller because "Auto" is a translated word and
 * this module is not the localization registry; the shell names beside it are
 * product proper nouns and stay as they are in every locale.
 */
export function listCodevalancheDesktopIntegratedShellOptions(
  detected: readonly CodevalancheDesktopDetectedShell[],
  autoLabel = "Auto",
): readonly CodevalancheDesktopIntegratedShellOption[] {
  const auto = resolveCodevalancheDesktopIntegratedShell({ preference: "auto", detected })
  return [
    {
      value: "auto",
      label: auto.shell
        ? `${autoLabel} (${CODEVALANCHE_DESKTOP_SHELL_LABELS[auto.shell]})`
        : autoLabel,
    },
    ...detected.map((entry) => ({ value: entry.shell, label: entry.label })),
  ]
}

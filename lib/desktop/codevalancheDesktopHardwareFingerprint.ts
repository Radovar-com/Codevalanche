const HARDWARE_UNKNOWN = "unknown" as const

/**
 * Thin TypeScript wire contract for the Rust hardware authority. It contains
 * the shapes of the native host's output; discovery, normalization, admission, and autotune live only in Rust.
 */

/**
 * The absent value. Never `0`, never `null` masquerading as a measurement.
 * `codevalanche_hardware_contract::HARDWARE_UNKNOWN` (generated).
 */
export const CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN = HARDWARE_UNKNOWN

export type CodevalancheDesktopHardwareUnknown = typeof CODEVALANCHE_DESKTOP_HARDWARE_UNKNOWN

/**
 * Which of the two stock Windows sources produced a VRAM number, in the trust
 * order this module applies. Recorded because "16 GB" and "16 GB, read from the
 * driver key because Windows' own WMI value is capped" are different claims,
 * and only the second one is auditable.
 */
type CodevalancheDesktopVramSource = "driver_registry" | "wmi_adapter_ram" | "unknown"

export type CodevalancheDesktopGpuFingerprint = {
  readonly name: string | CodevalancheDesktopHardwareUnknown
  readonly vramBytes: number | CodevalancheDesktopHardwareUnknown
  readonly driverVersion: string | CodevalancheDesktopHardwareUnknown
  /**
   * Additive diagnostics. Optional because the out-of-process Rust hardware
   * host emits the three fields above and nothing else; a document without
   * these is still a valid fingerprint, it just cannot explain itself.
   */
  readonly vramSource?: CodevalancheDesktopVramSource
  /**
   * Set only when `Win32_VideoController.AdapterRAM` came back at the UINT32
   * plateau for THIS adapter, i.e. Windows reported a placeholder instead of a
   * measurement. It is a fact about the SOURCE, not about the outcome: it stays
   * true when the driver registry then supplied the real number, because "WMI
   * lied here" is exactly what makes the registry read worth trusting.
   */
  readonly saturated32bit?: true
}

/**
 * `not_probed` is distinct from `probe_failed` on purpose: "we have not looked
 * yet" and "we looked and could not tell" are different truths, and collapsing
 * them would let an absent Rust receipt read as a measured negative.
 */
type CodevalancheDesktopGpuProbeResult =
  | { readonly status: "observed"; readonly gpus: readonly CodevalancheDesktopGpuFingerprint[] }
  | { readonly status: "not_probed" }
  | { readonly status: "unsupported_platform"; readonly platform: string }
  | { readonly status: "probe_failed"; readonly reason: string }

export type CodevalancheDesktopHardwareFingerprint = {
  readonly version: 1
  readonly totalRamBytes: number | CodevalancheDesktopHardwareUnknown
  readonly logicalCpuCount: number | CodevalancheDesktopHardwareUnknown
  readonly gpus: readonly CodevalancheDesktopGpuFingerprint[]
  /** Highest VRAM that was actually READ. `"unknown"` when nothing was read. */
  readonly maxVramBytes: number | CodevalancheDesktopHardwareUnknown
  /** True when at least one adapter's VRAM could not be read, or none was seen. */
  readonly hasUnreadableVram: boolean
  readonly gpuProbeStatus: CodevalancheDesktopGpuProbeResult["status"]
}

/**
 * The verdict a hardware fingerprint gives about one local model.
 *
 * `unverified` is the fail-closed-but-honest middle: we did not observe enough
 * to promise the model runs, and we did not observe enough to refuse it
 * either. It is surfaced with its reason so the user can act on it.
 */
export type CodevalancheDesktopLocalModelHardwareVerdict = "runnable" | "unverified" | "insufficient"

export type CodevalancheDesktopLocalModelHardwareJudgement = {
  readonly verdict: CodevalancheDesktopLocalModelHardwareVerdict
  readonly reason: string
  readonly requiredBytes: number | CodevalancheDesktopHardwareUnknown
}

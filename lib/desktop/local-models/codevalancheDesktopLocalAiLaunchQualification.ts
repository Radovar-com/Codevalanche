/**
 * Can this computer START a local model? Answered BEFORE anything is
 * downloaded (R3 F5, lot C · C2; integrator decision 25 Sep 2026, on the
 * owner's standing rule that anything offered must be runnable).
 *
 * UPDATE 18 Oct 2026: the reviewed profile is no longer REQUIRED. A
 * `qwen35` file with no matching profile starts on the ordinary,
 * source-bounded plan, so every answer below is `admitted` or `not_required`.
 * The text that follows describes the gate as it stood before.
 *
 * WHAT THE ENGINE DOES AT START. For a `qwen35` model file — the Qwen3.5
 * family, which the first-run starter Qwen3.8 27B ships as — engine-control
 * plans memory from the file's own header facts and then requires a REVIEWED
 * LAUNCH PROFILE that matches the file, the runtime pack, the launch shape it
 * planned and, exactly, this computer's hardware fingerprint
 * (`desktop/native/rust/engine-host/codevalanche-engine-control/src/runtime.rs`
 * `uses_reviewed_memory_v2` and the refusal beside it;
 * `hardware-admission/codevalanche-hardware-contract/src/qualification.rs`
 * `same_base`). No match is HTTP 422 `runtime_memory_qualification_missing`,
 * with no fallback, and a `qwen35` file with no reviewed profile at all is
 * refused by the engine host outright (`memory_admission.rs`). Every other
 * architecture starts on the ordinary plan and needs no profile.
 *
 * WHAT CAN BE CHECKED BEFORE THE DOWNLOAD. Not the whole plan: it is computed
 * from the model file's header, read and hashed under a lease
 * (`leased_memory.rs`), with the runtime pack installed — so it does not exist
 * until the bytes do, and computing it earlier would be an engine change. The
 * one comparison that needs neither is the hardware fingerprint. The Rust
 * hardware authority reports this computer's fingerprint id with the SAME
 * function over the SAME probe the engine uses at start (`fingerprint_id` in
 * `fingerprint.rs`; `discover` in `codevalanche-hardware-probe`), and the
 * reviewed profile records the id of the machine it was calibrated on. A
 * computer whose id matches no reviewed profile for the file is refused at
 * start, so it is not offered the download.
 *
 * A match is NECESSARY, not sufficient: at start the engine also compares the
 * plan it computes then, which depends on the VRAM free at that moment
 * (qualification.rs calls the one entry "a point qualification"). So the claim
 * this module makes is exactly "this is a computer the model was reviewed on",
 * and never more.
 */

export type CodevalancheDesktopLocalAiLaunchQualification =
  /** Not a model the engine starts through a reviewed profile: the ordinary launch path applies. */
  | "not_required"
  /** A reviewed launch profile for this model file names this computer. */
  | "admitted"
  /** The engine would refuse to start this model file on this computer. */
  | "not_admitted"
  /** This computer's fingerprint could not be read, so no profile can be shown to match it. */
  | "unverified"

export type CodevalancheDesktopLocalAiReviewedLaunchProfile = {
  readonly policyId: string
  readonly artifactSha256: string
  /** `fingerprint_id` of the computer the profile was calibrated on. */
  readonly hardwareFingerprintId: string
}

/**
 * The reviewed launch profiles engine-control compiles in
 * (`REVIEWED_PROFILE_RECEIPTS` in qualification.rs, one receipt per file under
 * `hardware-admission/codevalanche-hardware-contract/reviewed-profiles/`).
 * A mirror, kept equal to the receipts by
 * `tests/codevalanche-studio-first-run-leftovers.test.mts`: adding a receipt to
 * the engine without adding it here fails that test, never a user's download.
 */
const CODEVALANCHE_DESKTOP_LOCAL_AI_REVIEWED_LAUNCH_PROFILES: readonly CodevalancheDesktopLocalAiReviewedLaunchProfile[] = [
  {
    // Qwen3.8 27B calibrated on the reference RX 7800 XT profile.
    policyId: "laneP-qwen35-profileA-vulkan-32k-q8_0/v2",
    artifactSha256: "322e194ff79741c7baa497c240f677f54b201b0efab44ca8e50f122b39123482",
    hardwareFingerprintId: "7f1efe69666542a0",
  },
]

/** The architectures engine-control starts only through a reviewed profile (`uses_reviewed_memory_v2`). */
const CODEVALANCHE_DESKTOP_LOCAL_AI_REVIEWED_PROFILE_ARCHITECTURES: readonly string[] = ["qwen35"]

export function resolveCodevalancheDesktopLocalAiLaunchQualification(input: {
  /** The model file's architecture, as the catalog declares it. */
  readonly architecture: string | null | undefined
  readonly artifactSha256: string | null | undefined
  /** This computer's fingerprint id from the Rust hardware authority, or null when unread. */
  readonly hardwareFingerprintId: string | null | undefined
  /** Injected for tests; the product reads the mirror above. */
  readonly profiles?: readonly CodevalancheDesktopLocalAiReviewedLaunchProfile[]
}): CodevalancheDesktopLocalAiLaunchQualification {
  if (!input.architecture || !CODEVALANCHE_DESKTOP_LOCAL_AI_REVIEWED_PROFILE_ARCHITECTURES.includes(input.architecture)) {
    return "not_required"
  }
  const artifact = input.artifactSha256?.trim().toLowerCase() ?? ""
  const fingerprintId = input.hardwareFingerprintId?.trim().toLowerCase() ?? ""
  // 18 Oct 2026 (owner: "yes, like Bionic"): engine-control prices a qwen35
  // file from its own header and starts it on the ordinary plan
  // (`candidate_has_source_bounded_basis`); a reviewed profile that names this
  // exact file and computer still wins (`PlannedMemoryBinding::takes_unreviewed_path`).
  // So the answer is never a refusal any more: reviewed here, or ordinary.
  const reviewedHere = (input.profiles ?? CODEVALANCHE_DESKTOP_LOCAL_AI_REVIEWED_LAUNCH_PROFILES)
    .some((profile) => profile.artifactSha256 === artifact && profile.hardwareFingerprintId === fingerprintId)
  return reviewedHere ? "admitted" : "not_required"
}

/** True when a download may be offered: the model can start here, or needs no reviewed profile. */
export function isCodevalancheDesktopLocalAiLaunchOfferable(
  qualification: CodevalancheDesktopLocalAiLaunchQualification | null | undefined,
): boolean {
  return qualification === undefined || qualification === null
    || qualification === "admitted" || qualification === "not_required"
}

/**
 * One INSTALLED model's answer, as the local-ai GET lists it (`installedLaunch`,
 * lot C · C2 follow-up). Only models whose answer is not `not_required` are
 * listed, so an install of any other architecture reads exactly as before.
 */
export type CodevalancheDesktopLocalAiInstalledLaunch = {
  readonly tag: string
  readonly modelId: string
  readonly qualification: CodevalancheDesktopLocalAiLaunchQualification
}

/**
 * Should an INSTALLED model's Start be withheld? Only on proof: `not_admitted`.
 *
 * Stricter than the download door on purpose, and only in one case: an
 * `unverified` answer (this computer's hardware could not be read) withholds a
 * 16 GB download, because a download is expensive and cannot be taken back,
 * but it does not withhold Start on bytes already here, because a Start costs
 * seconds and the engine answers it with its own check. `not_admitted` is
 * certain either way: the file has no reviewed profile at all, or none names
 * this computer, and the engine refuses it at start.
 */
export function isCodevalancheDesktopLocalAiInstalledLaunchWithheld(
  answers: readonly CodevalancheDesktopLocalAiInstalledLaunch[] | null | undefined,
  model: { readonly modelId?: string | null; readonly tag?: string | null },
): boolean {
  if (!answers || answers.length === 0) return false
  return answers.some((answer) =>
    answer.qualification === "not_admitted"
    && ((Boolean(model.modelId) && answer.modelId === model.modelId)
      || (Boolean(model.tag) && answer.tag === model.tag)))
}

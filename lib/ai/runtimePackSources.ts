/** Immutable provider artifact authority; no runtime/state imports. */
export type CodevalancheRuntimePackSource = {
  readonly format: "codevalanche-runtime-pack-source/v1"
  readonly packId: string
  readonly descriptorFile: string
  readonly descriptorSha256: string
  readonly archive: {
    readonly file: string
    readonly format: "tgz" | "zip"
    readonly payloadRoot: string
    readonly url: string
    readonly sizeBytes: number
    readonly sha256: string
    readonly sha512: string
  }
  readonly publisher:
    | {
        readonly kind: "authenticode+npm"
        readonly package: "@openai/codex"
        readonly version: string
        readonly npmKeyId: string
        readonly npmSignature: string
        readonly npmPublicKeySpki: string
        readonly subjectSha256: string
        readonly thumbprintSha256: string
      }
    | {
        readonly kind: "codevalanche-ed25519+github"
        readonly repository: "ggml-org/llama.cpp"
        readonly tag: "b12977"
        readonly commit: string
        readonly signatureFile: string
      }
}

export const ON_DEMAND_RUNTIME_PACK_SOURCES = Object.freeze([
  Object.freeze({
    format: "codevalanche-runtime-pack-source/v1",
    packId: "codex-cli-win32-x64",
    descriptorFile: "codex-cli-0.179.0-win32-x64.codevalanche-runtime-pack.json",
    descriptorSha256: "778342f72ee6ca2cd8dbddc80d3a44875ee7a84fcf75f424cd868bc1c0480d36",
    archive: Object.freeze({
      file: "openai-codex-0.179.0-win32-x64.tgz",
      format: "tgz",
      payloadRoot: "package/vendor/x86_64-pc-windows-msvc",
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-win32-x64.tgz",
      sizeBytes: 171_569_812,
      sha256: "af7baa2ba1106e278cb26da29cb6e3f9b7fc8d358e6ed5363aa3a50313889799",
      sha512: "+5PWoSzczP4pq5IiBTSSyQme0kbpYBRYqKbpZ8lxkH3InEa93WlHhYEAJ/yWem1zE2/YboHeF4hgoSC8Aj+mdg==",
    }),
    publisher: Object.freeze({
      kind: "authenticode+npm",
      package: "@openai/codex",
      version: "0.179.0-win32-x64",
      npmKeyId: "SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U",
      npmSignature: "MEUCID4uw2xAh/LDtTED85BrISZinR8hXUBzTC4v2KfaxBjKAiEA2GtZokuiQxcvyHu4bUFS7hUzKFxDUU4FExKyVqT1dYM=",
      npmPublicKeySpki: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==",
      // Signer UNCHANGED (subject 308ceaf9…); the leaf certificate is NEW again in
      // 0.179.0 (4345fbc3…; was 50ed3a9a… for 0.156.1, e64a08aa… for 0.156.0, f62f01ce… for 0.155.1,
      // fbf156a1… for 0.154.0), measured with
      // readCodevalancheProcessSupervisorAuthenticodeIdentity on the verified tarball.
      subjectSha256: "308ceaf94b7784108ba3dc76bd87a6614ce5d4ab73b3d0857f1ce828598dbcb3",
      thumbprintSha256: "4345fbc3f2e203b3a7f7ec543e3fbe865524991f959ea34aeb3c07bddf2f3ada",
    }),
  }),
  Object.freeze({
    format: "codevalanche-runtime-pack-source/v1",
    packId: "llama-cpp-vulkan-x64",
    descriptorFile: "llama-cpp-b12977.codevalanche-runtime-pack.json",
    descriptorSha256: "b7a663ea1ec112cf37fb35c5ae42440db18632b6931ca306fc0478c94b6f2930",
    archive: Object.freeze({
      file: "llama-b12977-bin-win-vulkan-x64.zip",
      format: "zip",
      payloadRoot: "",
      url: "https://github.com/ggml-org/llama.cpp/releases/download/b12977/llama-b12977-bin-win-vulkan-x64.zip",
      sizeBytes: 38_599_391,
      sha256: "7eb25d19b6279242eadcd6bca45a1ffb2660b7de7fe074014ae6e2dc739c511f",
      sha512: "dYKQeddCvuEzhBtPWFTurziSRkZXu9rs9XS9ilz9vjfoj2Gk4Spnw4MHk3ZVmSHN+g7Yz9c9JNQ1BrXjaEffhQ==",
    }),
    publisher: Object.freeze({
      kind: "codevalanche-ed25519+github",
      repository: "ggml-org/llama.cpp",
      tag: "b12977",
      commit: "1579b02545274244eb159d204218d8dfab37baf0",
      signatureFile: "llama-cpp-b12977.codevalanche-runtime-pack.json.sig",
    }),
  }),
] as const satisfies readonly CodevalancheRuntimePackSource[])

export function listCodevalancheRuntimePackSources(): readonly CodevalancheRuntimePackSource[] {
  return ON_DEMAND_RUNTIME_PACK_SOURCES
}


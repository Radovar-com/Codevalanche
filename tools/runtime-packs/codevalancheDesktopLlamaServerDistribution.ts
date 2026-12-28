export type CodevalancheLlamaServerTarget = "win32-x64" | "darwin-arm64"

type CodevalancheLlamaServerClosureFile = {
  readonly runtimeName: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly archiveMember?: string
  readonly archiveSymlinkTarget?: string
}

export type CodevalancheLlamaServerDistributionDescriptor = {
  readonly target: CodevalancheLlamaServerTarget
  readonly platform: "win32" | "darwin"
  readonly arch: "x64" | "arm64"
  readonly upstream: {
    readonly repository: "ggml-org/llama.cpp"
    // Windows pins b12977 (qwen4exp since b10660; the qwen4 pre-tokenizer
    // since b12969, ggml-org/llama.cpp#33626); macOS stays on b10453 until its
    // archive is fetched and verified the same way.
    readonly tag: "b10453" | "b12977"
    readonly commit: "3cb7ffb1a1f612d5e4a46244ae5a3c77ad934a70" | "1579b02545274244eb159d204218d8dfab37baf0"
  }
  readonly archive: {
    readonly file: string
    readonly url: string
    readonly sizeBytes: number | null
    readonly sha256: string
    readonly root: string
    readonly format: "zip" | "tar.gz"
  }
  readonly package: {
    readonly schema: "codevalanche.llama-server.package@2"
    readonly manifestFile: "codevalanche-llama-server-package.json"
    readonly outputDirectoryName: "llama-server-package"
    readonly entrypoint: string
    readonly licenceFile: string
  }
  readonly licence: {
    readonly name: "MIT"
    readonly sizeBytes: 1078
    readonly sha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d"
    readonly archiveMember: string | null
  }
  readonly accelerators: readonly ("cpu" | "vulkan" | "metal")[]
  readonly files: readonly CodevalancheLlamaServerClosureFile[]
  readonly runtimePack: {
    readonly packId: string
    readonly os: readonly ("windows" | "macos")[]
    readonly arch: readonly ("x64" | "arm64")[]
    readonly accelerators: readonly ("cpu" | "vulkan" | "metal")[]
    readonly artifactFormats: readonly ["gguf"]
    readonly operations: readonly ["chat"]
    readonly protocolVersions: readonly [1]
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

const COMMON = {
  upstream: {
    repository: "ggml-org/llama.cpp",
    tag: "b10453",
    commit: "3cb7ffb1a1f612d5e4a46244ae5a3c77ad934a70",
  },
  package: {
    schema: "codevalanche.llama-server.package@2",
    manifestFile: "codevalanche-llama-server-package.json",
    outputDirectoryName: "llama-server-package",
  },
  licence: {
    name: "MIT",
    sizeBytes: 1078,
    sha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
  },
} as const

const WINDOWS_X64: CodevalancheLlamaServerDistributionDescriptor = {
  target: "win32-x64",
  platform: "win32",
  arch: "x64",
  upstream: {
    repository: "ggml-org/llama.cpp",
    tag: "b12977",
    commit: "1579b02545274244eb159d204218d8dfab37baf0",
  },
  archive: {
    file: "llama-b12977-bin-win-vulkan-x64.zip",
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b12977/llama-b12977-bin-win-vulkan-x64.zip",
    sizeBytes: 38599391,
    sha256: "7eb25d19b6279242eadcd6bca45a1ffb2660b7de7fe074014ae6e2dc739c511f",
    root: "",
    format: "zip",
  },
  package: { ...COMMON.package, entrypoint: "llama-server.exe", licenceFile: "LICENSE-llama.cpp.txt" },
  licence: { ...COMMON.licence, archiveMember: null },
  accelerators: ["cpu", "vulkan"],
  files: [
    { runtimeName: "llama-server.exe", sizeBytes: 10240, sha256: "7398415776427543d9c123a8473f20890f310d72cf6cc7500cf54266c6558ff6" },
    { runtimeName: "llama.dll", sizeBytes: 4300800, sha256: "cb05b45b711db2a108badc576c64f27252e4ad8d570c5f83487c6728f3a18a8d" },
    { runtimeName: "ggml.dll", sizeBytes: 78848, sha256: "8d9e6adfdc1487c62e729402cf6f4647f2a6adf323f7fd96aaf77ff3a2b2112e" },
    { runtimeName: "ggml-base.dll", sizeBytes: 856064, sha256: "1197154fccbceb288ef002e27b5901b034c9c3cb2ce488e125ba26599aae6636" },
    { runtimeName: "ggml-vulkan.dll", sizeBytes: 43320832, sha256: "398af643eab9cb68af95963c3f35852cd36f1a2f78ab6f05f9f0055029ded7cd" },
    { runtimeName: "ggml-cpu-alderlake.dll", sizeBytes: 1510912, sha256: "7ef39a22a0afd0fe531dd4c6110071953ed998d3fe418dea71b9df116f30a0b2" },
    { runtimeName: "ggml-cpu-cannonlake.dll", sizeBytes: 1746432, sha256: "15d6747836c5a9efec9b44c0c1490168ba4b84435742113d29d1d9bbf025078d" },
    { runtimeName: "ggml-cpu-cascadelake.dll", sizeBytes: 1715712, sha256: "c07a54dd7ab4b7e6c153d0b1b7b7e12e313fc5c58d6ba025b75f3331b5df1351" },
    { runtimeName: "ggml-cpu-cooperlake.dll", sizeBytes: 1725440, sha256: "a4782c6c7084a870caa0045f0003e4979faf3dac4997f0bfb83d6887a8f15725" },
    { runtimeName: "ggml-cpu-haswell.dll", sizeBytes: 1517568, sha256: "db1acde936203c8ab302ec6d1447eb6563bef85fe85bcb54c3962e962b8b3f48" },
    { runtimeName: "ggml-cpu-icelake.dll", sizeBytes: 1724416, sha256: "29c39694f37e38a8722f4e9ccd3ebd5e914050ca6f882e2fb5e517fb6505d02c" },
    { runtimeName: "ggml-cpu-ivybridge.dll", sizeBytes: 1383936, sha256: "61bd1b00b6e21ee4b455ca69050869d4e7ea981beafed1905bef3c10fb1e4016" },
    { runtimeName: "ggml-cpu-piledriver.dll", sizeBytes: 1378816, sha256: "bd1d4efe1f27aec228465384efdc703cf6f4256be362c9710bf2e084de0e5832" },
    { runtimeName: "ggml-cpu-sandybridge.dll", sizeBytes: 1355264, sha256: "12954e62ccc62a928b0d09877fa2376c0a45cfed1efbd79beaaf3a865c687783" },
    { runtimeName: "ggml-cpu-sapphirerapids.dll", sizeBytes: 2003456, sha256: "7899b35b868773201bf3bab6cc3f14213e63fe38c00d0000a6c9b4bc7d383ced" },
    { runtimeName: "ggml-cpu-skylakex.dll", sizeBytes: 1738240, sha256: "1dcfedb4e2890e0951da82019014d974a4f519482cc8b81acf23949bcda6ae2a" },
    { runtimeName: "ggml-cpu-sse42.dll", sizeBytes: 977408, sha256: "6f5af0fe89ab331889f13ff89a42edc254fe7ac5f9d06d26b9a53c205bc87549" },
    { runtimeName: "ggml-cpu-x64.dll", sizeBytes: 970240, sha256: "781d113b75a4c09ae71fbca659fd34122b4eb350ca5df6cc257f007f80c3a9ee" },
    { runtimeName: "ggml-cpu-zen4.dll", sizeBytes: 1733632, sha256: "cbbb082f2d19b914915f63805909d16861f3669eaec2f9e322900bd60ae37b05" },
    { runtimeName: "libomp.dll", sizeBytes: 856064, sha256: "1e4222f195d84e7355109d778e751dfe3c085e42c947f7fe3d7853181329dd40" },
    // libomp.dll is LLVM OpenMP (Apache-2.0 WITH LLVM-exception); its licence
    // text ships beside it, verbatim from the release zip.
    { runtimeName: "LICENSE-LLVM-OpenMP", sizeBytes: 19741, sha256: "fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4" },
    { runtimeName: "llama-common.dll", sizeBytes: 8859136, sha256: "8180d5945d2c9aae9ec5b4bedede7611dce94dfcc90d9685e5f4057c3fc562c2" },
    { runtimeName: "llama-server-impl.dll", sizeBytes: 10155008, sha256: "fd7c81480923c46db32404818229bf215fb0d98f3e074f9fa7c767d49d896cb4" },
    { runtimeName: "mtmd.dll", sizeBytes: 3053568, sha256: "49594a8cffb786df783f0a563cadc372ce015c12bdfd649567c9b39744cd1473" },
  ],
  runtimePack: {
    packId: "llama-cpp-vulkan-x64",
    os: ["windows"],
    arch: ["x64"],
    accelerators: ["cpu", "vulkan"],
    artifactFormats: ["gguf"],
    operations: ["chat"],
    protocolVersions: [1],
  },
}

const DARWIN_ARM64: CodevalancheLlamaServerDistributionDescriptor = {
  target: "darwin-arm64",
  platform: "darwin",
  arch: "arm64",
  upstream: COMMON.upstream,
  archive: {
    file: "llama-b10453-bin-macos-arm64.tar.gz",
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b10453/llama-b10453-bin-macos-arm64.tar.gz",
    sizeBytes: 11072482,
    sha256: "f1531b1c520f8b473d83352c5eec2f4f43bd0a54f9ca1366a6f202211cfbc098",
    root: "llama-b10453",
    format: "tar.gz",
  },
  package: { ...COMMON.package, entrypoint: "llama-server", licenceFile: "LICENSE" },
  licence: { ...COMMON.licence, archiveMember: "LICENSE" },
  accelerators: ["cpu", "metal"],
  files: [
    { runtimeName: "llama-server", sizeBytes: 33472, sha256: "e7d9f892260d2e48b63bf7cbe9e263c8fc07fd5851fadd970aa741242efa7f29" },
    { runtimeName: "libllama-server-impl.dylib", sizeBytes: 9550120, sha256: "83402c1afa3c6308657c63b09b81636f6a4fb9c6ade2ffa01e8ff8f93f1ed1f3" },
    { runtimeName: "libllama-common.0.dylib", archiveSymlinkTarget: "libllama-common.0.1.0.dylib", sizeBytes: 7929064, sha256: "bb0c14d3cbdeb91a28c1d428554675df321ecf3573d1f5ea299e5dd1f3ee29b1" },
    { runtimeName: "libmtmd.0.dylib", archiveSymlinkTarget: "libmtmd.0.1.0.dylib", sizeBytes: 1319984, sha256: "33f200489eb783e4532cd2c62eff0451f160f4bcfc98a1189e94112731455f14" },
    { runtimeName: "libllama.0.dylib", archiveSymlinkTarget: "libllama.0.1.0.dylib", sizeBytes: 2890272, sha256: "a232596fa83cb04a006d805d25dbb5c5db7c706651b278b77a1a62e033acdb9a" },
    { runtimeName: "libggml.0.dylib", archiveSymlinkTarget: "libggml.0.20.0.dylib", sizeBytes: 59872, sha256: "01e116f3f840b5e227fb9c7fd0e7a5cc282b5c73784940b7660627fed79478b8" },
    { runtimeName: "libggml-cpu.0.dylib", archiveSymlinkTarget: "libggml-cpu.0.20.0.dylib", sizeBytes: 918064, sha256: "b3694d111056ed6073a4d1f5f13e928f340e06906f713d0cc86c66a34d52a0f1" },
    { runtimeName: "libggml-blas.0.dylib", archiveSymlinkTarget: "libggml-blas.0.20.0.dylib", sizeBytes: 58776, sha256: "16e8542c4df78d2d111eb5dcaff41cf1b27ba06980f4a658f0f18508d9824167" },
    { runtimeName: "libggml-metal.0.dylib", archiveSymlinkTarget: "libggml-metal.0.20.0.dylib", sizeBytes: 900968, sha256: "040648104a0308e878e513a3289f459b6c164ef5eef4954e71af4e09d6800813" },
    { runtimeName: "libggml-rpc.0.dylib", archiveSymlinkTarget: "libggml-rpc.0.20.0.dylib", sizeBytes: 133776, sha256: "528a96c3a1fd5d890390b47622c2aa75a39575fb5bef1c673d442f48bc542658" },
    { runtimeName: "libggml-base.0.dylib", archiveSymlinkTarget: "libggml-base.0.20.0.dylib", sizeBytes: 730072, sha256: "4f87d6ffc9570e84f9049ea6f5c2b7b9cec9366a1a7f967a4a2d597c36e83f56" },
  ],
  runtimePack: {
    packId: "llama-cpp-metal-arm64",
    os: ["macos"],
    arch: ["arm64"],
    accelerators: ["cpu", "metal"],
    artifactFormats: ["gguf"],
    operations: ["chat"],
    protocolVersions: [1],
  },
}

export const CODEVALANCHE_LLAMA_SERVER_DISTRIBUTIONS = deepFreeze({
  "win32-x64": WINDOWS_X64,
  "darwin-arm64": DARWIN_ARM64,
} satisfies Readonly<Record<CodevalancheLlamaServerTarget, CodevalancheLlamaServerDistributionDescriptor>>)

export function codevalancheLlamaServerDistributionDescriptor(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): CodevalancheLlamaServerDistributionDescriptor | null {
  return CODEVALANCHE_LLAMA_SERVER_DISTRIBUTIONS[`${platform}-${arch}` as CodevalancheLlamaServerTarget] ?? null
}

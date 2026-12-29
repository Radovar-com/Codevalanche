export type CodevalancheManagedLlamaServerExecutableCandidate = {
  readonly source: "env" | "runtime-pack" | "packaged" | "platform"
  readonly path: string
  readonly reason: string
}

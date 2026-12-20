export type CodevalancheVercelConfirmation = Readonly<{
  step: "publish" | "production"
  project: string
  scope: string
  environment: "preview" | "production"
  source: string
  files?: readonly string[]
}>
export type CodevalancheVercelDeployResult = Readonly<{
  status: "ready" | "unverified" | "build_failed" | "cancelled"
  url?: string
  verified?: boolean
  log?: string
  mayHavePublished?: true
}>
export type VercelConfirmationView = CodevalancheVercelConfirmation
export type VercelResultView = CodevalancheVercelDeployResult & {project:string;environment:"preview"|"production"}

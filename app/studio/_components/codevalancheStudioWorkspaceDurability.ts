export type WorkspaceRecovery = {
  retry: () => void
  checking: boolean
  restoreId: string | null
  dismiss: () => void
}

export function isCodevalancheDesktopAgentRunAuthorityCurrent(
  capturedIdentity: string,
  currentIdentity: string,
) {
  return capturedIdentity === currentIdentity
}

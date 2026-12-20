/** Display only: never used to resolve or authorize filesystem access. */
export function formatCodevalancheStudioProjectLocation(root: string, home?: string): string {
  const normalized = root.replace(/\\/g, "/").replace(/\/+$/, ""), base = home?.replace(/\\/g, "/").replace(/\/+$/, "")
  const windows = /^[a-z]:\//i.test(normalized) || normalized.startsWith("//")
  const compare = (value: string) => windows ? value.toLowerCase() : value
  const relative = base && compare(normalized).startsWith(`${compare(base)}/`) ? normalized.slice(base.length + 1) : normalized
  return windows ? relative.replace(/\//g, "\\") : relative
}

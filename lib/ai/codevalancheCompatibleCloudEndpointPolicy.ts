/** Cloud configuration syntax only. The remote_api transport independently resolves and pins public DNS addresses. */
export function normalizeCodevalancheCompatibleCloudBaseUrl(value: unknown): string {
  const invalid = () => new Error("compatible_cloud_endpoint_invalid")
  if (typeof value !== "string" || !value || value.length > 2048 || value !== value.trim() || !/^https:\/\//iu.test(value)
    || value.slice(8).split("/")[0]!.includes("@")
    || Array.from(value).some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)
    || /[\\?#]/u.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/iu.test(value)) throw invalid()
  let url: URL
  try { url = new URL(value) } catch { throw invalid() }
  const host = url.hostname.toLowerCase()
  // A manually configured cloud service must name DNS, never a local service or literal IP.
  if (url.protocol !== "https:" || url.username || url.password || !host.includes(".") || host.endsWith(".")
    || host.includes(":") || /^[0-9.]+$/u.test(host) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(host)
    || host.split(".").some(label => label.length > 63 || label.startsWith("-") || label.endsWith("-"))
    || /(?:^|\.)(?:localhost|local|internal|lan|home)$/u.test(host)) throw invalid()
  return url.href.replace(/\/+$/u, "")
}

// Desktop can mint a different loopback address for each Studio profile.
// Match desktop/src-tauri/src/proxy/origin.rs without accepting DNS suffixes.
export function isRecordingOrigin(location: Pick<Location,"protocol"|"hostname">) {
  const { protocol, hostname } = location
  if (protocol !== "http:" && protocol !== "https:") return false
  if (["127.0.0.1", "localhost", "[::1]"].includes(hostname)) return true
  const parts = hostname.split(".")
  return parts.length === 4 && parts[0] === "127" &&
    parts.slice(1).every(octet => /^[1-9]\d{0,2}$/.test(octet) && Number(octet) <= 254)
}

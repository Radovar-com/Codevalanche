import net from "node:net"
import { appendFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"

const original = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = args[0]
  const options = Array.isArray(first) ? first[0] : first
  const host = typeof options === "object" && options ? options.host : typeof args[1] === "string" ? args[1] : "localhost"
  const unix = typeof options === "object" && options?.path || typeof options === "string" && !/^\d+$/u.test(options)
  if (!unix && host && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    if (process.env.ASTRA75_NETWORK_LOG) appendFileSync(process.env.ASTRA75_NETWORK_LOG, JSON.stringify({ host, blocked: true }) + "\n")
    throw new Error(`ASTRA75 blocked non-loopback connection: ${host}`)
  }
  return original.apply(this, args)
}
syncBuiltinESMExports()

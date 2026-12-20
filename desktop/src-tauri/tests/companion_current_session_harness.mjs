import { readFileSync } from "node:fs"
import { createEmptyDeviceRegistry, enrolDevice, buildSignaturePayload, signRequest } from "../../bridge/pairing.mjs"
import { writeFileAtomicDurable } from "../../bridge/durable-file-io.mjs"
// The registry file the bridge host reads (what the retired Node host's
// saveDeviceRegistry wrote): pretty JSON, owner-only.
const saveDeviceRegistry = (path, registry) => writeFileAtomicDurable(path, JSON.stringify(registry, null, 2), { mode: 0o600 })
const input = JSON.parse(readFileSync(0, "utf8"))
if (input.action === "enrol") {
  const paired = enrolDevice(createEmptyDeviceRegistry(), { name: "Current session fixture" })
  await saveDeviceRegistry(input.registryPath, paired.registry)
  process.stdout.write(JSON.stringify({deviceId:paired.deviceId,deviceSecret:paired.deviceSecret}))
} else if (input.action === "enrol-siblings") {
  const phone = enrolDevice(createEmptyDeviceRegistry(), { name: "Phone fixture" })
  const browser = enrolDevice(phone.registry, { name: "Browser fixture", deviceKind: "browser" })
  await saveDeviceRegistry(input.registryPath, browser.registry)
  const identity = ({ deviceId, deviceSecret }) => ({ deviceId, deviceSecret })
  process.stdout.write(JSON.stringify({ phone: identity(phone), browser: identity(browser) }))
} else if (input.action === "studio-message-contract") {
  const fetchLocal = (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(3000) })
  const boot = await fetchLocal(input.bootstrapUrl, { redirect: "manual" })
  const cookie = boot.headers.getSetCookie().map(value => value.split(";")[0]).join("; ")
  const header = "x-codevalanche-message-contract"
  const metadata = await fetchLocal(input.origin + "/api/codevalanche-desktop/agent/message-contract", {
    // The Studio window names the generated wire fingerprint with its revision.
    headers: { cookie, [header]: String(input.revision), ...(input.fingerprint ? { [header + "-fingerprint"]: input.fingerprint } : {}) },
  })
  const marker = metadata.headers.get(header)
  const target = input.origin + "/api/codevalanche-desktop/agent/runs"
  const marked = await fetchLocal(target, { headers: { cookie, [header]: marker } })
  const unmarked = await fetchLocal(target, { headers: { cookie } })
  process.stdout.write(JSON.stringify({
    metadata: metadata.status,
    marked: marked.status,
    markedOk: (await marked.json()).ok,
    unmarked: unmarked.status,
  }))
} else {
  const timestamp = Date.now(), body = input.body === undefined ? "" : JSON.stringify(input.body)
  const method = input.method ?? "GET"
  try {
    const response = await fetch(input.origin + input.path, {
      method, headers: {
        "x-codevalanche-device-id": input.deviceId,
        "x-codevalanche-device-timestamp": String(timestamp),
        "x-codevalanche-device-signature": signRequest(input.deviceSecret,
          buildSignaturePayload({method,path:input.path,timestamp,body})),
        ...(body ? {"content-type":"application/json"} : {}),
        Cookie: "codevalanche_session=phone-cannot-name-desktop-user",
      }, ...(body ? {body} : {}), signal: AbortSignal.timeout(3000),
    })
    const text = await response.text()
    let payload
    try { payload = JSON.parse(text) } catch { payload = {error:text} }
    process.stdout.write(JSON.stringify({status:response.status,body:payload}))
  } catch { process.stdout.write(JSON.stringify({connectionClosed:true})) }
}

import assert from "node:assert/strict"
import { createServer } from "node:http"
import test from "node:test"

import {
  classifyCodevalancheOutboundAddress,
  createCodevalancheOutboundHttpClient,
  CodevalancheOutboundHttpError,
  type CodevalancheOutboundDispatchPlan,
} from "../lib/runtime/codevalancheOutboundHttpClient.ts"

function assertOutboundError(error: unknown, code: string): true {
  assert.ok(error instanceof CodevalancheOutboundHttpError)
  assert.equal(error.code, code)
  return true
}

function assertRedactedAbort(error: unknown, secret: string): true {
  assert.ok(error instanceof Error)
  assert.equal(error.name, "AbortError")
  assert.equal(error.message.includes(secret), false)
  return true
}

test("identity administration permits PUT and DELETE only in its bounded public and loopback lanes", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "1.1.1.1", family: 4 }],
    dispatch: async plan => { plans.push(plan); return new Response(null, { status: 204 }) },
  })
  for (const [kind, url] of [
    ["identity_admin", "https://identity.example.test/admin/realms/app/users/id"],
    ["loopback_identity", "http://127.0.0.1:8080/admin/realms/app/users/id"],
  ] as const) {
    for (const method of ["PUT", "DELETE"]) {
      const response = await client.fetch(kind, url, { method, body: '{"enabled":false}', redirect: "error" })
      assert.equal(response.status, 204)
      assert.equal(plans.at(-1)?.method, method)
      assert.equal(new TextDecoder().decode(plans.at(-1)!.body!), '{"enabled":false}')
    }
    for (const method of ["PATCH", "TRACE", "CONNECT", "OPTIONS"]) {
      await assert.rejects(client.fetch(kind, url, { method }), error => assertOutboundError(error, "method_forbidden"))
    }
  }
  await assert.rejects(client.fetch("identity_admin", "http://identity.example.test/admin"), error => assertOutboundError(error, "scheme_forbidden"))
  await assert.rejects(client.fetch("identity_admin", "https://127.0.0.1/admin"), error => assertOutboundError(error, "address_forbidden"))
  await assert.rejects(client.fetch("loopback_identity", "https://identity.example.test/admin"), error => assertOutboundError(error, "address_forbidden"))
  assert.equal(plans.length, 4, "refused methods, schemes and destinations open no transport")
})

test("outbound address classification is closed over IPv4 and IPv6 special-use ranges", () => {
  for (const address of [
    "127.0.0.1",
    "127.42.9.7",
    "::1",
  ]) {
    assert.equal(classifyCodevalancheOutboundAddress(address), "loopback", address)
  }

  for (const address of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "168.63.129.16",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "100::1",
    "2001:db8::1",
    "2002::1",
    "3fff::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
  ]) {
    assert.equal(classifyCodevalancheOutboundAddress(address), "forbidden", address)
  }

  for (const address of [
    "8.8.8.8",
    "1.1.1.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
  ]) {
    assert.equal(classifyCodevalancheOutboundAddress(address), "public", address)
  }

  assert.equal(classifyCodevalancheOutboundAddress("not-an-address"), "forbidden")
})

test("identity credentials never follow redirects and responses remain bounded", async () => {
  for (const kind of ["identity_admin", "loopback_identity"] as const) {
    const url=kind === "identity_admin" ? "https://identity.example.test/admin" : "http://127.0.0.1/admin"
    let dispatches=0
    const client=createCodevalancheOutboundHttpClient({
      resolve: async()=>[{address:"1.1.1.1",family:4}],
      dispatch: async()=>{dispatches++;return new Response(null,{status:307,headers:{location:"https://other.example.test/admin"}})},
    })
    await assert.rejects(client.fetch(kind,url,{method:"PUT",headers:{authorization:"Bearer private"},body:"{}",redirect:"follow"}),error=>assertOutboundError(error,"redirect_forbidden"))
    assert.equal(dispatches,1)
    const bounded=createCodevalancheOutboundHttpClient({
      resolve: async()=>[{address:"1.1.1.1",family:4}],
      dispatch: async()=>new Response("12345"),
      policies:{[kind]:{maxResponseBytes:4}},
    })
    await assert.rejects(async()=>{const response=await bounded.fetch(kind,url);await response.text()},error=>assertOutboundError(error,"response_body_too_large"))
  }
})

test("outbound policy overrides may tighten but never raise a class budget", () => {
  assert.doesNotThrow(() => createCodevalancheOutboundHttpClient({
    policies: { remote_api: { maxConcurrent: 1, maxQueue: 0 } },
  }))
  assert.throws(
    () => createCodevalancheOutboundHttpClient({
      policies: { remote_api: { maxConcurrent: 9 } },
    }),
    (error) => assertOutboundError(error, "class_invalid"),
  )
  assert.throws(
    () => createCodevalancheOutboundHttpClient({
      policies: { artifact_download: { maxRedirects: 6 } },
    }),
    (error) => assertOutboundError(error, "class_invalid"),
  )
})

const SPEECH_UPLOAD_AUDIO_LIMIT_BYTES = 10 * 1024 * 1024

function buildSpeechUploadForm(audioBytes: number): FormData {
  const form = new FormData()
  form.append("file", new Blob([new Uint8Array(audioBytes)], { type: "audio/wav" }), "voice.wav")
  form.append("model", "whisper-test")
  form.append("response_format", "json")
  return form
}

test("speech_upload serializes an exact 10 MiB audio part with a bounded multipart envelope", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async (plan) => {
      plans.push(plan)
      return new Response(null, { status: 204 })
    },
  })

  const response = await client.fetch("speech_upload", "https://speech.example.test/v1/audio/transcriptions", {
    method: "POST",
    body: buildSpeechUploadForm(SPEECH_UPLOAD_AUDIO_LIMIT_BYTES),
    redirect: "follow",
  })

  assert.equal(response.status, 204)
  assert.equal(plans.length, 1)
  assert.match(plans[0]?.headers.get("content-type") ?? "", /^multipart\/form-data; boundary=/)
  assert.ok((plans[0]?.body.byteLength ?? 0) > SPEECH_UPLOAD_AUDIO_LIMIT_BYTES)
  assert.ok((plans[0]?.body.byteLength ?? Infinity) <= SPEECH_UPLOAD_AUDIO_LIMIT_BYTES + 64 * 1024)
  assert.equal(plans[0]?.headers.get("content-length"), String(plans[0]?.body.byteLength))
})

test("speech_upload refuses multipart audio above 10 MiB before DNS or dispatch", async () => {
  let resolveCalls = 0
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => {
      resolveCalls += 1
      return [{ address: "8.8.8.8", family: 4 }]
    },
    dispatch: async () => {
      dispatchCalls += 1
      return new Response("unexpected")
    },
  })

  await assert.rejects(
    client.fetch("speech_upload", "https://speech.example.test/v1/audio/transcriptions", {
      method: "POST",
      body: buildSpeechUploadForm(SPEECH_UPLOAD_AUDIO_LIMIT_BYTES + 1),
    }),
    (error) => assertOutboundError(error, "request_body_too_large"),
  )
  assert.equal(resolveCalls, 0)
  assert.equal(dispatchCalls, 0)
})

test("FormData is admitted only by speech_upload", async () => {
  let resolveCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => {
      resolveCalls += 1
      return [{ address: "8.8.8.8", family: 4 }]
    },
    dispatch: async () => new Response("unexpected"),
  })
  for (const [kind, url] of [
    ["remote_api", "https://speech.example.test/v1/audio"],
    ["loopback_runtime", "http://127.0.0.1:8178/v1/audio"],
  ] as const) {
    await assert.rejects(
      client.fetch(kind, url, { method: "POST", body: buildSpeechUploadForm(1) }),
      (error) => assertOutboundError(error, "request_body_forbidden"),
      kind,
    )
  }
  assert.equal(resolveCalls, 0)
})

test("speech_upload admits public HTTPS and exact loopback HTTP but refuses every other private destination", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async (hostname) => [{
      address: hostname === "speech.example.test" ? "8.8.8.8" : "127.0.0.1",
      family: 4,
    }],
    dispatch: async (plan) => {
      plans.push(plan)
      return new Response(null, { status: 204 })
    },
  })

  assert.equal((await client.fetch("speech_upload", "https://speech.example.test/v1/audio", {
    method: "POST",
    body: buildSpeechUploadForm(1),
  })).status, 204)
  assert.equal((await client.fetch("speech_upload", "http://127.0.0.1:8178/v1/audio", {
    method: "POST",
    body: buildSpeechUploadForm(1),
  })).status, 204)
  await assert.rejects(
    client.fetch("speech_upload", "https://10.0.0.7/v1/audio", {
      method: "POST",
      body: buildSpeechUploadForm(1),
    }),
    (error) => assertOutboundError(error, "address_forbidden"),
  )
  await assert.rejects(
    client.fetch("speech_upload", "http://speech.example.test/v1/audio", {
      method: "POST",
      body: buildSpeechUploadForm(1),
    }),
    (error) => assertOutboundError(error, "scheme_forbidden"),
  )
  assert.equal(plans.length, 2)
})

test("speech_upload reauthorizes redirects and strips credentials when the origin changes", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async (hostname) => [{
      address: hostname === "speech.example.test" ? "8.8.8.8" : "1.1.1.1",
      family: 4,
    }],
    dispatch: async (plan) => {
      plans.push(plan)
      return plans.length === 1
        ? new Response(null, {
            status: 307,
            headers: { Location: "https://speech-cdn.example.test/upload" },
          })
        : new Response('{"text":"done"}', { status: 200 })
    },
  })

  const response = await client.fetch("speech_upload", "https://speech.example.test/v1/audio", {
    method: "POST",
    redirect: "follow",
    headers: {
      Authorization: "Bearer must-not-cross-origin",
      "X-Api-Key": "must-not-cross-origin",
    },
    body: buildSpeechUploadForm(4),
  })

  assert.equal(await response.json().then((value) => (value as { text: string }).text), "done")
  assert.equal(plans.length, 2)
  assert.equal(plans[0]?.headers.get("authorization"), "Bearer must-not-cross-origin")
  assert.equal(plans[1]?.headers.has("authorization"), false)
  assert.equal(plans[1]?.headers.has("x-api-key"), false)
  assert.match(plans[1]?.headers.get("content-type") ?? "", /^multipart\/form-data; boundary=/)
  assert.deepEqual(plans[1]?.body, plans[0]?.body)
})

test("speech_upload permits no more than two preserved-POST redirects", async () => {
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response(null, {
        status: 307,
        headers: { Location: `https://speech.example.test/hop-${dispatchCalls}` },
      })
    },
  })
  await assert.rejects(
    client.fetch("speech_upload", "https://speech.example.test/v1/audio", {
      method: "POST",
      redirect: "follow",
      body: buildSpeechUploadForm(1),
    }),
    (error) => assertOutboundError(error, "redirect_limit_exceeded"),
  )
  assert.equal(dispatchCalls, 3)
})

test("a hosted speech upload redirect cannot cross into private DNS or loopback", async () => {
  for (const forbiddenAddress of ["169.254.169.254", "127.0.0.1"]) {
    let dispatchCalls = 0
    const client = createCodevalancheOutboundHttpClient({
      resolve: async (hostname) => [{
        address: hostname === "speech.example.test" ? "8.8.8.8" : forbiddenAddress,
        family: 4,
      }],
      dispatch: async () => {
        dispatchCalls += 1
        return new Response(null, {
          status: 307,
          headers: { Location: "https://metadata.example.test/upload" },
        })
      },
    })

    await assert.rejects(
      client.fetch("speech_upload", "https://speech.example.test/v1/audio", {
        method: "POST",
        redirect: "follow",
        headers: { Authorization: "Bearer private" },
        body: buildSpeechUploadForm(1),
      }),
      (error) => assertOutboundError(error, "address_forbidden"),
      forbiddenAddress,
    )
    assert.equal(dispatchCalls, 1)
  }

  let loopbackDispatchCalls = 0
  const loopbackClient = createCodevalancheOutboundHttpClient({
    resolve: async (hostname) => [{
      address: hostname === "localhost" ? "127.0.0.1" : "8.8.8.8",
      family: 4,
    }],
    dispatch: async () => {
      loopbackDispatchCalls += 1
      return new Response(null, {
        status: 307,
        headers: { Location: "https://speech.example.test/upload" },
      })
    },
  })
  await assert.rejects(
    loopbackClient.fetch("speech_upload", "http://localhost:8178/v1/audio", {
      method: "POST",
      redirect: "follow",
      body: buildSpeechUploadForm(1),
    }),
    (error) => assertOutboundError(error, "address_forbidden"),
  )
  assert.equal(loopbackDispatchCalls, 1)
})

test("speech_upload has independent DNS, total-time, and response-byte bounds", async () => {
  const dnsClient = createCodevalancheOutboundHttpClient({
    resolve: async () => await new Promise<never>(() => undefined),
    dispatch: async () => new Response("unexpected"),
    policies: { speech_upload: { dnsTimeoutMs: 10, responseTotalTimeoutMs: 1_000 } },
  })
  await assert.rejects(
    dnsClient.fetch("speech_upload", "https://speech.example.test/v1/audio", {
      method: "POST",
      body: buildSpeechUploadForm(1),
    }),
    (error) => assertOutboundError(error, "dns_timeout"),
  )

  const totalClient = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => await new Promise<Response>(() => undefined),
    policies: {
      speech_upload: { responseHeadersTimeoutMs: 1_000, responseTotalTimeoutMs: 10 },
    },
  })
  await assert.rejects(
    totalClient.fetch("speech_upload", "https://speech.example.test/v1/audio", {
      method: "POST",
      body: buildSpeechUploadForm(1),
    }),
    (error) => assertOutboundError(error, "response_total_timeout"),
  )

  const responseClient = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => new Response(new Uint8Array([1, 2, 3, 4, 5, 6])),
    policies: { speech_upload: { maxResponseBytes: 5 } },
  })
  const response = await responseClient.fetch("speech_upload", "https://speech.example.test/v1/audio", {
    method: "POST",
    body: buildSpeechUploadForm(1),
  })
  await assert.rejects(
    response.arrayBuffer(),
    (error) => assertOutboundError(error, "response_body_too_large"),
  )
})

test("remote and artifact classes reject literal or DNS-resolved internal addresses before dispatch", async () => {
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.7", family: 4 },
    ],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response("unexpected")
    },
  })

  for (const url of [
    "https://127.0.0.1/v1",
    "https://[::1]/v1",
    "https://169.254.169.254/latest/meta-data",
    "https://api.example.test/v1",
  ]) {
    await assert.rejects(
      client.fetch("remote_api", url),
      (error) => assertOutboundError(error, "address_forbidden"),
      url,
    )
  }

  await assert.rejects(
    client.fetch("artifact_download", "https://models.example.test/model.gguf"),
    (error) => assertOutboundError(error, "address_forbidden"),
  )
  assert.equal(dispatchCalls, 0)
})

test("URL authority, scheme, method, and request bytes are closed before resolution", async () => {
  let resolveCalls = 0
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => {
      resolveCalls += 1
      return [{ address: "8.8.8.8", family: 4 }]
    },
    dispatch: async () => {
      dispatchCalls += 1
      return new Response("unexpected")
    },
    policies: {
      remote_api: { maxRequestBytes: 4 },
    },
  })

  for (const [url, code] of [
    [" https://api.example.test/v1", "url_whitespace_forbidden"],
    ["https://api.\texample.test/v1", "url_whitespace_forbidden"],
    ["https://user:secret@api.example.test/v1", "url_credentials_forbidden"],
    ["https://api.example.test/v1#fragment", "url_fragment_forbidden"],
    ["http://api.example.test/v1", "scheme_forbidden"],
    ["file:///model.gguf", "url_invalid"],
  ] as const) {
    await assert.rejects(
      client.fetch("remote_api", url),
      (error) => assertOutboundError(error, code),
      url,
    )
  }
  await assert.rejects(
    client.fetch("remote_api", "https://api.example.test/v1", { method: "DELETE" }),
    (error) => assertOutboundError(error, "method_forbidden"),
  )
  await assert.rejects(
    client.fetch("remote_api", "https://api.example.test/v1", { method: "GET", body: "x" }),
    (error) => assertOutboundError(error, "request_body_forbidden"),
  )
  await assert.rejects(
    client.fetch("remote_api", "https://api.example.test/v1", { method: "POST", body: "12345" }),
    (error) => assertOutboundError(error, "request_body_too_large"),
  )
  await assert.rejects(
    client.fetch("remote_api", `https://api.example.test/${"a".repeat(16 * 1024)}`),
    (error) => assertOutboundError(error, "url_too_long"),
  )
  await assert.rejects(
    client.fetch("remote_api", "https://api.example.test/v1", {
      headers: { "X-Pad": "a".repeat(65_490) },
    }),
    (error) => assertOutboundError(error, "request_headers_too_large"),
  )
  assert.equal(resolveCalls, 0)
  assert.equal(dispatchCalls, 0)
})

test("runtime DELETE does not widen generic remote or download methods", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    dispatch: async (plan) => {
      plans.push(plan)
      return new Response(null, { status: 200 })
    },
  })

  // The managed engine's /api/delete shape: DELETE with a JSON body on loopback.
  const response = await client.fetch("loopback_runtime", "http://127.0.0.1:11540/api/delete", {
    method: "DELETE",
    body: '{"model":"qwen2.5:0.5b"}',
  })
  assert.equal(response.status, 200)
  assert.equal(plans.length, 1)
  assert.equal(plans[0]?.method, "DELETE")
  assert.equal(
    new TextDecoder().decode(plans[0]?.body ?? new Uint8Array()),
    '{"model":"qwen2.5:0.5b"}',
  )

  // Widened BY NAME, per class: generic remote and download DELETE stays refused.
  for (const [kind, url] of [
    ["remote_api", "https://api.example.test/v1"],
    ["artifact_download", "https://models.example.test/model.gguf"],
    ["loopback_download", "http://127.0.0.1:11540/api/delete"],
  ] as const) {
    await assert.rejects(
      client.fetch(kind, url, { method: "DELETE" }),
      (error) => assertOutboundError(error, "method_forbidden"),
      kind,
    )
  }
  // ...and a verb outside the closed vocabulary is refused even for the
  // widened class, so the door still fails closed on anything unknown.
  for (const method of ["PUT", "PATCH", "TRACE", "OPTIONS", "CONNECT"]) {
    await assert.rejects(
      client.fetch("loopback_runtime", "http://127.0.0.1:11540/api/delete", { method }),
      (error) => assertOutboundError(error, "method_forbidden"),
      method,
    )
  }
  assert.equal(plans.length, 1, "every refusal happened before dispatch")
})

test("loopback_download is loopback-pinned with a download-sized idle budget, not a raised global", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    dispatch: async (plan) => {
      plans.push(plan)
      return new Response('{"status":"success"}', { status: 200 })
    },
  })

  // The non-streaming /api/pull shape: a POST over plain http to the engine.
  const response = await client.fetch("loopback_download", "http://127.0.0.1:11540/api/pull", {
    method: "POST",
    body: '{"model":"qwen2.5:0.5b","stream":false}',
  })
  assert.equal(await response.text(), '{"status":"success"}')
  assert.equal(plans.length, 1)
  assert.equal(plans[0]?.method, "POST")

  // Same address discipline as loopback_runtime: a public resolution is
  // refused before any dispatch.
  let dispatchCalls = 0
  const publicClient = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response("unexpected")
    },
  })
  await assert.rejects(
    publicClient.fetch("loopback_download", "http://engine.example.test/api/pull"),
    (error) => assertOutboundError(error, "address_forbidden"),
  )
  assert.equal(dispatchCalls, 0)

  // The idle budget fits a 45-minute non-streaming pull, pinned through the
  // tighten-only invariant: an override may only LOWER a class budget, so
  // accepting 46 min proves the default is at least that, and refusing one
  // more millisecond proves it is exactly that.
  assert.doesNotThrow(() => createCodevalancheOutboundHttpClient({
    policies: {
      loopback_download: {
        responseHeadersTimeoutMs: 46 * 60_000,
        responseBodyIdleTimeoutMs: 46 * 60_000,
      },
    },
  }))
  assert.throws(
    () => createCodevalancheOutboundHttpClient({
      policies: { loopback_download: { responseBodyIdleTimeoutMs: 46 * 60_000 + 1 } },
    }),
    (error) => assertOutboundError(error, "class_invalid"),
  )
  // And the widening did NOT ride along onto the quick loopback class: its
  // idle deadline is still exactly 130_000 ms.
  assert.doesNotThrow(() => createCodevalancheOutboundHttpClient({
    policies: { loopback_runtime: { responseBodyIdleTimeoutMs: 130_000 } },
  }))
  assert.throws(
    () => createCodevalancheOutboundHttpClient({
      policies: { loopback_runtime: { responseBodyIdleTimeoutMs: 130_001 } },
    }),
    (error) => assertOutboundError(error, "class_invalid"),
  )
})

test("loopback_event_stream is a read-only, loopback-pinned feed class; loopback_runtime keeps its budgets", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    dispatch: async (plan) => {
      plans.push(plan)
      return new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const response = await client.fetch("loopback_event_stream", "http://127.0.0.1:4096/event", { headers: { accept: "text/event-stream" } })
  assert.equal(await response.text(), "data: {}\n\n")
  assert.equal(plans[0]?.method, "GET")
  for (const method of ["POST", "PUT", "DELETE"]) {
    await assert.rejects(client.fetch("loopback_event_stream", "http://127.0.0.1:4096/event", { method, body: "{}" }),
      (error) => assertOutboundError(error, "method_forbidden"), method)
  }
  const publicClient = createCodevalancheOutboundHttpClient({ resolve: async () => [{ address: "8.8.8.8", family: 4 }], dispatch: async () => new Response("unexpected") })
  await assert.rejects(publicClient.fetch("loopback_event_stream", "http://agent.example.test/event"), (error) => assertOutboundError(error, "address_forbidden"))
  assert.equal(plans.length, 1, "every refusal happened before dispatch")
  // Its long silence is its own: the tighten-only invariant still pins loopback_runtime at 130 s idle.
  assert.doesNotThrow(() => createCodevalancheOutboundHttpClient({ policies: { loopback_event_stream: { responseBodyIdleTimeoutMs: 30 * 60_000 } } }))
  assert.throws(() => createCodevalancheOutboundHttpClient({ policies: { loopback_event_stream: { responseBodyIdleTimeoutMs: 30 * 60_000 + 1 } } }),
    (error) => assertOutboundError(error, "class_invalid"))
  assert.throws(() => createCodevalancheOutboundHttpClient({ policies: { loopback_runtime: { responseBodyIdleTimeoutMs: 130_001 } } }))
})

test("request bodies are snapshotted before queueing or DNS resolution", async () => {
  let dispatchedBody: Uint8Array | null = null
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async (plan) => {
      dispatchedBody = plan.body
      return new Response(null, { status: 204 })
    },
  })
  const body = new Uint8Array([1, 2, 3])
  const request = client.fetch("remote_api", "https://api.example.test/v1", {
    method: "POST",
    body,
  })
  body.fill(9)

  assert.equal((await request).status, 204)
  assert.deepEqual(Array.from(dispatchedBody ?? []), [1, 2, 3])
})

test("loopback class requires every resolved address to remain loopback", async () => {
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "8.8.8.8", family: 4 },
    ],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response("unexpected")
    },
  })

  await assert.rejects(
    client.fetch("loopback_runtime", "http://localhost:11434/api/tags"),
    (error) => assertOutboundError(error, "address_forbidden"),
  )
  await assert.rejects(
    client.fetch("loopback_runtime", "https://api.example.test/v1"),
    (error) => assertOutboundError(error, "address_forbidden"),
  )
  assert.equal(dispatchCalls, 0)
})

test("localhost prefers IPv4 when a contained service is bound to 127.0.0.1", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [
      { address: "::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ],
    dispatch: async (plan) => {
      plans.push(plan)
      return new Response("ok")
    },
  })

  const response = await client.fetch("loopback_runtime", "https://localhost:8443/health")
  assert.equal(response.status, 200)
  assert.equal(plans[0]?.hostname, "localhost")
  assert.equal(plans[0]?.address, "127.0.0.1")
  assert.equal(plans[0]?.family, 4)
  assert.equal(plans[0]?.serverName, "localhost")
})

test("authorized transport receives one pinned address with original Host and TLS SNI", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  let resolveCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async (hostname) => {
      resolveCalls += 1
      assert.equal(hostname, "api.example.test")
      return [{ address: "8.8.8.8", family: 4 }]
    },
    dispatch: async (plan) => {
      plans.push(plan)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    },
  })

  const response = await client.fetch("remote_api", "https://api.example.test:8443/v1/responses", {
    method: "POST",
    headers: {
      Authorization: "Bearer private-value",
      "Content-Type": "application/json",
    },
    body: "{}",
    redirect: "error",
  })

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  assert.equal(resolveCalls, 1)
  assert.equal(plans.length, 1)
  assert.equal(plans[0]?.hostname, "api.example.test")
  assert.equal(plans[0]?.address, "8.8.8.8")
  assert.equal(plans[0]?.family, 4)
  assert.equal(plans[0]?.hostHeader, "api.example.test:8443")
  assert.equal(plans[0]?.serverName, "api.example.test")
  assert.equal(plans[0]?.headers.get("authorization"), "Bearer private-value")
  assert.equal(plans[0]?.headers.get("host"), "api.example.test:8443")
  assert.equal(plans[0]?.headers.get("accept-encoding"), "identity")
})

test("native transport uses only the pinned lookup result and preserves the original Host", async () => {
  let observedHost: string | undefined
  let observedConnection: string | undefined
  const server = createServer((request, response) => {
    observedHost = request.headers.host
    observedConnection = request.headers.connection
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end('{"transport":"native"}')
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })

  try {
    const address = server.address()
    assert.ok(address && typeof address === "object")
    let resolveCalls = 0
    const client = createCodevalancheOutboundHttpClient({
      resolve: async (hostname) => {
        resolveCalls += 1
        assert.equal(hostname, "pin-only.example.test")
        return [{ address: "127.0.0.1", family: 4 }]
      },
    })
    const response = await client.fetch(
      "loopback_runtime",
      `http://pin-only.example.test:${address.port}/v1/chat/completions`,
    )
    assert.deepEqual(await response.json(), { transport: "native" })
    assert.equal(resolveCalls, 1)
    assert.equal(observedHost, `pin-only.example.test:${address.port}`)
    assert.equal(observedConnection, "close")
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
})

test("artifact redirects are bounded and every hop is independently authorized and pinned", async () => {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const resolved: string[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async (hostname) => {
      resolved.push(hostname)
      return [{
        address: hostname === "models.example.test" ? "8.8.8.8" : "1.1.1.1",
        family: 4,
      }]
    },
    dispatch: async (plan) => {
      plans.push(plan)
      if (plans.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://cdn.example.test/files/model.gguf" },
        })
      }
      return new Response("model-bytes", { status: 200 })
    },
  })

  const response = await client.fetch(
    "artifact_download",
    "https://models.example.test/resolve/pinned/model.gguf",
    {
      method: "GET",
      redirect: "follow",
      headers: {
        Authorization: "Bearer must-not-cross-origin",
        "X-Api-Key": "custom-secret-must-not-cross-origin",
        Range: "bytes=1024-",
        "If-Range": "\"strong-etag\"",
      },
    },
  )

  assert.equal(await response.text(), "model-bytes")
  assert.deepEqual(resolved, ["models.example.test", "cdn.example.test"])
  assert.equal(plans.length, 2)
  assert.equal(plans[0]?.headers.get("authorization"), "Bearer must-not-cross-origin")
  assert.equal(plans[1]?.headers.has("authorization"), false)
  assert.equal(plans[1]?.headers.has("x-api-key"), false)
  assert.equal(plans[1]?.headers.get("range"), "bytes=1024-")
  assert.equal(plans[1]?.headers.get("if-range"), "\"strong-etag\"")
  assert.equal(plans[1]?.hostHeader, "cdn.example.test")
  assert.equal(plans[1]?.address, "1.1.1.1")
})

test("an artifact redirect cancellation obeys the total deadline while retaining its lane", async () => {
  let resolveCancellation: (() => void) | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      if (dispatchCalls === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          cancel() {
            return new Promise<void>((resolve) => { resolveCancellation = resolve })
          },
        }), {
          status: 302,
          headers: { Location: "https://cdn.example.test/model.gguf" },
        })
      }
      return new Response(null, { status: 204 })
    },
    policies: {
      artifact_download: {
        maxConcurrent: 1,
        maxQueue: 0,
        responseTotalTimeoutMs: 10,
        maxRedirects: 1,
      },
    },
  })

  const first = client.fetch(
    "artifact_download",
    "https://models.example.test/model.gguf",
    { redirect: "follow" },
  ).then(
    () => ({ kind: "resolved" as const, error: null }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  )

  try {
    const observed = await Promise.race([
      first,
      new Promise<{ kind: "external_timeout"; error: null }>((resolve) => {
        watchdog = setTimeout(() => resolve({ kind: "external_timeout", error: null }), 75)
      }),
    ])
    assert.equal(observed.kind, "rejected")
    assertOutboundError(observed.error, "response_total_timeout")
    assert.equal(typeof resolveCancellation, "function")
    await assert.rejects(
      client.fetch("artifact_download", "https://two.example.test/model.gguf"),
      (error) => assertOutboundError(error, "queue_full"),
    )
    assert.equal(dispatchCalls, 1)
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog)
    resolveCancellation?.()
    await new Promise((resolve) => setImmediate(resolve))
  }

  assert.equal(
    (await client.fetch("artifact_download", "https://three.example.test/model.gguf")).status,
    204,
  )
  assert.equal(dispatchCalls, 2)
})

test("remote and loopback redirects never become an implicit second authority", async () => {
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response(null, {
        status: 307,
        headers: { Location: "https://other.example.test/v1" },
      })
    },
  })

  await assert.rejects(
    client.fetch("remote_api", "https://api.example.test/v1", { redirect: "follow" }),
    (error) => assertOutboundError(error, "redirect_forbidden"),
  )
  assert.equal(dispatchCalls, 1)
})

test("an artifact redirect cannot cross into a private DNS answer", async () => {
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async (hostname) => [{
      address: hostname === "models.example.test" ? "8.8.8.8" : "169.254.169.254",
      family: 4,
    }],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response(null, {
        status: 302,
        headers: { Location: "https://metadata.example.test/latest" },
      })
    },
  })

  await assert.rejects(
    client.fetch("artifact_download", "https://models.example.test/model.gguf", {
      redirect: "follow",
    }),
    (error) => assertOutboundError(error, "address_forbidden"),
  )
  assert.equal(dispatchCalls, 1)
})

test("an artifact redirect with a forbidden scheme still cancels its response body", async () => {
  let cancelCalls = 0
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response(new ReadableStream<Uint8Array>({
        cancel() {
          cancelCalls += 1
        },
      }), {
        status: 302,
        headers: { Location: "http://cdn.example.test/model.gguf" },
      })
    },
  })

  await assert.rejects(
    client.fetch("artifact_download", "https://models.example.test/model.gguf", {
      redirect: "follow",
    }),
    (error) => assertOutboundError(error, "scheme_forbidden"),
  )
  assert.equal(dispatchCalls, 1)
  assert.equal(cancelCalls, 1)
})

test("response bytes are bounded while streaming rather than trusted from Content-Length", async () => {
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => new Response(new Uint8Array([1, 2, 3, 4, 5, 6])),
    policies: {
      remote_api: { maxResponseBytes: 5 },
    },
  })

  const response = await client.fetch("remote_api", "https://api.example.test/v1")
  await assert.rejects(
    response.arrayBuffer(),
    (error) => assertOutboundError(error, "response_body_too_large"),
  )
})

test("per-class concurrency and queue depth fail closed without unbounded waiters", async () => {
  const pending: Array<(response: Response) => void> = []
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      return await new Promise<Response>((resolve) => pending.push(resolve))
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 1,
        queueTimeoutMs: 5_000,
      },
    },
  })

  const first = client.fetch("remote_api", "https://one.example.test/v1")
  await new Promise((resolve) => setImmediate(resolve))
  const second = client.fetch("remote_api", "https://two.example.test/v1")
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(
    client.fetch("remote_api", "https://three.example.test/v1"),
    (error) => assertOutboundError(error, "queue_full"),
  )
  assert.equal(dispatchCalls, 1)

  pending.shift()?.(new Response(null, { status: 204 }))
  assert.equal((await first).status, 204)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(dispatchCalls, 2)
  pending.shift()?.(new Response(null, { status: 204 }))
  assert.equal((await second).status, 204)
})

test("an aborted queued request releases its timer budget immediately", async () => {
  let finishFirst: ((response: Response) => void) | undefined
  let firstStarted: (() => void) | undefined
  const started = new Promise<void>((resolve) => { firstStarted = resolve })
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      firstStarted?.()
      return await new Promise<Response>((resolve) => { finishFirst = resolve })
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 1,
        queueTimeoutMs: 7_777,
      },
    },
  })

  const first = client.fetch("remote_api", "https://one.example.test/v1")
  await started

  const nativeSetTimeout = globalThis.setTimeout
  const nativeClearTimeout = globalThis.clearTimeout
  let queueTimer: ReturnType<typeof setTimeout> | undefined
  let queueTimerClearCalls = 0
  globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    const timer = nativeSetTimeout(callback, delay, ...args)
    if (delay === 7_777) queueTimer = timer
    return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout> | undefined) => {
    if (timer !== undefined && timer === queueTimer) queueTimerClearCalls += 1
    nativeClearTimeout(timer)
  }) as typeof clearTimeout

  const controller = new AbortController()
  const cancelled = new Error("cancel queued request")
  try {
    const queued = client.fetch("remote_api", "https://two.example.test/v1", {
      signal: controller.signal,
    })
    controller.abort(cancelled)
    await assert.rejects(queued, (error) => error === cancelled)
    assert.ok(queueTimer)
    assert.equal(queueTimerClearCalls, 1)
  } finally {
    globalThis.setTimeout = nativeSetTimeout
    globalThis.clearTimeout = nativeClearTimeout
    if (queueTimer !== undefined) nativeClearTimeout(queueTimer)
    finishFirst?.(new Response(null, { status: 204 }))
    await first
  }
})

test("non-Error caller abort reasons are redacted at the queue boundary", async () => {
  let finishFirst: ((response: Response) => void) | undefined
  let firstStarted: (() => void) | undefined
  const started = new Promise<void>((resolve) => { firstStarted = resolve })
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      firstStarted?.()
      return await new Promise<Response>((resolve) => { finishFirst = resolve })
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 1,
        queueTimeoutMs: 5_000,
      },
    },
  })

  const first = client.fetch("remote_api", "https://one.example.test/v1")
  await started
  const secret = "secret-abort-reason"
  const queuedController = new AbortController()
  const queued = client.fetch("remote_api", "https://two.example.test/v1", {
    signal: queuedController.signal,
  })
  queuedController.abort(secret)
  await assert.rejects(queued, (error) => assertRedactedAbort(error, secret))

  const preAbortedController = new AbortController()
  preAbortedController.abort(secret)
  await assert.rejects(
    client.fetch("remote_api", "https://three.example.test/v1", {
      signal: preAbortedController.signal,
    }),
    (error) => assertRedactedAbort(error, secret),
  )

  finishFirst?.(new Response(null, { status: 204 }))
  assert.equal((await first).status, 204)
})

test("DNS, response headers, and body idle waits have distinct bounded failures", async () => {
  const dnsClient = createCodevalancheOutboundHttpClient({
    resolve: async () => await new Promise<never>(() => undefined),
    dispatch: async () => new Response("unexpected"),
    policies: {
      remote_api: {
        dnsTimeoutMs: 10,
        responseTotalTimeoutMs: 1_000,
      },
    },
  })
  await assert.rejects(
    dnsClient.fetch("remote_api", "https://api.example.test/v1"),
    (error) => assertOutboundError(error, "dns_timeout"),
  )

  let headerSignal: AbortSignal | null = null
  const headerClient = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async (plan) => {
      headerSignal = plan.signal
      return await new Promise<Response>(() => undefined)
    },
    policies: {
      remote_api: {
        responseHeadersTimeoutMs: 10,
        responseTotalTimeoutMs: 1_000,
      },
    },
  })
  await assert.rejects(
    headerClient.fetch("remote_api", "https://api.example.test/v1"),
    (error) => assertOutboundError(error, "response_headers_timeout"),
  )
  assert.equal((headerSignal as unknown as AbortSignal).aborted, true)

  const idleClient = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined)
      },
    })),
    policies: {
      remote_api: {
        responseBodyIdleTimeoutMs: 10,
        responseTotalTimeoutMs: 1_000,
      },
    },
  })
  const idleResponse = await idleClient.fetch("remote_api", "https://api.example.test/v1")
  await assert.rejects(
    idleResponse.text(),
    (error) => assertOutboundError(error, "response_body_idle_timeout"),
  )
})

test("a timed-out DNS lookup retains its bounded lane until the resolver actually settles", async () => {
  let resolveFirst: ((addresses: Array<{ address: string; family: 4 }>) => void) | undefined
  let resolverCalls = 0
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => {
      resolverCalls += 1
      if (resolverCalls === 1) {
        return await new Promise<Array<{ address: string; family: 4 }>>((resolve) => {
          resolveFirst = resolve
        })
      }
      return [{ address: "8.8.8.8", family: 4 }]
    },
    dispatch: async () => {
      dispatchCalls += 1
      return new Response(null, { status: 204 })
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 0,
        dnsTimeoutMs: 10,
        responseTotalTimeoutMs: 1_000,
      },
    },
  })

  await assert.rejects(
    client.fetch("remote_api", "https://one.example.test/v1"),
    (error) => assertOutboundError(error, "dns_timeout"),
  )
  await assert.rejects(
    client.fetch("remote_api", "https://two.example.test/v1"),
    (error) => assertOutboundError(error, "queue_full"),
  )
  assert.equal(resolverCalls, 1)
  assert.equal(dispatchCalls, 0)

  resolveFirst?.([{ address: "8.8.8.8", family: 4 }])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    (await client.fetch("remote_api", "https://three.example.test/v1")).status,
    204,
  )
  assert.equal(resolverCalls, 2)
  assert.equal(dispatchCalls, 1)
})

test("a response-headers timeout retains its bounded lane until transport actually settles", async () => {
  let resolveFirst: ((response: Response) => void) | undefined
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      if (dispatchCalls === 1) {
        return await new Promise<Response>((resolve) => { resolveFirst = resolve })
      }
      return new Response(null, { status: 204 })
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 0,
        responseHeadersTimeoutMs: 10,
        responseTotalTimeoutMs: 1_000,
      },
    },
  })

  await assert.rejects(
    client.fetch("remote_api", "https://one.example.test/v1"),
    (error) => assertOutboundError(error, "response_headers_timeout"),
  )
  await assert.rejects(
    client.fetch("remote_api", "https://two.example.test/v1"),
    (error) => assertOutboundError(error, "queue_full"),
  )
  assert.equal(dispatchCalls, 1)

  resolveFirst?.(new Response(null, { status: 204 }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    (await client.fetch("remote_api", "https://three.example.test/v1")).status,
    204,
  )
  assert.equal(dispatchCalls, 2)
})

test("a body timeout retains its bounded lane until underlying cancellation settles", async () => {
  let resolveCancellation: (() => void) | undefined
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      if (dispatchCalls === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>(() => undefined)
          },
          cancel() {
            return new Promise<void>((resolve) => { resolveCancellation = resolve })
          },
        }))
      }
      return new Response(null, { status: 204 })
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 0,
        responseBodyIdleTimeoutMs: 10,
        responseTotalTimeoutMs: 1_000,
      },
    },
  })

  const response = await client.fetch("remote_api", "https://one.example.test/v1")
  await assert.rejects(
    response.text(),
    (error) => assertOutboundError(error, "response_body_idle_timeout"),
  )
  assert.equal(typeof resolveCancellation, "function")
  await assert.rejects(
    client.fetch("remote_api", "https://two.example.test/v1"),
    (error) => assertOutboundError(error, "queue_full"),
  )
  assert.equal(dispatchCalls, 1)

  resolveCancellation?.()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    (await client.fetch("remote_api", "https://three.example.test/v1")).status,
    204,
  )
  assert.equal(dispatchCalls, 2)
})

test("consumer body cancellation obeys the total deadline while retaining its lane", async () => {
  let resolveCancellation: (() => void) | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      if (dispatchCalls === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          cancel() {
            return new Promise<void>((resolve) => { resolveCancellation = resolve })
          },
        }))
      }
      return new Response(null, { status: 204 })
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 0,
        responseTotalTimeoutMs: 10,
      },
    },
  })

  const response = await client.fetch("remote_api", "https://one.example.test/v1")
  assert.ok(response.body)
  const cancellation = response.body.cancel().then(
    () => ({ kind: "resolved" as const, error: null }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  )
  try {
    const observed = await Promise.race([
      cancellation,
      new Promise<{ kind: "external_timeout"; error: null }>((resolve) => {
        watchdog = setTimeout(() => resolve({ kind: "external_timeout", error: null }), 75)
      }),
    ])
    assert.equal(observed.kind, "rejected")
    assertOutboundError(observed.error, "response_total_timeout")
    assert.equal(typeof resolveCancellation, "function")
    await assert.rejects(
      client.fetch("remote_api", "https://two.example.test/v1"),
      (error) => assertOutboundError(error, "queue_full"),
    )
    assert.equal(dispatchCalls, 1)
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog)
    resolveCancellation?.()
    await new Promise((resolve) => setImmediate(resolve))
  }

  assert.equal(
    (await client.fetch("remote_api", "https://three.example.test/v1")).status,
    204,
  )
  assert.equal(dispatchCalls, 2)
})

test("a rejected response retains its bounded lane until body cancellation settles", async () => {
  let resolveCancellation: (() => void) | undefined
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      if (dispatchCalls === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          cancel() {
            return new Promise<void>((resolve) => { resolveCancellation = resolve })
          },
        }), {
          headers: { "Content-Encoding": "gzip" },
        })
      }
      return new Response(null, { status: 204 })
    },
    policies: {
      remote_api: {
        maxConcurrent: 1,
        maxQueue: 0,
      },
    },
  })

  await assert.rejects(
    client.fetch("remote_api", "https://one.example.test/v1"),
    (error) => assertOutboundError(error, "response_encoding_forbidden"),
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(typeof resolveCancellation, "function")
  await assert.rejects(
    client.fetch("remote_api", "https://two.example.test/v1"),
    (error) => assertOutboundError(error, "queue_full"),
  )
  assert.equal(dispatchCalls, 1)

  resolveCancellation?.()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    (await client.fetch("remote_api", "https://three.example.test/v1")).status,
    204,
  )
  assert.equal(dispatchCalls, 2)
})

test("transport-owned headers and caller cancellation fail closed", async () => {
  let dispatchCalls = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async () => {
      dispatchCalls += 1
      return new Response("unexpected")
    },
  })
  for (const name of ["Host", "Content-Length", "Expect", "Transfer-Encoding", "Proxy-Authorization"]) {
    await assert.rejects(
      client.fetch("remote_api", "https://api.example.test/v1", {
        headers: { [name]: "attacker-controlled" },
      }),
      (error) => assertOutboundError(error, "request_header_forbidden"),
      name,
    )
  }
  assert.equal(dispatchCalls, 0)

  const controller = new AbortController()
  const aborted = new Error("caller-cancelled")
  const cancellationClient = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    dispatch: async (plan) => await new Promise<Response>((_resolve, reject) => {
      plan.signal.addEventListener("abort", () => reject(plan.signal.reason), { once: true })
    }),
  })
  const request = cancellationClient.fetch("remote_api", "https://api.example.test/v1", {
    signal: controller.signal,
  })
  controller.abort(aborted)
  await assert.rejects(request, (error) => error === aborted)
})

// 12 Oct 2026: registry.npmjs.org (Cloudflare) answers 12 IPv6 + 12 IPv4
// addresses. A cap of 16 refused every Codex CLI download as
// dns_resolution_invalid, which Settings showed as "close any terminal".
test("a public host with two dozen addresses is admitted, and only an absurd list is refused", async () => {
  const cloudflare = [
    ...Array.from({ length: 12 }, (_, index) => ({ address: `2606:4700::6810:${index.toString(16)}22`, family: 6 as const })),
    ...Array.from({ length: 12 }, (_, index) => ({ address: `104.16.${index}.34`, family: 4 as const })),
  ]
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => cloudflare,
    dispatch: async (plan) => { plans.push(plan); return new Response("tgz", { status: 200 }) },
  })
  const response = await client.fetch("artifact_download", "https://registry.npmjs.org/@openai/codex/-/codex-0.162.1-win32-x64.tgz")
  assert.equal(response.status, 200)
  assert.equal(plans[0]?.address, cloudflare[0]!.address)

  const absurd = Array.from({ length: 65 }, (_, index) => ({ address: `104.17.${index}.1`, family: 4 as const }))
  const refusing = createCodevalancheOutboundHttpClient({
    resolve: async () => absurd,
    dispatch: async () => new Response(null, { status: 200 }),
  })
  await assert.rejects(
    refusing.fetch("artifact_download", "https://registry.npmjs.org/x.tgz"),
    (error) => assertOutboundError(error, "dns_resolution_invalid"),
  )
})

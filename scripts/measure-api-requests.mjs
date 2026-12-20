const round = (value, digits = 3) => Number(value.toFixed(digits))

/** Stable route families; report-only exclusions still contribute to every total. */
export function classifyApiRequestPath(pathname) {
  const [, namespace, resource, , child] = pathname.split("/").filter(Boolean)
  const projects = namespace === "codevalanche" && ["projects", "workspaces"].includes(resource)
  const archivedWorkspaces = /^\/api\/codevalanche-desktop\/archive\/workspaces(?:\/|$)/.test(pathname)
  const ai = (namespace === "codevalanche-desktop" && ["providers", "models", "connected-services", "connectors"].includes(resource))
    || (namespace === "codevalanche" && resource === "models")
  const group = projects ? [resource, resource === "workspaces" ? child : null].filter(Boolean).join("/")
    : ["codevalanche", "codevalanche-desktop"].includes(namespace) ? [namespace, resource].filter(Boolean).join("/") : namespace ?? "api"
  return { group, reportOnly: projects || archivedWorkspaces || ai }
}

/**
 * Observe browser-context API attempts without routing or changing requests.
 * The default startup phase begins when attached; attach before navigation.
 * Requests, including streams, belong to the phase in which they started.
 * Only same-origin pathnames and methods are retained, never query values,
 * headers, bodies, cookies, or failure text. classifyPath labels migration
 * scope for reporting; it cannot remove a request from the census.
 */
export function createApiRequestCensus(context, {
  origin, now = () => performance.now(), classifyPath = classifyApiRequestPath,
} = {}) {
  const expectedOrigin = new URL(origin).origin
  const phases = [], requests = new WeakMap()
  let current, finished = false

  const beginPhase = name => {
    if (finished) throw Error("API request census is finished")
    const at = now()
    if (current) current.endedAt = at
    current = { name, startedAt: at, endedAt: null, paths: new Map() }
    phases.push(current)
  }
  beginPhase("startup")

  const onRequest = request => {
    const url = new URL(request.url())
    if (url.origin !== expectedOrigin || !(url.pathname === "/api" || url.pathname.startsWith("/api/"))) return
    const method = request.method(), key = `${method} ${url.pathname}`
    let row = current.paths.get(key)
    if (!row) {
      const label = classifyPath(url.pathname)
      row = {
        method, path: url.pathname, group: label.group ?? "unclassified", reportOnly: Boolean(label.reportOnly),
        count: 0, responses: 0, failed: 0, statuses: {}, responseLatencyTotalMs: 0, responseLatencyMaxMs: 0,
      }
      current.paths.set(key, row)
    }
    row.count++
    requests.set(request, { row, startedAt: now() })
  }
  const onResponse = response => {
    const tracked = requests.get(response.request())
    if (!tracked) return
    const latency = Math.max(0, now() - tracked.startedAt), status = response.status()
    tracked.row.responses++
    tracked.row.statuses[status] = (tracked.row.statuses[status] ?? 0) + 1
    tracked.row.responseLatencyTotalMs += latency
    tracked.row.responseLatencyMaxMs = Math.max(tracked.row.responseLatencyMaxMs, latency)
  }
  const onFailed = request => {
    const tracked = requests.get(request)
    if (tracked) tracked.row.failed++
  }
  context.on("request", onRequest)
  context.on("response", onResponse)
  context.on("requestfailed", onFailed)

  const snapshot = () => {
    const at = finished ? current.endedAt : now()
    return {
      scope: "browser-context same-origin API request starts",
      phases: phases.map(entry => {
        const durationMs = Math.max(0, (entry.endedAt ?? at) - entry.startedAt)
        const rate = count => durationMs > 0 ? round(count * 1000 / durationMs, 6) : null
        const paths = [...entry.paths.values()].map(row => ({
          method: row.method, path: row.path, group: row.group, reportOnly: row.reportOnly,
          count: row.count, requestsPerSecond: rate(row.count), responses: row.responses, failed: row.failed,
          statuses: { ...row.statuses },
          // Header arrival, not full-body duration: streams may stay open forever.
          responseHeadersLatencyMs: {
            samples: row.responses,
            mean: row.responses ? round(row.responseLatencyTotalMs / row.responses) : null,
            max: row.responses ? round(row.responseLatencyMaxMs) : null,
          },
        })).sort((a, b) => b.count - a.count || a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
        const count = paths.reduce((sum, row) => sum + row.count, 0)
        return { name: entry.name, durationMs, requests: count, requestsPerSecond: rate(count), paths }
      }),
    }
  }
  const finish = () => {
    if (!finished) {
      current.endedAt = now()
      finished = true
      context.off("request", onRequest)
      context.off("response", onResponse)
      context.off("requestfailed", onFailed)
    }
    return snapshot()
  }
  return { beginPhase, snapshot, finish }
}


/** Full census tables, without trimming away rare paths or report-only groups. */
export function requestCensusMarkdown(census) {
  const cell = value => String(value).replaceAll("|", "\\|").replaceAll("\n", " ")
  const lines = ["## API request census", "", census.scope + ". Startup includes the existing five-second settle after the composer becomes visible. Normal use covers only the driver loop; idle, leak cycles and evidence collection have separate windows. Node readiness probes are outside browser scope.", "",
    "| Phase | Actual duration ms | Requests | Requests/s |", "|---|---|---|---|"]
  for (const phase of census.phases) lines.push(`| ${cell(phase.name)} | ${round(phase.durationMs)} | ${phase.requests} | ${phase.requestsPerSecond ?? "-"} |`)
  lines.push("", "Report-only marks Projects/workspaces and AI connections/providers; all remain included in counts.", "",
    "| Phase | Method | API path | Group | Report-only | Count | Requests/s |", "|---|---|---|---|---|---|---|")
  for (const phase of census.phases) for (const row of phase.paths) {
    lines.push(`| ${cell(phase.name)} | ${cell(row.method)} | ${cell(row.path)} | ${cell(row.group)} | ${row.reportOnly ? "yes" : "no"} | ${row.count} | ${row.requestsPerSecond ?? "-"} |`)
  }
  return lines.join("\n")
}

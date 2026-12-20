module.exports = String.raw`function createPreviewDiagnosticsRuntime(post, sanitizeText) {
  function redactSensitiveText(value) {
    return String(value)
      .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [redacted]")
      .replace(/\bsk_[A-Za-z0-9._-]+/g, "sk_[redacted]")
      .replace(/\b(token|password|secret|api[_-]?key)=([^\s&]+)/gi, "$1=[redacted]")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]");
  }

  function sanitizeDiagnosticText(value, maxLength) {
    const compact = sanitizeText(redactSensitiveText(value || ""), maxLength);
    return compact || null;
  }

  function normalizeDiagnosticMessage(value) {
    return String(value || "")
      .replace(/\d+/g, "0")
      .replace(/"[^"]{16,}"/g, "\"[value]\"")
      .toLowerCase()
      .slice(0, 180);
  }

  const diagnosticThrottle = new Map();
  function shouldEmitDiagnostic(message) {
    const key = normalizeDiagnosticMessage(message);
    const now = Date.now();
    const current = diagnosticThrottle.get(key) || { count: 0, windowStart: now };
    if (now - current.windowStart > 60000) {
      diagnosticThrottle.set(key, { count: 1, windowStart: now });
      return true;
    }
    if (current.count >= 3) {
      return false;
    }
    current.count += 1;
    diagnosticThrottle.set(key, current);
    return true;
  }

  function classifyPreviewDiagnostic(level, message) {
    const text = String(message || "");
    if (!text) return null;
    if (/\[Fast Refresh\]|\[HMR\]|webpack|React DevTools|Download the React DevTools/i.test(text)) {
      return null;
    }
    if (/Failed to fetch RSC payload|Falling back to browser navigation/i.test(text)) {
      return null;
    }
    if (/Hydration failed|hydration|Text content did not match|does not match server-rendered HTML/i.test(text)) {
      return { category: "hydration", level };
    }
    if (/unique "key" prop|cannot be given refs|Invalid prop|Received .* for a non-boolean attribute/i.test(text)) {
      return { category: "react", level };
    }
    if (level === "error") {
      return { category: "runtime", level };
    }
    return null;
  }

  function serializeConsoleArgs(args) {
    const parts = [];
    for (const arg of args) {
      if (typeof arg === "string") {
        parts.push(arg);
      } else if (arg && typeof arg.message === "string") {
        parts.push(arg.message);
      } else if (arg && typeof arg === "object") {
        try {
          const seen = new WeakSet();
          parts.push(JSON.stringify(arg, (key, value) => {
            if (/token|password|secret|api[_-]?key|authorization|cookie/i.test(key)) return "[redacted]";
            if (typeof value === "bigint") return String(value);
            if (value && typeof value === "object") {
              if (seen.has(value)) return "[Circular]";
              seen.add(value);
            }
            return value;
          }));
        } catch {
          parts.push("[Unserializable console value]");
        }
      } else {
        parts.push(String(arg));
      }
    }
    return parts.join(" ");
  }

  function postPreviewDiagnostic(level, rawMessage, source) {
    const message = sanitizeDiagnosticText(rawMessage, 220);
    if (!message || !shouldEmitDiagnostic(message)) return;
    const classification = classifyPreviewDiagnostic(level, message);
    if (!classification) return;
    post({
      type: "preview_diagnostic",
      diagnostic: {
        category: classification.category,
        level: classification.level,
        message,
        source: sanitizeDiagnosticText(source, 120),
      },
    });
  }

  function installConsoleDiagnostics() {
    for (const level of ["error", "warn"]) {
      const original = console[level];
      if (typeof original !== "function") continue;
      console[level] = function(...args) {
        try {
          postPreviewDiagnostic(level === "warn" ? "warning" : "error", serializeConsoleArgs(args), "console." + level);
        } catch {
          // Console diagnostics are evidence-only and must never affect preview behavior.
        }
        return original.apply(this, args);
      };
    }
  }

  window.addEventListener("error", (event) => {
    postPreviewDiagnostic("error", event.message || "Preview runtime error", event.filename || "window.error");
    post({
      type: "runtime_error",
      message: sanitizeDiagnosticText(event.message, 180) || "Preview runtime error",
      source: sanitizeDiagnosticText(event.filename, 160),
    });
  });

  // The separate script_blocked signal means a module of the page's own host
  // REFUSED to this sandboxed frame's "null"
  // origin (report 15: Vite 6.0.9+ refuses it, every module fails, the page
  // stays blank). Never an ordinary failure the page shows itself (a 500 for
  // a syntax error, a 404 on an optional script): only a CORS refusal counts,
  // confirmed by refetching (cors fails, no-cors is answered) with the
  // browser's fetch. Load failures do not bubble: heard in the capture phase.
  const nativeFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  const refusalChecks = new Set();
  function reportIfRefusedToThisOrigin(src) {
    if (!nativeFetch || refusalChecks.has(src)) return;
    refusalChecks.add(src);
    nativeFetch(src, { cache: "no-store" }).then(
      () => false,
      (error) => error instanceof TypeError
        ? nativeFetch(src, { mode: "no-cors", cache: "no-store" }).then(() => true, () => false)
        : false,
    ).then((refused) => {
      if (refused) post({ type: "script_blocked", src: sanitizeDiagnosticText(src, 300) });
    }, () => undefined);
  }
  window.addEventListener("error", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLScriptElement) || !target.src) return;
    if (String(target.type || "").trim().toLowerCase() !== "module") return;
    if (window.origin !== "null") return;
    let sameHost = false;
    try {
      sameHost = new URL(target.src, window.location.href).host === window.location.host;
    } catch {
      sameHost = false;
    }
    if (sameHost) {
      // The entry can be readable while a dependency failed. Keep the actual
      // module error even when the later CORS probe answers successfully.
      postPreviewDiagnostic("error", "Preview module failed to load or initialize.", target.src);
      reportIfRefusedToThisOrigin(target.src);
    }
  }, true);

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const message = reason && reason.message ? reason.message : String(reason || "Unhandled promise rejection");
    postPreviewDiagnostic("error", message, "unhandledrejection");
    post({
      type: "runtime_error",
      message: sanitizeDiagnosticText(message, 180) || "Unhandled promise rejection",
      source: null,
    });
  });

  return installConsoleDiagnostics;
}`;

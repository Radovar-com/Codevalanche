// Codevalanche auth pages — "Skip for now" wiring.
//
// The desktop app reaches these pages through an OAuth authorization request.
// Skipping is expressed in OAuth vocabulary: redirect back to the app's
// loopback callback with error=access_denied and the flow's own state. The
// callback URI and state travel in Keycloak's `client_data` query parameter
// (base64url JSON with `ru` = redirect uri, `st` = state). The buttons stay
// hidden unless that parameter decodes to the native HTTP loopback target.
// Hosted HTTPS web flows never show a control they cannot complete.
(function () {
  "use strict";

  var SKIP_ERROR_QUERY = "error=access_denied&error_description=codevalanche_skip";

  function decodeClientData(search) {
    var params = new URLSearchParams(search);
    var raw = params.get("client_data");
    if (!raw) return null;
    try {
      var normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
      var padded = normalized + "===".slice((normalized.length + 3) % 4);
      var parsed = JSON.parse(atob(padded));
      if (!parsed || typeof parsed.ru !== "string" || typeof parsed.st !== "string" || !parsed.st) {
        return null;
      }
      var target;
      try {
        target = new URL(parsed.ru);
      } catch (error) {
        return null;
      }
      var loopbackHost = target.hostname === "127.0.0.1"
        || target.hostname === "localhost"
        || target.hostname === "[::1]";
      if (
        (target.protocol !== "http:" && target.protocol !== "https:")
        || !loopbackHost
        || target.username
        || target.password
      ) return null;
      // The native RFC 8252 listener uses HTTP on loopback. Hosted HTTPS web
      // callbacks and the account console do not understand a guest handoff.
      // Keep native custom callback paths working.
      if (target.protocol !== "http:") return null;
      return { redirectUri: target, state: parsed.st };
    } catch (error) {
      return null;
    }
  }

  function buildSkipUrl(flow) {
    var url = new URL(flow.redirectUri.toString());
    url.searchParams.set("error", "access_denied");
    url.searchParams.set("error_description", "codevalanche_skip");
    url.searchParams.set("state", flow.state);
    return url.toString();
  }

  function init() {
    var buttons = document.querySelectorAll("[data-codevalanche-skip]");
    if (buttons.length === 0) return;
    var flow = decodeClientData(window.location.search);
    if (!flow) return;
    var skipUrl = buildSkipUrl(flow);
    buttons.forEach(function (button) {
      button.hidden = false;
      button.addEventListener("click", function () {
        button.disabled = true;
        window.location.assign(skipUrl);
      });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

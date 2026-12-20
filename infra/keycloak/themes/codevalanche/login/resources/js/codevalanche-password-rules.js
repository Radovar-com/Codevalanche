// Live password requirements shown under the password field.
//
// This is GUIDANCE, never enforcement: the authoritative checks are the realm
// password policy (length, not-email, not-username, history) and the offline
// password blacklist, both evaluated server-side on submit. The list below is
// a small client-side sample of the blacklist so the common cases turn red
// while typing; it deliberately never blocks the submit button, so a password
// this file cannot judge is still decided by the server.
(function () {
  "use strict";

  // Most-abused passwords, kept short on purpose: instant feedback for the
  // obvious cases; the full blacklist lives with the identity provider.
  var COMMON = [
    "123456", "123456789", "12345678", "1234567890", "password", "password1",
    "password123", "qwerty", "qwerty123", "qwertyuiop", "111111", "123123",
    "abc123", "iloveyou", "admin", "administrator", "welcome", "welcome1",
    "monkey", "dragon", "letmein", "login", "princess", "sunshine", "shadow",
    "football", "baseball", "master", "trustno1", "superman", "starwars",
    "passw0rd", "p@ssword", "p@ssw0rd", "changeme", "secret", "whatever",
    "codevalanche", "codevalanche123", "keycloak"
  ];

  function readMessages() {
    var node = document.getElementById("cr-i18n");
    if (!node) return null;
    try {
      return JSON.parse(node.textContent);
    } catch (error) {
      return null;
    }
  }

  function normalize(value) {
    return String(value || "").trim().toLowerCase();
  }

  function isCommon(value) {
    var lowered = normalize(value);
    if (!lowered) return false;
    if (COMMON.indexOf(lowered) !== -1) return true;
    // Trailing digits are the usual disguise ("password2026").
    var stripped = lowered.replace(/[0-9!@#$%^&*._-]+$/, "");
    return stripped.length >= 4 && COMMON.indexOf(stripped) !== -1;
  }

  function identityValue() {
    var email = document.getElementById("email") || document.getElementById("username");
    return email ? normalize(email.value) : "";
  }

  function buildList(messages) {
    var wrapper = document.createElement("div");
    wrapper.className = "cr-rules";
    wrapper.setAttribute("aria-live", "polite");

    var title = document.createElement("span");
    title.className = "cr-rules-title";
    title.textContent = messages.title;
    wrapper.appendChild(title);

    var list = document.createElement("ul");
    list.className = "cr-rules-list";
    wrapper.appendChild(list);

    var rules = [
      { key: "length", label: messages.length, test: function (value) { return value.length >= 12; } },
      { key: "notEmail", label: messages.notEmail, test: function (value) {
        var identity = identityValue();
        if (!identity) return true;
        var lowered = normalize(value);
        var localPart = identity.split("@")[0];
        return lowered !== identity && (localPart.length < 4 || lowered !== localPart);
      } },
      { key: "notCommon", label: messages.notCommon, test: function (value) { return !isCommon(value); } }
    ];

    rules.forEach(function (rule) {
      var item = document.createElement("li");
      item.className = "cr-rule";
      item.dataset.rule = rule.key;
      var mark = document.createElement("span");
      mark.className = "cr-rule-mark";
      mark.setAttribute("aria-hidden", "true");
      var text = document.createElement("span");
      text.textContent = rule.label;
      item.appendChild(mark);
      item.appendChild(text);
      list.appendChild(item);
      rule.node = item;
    });

    return { wrapper: wrapper, rules: rules };
  }

  function attach(input, messages) {
    if (!input || input.dataset.crRules === "on") return;
    input.dataset.crRules = "on";

    var built = buildList(messages);
    var field = input.closest(".cr-field") || input.parentElement;
    var group = input.closest(".cr-input-group");
    (group || input).insertAdjacentElement("afterend", built.wrapper);
    if (field) field.classList.add("cr-field-with-rules");

    var evaluate = function () {
      var value = input.value || "";
      built.wrapper.classList.toggle("cr-rules-active", value.length > 0);
      built.rules.forEach(function (rule) {
        var ok = rule.test(value);
        rule.node.classList.toggle("cr-rule-ok", value.length > 0 && ok);
        rule.node.classList.toggle("cr-rule-todo", value.length > 0 && !ok);
      });
    };

    input.addEventListener("input", evaluate);
    input.addEventListener("blur", evaluate);
    var identity = document.getElementById("email") || document.getElementById("username");
    if (identity) identity.addEventListener("input", evaluate);
    evaluate();
  }

  function init() {
    var messages = readMessages();
    if (!messages || !messages.passwordRules) return;
    var copy = messages.passwordRules;
    // Only the "choose a new password" fields get the checklist; the sign-in
    // password field must never look like it is validating an existing secret.
    ["password-new", "password"].forEach(function (id) {
      var input = document.getElementById(id);
      if (!input) return;
      if (id === "password" && !document.getElementById("password-confirm")) return;
      attach(input, copy);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

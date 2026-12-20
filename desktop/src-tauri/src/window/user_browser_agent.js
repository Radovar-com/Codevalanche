((request) => {
  try {
    if (Date.now() > request.deadlineMs) return { ok: false, error: "user_browser_agent_timeout" };
    if (request.expectedUrl && location.href !== request.expectedUrl) return { ok: false, error: "user_browser_agent_site_changed" };
    const key = request.agentKey;
    if (!Object.prototype.hasOwnProperty.call(window, key)) {
      let snapshot = null;
      const visible = (element) => {
        const bounds = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return element.isConnected && bounds.width > 0 && bounds.height > 0
          && style.display !== "none" && style.visibility !== "hidden"
          && element.getAttribute("aria-hidden") !== "true";
      };
      const name = (element) => (element.getAttribute("aria-label")
        || (element.labels ? Array.from(element.labels).map(label => label.innerText).join(" ") : "")
        || element.getAttribute("placeholder") || element.getAttribute("title")
        || element.innerText || element.textContent || "").trim().slice(0, 240);
      const identity = (element) => [element.tagName, element.getAttribute("role"), name(element), element.getAttribute("href"), element.getAttribute("type")].join("\n");
      // The target comes into view where the action happens. The agent's cursor,
      // click ring and field outline are drawn by the shell from an isolated
      // world (`overlay`), never by this program in the page's own world.
      const reveal = (element) => element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const isPassword = (element) => element instanceof HTMLInputElement && (element.type === "password"
        || /(^|\s)(current|new)-password(\s|$)/i.test(element.getAttribute("autocomplete") || ""));
      // #165: what a wheel in the middle of the tab scrolls: the nearest box under it that scrolls on that axis, else the page.
      const scroll = (direction, amount) => {
        const vertical = direction === "up" || direction === "down";
        const page = document.scrollingElement || document.documentElement;
        let box = page;
        for (let node = document.elementFromPoint(innerWidth / 2, innerHeight / 2); node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
          const overflow = getComputedStyle(node)[vertical ? "overflowY" : "overflowX"];
          if (/^(auto|scroll|overlay)$/.test(overflow) && (vertical ? node.scrollHeight > node.clientHeight + 1 : node.scrollWidth > node.clientWidth + 1)) { box = node; break; }
        }
        const span = box === page ? (vertical ? innerHeight : innerWidth) : (vertical ? box.clientHeight : box.clientWidth);
        const distance = (Number.isInteger(amount) ? amount : Math.max(40, Math.round(span * 0.85))) * (direction === "up" || direction === "left" ? -1 : 1);
        const before = `${box.scrollLeft},${box.scrollTop}`;
        box.scrollBy({ left: vertical ? 0 : distance, top: vertical ? distance : 0, behavior: "instant" });
        return { moved: before !== `${box.scrollLeft},${box.scrollTop}`, x: Math.round(box.scrollLeft), y: Math.round(box.scrollTop),
          maxX: Math.max(0, box.scrollWidth - box.clientWidth), maxY: Math.max(0, box.scrollHeight - box.clientHeight), page: box === page };
      };
      const textEntry = (element) => element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement || element.isContentEditable === true
        || (element instanceof HTMLInputElement && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color", "hidden"].includes(element.type));
      const roleIs = (element, roles) => roles.includes((element.getAttribute("role") || "").toLowerCase());
      const scrollKeys = { ArrowDown: ["down", 40], ArrowUp: ["up", 40], ArrowRight: ["right", 40], ArrowLeft: ["left", 40],
        PageDown: ["down"], PageUp: ["up"], Space: ["down"], Home: ["up", 1e9], End: ["down", 1e9] };
      // #165: one safe key, as the focused element and the page's own handlers receive it. A script's key event is not
      // the browser's, so the browser's own response is done here for the keys it is asked for: Enter submits a form
      // field or activates a button or link, Space activates, Tab moves the focus, and the page keys scroll.
      const press = (pressed) => {
        const focused = document.activeElement && document.activeElement !== document.documentElement ? document.activeElement : document.body;
        if (isPassword(focused)) return { ok: false, error: "user_browser_agent_password_field_refused" };
        const init = { key: pressed === "Space" ? " " : pressed, code: pressed, bubbles: true, cancelable: true, composed: true };
        let free = focused.dispatchEvent(new KeyboardEvent("keydown", init));
        if (free && (pressed === "Enter" || pressed === "Space")) free = focused.dispatchEvent(new KeyboardEvent("keypress", init));
        let performed = "dispatched";
        const enabled = focused.disabled !== true && focused.getAttribute("aria-disabled") !== "true";
        if (free && enabled && pressed === "Enter" && (focused instanceof HTMLButtonElement || (focused instanceof HTMLAnchorElement && focused.hasAttribute("href"))
          || (focused instanceof HTMLInputElement && ["submit", "button", "reset", "image"].includes(focused.type)) || roleIs(focused, ["button", "link", "menuitem", "tab", "option"]))) {
          focused.click();
          performed = "activated";
        } else if (free && enabled && pressed === "Space" && (focused instanceof HTMLButtonElement
          || (focused instanceof HTMLInputElement && ["submit", "button", "reset", "image", "checkbox", "radio"].includes(focused.type)) || roleIs(focused, ["button", "checkbox", "switch", "menuitem", "tab", "option"]))) {
          focused.click();
          performed = "activated";
        } else if (free && enabled && pressed === "Enter" && focused instanceof HTMLInputElement && focused.form && textEntry(focused)) {
          // Implicit submission: the form's default button, else the form itself when one field is all it asks for.
          const fields = Array.from(focused.form.elements);
          const submitter = fields.find(field => (field instanceof HTMLButtonElement && field.type === "submit") || (field instanceof HTMLInputElement && (field.type === "submit" || field.type === "image")));
          if (submitter && submitter.disabled !== true) { submitter.click(); performed = "submitted"; }
          else if (!submitter && fields.filter(field => field instanceof HTMLInputElement && textEntry(field)).length === 1) { focused.form.requestSubmit(); performed = "submitted"; }
        } else if (free && pressed === "Tab") {
          const order = Array.from(document.querySelectorAll("a[href],button,input,select,textarea,[tabindex],[contenteditable=true]"))
            .filter(element => element.tabIndex >= 0 && element.disabled !== true && visible(element))
            .sort((left, right) => (left.tabIndex > 0 ? left.tabIndex : 2 ** 31) - (right.tabIndex > 0 ? right.tabIndex : 2 ** 31));
          const next = order[(order.indexOf(focused) + 1) % Math.max(order.length, 1)];
          if (next) { next.focus(); performed = "focused"; }
        } else if (free && scrollKeys[pressed] && !textEntry(focused)) {
          scroll(...scrollKeys[pressed]);
          performed = "scrolled";
        }
        focused.dispatchEvent(new KeyboardEvent("keyup", init));
        const now = document.activeElement || document.body;
        return { ok: true, result: { action: "press", key: pressed, performed, url: location.href,
          focus: { tag: now.tagName.toLowerCase(), role: (now.getAttribute("role") || "").slice(0, 80), name: now === document.body ? "" : name(now) } } };
      };
      Object.defineProperty(window, key, { configurable: false, writable: false, value: (input) => {
        if (Date.now() > input.deadlineMs) return { ok: false, error: "user_browser_agent_timeout" };
        if (input.action === "scroll") return { ok: true, result: { action: "scroll", direction: input.direction, url: location.href, ...scroll(input.direction, input.amount) } };
        if (input.action === "press") {
          snapshot = null; // A key may change the page: it consumes the snapshot, as every mutation does.
          return press(input.key);
        }
        if (input.action === "snapshot") {
          const nodes = Array.from(document.querySelectorAll("a[href],button,input,textarea,select,[role],[contenteditable=true],[tabindex]"))
            .filter(visible).slice(0, 150);
          const refs = new Map(nodes.map((element, index) => [`e${index + 1}`, { element, identity: identity(element) }]));
          snapshot = { id: input.snapshotId, document, url: location.href, refs };
          return { ok: true, result: {
            snapshotId: input.snapshotId, url: location.href, title: document.title.slice(0, 500),
            text: (document.body?.innerText || "").slice(0, 24000),
            elements: nodes.map((element, index) => ({ ref: `e${index + 1}`, tag: element.tagName.toLowerCase(),
              role: (element.getAttribute("role") || "").slice(0, 80), name: name(element), disabled: element.disabled === true || element.getAttribute("aria-disabled") === "true" })),
          } };
        }
        if (!snapshot || snapshot.id !== input.snapshotId || snapshot.document !== document || snapshot.url !== location.href) {
          return { ok: false, error: "user_browser_agent_snapshot_stale" };
        }
        const target = snapshot.refs.get(input.ref);
        snapshot = null; // Every mutation consumes its snapshot, including an uncertain result.
        if (!target || !visible(target.element) || identity(target.element) !== target.identity) return { ok: false, error: "user_browser_agent_ref_stale" };
        const element = target.element;
        if (element.disabled === true || element.getAttribute("aria-disabled") === "true") return { ok: false, error: "user_browser_agent_element_disabled" };
        reveal(element);
        if (!visible(element) || identity(element) !== target.identity) return { ok: false, error: "user_browser_agent_ref_stale" };
        const bounds = element.getBoundingClientRect();
        const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
        if (!hit || (hit !== element && !element.contains(hit) && !hit.contains(element))) return { ok: false, error: "user_browser_agent_element_occluded" };
        if (input.action === "click") {
          if (typeof element.click !== "function") return { ok: false, error: "user_browser_agent_element_unsupported" };
          element.click();
        } else if (input.action === "type") {
          if (element.readOnly === true) return { ok: false, error: "user_browser_agent_element_disabled" };
          // Lot G — G3 (SEC-06): Settings > Browser promises passwords are never
          // handled. A password field is refused before it is touched.
          if (element instanceof HTMLInputElement && (element.type === "password"
            || /(^|\s)(current|new)-password(\s|$)/i.test(element.getAttribute("autocomplete") || ""))) {
            return { ok: false, error: "user_browser_agent_password_field_refused" };
          }
          element.focus();
          if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
            const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
            if (!setter || (element instanceof HTMLInputElement && ["file", "hidden", "button", "submit", "reset", "image", "checkbox", "radio"].includes(element.type))) return { ok: false, error: "user_browser_agent_element_unsupported" };
            setter.call(element, input.text);
          } else if (element.isContentEditable) element.textContent = input.text;
          else return { ok: false, error: "user_browser_agent_element_unsupported" };
          element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: input.text }));
          element.dispatchEvent(new Event("change", { bubbles: true }));
        } else return { ok: false, error: "user_browser_agent_action_invalid" };
        // Where the action happened, in the viewport's CSS pixels, as measured right before it: the only
        // geometry the overlay draws. A frame's inside is another document: only its box is known.
        const round = value => Math.round(value * 2) / 2;
        const measured = { x: round(bounds.left), y: round(bounds.top), width: round(bounds.width), height: round(bounds.height), frame: element.tagName === "IFRAME" || element.tagName === "FRAME" };
        return { ok: true, result: { action: input.action, ref: input.ref, url: location.href, target: measured } };
      } });
    }
    return window[key](request);
  } catch { return { ok: false, error: "user_browser_agent_action_failed" }; }
})(__REQUEST__)

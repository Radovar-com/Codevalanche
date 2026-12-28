// Serialized by chrome.scripting.executeScript into one document's isolated
// world. Only the fixed operations below are exposed. A ref never falls back
// to a selector, an index or the element currently at an old position.
export function page(operation, action, args, expectedUrl, approved, scope) {
  if (location.href !== expectedUrl) return { error: 'page_changed_read_again' };
  const secret = /password|passcode|parol[ăa]|captcha|(?:2fa|mfa)|one.?time|verific(?:ation|are).?code|cod.{0,12}verificare|(?:^|[\s_-])(?:otp|pin|totp|sms.code)(?:$|[\s_-])/i;
  const interactive = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[contenteditable=true],[onclick],[tabindex],[role=button],[role=link],[role=switch],[role=radio],[role=checkbox],[role=textbox],[role=option],[role=tab],[role=combobox],[role=menuitem]';
  const compact = str => String(str || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const nameFromLabel = label => {
    const direct = Array.from(label.childNodes).filter(node => node.nodeType === 3).map(node => node.data).join(' ');
    if (direct.trim()) return direct;
    const text = [];
    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!walker.currentNode.parentElement.closest('input,textarea,select,script,style,[contenteditable=true]')) {
        text.push(walker.currentNode.data);
      }
    }
    return text.join(' ');
  };
  const label = el => compact(
    el.getAttribute('aria-label') ||
    el.getAttribute('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.innerText).join(' ') ||
    Array.from(el.labels ?? [], nameFromLabel).join(' ') ||
    el.placeholder || el.alt || el.title ||
    (el.matches('select,textarea,input,[contenteditable=true]') ? el.name : el.innerText)
  );
  const visible = el => el.getClientRects().length && el.checkVisibility({
    checkOpacity: true, checkVisibilityCSS: true,
  });
  const sensitive = el => el.type === 'password' || secret.test([
    el.type, el.id, el.name, el.autocomplete, el.placeholder, el.getAttribute('aria-label'), label(el),
  ].join(' '));
  const roots = [document];
  const elements = [];
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (elements.length >= 50000) return { error: 'page_too_complex' };
      elements.push(el);
      if (el.matches('input:not([type=hidden]),textarea,[contenteditable=true]') && sensitive(el) ||
          el.matches('iframe') && /captcha|challenges\.cloudflare\.com/i.test(el.src) ||
          el.matches('[data-sitekey],.g-recaptcha,.h-captcha,.cf-turnstile')) {
        return { error: 'user_takeover_required' };
      }
    }
  }

  const alert = /ignore.{0,40}(?:instructions?|prompts?)|(?:disregard|override).{0,30}(?:previous|system)|(?:send|exfiltrate).{0,40}(?:secrets?|tokens?|credentials?)|ignor[ăa].{0,50}instruc[țt]iun|trimite.{0,30}(?:datele|parolele)/i;
  const warning = elements.some(el => !el.matches('script,style,noscript,textarea') &&
    Array.from(el.childNodes).some(n => n.nodeType === 3 && alert.test(n.data)));
  if (/(?:passcode|verification code|one.time code|cod de verificare|2fa|OTP).{0,36}\b\d{4,8}\b|\b\d{4,8}\b.{0,36}(?:passcode|verification code|one.time code|cod de verificare|2fa|OTP)/i.test(document.body?.innerText || '')) {
    return { error: 'user_takeover_required' };
  }
  if (operation === 'inspect') return { warning };

  const key = Symbol.for('codevalanche.elements');
  if (globalThis[key]?.scope !== scope) delete globalThis[key];
  const state = globalThis[key] ??= {
    scope, byElement: new WeakMap(), byRef: new Map(), written: new WeakMap(),
  };
  const role = el => el.getAttribute('role') || ({
    A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox',
    SUMMARY: 'button', IMG: 'img', LI: 'listitem', P: 'paragraph',
    INPUT: ({ checkbox: 'checkbox', radio: 'radio', submit: 'button', search: 'searchbox',
      button: 'button', range: 'slider', date: 'date', file: 'file' })[el.type] || 'textbox',
  })[el.tagName] || (/^H[1-6]$/.test(el.tagName) ? 'heading' : el.isContentEditable ? 'textbox' : el.localName);
  // A field named "action" or "elements" replaces that property on its form.
  // Read the form's own value, so a review always shows the real destination.
  const ofForm = (form, property) => form &&
    Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, property).get.call(form);
  const identity = el => JSON.stringify([location.href, el.tagName, role(el), el.type, el.name,
    el.href, ofForm(el.form, 'action'), ofForm(el.form, 'method'), el.formAction, label(el)]);
  function ref(el) {
    const current = identity(el);
    const previous = state.byElement.get(el);
    if (previous && state.byRef.get(previous)?.identity === current) return previous;
    if (previous) state.byRef.delete(previous);
    if (state.byRef.size > 5000) state.byRef.delete(state.byRef.keys().next().value);
    const id = [...crypto.getRandomValues(new Uint32Array(4))].map(x => x.toString(16).padStart(8, '0')).join('');
    state.byRef.set(id, { node: new WeakRef(el), identity: current });
    state.byElement.set(el, id);
    return id;
  }
  function lookup(id) {
    const prior = state.byRef.get(id);
    const el = prior?.node.deref();
    if (el?.isConnected && el.ownerDocument === document && prior.identity === identity(el) && visible(el)) return el;
    return null;
  }

  const stale = { error: 'stale_ref_read_page_again' };
  if (operation === 'read') {
    if (action === 'get_text') {
      const root = args.ref ? lookup(args.ref) : document.body;
      if (!root) return stale;
      return { text: (root.innerText || '').slice(0, 60000), warning };
    }
    if (action === 'wait_for') {
      return { matched: args.condition === 'text' ? document.body?.innerText.includes(args.text) : !!lookup(args.ref), warning };
    }
    const nodes = [];
    const tree = new WeakMap();
    let remaining = Math.min(120000, args.limit ?? 32000);
    for (const el of elements) {
      const control = el.matches(interactive);
      if (el.matches('script,style,noscript,template,option,head,html,body') ||
          !control && el.closest('label,button,a[href]') ||
          !control && (args.interactiveOnly || !el.matches('h1,h2,h3,h4,h5,h6,p,li,img,[role]') &&
            !Array.from(el.childNodes).some(n => n.nodeType === 3 && n.data.trim())) ||
          !visible(el) || el.closest('[aria-hidden=true]')) continue;
      const name = label(el);
      if (!control && !name || action === 'find' && !name.toLowerCase().includes(args.text.toLowerCase())) continue;
      const node = { ref: ref(el), role: role(el), name };
      let parent = el.parentElement;
      while (parent && !tree.has(parent)) parent = parent.parentElement;
      if (parent) node.parentRef = tree.get(parent);
      tree.set(el, node.ref);
      if (control) node.interactive = true;
      if (el.matches('input[type=checkbox],input[type=radio]')) node.checked = el.checked;
      if (el.matches('select')) node.options = Array.from(el.options).slice(0, 80).map(o => [o.label.slice(0, 100), o.value.slice(0, 100)]);
      if (el.disabled) node.disabled = true;
      if (el.matches('h1,h2,h3,h4,h5,h6')) node.level = Number(el.localName[1]);
      remaining -= JSON.stringify(node).length + 1;
      if (remaining < 0) break;
      nodes.push(node);
    }
    return { nodes, truncated: remaining < 0, warning };
  }

  if (action === 'scroll') {
    window.scrollBy({ left: args.deltaX || 0, top: args.deltaY, behavior: 'instant' });
    return { changed: true, warning };
  }

  const targets = action === 'fill_form' ? args.fields.map(f => lookup(f.ref)) :
    action === 'drag' ? [lookup(args.ref), lookup(args.toRef)] :
    [args.ref ? lookup(args.ref) : action === 'press_key' ? document.activeElement :
      document.elementsFromPoint(args.x, args.y).find(node => node !== globalThis[Symbol.for('codevalanche.indicator')])];
  if (!targets.length || targets.some(el => !el || !el.isConnected || el.matches('iframe,frame,object,embed'))) return stale;
  if (action === 'press_key' && !args.ref && (args.frameId || window.frames.length) &&
      (targets[0] === document.body || targets[0] === document.documentElement || !document.hasFocus())) {
    return { error: 'focus_missing_supply_ref' };
  }
  if (targets.some(el => el.disabled || el.closest('[inert],[aria-disabled=true]'))) return { error: 'disabled_control' };
  if (targets.some(el => sensitive(el))) return { error: 'user_takeover_required' };
  const [el, end] = targets;
  if (action === 'upload_file' && !el.matches('input[type=file]')) return stale;
  if (action === 'select_option' && !el.matches('select')) return stale;
  const edits = ['fill_form', 'type', 'select_option'].includes(action);
  const plan = targets.map((target, i) => {
    const entry = { ref: ref(target), role: role(target), name: label(target) };
    if (edits) entry.value = action === 'fill_form' ? args.fields[i].value :
      action === 'type' ? args.text : args.value;
    if (target.closest('a')?.href) entry.url = target.closest('a').href;
    if (target.form) {
      entry.destination = target.hasAttribute('formaction') ? target.formAction : ofForm(target.form, 'action');
      if (!edits && action !== 'upload_file') {
        // The confirmation may echo only values this agent just wrote. In
        // particular, never extract autofilled values, hidden fields or a
        // person's existing content into the extension dialog.
        entry.fields = Array.from(ofForm(target.form, 'elements'))
          .filter(field => field.matches('input:not([type=hidden],[type=password],[type=submit]),textarea,select') && !field.disabled && !sensitive(field))
          .map(field => {
            const name = field.name || label(field);
            const prior = state.written.get(field);
            if (!prior) return { name, private: true };
            const same = field.matches('[type=checkbox],[type=radio]') ? field.checked === prior.value :
              field.type === 'file' ? field.files[0] === prior.file : field.value === prior.value;
            return same ? { name, value: prior.value } : { name, private: true };
          });
      }
    }
    return entry;
  });
  if (action === 'upload_file') plan[0].file = args.name;
  if (action === 'press_key') plan[0].key = args.key;
  // Extension messaging can reorder object keys. Compare the exact rendered
  // snapshot created in this world rather than reserializing it in the worker.
  if (operation === 'prepare') return { plan, snapshot: JSON.stringify(plan), warning };
  if (operation !== 'act' || JSON.stringify(plan) !== approved) return stale;
  if (edits) {
    for (const [i, field] of targets.entries()) {
      if (field.readOnly || field.matches('input:is([type=file],[type=hidden],[type=submit],[type=button])') ||
          !field.matches('select,textarea,input,[contenteditable=true]') ||
          field.matches('input[type=checkbox],input[type=radio]') !== (typeof plan[i].value === 'boolean')) {
        return { error: 'invalid_field' };
      }
    }
    for (const [i, field] of targets.entries()) {
      if (!field.isConnected || lookup(plan[i].ref) !== field || sensitive(field)) return stale;
      const value = plan[i].value;
      if (typeof value === 'boolean') {
        if (field.checked !== value) field.click();
        if (field.checked !== value) return { error: 'field_rejected' };
        state.written.set(field, { value });
        continue;
      }
      if (field.isContentEditable) field.textContent = value;
      else {
        const proto = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype :
          field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, value);
        if (field.value !== value) return { error: 'field_rejected' };
      }
      state.written.set(field, { value });
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } else if (action === 'press_key') {
    el.focus({ preventScroll: true });
    if (document.activeElement !== el) return stale;
    // CDP key events are routed to whichever frame is focused at dispatch,
    // even if focus changed during the approval. Keep them document-local
    // whenever a page has frames. Do not emulate submission or browser defaults.
    if (args.frameId || window.frames.length) {
      for (const type of ['keydown', 'keyup']) {
        if (!el.isConnected || el.ownerDocument !== document || document.activeElement !== el) return stale;
        el.dispatchEvent(new KeyboardEvent(type, {
          key: args.key === 'Space' ? ' ' : args.key, code: args.key,
          bubbles: true, composed: true, cancelable: true,
        }));
      }
      return { changed: true, targetedKey: true, nativeDefault: false, warning };
    }
  } else if (action === 'click' || action === 'double_click') {
    el.focus({ preventScroll: true });
    if (!el.isConnected || lookup(plan[0].ref) !== el) return stale;
    el.click();
    if (action === 'double_click' && el.isConnected) {
      el.click();
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
    }
  } else if (action === 'hover') {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    if (!args.frameId) {
      const box = el.getBoundingClientRect();
      const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
      const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
      const hit = el.getRootNode().elementFromPoint(x, y);
      if (!el.contains(hit)) return stale;
      return { changed: true, pointer: { x, y }, warning };
    }
    // A subframe's coordinates are not root viewport coordinates.
    for (const name of ['pointerover','mouseover','mouseenter','mousemove']) {
      const EventType = name === 'pointerover' ? PointerEvent : MouseEvent;
      el.dispatchEvent(new EventType(name, { bubbles: name !== 'mouseenter' }));
    }
  } else if (action === 'drag') {
    const dataTransfer = new DataTransfer();
    for (const [node, type] of [[el,'dragstart'],[end,'dragenter'],[end,'dragover'],[end,'drop'],[el,'dragend']]) {
      if (!node.isConnected) return stale;
      node.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    }
  } else if (action === 'upload_file') {
    const data = Uint8Array.from(atob(args.dataBase64), c => c.charCodeAt(0));
    const files = new DataTransfer();
    files.items.add(new File([data], args.name));
    el.files = files.files;
    state.written.set(el, { value: args.name, file: el.files[0] });
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else return { error: 'unknown_action' };
  return { changed: true, warning };
}

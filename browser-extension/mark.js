// Serialized by chrome.scripting into the isolated world. No command channel,
// no secrets or task parameters are exposed to the page.
export function mark(mode) {
  const key = Symbol.for('codevalanche.indicator');
  let host = globalThis[key];
  if (mode === 'remove') {
    host?.remove();
    delete globalThis[key];
    delete globalThis[Symbol.for('codevalanche.elements')];
    return;
  }
  if (mode === 'hide') {
    host?.style.setProperty('display', 'none', 'important');
    return;
  }
  if (!host) {
    host = globalThis[key] = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;box-shadow:inset 0 0 0 3px #00897bba!important';
    const root = host.attachShadow({ mode: 'closed' });
    const button = document.createElement('button');
    button.type = 'button';
    button.tabIndex = -1;
    button.textContent = 'Codevalanche · ' + chrome.i18n.getMessage('stop');
    button.style.cssText = 'all:initial;position:absolute;right:14px;bottom:14px;padding:8px 13px;border-radius:20px;background:#133e3c;color:white;font:600 13px system-ui;cursor:pointer;pointer-events:auto;box-shadow:0 2px 6px #0003';
    button.addEventListener('click', event => {
      if (event.isTrusted) void chrome.runtime.sendMessage({ type: 'stopPage' });
    });
    root.append(button);
  }
  if (!host.isConnected) document.documentElement.append(host);
  host.style.setProperty('display', 'block', 'important');
}

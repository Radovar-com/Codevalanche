export class Rejection extends Error {}
export function check(value, code = 'invalid_arguments') {
  if (!value) throw new Rejection(code);
}

export function web(url) {
  let u;
  try { u = new URL(url); } catch { throw new Rejection('unsupported_url'); }
  check(['https:', 'http:'].includes(u.protocol) && !u.username && !u.password,
    'protected_page_use_http_or_https');
  const host = u.hostname.replace(/\.$/, '');
  check(!['chromewebstore.google.com', 'microsoftedge.microsoft.com', 'addons.opera.com',
    'chrome.google.com', 'chromewebstore.googleusercontent.com'].includes(host), 'protected_extension_store');
  return u;
}

export function publicUrl(url) {
  const u = web(url);
  return u.origin + u.pathname.replace(/[\w-]{40,}/g, '[redacted]').slice(0, 2048);
}

// Keep the full set of encountered origins for the task, even after a tab
// closes. Data can travel in a path segment as easily as in a query.
export function reviewDestination(session, u) {
  return [...session.origins].some(origin => origin !== u.origin) ||
    !!u.search || !!u.hash || /delete|purchase|oauth|download|checkout|logout|confirm|unsubscribe/i.test(u.pathname);
}

export function permitted(session, policies, origin) {
  return policies[origin] !== 'deny' && (policies[origin] === 'always' || session.once.has(origin));
}

export function checkFile({ name, dataBase64 }) {
  check(typeof name === 'string' && name.length <= 255 && !/^[. ]|[.: ]$|[\\/:\0-\x1f]/.test(name) &&
    !/(?:^|[_. -])(id_[a-z0-9]+|env|secret|credentials?|private|ssh|passwords?|keys?|tokens?|pem|pfx|crt|p12|jks|kdbx|ppk|der)(?:$|[_. -])/i.test(name),
    'restricted_file');
  check(name.length && typeof dataBase64 === 'string' && dataBase64.length <= 4 * Math.ceil(4194304 / 3) &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64) && atob(dataBase64).length <= 4194304, 'invalid_file');
}

export function safeKey(key) {
  check(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'Home', 'End',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(key), 'unsupported_key');
  return key;
}

export function alive(session) {
  check(!session.signal.aborted, 'stopped');
}

export function pause(session, ms) {
  alive(session);
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Rejection('stopped'));
    };
    const timer = setTimeout(() => {
      session.signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    session.signal.addEventListener('abort', abort, { once: true });
  });
}

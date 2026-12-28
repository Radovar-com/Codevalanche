const t = chrome.i18n.getMessage;
const el = (tag, value, cls) => {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (cls) node.className = cls;
  return node;
};
const send = (type, payload = {}) => chrome.runtime.sendMessage({ type, ...payload });

function button(key, onClick, style) {
  const b = el('button', t(key), style);
  b.addEventListener('click', async event => {
    if (!event.isTrusted) return;
    b.disabled = true;
    try { await onClick(); } finally { b.disabled = false; }
  });
  return b;
}

// Only render text nodes. A site may control every field label and address.
function reviewDetails(request) {
  const box = el('div', '', 'details');
  const label = (name, value) => {
    const row = el('div', '', 'pair');
    const display = typeof value === 'boolean' ? t(value ? 'yes' : 'no') : String(value);
    row.append(el('bdi', name), el('bdi', display || t('blank')));
    box.append(row);
  };
  let plan;
  try { plan = JSON.parse(request.details); } catch { /* a plain URL */ }
  if (Array.isArray(plan)) {
    const seen = new Set();
    for (const entry of plan) {
      const value = entry.value ?? entry.file ?? entry.key;
      if (value !== undefined) label(entry.name || entry.role || t('field'), value);
      else label(t('target'), entry.name || entry.role);
      for (const field of entry.fields || []) {
        label(field.name || t('field'), field.private ? t('privateValue') : field.value);
      }
      for (const address of [entry.url, entry.destination]) {
        if (address) seen.add(address);
      }
    }
    for (const address of seen) label(t('send'), address);
  } else if (request.action === 'screenshot' && plan && plan.width == null && plan.height == null) {
    label(t('screenshot'), t(plan.fullPage ? 'fullPage' : 'viewport'));
  } else if (request.action === 'handle_dialog' && plan) {
    label(plan.type, t(plan.accept ? 'answer' : 'dismiss'));
    if (plan.text !== undefined) label(t('reply'), plan.text);
  } else {
    box.append(el('bdi', request.details));
  }
  return box;
}

function task(item) {
  const section = el('section');
  const top = el('div', '', 'row');
  const stop = button('stop', () => send('stop', { session: item.id }), 'stop');
  stop.dataset.stop = '';
  top.append(el('strong', item.label), stop);
  section.append(top);
  if (item.notice) section.append(el('p', t(item.notice), 'notice'));
  if (!item.requests.length) {
    const actions = el('div', '', 'actions');
    const share = button('share', () => send('share', { session: item.id }));
    share.dataset.share = '';
    actions.append(share);
    section.append(actions);
  }
  for (const origin of item.grants) {
    const row = el('div', '', 'row');
    row.append(el('small', origin + ' · ' + t('session')),
      button('remove', () => send('forget', { session: item.id, origin })));
    section.append(row);
  }
  for (const request of item.requests) {
    const review = el('div', '', 'review');
    review.append(el('h2', t(request.manual ? 'handoff' : request.site ? 'site' : 'review')), el('bdi', request.origin));
    if (request.action) review.append(el('p', t(request.action)));
    if (request.details) review.append(reviewDetails(request));
    if (!request.site && !request.manual) review.append(el('p', t('reviewHint')));
    const actions = el('div', '', 'actions');
    for (const choice of request.manual ? ['resume'] : request.site ? ['once', 'always', 'deny'] : ['confirm', 'deny']) {
      const b = button(choice, () => send('answer', { id: request.id, choice }),
        ['confirm', 'once', 'resume'].includes(choice) ? 'primary' : '');
      b.dataset.choice = choice;
      actions.append(b);
    }
    review.append(actions);
    section.append(review);
  }
  return section;
}

function sites(policies) {
  const section = el('section');
  section.append(el('h2', t('sites')));
  for (const [origin, value] of Object.entries(policies)) {
    const row = el('div', '', 'row');
    const select = el('select');
    select.setAttribute('aria-label', origin);
    for (const [option, key] of [['always', 'allow'], ['deny', 'block'], ['remove', 'remove']]) {
      select.add(new Option(t(key), option, false, value === option));
    }
    select.onchange = event => {
      if (event.isTrusted) void send('policy', { origin, choice: select.value });
    };
    row.append(el('bdi', origin), select);
    section.append(row);
  }
  return section;
}

let revision = 0;
async function render() {
  const current = ++revision;
  const state = await send('view');
  if (current !== revision || !state) return;
  const status = document.getElementById('status');
  status.textContent = t(state.online ? 'connected' : 'disconnected');
  status.className = state.online ? 'online' : '';
  const message = document.getElementById('diagnosis');
  message.replaceChildren();
  if (state.reason) message.append(el('p', t(state.reason)));
  if (!state.online) message.append(button('connect', () => send('connect')));
  else if (!state.tasks.length && !state.reason) message.append(el('p', t('noTask')));
  document.getElementById('tasks').replaceChildren(...state.tasks.map(task));
  document.getElementById('sites').replaceChildren(...(Object.keys(state.policies).length ? [sites(state.policies)] : []));
  document.getElementById('profile').textContent = t('profile') + ' ' + state.profile.slice(0, 8);
}

document.documentElement.lang = chrome.i18n.getUILanguage();
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && message?.type === 'refresh') void render();
});
void render();

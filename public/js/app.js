/*
 * app.js: the whole page. Four views (start, room, gone, owner) and one WebSocket.
 * Everything that came from another person is written with textContent.
 */
const MAX_TEXT = 8000; // as in src/rules.js
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/* Storage can be missing or full; the chat must work without it. */
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('qc:' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('qc:' + k, JSON.stringify(v)); } catch { /* fine */ } },
  drop(k) { try { localStorage.removeItem('qc:' + k); } catch { /* fine */ } }
};
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));

const show = (view) => ['start', 'room', 'gone', 'owner'].forEach((v) => { $(v).hidden = v !== view; });

const code = (location.pathname.match(/^\/(?:[a-z0-9-]+-)?([2-9a-hjkmnp-z]{8})$/) || [])[1];
forgetOldRooms();
if (code) startRoom(code);
else if (location.pathname === '/') startPage();
else if (location.pathname === '/owner') ownerPage();
else gone(false);

/* ---------- start ---------- */

function startPage() {
  show('start');
  $('is-owner').hidden = !store.get('site-key');
  showLeft();
  if (matchMedia('(hover: hover)').matches) $('topic').focus();
  $('open-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('open').disabled = true;
    $('open-error').textContent = '';
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: $('topic').value, siteKey: store.get('site-key') || undefined })
      });
      const data = await res.json();
      if (res.ok) {
        store.set('room:' + data.code, { token: newId(), ownerKey: data.ownerKey, at: Date.now() });
        location.assign(data.path);
        return;
      }
      $('open-error').textContent =
        data.error === 'day' ? `Today's rooms are all taken. New ones open at ${resetTime()}.`
        : data.error === 'network' ? 'Too many rooms opened from your network. Try again in an hour.'
        : data.error === 'key' ? 'Your owner key no longer works. Choose Change to fix it.'
        : "Couldn't open a room. Try again.";
    } catch {
      $('open-error').textContent = "Couldn't reach QuickChat. Check your connection and try again.";
    }
    $('open').disabled = false;
  });
  // Coming back with the Back button restores the page as it was left.
  addEventListener('pageshow', (e) => { $('open').disabled = false; if (e.persisted) showLeft(); });
}

/* Only information: if it cannot be fetched, opening a room still works. */
async function showLeft() {
  try {
    const { left, limit, neurons } = await (await fetch('/api/rooms')).json();
    if (!Number.isInteger(left)) return;
    $('rooms-left').textContent = left
      ? `${left} of ${limit} public rooms left today`
      : `No public rooms left today. New ones open at ${resetTime()}.`;
    $('neurons-left').textContent = neurons.left
      ? `${count(neurons.left)} of ${count(neurons.limit)} AI neurons left today for summaries`
      : `No AI neurons left today, so no new summaries until ${resetTime()}.`;
  } catch { /* fine */ }
}

/* ---------- owner: keeps the site owner's key on this device ---------- */

function ownerPage() {
  show('owner');
  $('owner-forget').hidden = !store.get('site-key');
  $('owner-forget').addEventListener('click', () => { store.drop('site-key'); location.assign('/'); });
  $('owner-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const siteKey = $('site-key').value.trim();
    if (!siteKey) return $('site-key').focus();
    $('owner-error').textContent = '';
    try {
      const res = await fetch('/api/owner', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey })
      });
      if (res.ok) { store.set('site-key', siteKey); location.assign('/'); return; }
      $('owner-error').textContent = "That key isn't right.";
    } catch {
      $('owner-error').textContent = "Couldn't reach QuickChat. Check your connection and try again.";
    }
  });
}

function count(n) { return n.toLocaleString(); }

/* Daily limits reset at midnight UTC; say when that is here. */
function resetTime() {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function forgetOldRooms() {
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('qc:room:') && !(Date.now() - (store.get(k.slice(3))?.at || 0) < 2 * 864e5)) localStorage.removeItem(k);
    }
  } catch { /* fine */ }
}

function gone(ended) {
  $('gone-title').textContent = ended ? 'This room has ended' : 'No room here';
  $('gone-text').textContent = ended
    ? 'The messages and summary have been deleted, and the link no longer works.'
    : 'It may have ended, or the link may be mistyped. Rooms are deleted after 24 hours.';
  document.title = 'QuickChat';
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  show('gone');
}

/* Shown while waiting: joining is retried, and the room appears once there is space. */
function full() {
  $('gone-title').textContent = 'This room is full';
  $('gone-text').textContent = "60 people are already here. Keep this page open and you'll join when someone leaves.";
  show('gone');
}

/* ---------- room ---------- */

function startRoom(code) {
  const link = location.origin + location.pathname;
  const seat = store.get('room:' + code) || { token: newId(), at: Date.now() };
  store.set('room:' + code, seat);

  let ws, over = false, welcomed = false, tries = 0, alive = 0;
  let me = '', owner = false, here = 1, endsAt = 0, label = 'Summarize', summary = null, neurons = null, hidden = false, working = false;
  let messages = [];
  const waiting = new Map(); // cid → a message of ours the room has not confirmed
  const typists = new Map(); // who → { name, timer }
  let name = store.get('name') || '';

  document.querySelectorAll('.qr').forEach((box) => box.append(drawQr(link)));
  document.querySelector('.address').textContent = link.replace(/^https?:\/\//, '');
  connect();
  setInterval(status, 60000);

  /* ----- connection ----- */

  function connect() {
    ws = new WebSocket(location.origin.replace(/^http/, 'ws') + `/api/rooms/${code}/ws`);
    const mine = ws;
    ws.onopen = () => push({ t: 'join', token: seat.token, ownerKey: seat.ownerKey });
    ws.onmessage = (e) => {
      alive = Date.now();
      if (e.data !== 'pong') hear(JSON.parse(e.data));
    };
    ws.onclose = (e) => {
      if (mine !== ws || over) return;
      if (e.code === 4404 || e.code === 4410) {
        over = true;
        store.drop('room:' + code);
        return gone(e.code === 4410 || welcomed);
      }
      online(false);
      if (e.code === 4429) full();
      setTimeout(connect, e.code === 4429 ? 15000 : Math.min(10000, 500 * 2 ** tries++));
    };
  }

  /* Phones drop sockets silently in the background: check, and check on return. */
  setInterval(() => {
    if (over || ws.readyState !== 1) return;
    if (alive && Date.now() - alive > 75000) return ws.close();
    ws.send('ping');
  }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || over || ws.readyState !== 1) return;
    const asked = Date.now();
    ws.send('ping');
    setTimeout(() => { if (alive < asked && ws.readyState === 1) ws.close(); }, 4000);
  });

  function push(value) {
    if (ws.readyState !== 1) return false;
    ws.send(JSON.stringify(value));
    return true;
  }

  let connected = false;
  function online(yes) {
    connected = yes;
    if (!yes) { working = false; typists.clear(); drawTyping(); }
    status();
    drawActions();
  }

  function hear(m) {
    if (m.t === 'welcome') {
      welcomed = true;
      tries = 0;
      me = m.me; owner = m.owner; here = m.here; label = m.label; summary = m.summary; neurons = m.neurons; messages = m.messages;
      endsAt = Date.now() + m.left;
      $('room-name').textContent = m.topic || 'QuickChat room';
      document.title = (m.topic || 'Room') + ' · QuickChat';
      $('end').hidden = !owner;
      for (const x of messages) waiting.delete(x.cid);
      for (const [cid, x] of waiting) push({ t: 'say', cid, name: x.name, text: x.text });
      show('room');
      online(true);
      drawAll();
      drawSummary();
    } else if (m.t === 'msg') {
      waiting.delete(m.m.cid);
      if (!messages.some((x) => x.id === m.m.id)) messages.push(m.m);
      stopTyping(m.m.who);
      drawAll();
    } else if (m.t === 'typing') {
      stopTyping(m.who, true);
      typists.set(m.who, { name: m.name || 'Someone', timer: setTimeout(() => stopTyping(m.who), 4500) });
      drawTyping();
    } else if (m.t === 'here') {
      here = m.n; status();
    } else if (m.t === 'label') {
      label = m.label; drawActions();
    } else if (m.t === 'working') {
      working = m.on; drawActions();
    } else if (m.t === 'neurons') {
      neurons = m.neurons; drawActions();
    } else if (m.t === 'summary') {
      summary = m.summary; hidden = false; notice(''); drawSummary(); drawActions();
    } else if (m.t === 'notice') {
      if (m.cid && waiting.has(m.cid)) {
        // Not accepted: hand the words back rather than lose them.
        const lost = waiting.get(m.cid);
        waiting.delete(m.cid);
        if (!$('msg').value) { $('msg').value = lost.text; fit(); }
        drawAll();
      }
      notice({
        fast: 'That was too fast, so it was not sent. Try again.',
        long: 'This room is full. Open a new one to keep going.',
        wait: 'One moment, then try again.',
        cap: "This chat has used all its neurons, so it can't make new summaries.",
        quota: `Today's free summaries are used up. They're back at ${resetTime()}.`,
        failed: "Couldn't summarize just now. Try again."
      }[m.kind] || '');
    }
  }

  /* ----- drawing ----- */

  function status() {
    if (!welcomed) return;
    if (!connected) { $('status').textContent = 'Reconnecting…'; return; }
    const min = Math.max(1, Math.ceil((endsAt - Date.now()) / 60000));
    const left = min > 90 ? `${Math.round(min / 60)} hours left` : min === 1 ? '1 minute left' : `${min} minutes left`;
    $('status').textContent = `${here > 1 ? here + ' people here' : 'Just you'}, ${left}`;
  }

  let noticeTimer;
  function notice(text) {
    clearTimeout(noticeTimer);
    $('notice').textContent = text;
    if (text) noticeTimer = setTimeout(() => { $('notice').textContent = ''; }, 8000);
  }

  function drawAll() {
    const all = [...messages, ...[...waiting].map(([cid, x]) => ({ ...x, cid, who: me, wait: true }))];
    const log = $('log');
    // Rows already drawn stay put, so a screen reader hears only what is new.
    const old = new Map([...log.children].map((r) => [r.dataset.cid, r]));
    let prev = null;
    all.forEach((m, i) => {
      const row = old.get(m.cid) || drawMessage(m);
      old.delete(m.cid);
      row.className = 'msg' + (m.who === me ? ' mine' : '') + (m.wait ? ' wait' : '') +
        (prev && prev.who === m.who && prev.name === m.name ? ' same' : '');
      if (log.children[i] !== row) log.insertBefore(row, log.children[i] || null);
      prev = m;
    });
    old.forEach((r) => r.remove());
    $('invite').hidden = all.length > 0;
    $('scroll').hidden = all.length === 0;
    $('who-row').hidden = !!name;
    drawActions();
    drawFresh();
  }

  function drawMessage(m) {
    const row = el('div', 'msg');
    row.dataset.cid = m.cid;
    const text = el('span', 'text');
    // Web addresses become links; everything else stays plain text.
    for (const part of m.text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'])/)) {
      if (/^https?:\/\//.test(part)) {
        const a = el('a', '', part);
        a.href = part; a.target = '_blank'; a.rel = 'noopener noreferrer';
        text.append(a);
      } else if (part) text.append(part);
    }
    row.append(el('span', 'name', m.name), text);
    // A long paste starts folded, so it does not bury the chat.
    if (m.text.length > 500 || m.text.split('\n').length > 9) {
      const more = el('button', 'more', 'Show all');
      text.classList.add('long');
      more.addEventListener('click', () => {
        more.textContent = text.classList.toggle('long') ? 'Show all' : 'Show less';
      });
      row.append(more);
    }
    return row;
  }

  function stopTyping(who, quiet) {
    clearTimeout(typists.get(who)?.timer);
    typists.delete(who);
    if (!quiet) drawTyping();
  }
  function drawTyping() {
    const n = [...typists.values()].map((t) => t.name);
    $('typing').classList.toggle('on', n.length > 0);
    $('typing').querySelector('span').textContent =
      !n.length ? '' : n.length === 1 ? `${n[0]} is typing` : n.length === 2 ? `${n[0]} and ${n[1]} are typing` : `${n.length} people are typing`;
  }

  const fresh = () => (summary ? Math.max(0, messages.length - summary.seen) : 0);

  /* With no neurons for a new summary, a hidden one is simply shown again. */
  const canReopen = () => !!summary && hidden && !working && (neurons?.left === 0 || neurons?.today === 0);

  function drawActions() {
    const asking = !$('ask-form').hidden;
    const ready = messages.length > 0;
    // Only the room's creator can ask for a summary; everyone sees the result.
    $('actions').hidden = asking || !owner;
    $('other').hidden = !ready;
    const upToDate = summary && !hidden && !summary.question && fresh() === 0 && !working;
    const b = $('summarize');
    b.hidden = !!upToDate;
    const spent = neurons?.left === 0; // today's can come back, but a chat's own cannot
    b.textContent = !ready ? 'Summarize after the first message' : working ? 'Summarizing…' : canReopen() ? 'Show summary' : spent ? 'No summaries left' : summary && !hidden && !summary.question ? 'Update' : label;
    $('other').disabled = !ready || working || !connected || spent;
    b.disabled = $('other').disabled && !canReopen();
    drawNeurons();
  }

  function drawNeurons() {
    $('neurons').hidden = !owner || !neurons;
    if (!neurons) return;
    const { left, limit, today } = neurons;
    $('neurons').textContent =
      !left ? `This chat has used all ${count(limit)} of its neurons`
      : today === 0 ? `No neurons left today. They're back at ${resetTime()}.`
      : today !== null && today < left ? `${count(today)} neurons left today, shared by all chats`
      : `${count(left)} of ${count(limit)} neurons left for this chat's summaries`;
  }

  function drawFresh() {
    if (summary) $('sum-fresh').textContent = fresh() ? `${fresh()} new since` : 'Up to date';
  }

  function drawSummary() {
    $('summary').hidden = !summary || hidden;
    if (!summary) return;
    $('sum-title').textContent = summary.title;
    const body = $('sum-body');
    body.replaceChildren();
    if (summary.answer) body.append(el('p', '', summary.answer));
    for (const it of summary.items || []) {
      const row = el('div', 'item');
      if (it.n !== null) row.append(el('b', '', String(it.n)));
      const p = el('p');
      p.append(it.n !== null || it.who ? el('b', '', it.what) : it.what);
      if (it.who) p.append(el('small', '', it.who));
      row.append(p);
      body.append(row);
    }
    $('sum-copy').hidden = !summary.answer && !summary.items?.length;
    drawFresh();
  }

  function drawQr(text) {
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code for this room');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
    return svg;
  }

  /* ----- doing things ----- */

  $('say-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('msg').value.trim();
    const typed = name || $('who').value.trim();
    if (!text) return typed ? $('msg').focus() : undefined;
    if (!typed) return $('who').focus();
    const over = [...text].length - MAX_TEXT;
    if (over > 0) return notice(`That's ${over.toLocaleString()} characters too long. Split it into two messages.`);
    if (!name) { name = typed; store.set('name', name); }
    const cid = newId();
    waiting.set(cid, { name, text });
    push({ t: 'say', cid, name, text }); // if offline, it goes on reconnecting
    $('msg').value = '';
    fit();
    notice('');
    lastTyped = 0;
    $('scroll').scrollTop = 0;
    drawAll();
    $('msg').focus();
  });

  /* The box grows with what is in it, up to its CSS maximum. */
  function fit() {
    $('msg').style.height = '';
    if ($('msg').value) $('msg').style.height = $('msg').scrollHeight + 'px';
  }
  // Enter sends; Shift and Enter starts a new line.
  $('msg').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    $('say-form').requestSubmit();
  });

  let lastTyped = 0;
  $('msg').addEventListener('input', () => {
    fit();
    if (!$('msg').value || Date.now() - lastTyped < 2500) return;
    lastTyped = Date.now();
    push({ t: 'typing', name: name || $('who').value.trim() });
  });

  $('summarize').addEventListener('click', () => {
    notice('');
    if (!canReopen()) return push({ t: 'summarize' });
    hidden = false;
    drawSummary();
    drawActions();
  });
  const asking = (yes) => { $('ask-form').hidden = !yes; drawActions(); if (yes) $('ask').focus(); };
  $('other').addEventListener('click', () => asking(true));
  $('ask-cancel').addEventListener('click', () => asking(false));
  $('ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const question = $('ask').value.trim();
    if (!question) return $('ask').focus();
    notice('');
    if (push({ t: 'summarize', question })) { $('ask').value = ''; asking(false); }
  });

  $('sum-hide').addEventListener('click', () => { hidden = true; drawSummary(); drawActions(); });
  $('sum-copy').addEventListener('click', (e) => copy(e.currentTarget, [
    summary.title,
    ...(summary.answer ? [summary.answer] : summary.items.map((i) => (i.n !== null ? `${i.n} x ` : '- ') + i.what + (i.who ? `: ${i.who}` : '')))
  ].join('\n')));

  document.querySelectorAll('.copy-link').forEach((b) => b.addEventListener('click', () => copy(b, link)));
  $('share').addEventListener('click', () => $('share-box').showModal());
  if (navigator.share) {
    $('send-link').hidden = false;
    $('send-link').addEventListener('click', () => navigator.share({ title: $('room-name').textContent, url: link }).catch(() => {}));
  }
  $('end').addEventListener('click', () => $('end-box').showModal());
  $('end-yes').addEventListener('click', () => {
    if (push({ t: 'end' })) $('end-box').close();
    else notice('Not connected. Try again in a moment.');
  });

  async function copy(button, text) {
    const was = button.dataset.was || (button.dataset.was = button.textContent);
    try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; }
    catch { button.textContent = "Couldn't copy"; }
    setTimeout(() => { button.textContent = was; }, 1800);
  }
}

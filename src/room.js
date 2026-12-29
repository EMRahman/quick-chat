/*
 * room.js: one Durable Object per room.
 *
 * It keeps the messages for latecomers, passes new ones on, and asks Workers
 * AI for summaries. Everything it stores is deleted when the person who opened
 * the room ends it, or 24 hours after it opened. WebSocket hibernation means
 * a quiet room costs nothing.
 *
 * From the page:  join, say, typing, summarize, end
 * To the page:    welcome, msg, typing, here, label, working, summary, neurons, notice
 */
import { DurableObject } from 'cloudflare:workers';
import { sha256 } from './budget.js';
import {
  CLOSE, LIFE_MS, MAX_FRAME, MAX_MESSAGES, MAX_NAME, MAX_QUESTION, MAX_SOCKETS, MAX_TEXT,
  SUMMARY_GAP_MS, clean, cleanText, freshBucket, labelDue, limitsFrom, neuronsLeft, takeToken
} from './rules.js';
import {
  DEFAULT_KIND, LABEL_MODEL, LABEL_RATES, SUMMARY_RATES, isQuotaError, labelFor, labelRequest, neuronCost, readLabel, readSummary, summaryRequest
} from './summary.js';

const AI_WAIT_MS = 25000;

const LATE = new Error('model took too long');

/* Models sometimes stall. Give up, so the button comes back. */
function inTime(work) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(LATE), AI_WAIT_MS); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  /* Called once, by the Worker, for a freshly made code. */
  async open(topic, ownerKey) {
    const opened = Date.now();
    this.sql.exec(
      'CREATE TABLE messages (id INTEGER PRIMARY KEY, cid TEXT UNIQUE, who TEXT, name TEXT, text TEXT, at INTEGER)'
    );
    await this.ctx.storage.put('meta', { topic, owner: await sha256(ownerKey), opened, expires: opened + LIFE_MS });
    await this.ctx.storage.put('ai', { kind: DEFAULT_KIND, labelAt: 0, neurons: 0, summary: null });
    await this.ctx.storage.setAlarm(opened + LIFE_MS);
  }

  async fetch() {
    // Room for reloads and people arriving, but not for a flood.
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS * 2) return new Response('Too many connections', { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ who: null, bucket: freshBucket(Date.now()) });
    // Refusals wait for the join: a page can read a close code, but not a
    // failed connection, and a close sent before this returns gets lost.
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, frame) {
    const now = Date.now();
    const me = ws.deserializeAttachment();
    if (typeof frame !== 'string' || frame.length > MAX_FRAME) return shut(ws, CLOSE.bad, 'bad frame');
    let m;
    try {
      m = JSON.parse(frame);
    } catch {
      return shut(ws, CLOSE.bad, 'bad frame');
    }

    const bucket = takeToken(me.bucket, now);
    if (!bucket) {
      // A dropped message must be admitted to; a dropped "typing" need not be.
      if (m?.t === 'say') send(ws, { t: 'notice', kind: 'fast', cid: m.cid });
      return;
    }
    me.bucket = bucket;
    ws.serializeAttachment(me);

    if (me.who === null) return m?.t === 'join' ? this.join(ws, me, m) : shut(ws, CLOSE.bad, 'expected join');
    if (m?.t === 'say') return this.say(ws, me, m, now);
    if (m?.t === 'typing') return this.typing(ws, me, m);
    // Summaries and ending the room belong to the person who opened it.
    if (m?.t === 'summarize') return me.owner ? this.summarize(ws, m, now) : undefined;
    if (m?.t === 'end') return me.owner ? this.close(CLOSE.ended, 'ended') : undefined;
  }

  async join(ws, me, m) {
    if (typeof m.token !== 'string' || m.token.length < 16 || m.token.length > 64) {
      return shut(ws, CLOSE.bad, 'expected token');
    }
    const who = (await sha256(m.token)).slice(0, 12);
    const owner = typeof m.ownerKey === 'string' ? await sha256(m.ownerKey) : null;
    const meta = await this.ctx.storage.get('meta');
    if (!meta) return shut(ws, CLOSE.gone, 'no such room');
    if (this.here() >= MAX_SOCKETS) return shut(ws, CLOSE.full, 'room is full');
    me.who = who;
    me.owner = owner === meta.owner;
    ws.serializeAttachment(me);
    const ai = await this.ctx.storage.get('ai');
    send(ws, {
      t: 'welcome',
      topic: meta.topic,
      left: meta.expires - Date.now(),
      me: who,
      owner: me.owner,
      here: this.here(),
      label: labelFor(ai.kind),
      summary: ai.summary,
      neurons: this.neurons(ai),
      messages: this.messages()
    });
    this.tell({ t: 'here', n: this.here() }, ws);
    if (!me.owner) return;
    // Only the owner's page shows neurons. Sent after, so joining never waits for it.
    await this.checkToday();
    const now = await this.ctx.storage.get('ai');
    if (now) send(ws, { t: 'neurons', neurons: this.neurons(now) });
  }

  /* What the page shows: this room's budget, and today's for all rooms if known. */
  neurons(ai) {
    const limit = limitsFrom(this.env).roomNeurons;
    return { left: neuronsLeft(ai.neurons, limit), limit, today: this.today ?? null };
  }

  get budget() {
    return this.env.BUDGET.get(this.env.BUDGET.idFromName('budget'));
  }

  /* Are there neurons left today? If the count can't be had, Cloudflare decides. */
  async checkToday() {
    try {
      this.today = await this.budget.neurons();
    } catch (err) {
      this.today = null;
      logError('budget-failed', err);
    }
    return this.today !== 0;
  }

  /* Run a model, and count what it cost against this room and the day. */
  async ask(model, rates, request) {
    let spent = 0;
    let out = false;
    try {
      const raw = await inTime(this.env.AI.run(model, request));
      spent = neuronCost(rates, request, raw);
      return raw;
    } catch (err) {
      // A late model is probably still working, and will be charged for.
      if (err === LATE) spent = neuronCost(rates, request);
      out = isQuotaError(err);
      throw err;
    } finally {
      await this.spend(spent, out);
    }
  }

  async spend(spent, out) {
    if (!spent && !out) return;
    try {
      this.today = await this.budget.spend(spent, out);
    } catch (err) {
      logError('budget-failed', err); // not worth losing a summary over
    }
    const saved = await this.saveAi((a) => ({ ...a, neurons: (a.neurons || 0) + spent }));
    if (saved) this.tell({ t: 'neurons', neurons: this.neurons(saved) });
  }

  async say(ws, me, m, now) {
    const text = cleanText(m.text, MAX_TEXT);
    const name = clean(m.name, MAX_NAME) || 'Guest';
    const cid = typeof m.cid === 'string' && /^[\w-]{8,40}$/.test(m.cid) ? m.cid : null;
    if (!text || !cid) return;
    if (!(await this.ctx.storage.get('meta'))) return shut(ws, CLOSE.gone, 'no such room');
    if (this.count() >= MAX_MESSAGES) return send(ws, { t: 'notice', kind: 'long', cid });

    // The page resends after a dropped connection; the same cid is kept once.
    const [row] = this.sql
      .exec('INSERT OR IGNORE INTO messages (cid, who, name, text, at) VALUES (?, ?, ?, ?, ?) RETURNING id', cid, me.who, name, text, now)
      .toArray();
    if (!row) {
      const [old] = this.sql.exec('SELECT * FROM messages WHERE cid = ? AND who = ?', cid, me.who).toArray();
      if (old) send(ws, { t: 'msg', m: old });
      return;
    }
    this.tell({ t: 'msg', m: { id: row.id, cid, who: me.who, name, text, at: now } });
    this.ctx.waitUntil(this.relabel());
  }

  typing(ws, me, m) {
    this.tell({ t: 'typing', who: me.who, name: clean(m.name, MAX_NAME) }, ws);
  }

  /* Let the small classifier reconsider what the summary button should say. */
  async relabel() {
    const ai = await this.ctx.storage.get('ai');
    const count = this.count();
    if (!ai || this.labelling || !this.neurons(ai).left || !labelDue(count, ai.labelAt)) return;
    this.labelling = true;
    let kind = ai.kind;
    try {
      if (!(await this.checkToday())) return;
      const { topic } = await this.ctx.storage.get('meta');
      const messages = this.messages();
      const raw = await this.ask(LABEL_MODEL, LABEL_RATES, labelRequest(topic, messages));
      kind = readLabel(raw, new Set(messages.map((m) => m.who)).size);
    } catch (err) {
      logError('label-failed', err);
    } finally {
      this.labelling = false;
    }
    const saved = await this.saveAi((a) => ({ ...a, kind, labelAt: count }));
    if (saved && kind !== ai.kind) this.tell({ t: 'label', label: labelFor(kind) });
  }

  async summarize(ws, m, now) {
    const question = clean(m.question, MAX_QUESTION);
    const ai = await this.ctx.storage.get('ai');
    const seen = this.count();
    if (!ai || !seen || this.working) return;

    // Same chat, same kind of summary: show the one we have, for nothing.
    const old = ai.summary;
    if (old && old.seen === seen && old.question === question && (question || old.kind === ai.kind)) {
      return this.tell({ t: 'summary', summary: old });
    }
    if (!this.neurons(ai).left) return send(ws, { t: 'notice', kind: 'cap' });
    if (this.lastSummary && now - this.lastSummary < SUMMARY_GAP_MS) return send(ws, { t: 'notice', kind: 'wait' });

    this.working = true;
    if (!(await this.checkToday())) {
      this.working = false;
      send(ws, { t: 'neurons', neurons: this.neurons(ai) });
      return send(ws, { t: 'notice', kind: 'quota' });
    }
    this.lastSummary = now;
    this.tell({ t: 'working', on: true });
    let result = null;
    let problem = 'failed';
    try {
      const { topic } = await this.ctx.storage.get('meta');
      const raw = await this.ask(
        this.env.SUMMARY_MODEL,
        SUMMARY_RATES,
        summaryRequest(ai.kind, topic, this.messages(), question)
      );
      result = readSummary(ai.kind, raw, question);
      console.log(JSON.stringify({ event: 'summary', kind: question ? 'question' : ai.kind, ok: !!result, usage: raw?.usage }));
    } catch (err) {
      if (isQuotaError(err)) problem = 'quota';
      logError('summary-failed', err);
    } finally {
      this.working = false;
    }
    const summary = result && { ...result, kind: ai.kind, question, seen };
    const saved = await this.saveAi((a) => ({ ...a, summary: summary || a.summary }));
    if (!saved) return; // the room ended while the model was thinking
    this.tell({ t: 'working', on: false });
    if (summary) this.tell({ t: 'summary', summary });
    else send(ws, { t: 'notice', kind: problem });
  }

  /* Update the AI record, unless the room has gone: never bring it back. */
  async saveAi(change) {
    const ai = await this.ctx.storage.get('ai');
    if (!ai) return null;
    const next = change(ai);
    await this.ctx.storage.put('ai', next);
    return next;
  }

  async alarm() {
    await this.close(CLOSE.ended, 'expired');
  }

  async close(code, reason) {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    for (const ws of this.ctx.getWebSockets()) shut(ws, code, reason);
  }

  async webSocketClose(ws) {
    this.tell({ t: 'here', n: this.here(ws) }, ws);
  }
  async webSocketError(ws) {
    this.tell({ t: 'here', n: this.here(ws) }, ws);
  }

  count() {
    return this.sql.exec('SELECT COUNT(*) AS n FROM messages').one().n;
  }

  messages() {
    return this.sql.exec('SELECT id, cid, who, name, text, at FROM messages ORDER BY id').toArray();
  }

  /* People, not connections: two tabs on one phone count once. */
  here(leaving) {
    const people = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws !== leaving && ws.readyState === WebSocket.OPEN && ws.deserializeAttachment()?.who;
      if (who) people.add(who);
    }
    return people.size;
  }

  tell(value, except) {
    const text = JSON.stringify(value);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== except && ws.deserializeAttachment()?.who) send(ws, text);
    }
  }
}

function logError(event, err) {
  console.log(JSON.stringify({ event, error: String(err?.message || err).slice(0, 200) }));
}

function send(ws, value) {
  try {
    ws.send(typeof value === 'string' ? value : JSON.stringify(value));
  } catch {
    /* already going away */
  }
}

function shut(ws, code, reason) {
  try {
    ws.close(code, reason);
  } catch {
    /* already closed */
  }
}

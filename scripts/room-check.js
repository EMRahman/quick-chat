/*
 * room-check.js: runs a real room against a running `npm run dev`, with three
 * people. Uses a few neurons, because summaries go to the real Workers AI.
 *
 *   node scripts/room-check.js [http://localhost:8787]
 */
import assert from 'node:assert/strict';

const base = process.argv[2] || 'http://localhost:8787';
const open = (topic, origin = base) =>
  fetch(base + '/api/rooms', { method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ topic }) });

function join(code, extra = {}) {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/rooms/${code}/ws`, { headers: { Origin: base } });
  const p = { ws, got: [], closed: null, token: extra.token || crypto.randomUUID() };
  p.send = (v) => ws.send(JSON.stringify(v));
  p.say = (name, text, cid = crypto.randomUUID()) => p.send({ t: 'say', name, text, cid });
  p.until = async (test, ms = 45000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
      const hit = p.got.find(test);
      if (hit) return hit;
    }
    throw new Error('timed out; got ' + JSON.stringify(p.got.slice(-4)));
  };
  ws.onopen = () => p.send({ t: 'join', ...extra, token: p.token });
  ws.onmessage = (e) => p.got.push(JSON.parse(e.data));
  ws.onclose = (e) => { p.closed = e.code; };
  return p;
}
const closed = async (p) => {
  for (let i = 0; i < 200 && p.closed === null; i++) await new Promise((r) => setTimeout(r, 25));
  return p.closed;
};
const ok = (what) => console.log('ok  ' + what);

assert.equal((await open('x', 'https://evil.example')).status, 403);
ok('other sites cannot open rooms');

const { code, path, ownerKey } = await (await open('Coffee orders')).json();
assert.equal(path, '/coffee-orders-' + code);
assert.match(await (await fetch(base + path, { headers: { 'Sec-Fetch-Mode': 'navigate' } })).text(), /<title>QuickChat/);
ok('a room opens and its link serves the page');

const sam = join(code, { ownerKey });
const hello = await sam.until((m) => m.t === 'welcome');
assert.equal(hello.owner, true);
assert.equal(hello.neurons.left, hello.neurons.limit);
const priya = join(code);
assert.equal((await priya.until((m) => m.t === 'welcome')).owner, false);
await sam.until((m) => m.t === 'here' && m.n === 2);
ok('only the opener is the owner, and arrivals are counted');

priya.send({ t: 'typing', name: 'Priya' });
assert.equal((await sam.until((m) => m.t === 'typing')).name, 'Priya');
assert.ok(!priya.got.some((m) => m.t === 'typing'));
ok('typing reaches the others only');

sam.say('Sam', 'Going at 11. What does everyone want?');
await priya.until((m) => m.t === 'msg');
const cid = crypto.randomUUID();
priya.say('Priya', 'Flat white with oat please', cid);
priya.say('Priya', 'Flat white with oat please', cid);
await sam.until((m) => m.m?.cid === cid);
const jo = join(code);
assert.equal((await jo.until((m) => m.t === 'welcome')).messages.length, 2);
ok('a resent message is kept once, and latecomers see the history');

jo.say('Jo', 'Americano, black');
assert.equal((await sam.until((m) => m.t === 'label')).label, 'Round up');
ok('the classifier changed the button to "Round up"');

const order = async (p, name, text) => { p.say(name, text); await sam.until((m) => m.m?.text === text); };
await order(jo, 'Alex', 'Latte for me');
await order(sam, 'Sam', 'Flat white for me');
await order(jo, 'Alex', 'Actually make that a tea, just milk');
priya.send({ t: 'summarize' });
await new Promise((r) => setTimeout(r, 500));
assert.ok(!sam.got.some((m) => m.t === 'working'));
ok('only the owner can ask for a summary');

sam.send({ t: 'summarize' });
const { summary } = await jo.until((m) => m.t === 'summary');
console.log(JSON.stringify(summary, null, 1));
assert.equal(summary.items.reduce((a, i) => a + i.n, 0), 4);
assert.match(summary.items[0].what, /flat white/i);
assert.ok(!summary.items.some((i) => /latte/i.test(i.what)));
ok('everyone gets the round-up: 4 drinks, and no latte');

const { neurons } = sam.got.findLast((m) => m.t === 'neurons');
console.log(JSON.stringify(neurons));
assert.ok(neurons.left < neurons.limit && neurons.left > neurons.limit - 100);
assert.equal((await (await fetch(base + '/api/rooms')).json()).neurons.left, neurons.today);
ok("the summary's neurons came off the room's budget and the day's");

await new Promise((r) => setTimeout(r, 4200));
sam.send({ t: 'summarize', question: 'Who needs milk?' });
const { summary: asked } = await jo.until((m) => m.summary?.question);
console.log(JSON.stringify(asked));
assert.match(asked.answer, /Priya/);
ok('a typed question is answered from the chat');

const paste = await (await open('Notes')).json();
const lee = join(paste.code, { ownerKey: paste.ownerKey });
await lee.until((m) => m.t === 'welcome');
lee.say('Lee', 'Notes from Monday:\n\n- The launch moves to 14 March.\n- Ana writes the press note.\n- Budget is still not agreed.');
assert.match((await lee.until((m) => m.t === 'msg')).m.text, /Monday:\n\n- The/);
lee.send({ t: 'summarize' });
const { summary: notes } = await lee.until((m) => m.t === 'summary');
console.log(JSON.stringify(notes, null, 1));
assert.match(JSON.stringify(notes.items), /14 March|March 14/);
lee.send({ t: 'end' });
ok('one pasted message is enough for a summary, and keeps its lines');

priya.send({ t: 'end' });
await new Promise((r) => setTimeout(r, 300));
assert.equal(jo.closed, null);
sam.send({ t: 'end' });
assert.deepEqual(await Promise.all([sam, priya, jo].map(closed)), [4410, 4410, 4410]);
assert.equal(await closed(join(code, { ownerKey })), 4404);
ok('only the owner can end the room, and then it is gone');
process.exit(0);

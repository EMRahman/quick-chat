/*
 * QuickChat: the Worker in front of the rooms.
 *
 *   POST /api/rooms              { topic, siteKey? } → { path, code, ownerKey }
 *   GET  /api/rooms              { left, limit, neurons: { left, limit } }: public rooms
 *                                and AI neurons left today
 *   POST /api/owner              { siteKey } → 204 if it is the site owner's key
 *   GET  /api/rooms/:code/ws     WebSocket into that room
 *
 * siteKey is the site owner's OWNER_KEY, which skips the room limits. The
 * ownerKey sent back is for one room only, and lets its opener end it.
 *
 * Everything else is a file from public/, served without running this.
 */
import { MAX_TOPIC, clean, isCode, newCode, ownerKeyMatches, roomPath } from './rules.js';

export { Room } from './room.js';
export { Budget } from './budget.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Browsers set Origin and pages cannot change it, so other sites are kept out.
    const sameSite = request.headers.get('Origin') === url.origin;

    if (url.pathname === '/api/rooms' && request.method === 'GET') {
      return json(await env.BUDGET.get(env.BUDGET.idFromName('budget')).left());
    }

    if ((url.pathname === '/api/rooms' || url.pathname === '/api/owner') && request.method === 'POST') {
      if (!sameSite) return json({ error: 'origin' }, 403);
      let body;
      try {
        const raw = await request.text();
        if (raw.length > 1000) return json({ error: 'size' }, 413);
        body = JSON.parse(raw);
      } catch {
        return json({ error: 'json' }, 400);
      }
      const isOwner = ownerKeyMatches(body?.siteKey, env.OWNER_KEY);
      // Say so when a key is wrong, rather than quietly using up a public room.
      if (body?.siteKey && !isOwner) return json({ error: 'key' }, 401);
      if (url.pathname === '/api/owner') return isOwner ? new Response(null, { status: 204 }) : json({ error: 'key' }, 401);

      const topic = clean(body?.topic, MAX_TOPIC);
      if (!isOwner) {
        const claim = await env.BUDGET.get(env.BUDGET.idFromName('budget')).claim(
          request.headers.get('CF-Connecting-IP') || 'unknown'
        );
        if (!claim.ok) return json({ error: claim.reason }, 429);
      }
      const code = newCode();
      const ownerKey = crypto.randomUUID();
      await env.ROOM.get(env.ROOM.idFromName(code)).open(topic, ownerKey);
      return json({ path: roomPath(topic, code), code, ownerKey }, 201);
    }

    const m = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
    if (m) {
      if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'websocket' }, 426);
      if (!sameSite) return json({ error: 'origin' }, 403);
      if (!isCode(m[1])) return json({ error: 'code' }, 404);
      return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(request);
    }
    return json({ error: 'not found' }, 404);
  }
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

/*
 * budget.js: one Durable Object that counts new rooms and the neurons every room
 * spends, so strangers cannot use up the account's free allowance. It stores
 * today's totals and this hour's rooms per network. Networks are hashed with a random salt that is replaced
 * daily, so an IP address cannot be worked back out of the record.
 */
import { DurableObject } from 'cloudflare:workers';
import { claimRoom, limitsFrom, neuronsLeftToday, roomsLeft, spendNeurons } from './rules.js';

export class Budget extends DurableObject {
  async left() {
    const limits = limitsFrom(this.env);
    return {
      left: roomsLeft(await this.ctx.storage.get('ledger'), Date.now(), limits),
      limit: limits.daily,
      neurons: { left: await this.neurons(), limit: limits.neurons }
    };
  }

  /* Neurons left today, for all rooms together. */
  async neurons() {
    return neuronsLeftToday(await this.ctx.storage.get('neurons'), Date.now(), limitsFrom(this.env).neurons);
  }

  /* Count what a room spent. `out` means Cloudflare said there are none left. */
  async spend(spent, out) {
    await this.ctx.storage.put('neurons', spendNeurons(await this.ctx.storage.get('neurons'), Date.now(), spent, out));
    return this.neurons();
  }

  async claim(ip) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const day = new Date(now).toISOString().slice(0, 10);
      let salt = await this.ctx.storage.get('salt');
      if (!salt || salt.day !== day) {
        salt = { day, value: crypto.randomUUID() };
        await this.ctx.storage.put('salt', salt);
      }
      const network = (await sha256(salt.value + ip)).slice(0, 16);
      const result = claimRoom(await this.ctx.storage.get('ledger'), now, network, limitsFrom(this.env));
      await this.ctx.storage.put('ledger', result.ledger);
      console.log(JSON.stringify({ event: result.ok ? 'room-opened' : 'room-refused', reason: result.reason, today: result.ledger.rooms }));
      return { ok: result.ok, reason: result.reason || null };
    });
  }
}

export async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

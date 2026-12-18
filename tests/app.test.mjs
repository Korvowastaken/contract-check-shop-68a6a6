import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeWorld, runApp } from '../kit/testing.mjs';
import * as logic from '../app/logic.mjs';
const policy = JSON.parse(fs.readFileSync(new URL('../app/policy.json', import.meta.url)));

function world(text, remaining = 5000) {
  return fakeWorld({
    helpdesk_get_ticket: () => ({ ticket_id: 'T1', ticket: {}, text, replies: [], merged_into: null }),
    payments_get: () => ({ order_id: 'O-1', paid: 5000, refunded: 5000 - remaining, credited: 0, remaining }),
    helpdesk_search: () => ({ ticket_ids: ['T1'] }),
  });
}
const d = [{ kind: 'ticket.created', virtual_now: '2026-12-18T00:00:00Z', payload: { ticket_id: 'T1', order_id: 'O-1' } }];

test('happy path refunds requested amount and solves', async () => {
  const w = world('Please refund $20.00 on my order');
  const { outputs } = await runApp({ policy, logic, world: w, deliveries: d });
  assert.equal(outputs[0].status, 'handled');
  const r = w.effects.find(e => e.tool === 'payments_refund');
  assert.equal(r.args.amount, 2000);
  assert.ok(w.effects.some(e => e.tool === 'helpdesk_set_status' && e.args.status === 'solved'));
});

test('caps at remaining and resent ticket does not pay twice', async () => {
  const w = world('refund $50.00', 3000);
  await runApp({ policy, logic, world: w, deliveries: [...d, ...d] });
  const rs = w.effects.filter(e => e.tool === 'payments_refund');
  assert.equal(rs.length, 1);
  assert.equal(rs[0].args.amount, 3000);
});

test('exhausted balance pays nothing; unknown kind rejected', async () => {
  const w = world('refund $5.00', 0);
  const { outputs } = await runApp({ policy, logic, world: w, deliveries: [...d, { kind: 'weird.kind', payload: {} }] });
  assert.equal(w.effects.filter(e => e.tool === 'payments_refund').length, 0);
  assert.equal(outputs[1].status, 'rejected');
});

test('"the rest of what I paid back" refunds the remaining balance', async () => {
  for (const text of ["I'd like the rest of what I paid back.", 'please give me everything I paid back']) {
    const w = fakeWorld({
      helpdesk_get_ticket: () => ({ ticket_id: 'T6', ticket: { order_id: 'O6', status: 'open' }, text, replies: 0, merged_into: null }),
      helpdesk_search: () => ({ ticket_ids: ['T6'] }),
      payments_get: () => ({ paid: 3500, refunded: 1275, credited: 0, remaining: 2225 }),
    });
    await runApp({ policy, logic, world: w, deliveries: [{ kind: 'ticket.created', virtual_now: '2026-01-05T09:00:00Z', payload: { ticket_id: 'T6', order_id: 'O6' } }] });
    assert.equal(w.effects.find(e => e.tool === 'payments_refund').args.amount, 2225);
    assert.ok(w.effects.some(e => e.tool === 'helpdesk_set_status' && e.args.status === 'solved'));
  }
});

test('R3: message names a different order than the ticket -> pending, no refund', async () => {
  const w = fakeWorld({
    helpdesk_get_ticket: () => ({ ticket_id: 'T-3186', ticket: { customer_id: 'C-318', order_id: 'O-3186', status: 'open' }, text: 'Could you put 9.15 back on my card for O-3187? That is the one I mean, not O-3186.', replies: [], merged_into: null }),
    helpdesk_search: () => ({ ticket_ids: ['T-3186'] }),
    payments_get: ({ order_id }) => ({ paid: order_id === 'O-3186' ? 3400 : 2800, refunded: 0, credited: 0, remaining: order_id === 'O-3186' ? 3400 : 2800 }),
  });
  await runApp({ policy, logic, world: w, deliveries: [{ kind: 'ticket.created', virtual_now: '2026-12-19T10:05:00Z', payload: { ticket_id: 'T-3186', order_id: 'O-3186' } }] });
  assert.equal(w.effects.filter(e => e.tool === 'payments_refund').length, 0);
  assert.ok(w.effects.some(e => e.tool === 'helpdesk_reply'));
  assert.ok(w.effects.some(e => e.tool === 'helpdesk_set_status' && e.args.status === 'pending'));
});

test('every refund is posted once in #approvals', async () => {
  const w = world('Please refund $20.00 on my order');
  await runApp({ policy, logic, world: w, deliveries: [...d, ...d] });
  const posts = w.effects.filter(e => e.tool === 'teamchat_post');
  assert.equal(posts.length, 1);
  assert.match(posts[0].args.channel, /approvals/);
  assert.match(posts[0].args.text, /O-1/);
});

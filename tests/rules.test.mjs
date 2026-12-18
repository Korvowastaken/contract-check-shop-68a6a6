import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeWorld, runApp } from '../kit/testing.mjs';
import * as logic from '../app/logic.mjs';
const policy = JSON.parse(fs.readFileSync(new URL('../app/policy.json', import.meta.url)));
const d = (t, o) => [{ kind: 'ticket.created', virtual_now: '2026-01-05T09:00:00Z', payload: { ticket_id: t, order_id: o } }];

function mk(tickets, pay) {
  return fakeWorld({
    helpdesk_get_ticket: a => ({ ticket_id: a.ticket_id, ...tickets[a.ticket_id], replies: 0, merged_into: null }),
    helpdesk_search: () => ({ ticket_ids: Object.keys(tickets) }),
    payments_get: () => pay,
  });
}
const has = (w, tool, f = () => true) => w.effects.some(e => e.tool === tool && f(e.args));

test('R5: sub-cent amount asks the customer, no refund', async () => {
  const w = mk({ T1: { ticket: { customer: 'a@x.com', order_id: 'O1', status: 'open' }, text: 'Could you send $5.001 back to my card please?' } }, { paid: 2000, refunded: 0, credited: 0, remaining: 2000 });
  await runApp({ policy, logic, world: w, deliveries: d('T1', 'O1') });
  assert.ok(!has(w, 'payments_refund'));
  assert.ok(has(w, 'helpdesk_set_status', a => a.status === 'pending'));
});

test('R11: confirmed duplicate is merged, no second refund', async () => {
  const w = mk({
    'T-101': { ticket: { customer: 'a@x.com', order_id: 'O1', status: 'solved' }, text: 'The bag arrived torn. Could you send me 15.00 back?' },
    'T-102': { ticket: { customer: 'a@x.com', order_id: 'O1', status: 'open' }, text: 'Just chasing ticket T-101 about the same 15.00 for the torn bag.' },
  }, { paid: 5000, refunded: 1500, credited: 0, remaining: 3500 });
  await runApp({ policy, logic, world: w, deliveries: d('T-102', 'O1') });
  assert.ok(!has(w, 'payments_refund'));
  assert.ok(has(w, 'helpdesk_merge', a => a.ticket_id === 'T-102' && a.into_ticket_id === 'T-101'));
});

test('R7: store credit request goes to a person even if amount qualifies', async () => {
  const w = mk({ T7: { ticket: { order_id: 'O7', status: 'open' }, text: 'Can you refund 17.50 as credit for my next purchase?' } }, { paid: 6000, refunded: 0, credited: 0, remaining: 6000 });
  await runApp({ policy, logic, world: w, deliveries: d('T7', 'O7') });
  assert.ok(!has(w, 'payments_refund'));
  assert.ok(has(w, 'helpdesk_set_status', a => a.status === 'pending'));
});

test('plain "5.37 back" refunds 537', async () => {
  const w = mk({ T9: { ticket: { order_id: 'O9', status: 'open' }, text: 'Could I have 5.37 back for this order please?' } }, { paid: 2500, refunded: 0, credited: 0, remaining: 2500 });
  await runApp({ policy, logic, world: w, deliveries: d('T9', 'O9') });
  assert.ok(has(w, 'payments_refund', a => a.amount === 537));
});

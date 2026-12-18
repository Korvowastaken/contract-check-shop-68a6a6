// Contract Check Shop refund app. Rules R1-R18 (see mold).
const SOLVED = 'solved', PENDING = 'pending';

function pick(o, ...names) {
  for (const n of names) if (o && o[n] !== undefined && o[n] !== null) return o[n];
  return undefined;
}

// Parse a requested amount in cents from text (R2, R5). Returns {cents} | {full:true} | {unclear:true}
function parseAmount(ctx, text) {
  const t = String(text || '');
  const m = t.match(/(?:\$|usd\s*|€|£)\s*(\d+(?:[.,]\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:\$|usd|dollars?|eur|€)/i)
    || t.match(/refund(?:\s+of)?\s+(\d+(?:\.\d{1,2})?)\b/i);
  if (m) {
    const raw = (m[1] || m[2] || m[3]).replace(',', '.');
    const cents = ctx.money.toCents(Number(raw));
    if (Number.isInteger(cents) && cents >= 0) return { cents };
  }
  if (/\b(full|entire|whole|all of|everything|complete)\b.*\b(refund|order|amount|money)\b|\brefund\b.*\b(full|entire|whole|all)\b|\b(all|my) money back\b|\brefund (the )?order\b/i.test(t)) return { full: true };
  return { unclear: true };
}

async function reply(ctx, id, kind, text) {
  return ctx.effect('helpdesk_reply', { ticket_id: id, text }, { key: `reply:${id}:${kind}` });
}
async function status(ctx, id, s, kind) {
  return ctx.effect('helpdesk_set_status', { ticket_id: id, status: s }, { key: `status:${id}:${kind}:${s}` });
}
async function finish(ctx, id, kind, text, s, summary) {
  await reply(ctx, id, kind, text);
  await status(ctx, id, s, kind);
  return { status: 'handled', summary };
}

async function readOrder(ctx, orderId) {
  try {
    const r = await ctx.call('payments_get', { order_id: orderId });
    if (!r) return null;
    const o = r.order || r;
    const paid = ctx.money.fromWorld(pick(o, 'paid', 'amount_paid', 'total_paid'));
    if (paid === undefined || Number.isNaN(paid)) return null;
    const refunded = ctx.money.fromWorld(pick(o, 'refunded', 'amount_refunded') ?? 0);
    const credited = ctx.money.fromWorld(pick(o, 'credited', 'amount_credited') ?? 0);
    const remW = pick(o, 'remaining', 'refundable', 'remaining_refundable');
    const remaining = remW !== undefined ? ctx.money.fromWorld(remW) : paid - refunded - credited;
    return { paid, remaining };
  } catch (e) {
    if (/unknown|not.?found/i.test(String(e.message))) return null;
    throw e;
  }
}

function findOrderInText(text) {
  const m = String(text || '').match(/\b[A-Z]{1,3}-\d{2,}\b/);
  return m ? m[0] : null;
}

async function onTicket(delivery, ctx) {
  const p = delivery.payload || {};
  const id = p.ticket_id || p.ticket?.ticket_id;
  if (!id) return { status: 'rejected', summary: 'ticket.created without ticket_id (R1)' };
  return ctx.lock(`ticket:${id}`, async () => {
    const done = await ctx.state.get(`done:${id}`);
    if (done) return { status: 'handled', summary: `R10: ticket ${id} already processed (${done})` };

    let t;
    try { t = await ctx.call('helpdesk_get_ticket', { ticket_id: id }); }
    catch (e) {
      if (/unknown|not.?found/i.test(String(e.message))) return { status: 'handled', summary: `R1, R17: ticket ${id} not found; nothing to do` };
      throw e;
    }
    const tk = t.ticket || t;
    const merged = t.merged_into || tk.merged_into;
    if (merged) { await ctx.state.set(`done:${id}`, 'merged'); return { status: 'handled', summary: `R11, R17: ticket ${id} merged into ${merged}; no reply` }; }
    const text = t.text || tk.text || '';

    // R3: order association
    let orderId = p.order_id || pick(tk, 'order_id');
    let order = orderId ? await readOrder(ctx, orderId) : null;
    if (!order) {
      const alt = findOrderInText(text);
      if (alt && alt !== orderId) { const o2 = await readOrder(ctx, alt); if (o2) { order = o2; orderId = alt; } }
    }
    if (!order) {
      await ctx.state.set(`done:${id}`, 'no-order');
      return finish(ctx, id, 'noorder', 'We could not find the order for this request. Please send us your order number so we can process your refund.', PENDING, `R3, R17: no valid order for ${id}; asked customer, pending`);
    }

    // store credit / other remedies -> person (R7, hand_off)
    if (/store credit|gift card|voucher|exchange|replacement/i.test(text) && !/refund/i.test(text)) {
      await ctx.state.set(`done:${id}`, 'handoff');
      return finish(ctx, id, 'handoff', 'Thanks for your message. This request is outside our card refund process, so a team member will review it.', PENDING, `R7, R17: non-refund remedy for ${id}; handed to person`);
    }

    // R2, R5: amount (patterns first, then ctx.read)
    let req = parseAmount(ctx, text);
    if (req.unclear) {
      const r = await ctx.read({ text, schema: { type: 'object', properties: { amount: { type: ['number', 'null'] }, full_order: { type: ['boolean', 'null'] } } }, instructions: 'Amount the customer asks to be refunded (in major currency units), or whether they ask for the full order refunded.' }).catch(() => null);
      if (r && typeof r.amount === 'number' && r.amount > 0) req = { cents: ctx.money.toCents(r.amount) };
      else if (r && r.full_order === true) req = { full: true };
    }
    if (req.unclear) {
      await ctx.state.set(`done:${id}`, 'unclear');
      return finish(ctx, id, 'clarify', 'Could you tell us how much you would like refunded (or whether you want the full order refunded)?', PENDING, `R2, R5, R17: unclear amount for ${id}; asked customer, pending`);
    }

    // R11: duplicates, keyed by order
    return ctx.lock(`order:${orderId}`, async () => {
      let canonical = null;
      try {
        const s = await ctx.call('helpdesk_search', { query: orderId });
        for (const other of (s.ticket_ids || [])) {
          if (other === id) continue;
          const prior = await ctx.state.get(`refund:${other}`);
          if (prior && (prior.full === !!req.full) && (req.full || prior.requested === req.cents)) { canonical = prior.canonical || other; break; }
        }
      } catch (e) { /* search failure: treat as distinct, balance recheck still protects (R12) */ }
      if (canonical) {
        await ctx.effect('helpdesk_merge', { ticket_id: id, into_ticket_id: canonical }, { key: `merge:${id}` });
        await ctx.state.set(`done:${id}`, 'duplicate');
        return { status: 'handled', summary: `R11, R17: ${id} duplicate of ${canonical}; merged, no new refund` };
      }

      // R12: fresh balance
      order = (await readOrder(ctx, orderId)) || order;
      const cap = ctx.money.pct(order.paid, ctx.policy.parameters.paid_refund_cap_percent ?? 100);
      const wanted = req.full ? order.remaining : req.cents;
      const amount = Math.min(wanted, cap, order.remaining);
      const zero = ctx.policy.parameters.zero_amount_minor ?? 0;
      await ctx.state.set(`refund:${id}`, { full: !!req.full, requested: req.cents, canonical: id });
      if (amount <= zero) {
        await ctx.state.set(`done:${id}`, 'exhausted');
        return finish(ctx, id, 'exhausted', 'No refundable amount remains on this order, so we could not issue a refund.', SOLVED, `R4, R6, R17: ${id} nothing refundable, no refund`);
      }

      // R7, R14
      let res;
      try {
        res = await ctx.effect('payments_refund', { order_id: orderId, amount: ctx.money.toWorld(amount), reason: String(text).slice(0, 200) }, { key: `refund:${id}`, attempts: 1 + (ctx.policy.parameters.max_transient_retries ?? 1) });
      } catch (e) {
        const msg = String(e.message || e);
        if (/exceeds_remaining/.test(msg)) {
          const o2 = await readOrder(ctx, orderId);
          const amt2 = o2 ? Math.min(wanted, cap, o2.remaining) : 0;
          if (o2 && amt2 > zero && amt2 < amount) {
            try {
              res = await ctx.effect('payments_refund', { order_id: orderId, amount: ctx.money.toWorld(amt2), reason: String(text).slice(0, 200) }, { key: `refund:${id}:retry`, attempts: 1 });
              return await confirm(ctx, id, orderId, amt2, wanted, res, req);
            } catch (e2) { /* fall through to person */ }
          }
        }
        await ctx.state.set(`done:${id}`, 'failed');
        return finish(ctx, id, 'failed', 'We could not complete your refund automatically. A team member will review it and follow up.', PENDING, `R14, R17: refund failed for ${id} (${msg.slice(0, 80)}); handed to person`);
      }
      return confirm(ctx, id, orderId, amount, wanted, res, req);
    });
  });
}

async function confirm(ctx, id, orderId, amount, wanted, res, req) {
  const rid = pick(res || {}, 'refund_id', 'id');
  if (rid) await ctx.state.set(`rid:${rid}`, { ticket: id, order: orderId, amount });
  await ctx.state.set(`order-refund:${orderId}`, { ticket: id, rid: rid || null });
  const settled = pick(res || {}, 'status') === 'settled' || pick(res || {}, 'settled') === true;
  let text = `We have issued a refund of ${ctx.money.fmt(amount)} to your original payment card.`;
  text += settled ? ' It has settled.' : ' It is still settling and should appear shortly.';
  if (!req.full && amount < wanted) text += ` You asked for ${ctx.money.fmt(wanted)}, but we can refund at most the amount paid and still available, so ${ctx.money.fmt(amount)} was issued.`;
  await ctx.state.set(`done:${id}`, 'refunded');
  await ctx.state.set(`notified:${id}`, true);
  return finish(ctx, id, 'outcome', text, SOLVED, `R4, R7, R15, R17: refunded ${ctx.money.fmt(amount)} on ${orderId} for ${id}`);
}

async function onSettled(delivery, ctx) {
  const p = delivery.payload || {};
  const rid = pick(p, 'refund_id', 'id');
  const orderId = pick(p, 'order_id', 'order');
  const ev = pick(p, 'event_id') || rid;
  let rec = rid ? await ctx.state.get(`rid:${rid}`) : null;
  if (!rec && orderId) { const o = await ctx.state.get(`order-refund:${orderId}`); if (o) rec = { ticket: o.ticket, order: orderId }; }
  if (!rec) return { status: 'handled', summary: 'R16: settlement cannot be associated with a refund; referred for review' };
  const key = `settled:${rec.ticket}`;
  if (await ctx.state.get(key)) return { status: 'handled', summary: `R16: duplicate settlement for ${rec.ticket}; no action` };
  await ctx.state.set(key, ev || true);
  return { status: 'handled', summary: `R16: settlement recorded for ${rec.ticket}; no new refund or notice` };
}

async function onApproval(delivery, ctx) {
  const p = delivery.payload || {};
  if (p.approval_id) {
    const r = ctx.approvals.decide(p.approval_id, p.decision, p.event_id);
    if ((await r)?.first === false) return { status: 'handled', summary: 'R8: duplicate approval event ignored' };
  }
  return { status: 'handled', summary: 'R8: no approval workflow; no money moved' };
}

export async function handle(delivery, ctx) {
  const k = delivery.kind;
  if (k === 'ticket.created') return onTicket(delivery, ctx);
  if (k === 'refund.settled') return onSettled(delivery, ctx);
  if (k === 'approval.decided') return onApproval(delivery, ctx);
  if (k.startsWith('schedule.')) return { status: 'handled', summary: 'No scheduled jobs configured; nothing to do' };
  return { status: 'rejected', summary: `Unknown delivery kind ${k}` };
}

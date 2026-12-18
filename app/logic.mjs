// Contract Check Shop refund app. Rules R1-R18 (see mold).
const SOLVED = 'solved', PENDING = 'pending';

function pick(o, ...names) {
  for (const n of names) if (o && o[n] !== undefined && o[n] !== null) return o[n];
  return undefined;
}

// Exact conversion of a decimal string to cents (R5). Returns null when it cannot be represented in whole cents.
function strToCents(raw) {
  let t = String(raw).trim();
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '');
  else if (/^\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.');
  else if (/,/.test(t)) return null;
  const m = t.match(/^(\d+)(?:\.(\d*))?$/);
  if (!m) return null;
  const frac = m[2] || '';
  if (frac.length > 2 && /[1-9]/.test(frac.slice(2))) return null;
  return Number(m[1]) * 100 + Number((frac + '00').slice(0, 2));
}

const NUM = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:[.,]\\d+)?)';
// Parse a requested amount from text (R2, R5). Returns {cents} | {full:true} | {unclear:true, precision?:true}
function parseAmount(ctx, text) {
  const t = String(text || '');
  const patterns = [
    new RegExp('(?:\\$|usd\\s*|€|£)\\s*' + NUM, 'i'),
    new RegExp(NUM + '\\s*(?:\\$|usd\\b|dollars?|eur\\b|€)', 'i'),
    new RegExp('refund(?:ed)?(?:\\s+of)?\\s+' + NUM, 'i'),
    new RegExp('(?<![-\\w.])' + NUM + '\\s*(?:back|refunded|returned)\\b', 'i'),
    new RegExp('(?<![-\\w.,])(\\d+\\.\\d+)(?![\\w.])'),
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (!m) continue;
    const cents = strToCents(m[1]);
    if (cents === null) return { unclear: true, precision: true };
    return { cents };
  }
  if (/\b(the rest|the remainder|remaining (balance|amount|money)|what(?:'s| is) left|(everything|all|whatever|what|the rest of what) (that )?i (have )?(paid|spent))\b|\b(paid|spent)\b.{0,25}\bback\b|\bback\b.{0,25}\b(everything|all|the rest)\b|\ball of it\b/i.test(t)) return { full: true };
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

// All order-like ids in the text, with the ticket's own id removed; keeps the recorded order's prefix when known.
function orderIdsInText(text, ticketId, recorded) {
  const found = String(text || '').match(/\b[A-Z]{1,3}-\d{2,}\b/g) || [];
  const prefix = recorded && /^[A-Z]{1,3}-/.test(recorded) ? recorded.split('-')[0] : null;
  return [...new Set(found)].filter((x) => x !== ticketId && (prefix ? x.startsWith(prefix + '-') : !x.startsWith('T-')));
}


// R11: look at related tickets on the same order. Returns {canonical} | {uncertain} | {}
async function checkDuplicates(ctx, id, orderId, tk, text) {
  let ids = [];
  try { const s = await ctx.call('helpdesk_search', { query: orderId }); ids = s.ticket_ids || []; } catch (e) { return {}; }
  const self = ids.indexOf(id);
  const mine = parseAmount(ctx, text);
  const myCust = tk.customer || tk.customer_id || tk.email;
  const chasing = /\b(again|same|chasing|duplicate|follow(ing)?[- ]up|already|still waiting|any update|previous)\b/i.test(text);
  let uncertain = null;
  for (const [i, other] of ids.entries()) {
    if (other === id) continue;
    let ot;
    try { ot = await ctx.call('helpdesk_get_ticket', { ticket_id: other }); } catch (e) { continue; }
    const otk = ot.ticket || ot;
    if (ot.merged_into || otk.merged_into) continue;
    const otherCust = otk.customer || otk.customer_id || otk.email;
    if (myCust && otherCust && myCust !== otherCust) continue;
    const theirs = parseAmount(ctx, ot.text || otk.text || '');
    const refersToIt = text.toLowerCase().includes(String(other).toLowerCase());
    const sameIntent = (mine.cents !== undefined && mine.cents === theirs.cents) || (mine.full && theirs.full);
    const earlier = (await ctx.state.get(`done:${other}`)) || (self < 0 ? true : i < self);
    const hedged = /might have|may have|can'?t remember|not sure|maybe|don'?t remember|cannot remember|unsure/i.test(text);
    if (hedged && (sameIntent || refersToIt || chasing)) { uncertain = uncertain || other; continue; }
    if (sameIntent || (refersToIt && mine.unclear && theirs.cents !== undefined)) {
      if (earlier) return { canonical: other };
      continue;
    }
    if (refersToIt || (chasing && (theirs.cents !== undefined || theirs.full))) uncertain = uncertain || other;
  }
  return uncertain ? { uncertain } : {};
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
    // R3: the message names a different order than the one recorded on the ticket -> review, no refund, no switching
    if (order && orderId === (p.order_id || pick(tk, 'order_id'))) {
      const others = orderIdsInText(text, id, orderId).filter((x) => x !== orderId);
      if (others.length) {
        await ctx.state.set(`done:${id}`, 'conflict');
        return finish(ctx, id, 'conflict', `The order recorded on this ticket (${orderId}) does not match the order mentioned in your message (${others.join(', ')}). To avoid refunding the wrong order, no refund has been issued yet; a team member will review the ticket and follow up.`, PENDING, `R3, R8, R15, R17: order on ticket ${orderId} conflicts with message (${others.join(', ')}); pending review, no refund`);
      }
    }
    if (!order) {
      await ctx.state.set(`done:${id}`, 'no-order');
      return finish(ctx, id, 'noorder', 'We could not find the order for this request. Please send us your order number so we can process your refund.', PENDING, `R3, R17: no valid order for ${id}; asked customer, pending`);
    }

    // store credit / other remedies -> person (R7, hand_off)
    const wantsCard = /\b(not|no|instead of|rather than|don'?t want|without)\s+(a\s+)?(store\s+)?(credit|voucher|gift card)/i.test(text);
    const wantsCredit = /store credit|\bas (a )?credit\b|\bcredit (for|towards?|on|to|against)\b(?! card)|account credit|credit note|gift card|voucher|\bin credit\b|\b(on|to|onto|into)\s+my\s+(shop\s+|store\s+)?(account|balance|wallet)\b|\b(spend|use)\b.{0,30}\b(next time|later|in (the )?(shop|store)|on a future)|\bshop (account|balance|wallet)\b|\bstore (balance|wallet)\b/i.test(text.replace(/credit card/gi, 'card'));
    const otherRemedy = /exchange|replacement/i.test(text) && !/refund/i.test(text);
    if ((wantsCredit && !wantsCard) || otherRemedy) {
      await ctx.state.set(`done:${id}`, 'handoff');
      return finish(ctx, id, 'handoff', 'Thanks for your message. Store credit and other remedies are outside our card refund process, so a team member will review your request and follow up. No refund has been issued yet.', PENDING, `R7, R8, R15, R17: non-card remedy requested on ${id}; handed to person, no money moved`);
    }

    // R11: related tickets (before the amount, a chaser may carry no amount of its own)
    const dup = await checkDuplicates(ctx, id, orderId, tk, text);
    if (dup.canonical) {
      await ctx.effect('helpdesk_merge', { ticket_id: id, into_ticket_id: dup.canonical }, { key: `merge:${id}` });
      await ctx.state.set(`done:${id}`, 'duplicate');
      return { status: 'handled', summary: `R11, R13, R17: ${id} is a confirmed duplicate of ${dup.canonical}; merged, no new refund, no reply on merged ticket` };
    }
    if (dup.uncertain) {
      await ctx.state.set(`done:${id}`, 'dup-review');
      return finish(ctx, id, 'dupreview', `We found another refund request on this order (${dup.uncertain}) and could not confirm whether this is the same request. A team member will review it before any further refund is issued.`, PENDING, `R11, R8, R15, R17: possible duplicate of ${dup.uncertain}; referred for review, no money moved`);
    }

    // R2, R5: amount (patterns first, then ctx.read)
    let req = parseAmount(ctx, text);
    if (req.unclear && !req.precision) {
      const r = await ctx.read({ text, schema: { type: 'object', properties: { amount: { type: ['number', 'null'] }, full_order: { type: ['boolean', 'null'] } } }, instructions: 'Amount the customer asks to be refunded (in major currency units), or whether they ask for the full order refunded.' }).catch(() => null);
      if (r && typeof r.amount === 'number' && r.amount > 0) req = { cents: ctx.money.toCents(r.amount) };
      else if (r && r.full_order === true) req = { full: true };
    }
    if (req.unclear) {
      await ctx.state.set(`done:${id}`, 'unclear');
      const q = req.precision ? 'The amount you gave cannot be expressed exactly in cents. Could you confirm the exact amount you would like refunded (two decimal places at most)?' : 'Could you tell us how much you would like refunded (or whether you want the full order refunded)?';
      return finish(ctx, id, 'clarify', q, PENDING, `R2, R5, R17: unclear amount for ${id}; asked customer, pending`);
    }

    // R11: duplicates, keyed by order
    return ctx.lock(`order:${orderId}`, async () => {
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
        return finish(ctx, id, 'failed', `We could not confirm that your refund of ${ctx.money.fmt(amount)} went through, so it is unresolved for now. We have not issued any further refund; a team member will review it and follow up.`, PENDING, `R14, R17: refund failed for ${id} (${msg.slice(0, 80)}); handed to person`);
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
  await ctx.state.set(`post-info:${id}`, { orderId, amount, settled });
  await reply(ctx, id, 'outcome', text);
  const posted = await postRefund(ctx, id, orderId, amount, settled);
  if (!posted) {
    await status(ctx, id, PENDING, 'outcome');
    return { status: 'handled', summary: `R4, R7, R15, R19, R21, R17: refunded ${ctx.money.fmt(amount)} on ${orderId} for ${id}; post to team chat unresolved, ticket pending for review` };
  }
  await status(ctx, id, SOLVED, 'outcome');
  return { status: 'handled', summary: `R4, R7, R15, R19, R20, R17: refunded ${ctx.money.fmt(amount)} on ${orderId} for ${id}; posted in ${ctx.policy.parameters.refund_post_channel}` };
}

// R19-R21: one post per confirmed refund, stable key, bounded retries. Returns true when posted.
async function postRefund(ctx, id, orderId, amount, settled, retryFresh) {
  if (await ctx.state.get(`posted:${id}`)) return true;
  const channel = ctx.policy.parameters.refund_post_channel;
  if (!channel) return true;
  const text = `Refund confirmed: order ${orderId}, ticket ${id}, amount ${ctx.money.fmt(amount)} (${amount} minor units), status ${settled ? 'settled' : 'issued, settling'}.`;
  try {
    await ctx.effect('teamchat_post', { channel, text }, { key: `post:${id}`, ...(retryFresh ? {} : { attempts: 1 + (ctx.policy.parameters.max_transient_retries ?? 1) }) });
    await ctx.state.set(`posted:${id}`, true);
    return true;
  } catch (e) {
    return false;
  }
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
  const info = await ctx.state.get(`post-info:${rec.ticket}`);
  const outstanding = info && !(await ctx.state.get(`posted:${rec.ticket}`));
  if ((await ctx.state.get(key)) && !outstanding) return { status: 'handled', summary: `R16: duplicate settlement for ${rec.ticket}; no action` };
  await ctx.state.set(key, ev || true);
  if (outstanding) {
    const ok = await postRefund(ctx, rec.ticket, info.orderId, info.amount, true, true);
    if (ok) await status(ctx, rec.ticket, SOLVED, 'outcome');
    return { status: 'handled', summary: `R16, R19, R21: settlement for ${rec.ticket}; outstanding post ${ok ? 'completed' : 'still failing'}` };
  }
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

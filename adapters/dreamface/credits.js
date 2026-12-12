import { defineAdapter, errors } from 'opencli-mcp/adapter-sdk';
import { ORIGIN_ARG, api, ids, session, siteOrigin } from './_shared.js';

/** Every balance a generation can draw from, in one shape: a charge lands in exactly one of them, and which one
 * depends on the plan and the model (paid credits, free credits, the daily free uses, or a monthly membership
 * allowance per category). Comparing buckets rather than named fields lets a check say "one generation took one
 * unit from one bucket" without knowing which bucket applies to this account. */
export function bucketsOf(value) {
  const buckets = [
    { key: 'paid', kind: 'credits', remaining: value.paid },
    { key: 'free', kind: 'credits', remaining: value.free, expires: value.free_expires },
  ];
  if (value.free_uses_left !== null) buckets.push({ key: 'free_uses', kind: 'uses', remaining: value.free_uses_left, total: value.free_uses_total });
  for (const q of value.quotas) buckets.push({ key: `quota:${q.category}`, kind: 'quota', remaining: q.remaining, used: q.used, total: q.total });
  return buckets;
}

/** What changed since `baseline` (an earlier result of this command): one entry per bucket whose balance moved. */
export function changesSince(baseline, buckets) {
  const before = new Map((baseline?.buckets ?? bucketsOf(baseline)).map((b) => [b.key, b.remaining]));
  const changes = [];
  for (const b of buckets) {
    const was = before.get(b.key);
    if (was === undefined) changes.push({ key: b.key, before: null, after: b.remaining, delta: null });
    else if (was !== b.remaining) changes.push({ key: b.key, before: was, after: b.remaining, delta: b.remaining - was });
  }
  for (const [key, was] of before) if (!buckets.some((b) => b.key === key)) changes.push({ key, before: was, after: null, delta: null });
  return changes;
}

export default defineAdapter({
  description: 'Remaining DreamFace credits (paid and free), today\'s free agent uses, and the subscription\'s per-category monthly allowances (free generations such as Dream Image 2.0 or avatar lip sync use these, not credits). （积分 余额 会员额度）',
  access: 'read',
  domain: 'facemojiapp.com',
  args: [
    ORIGIN_ARG,
    { name: 'baseline', type: 'string', required: false, help: 'An earlier result of this command (JSON); the result then lists the buckets whose balance changed since, with before, after and delta' },
  ],
  result: { kind: 'value', description: 'Credit balance', fields: { paid: 'number', free: 'number', free_expires: 'string|null', free_uses_left: 'number|null', plan: 'string|null', quotas: '{category,used,total,remaining}[] (empty without a subscription)', quota_period_end: 'string|null', buckets: '{key,kind,remaining,...}[] (every balance, one shape)', changes: '{key,before,after,delta}[] (with baseline only)' } },
  async run({ tab, args }) {
    const origin = siteOrigin(args);
    let baseline = null;
    if (args.baseline) {
      try { baseline = JSON.parse(args.baseline); } catch { throw errors.argument('baseline must be the JSON of an earlier credits result'); }
      if (!baseline || typeof baseline !== 'object' || !('paid' in baseline || 'buckets' in baseline)) throw errors.argument('baseline must be the JSON of an earlier credits result');
    }
    const s = await session(tab, origin);
    const credits = await api(tab, origin, s, '/dw-server/credits/get_remaining_credits', { method: 'POST', body: { ...ids(s), time_zone: 'Asia/Shanghai' } });
    const free = await api(tab, origin, s, '/dw-server/rights/get_free_rights', { method: 'POST', body: ids(s) }).catch(() => null);
    // a subscription's monthly allowances; null for accounts without one
    const period = await api(tab, origin, s, '/df-subscribe/quota_period/v1/detail', { method: 'POST', body: ids(s) }).catch(() => null);
    const value = {
      paid: credits?.paid_count ?? 0,
      free: credits?.free_count ?? 0,
      free_expires: credits?.free_expires_time > 0 ? new Date(credits.free_expires_time).toISOString() : null,
      free_uses_left: free?.remain_count ?? null,
      free_uses_total: free?.total_count ?? null,
      plan: period?.planCode ?? null,
      quotas: (period?.quotas || []).map((q) => ({ category: q.category, used: q.used, total: q.total, remaining: q.remaining })),
      quota_period_end: period?.periodEnd > 0 ? new Date(period.periodEnd).toISOString() : null,
    };
    value.buckets = bucketsOf(value);
    if (baseline) value.changes = changesSince(baseline, value.buckets);
    return value;
  },
});

import { defineAdapter } from 'opencli-mcp/adapter-sdk';
import { ORIGIN_ARG, api, ids, session, siteOrigin } from './_shared.js';

export default defineAdapter({
  description: 'Remaining DreamFace credits (paid and free), today\'s free agent uses, and the subscription\'s per-category monthly allowances (free generations such as Dream Image 2.0 or avatar lip sync use these, not credits). （积分 余额 会员额度）',
  access: 'read',
  domain: 'facemojiapp.com',
  args: [ORIGIN_ARG],
  result: { kind: 'value', description: 'Credit balance', fields: { paid: 'number', free: 'number', free_expires: 'string|null', free_uses_left: 'number|null', plan: 'string|null', quotas: '{category,used,total,remaining}[] (empty without a subscription)', quota_period_end: 'string|null' } },
  async run({ tab, args }) {
    const origin = siteOrigin(args);
    const s = await session(tab, origin);
    const credits = await api(tab, origin, s, '/dw-server/credits/get_remaining_credits', { method: 'POST', body: { ...ids(s), time_zone: 'Asia/Shanghai' } });
    const free = await api(tab, origin, s, '/dw-server/rights/get_free_rights', { method: 'POST', body: ids(s) }).catch(() => null);
    // a subscription's monthly allowances; null for accounts without one
    const period = await api(tab, origin, s, '/df-subscribe/quota_period/v1/detail', { method: 'POST', body: ids(s) }).catch(() => null);
    return {
      paid: credits?.paid_count ?? 0,
      free: credits?.free_count ?? 0,
      free_expires: credits?.free_expires_time > 0 ? new Date(credits.free_expires_time).toISOString() : null,
      free_uses_left: free?.remain_count ?? null,
      free_uses_total: free?.total_count ?? null,
      plan: period?.planCode ?? null,
      quotas: (period?.quotas || []).map((q) => ({ category: q.category, used: q.used, total: q.total, remaining: q.remaining })),
      quota_period_end: period?.periodEnd > 0 ? new Date(period.periodEnd).toISOString() : null,
    };
  },
});

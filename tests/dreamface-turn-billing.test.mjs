// The same conversation can contain several turns, and refunds can finish after the SSE.
import { expect, it } from 'vitest';
import billing, { submittedTurn, displayedCredits } from '../adapters/dreamface/turn-billing.js';
import wait from '../adapters/dreamface/generation-wait.js';
import history from '../adapters/dreamface/chat-history.js';

const origin = 'https://testm.facemojiapp.com';
const frame = (name, data) => 'event: ' + name + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n';
const prefix = frame('conversation_created', { conversation_id: 'c' }) + frame('session_id', { turn_id: 't' });
const end = frame('turn_end', { turn_id: 't', status: 'completed', turn_credit_usage: { total_consumed_credits: 2 } });

it('binds a prefix to one handle and rejects duplicate, incomplete or unsuccessful terminal events', async () => {
  const started = await billing.run({ args: { prefix: prefix + 'event: tur' } });
  expect(started.job.handle).toEqual({ kind: 'turn', conversation_id: 'c', turn_id: 't' });
  expect(submittedTurn(prefix + end).job).toEqual(started.job);
  for (const stream of [prefix, prefix + end + end, prefix + end.replace('completed', 'failed'), prefix + frame('error', {}) + end]) {
    expect(() => submittedTurn(stream)).toThrow();
  }
});

it('scopes amounts to one expanded turn including the refunded tool', () => {
  const snapshot = `- generic [ref=e3]: "15000"
- region "Credit details for this turn" [ref=e4]:
  - generic [ref=e5]: Paint
  - generic [ref=e6]: "1"
  - generic [ref=e7]: Paint
  - generic [ref=e8]: 1 credit refunded
  - generic [ref=e9]: "0"
  - generic [ref=e10]: Total
  - generic [ref=e11]: "1"
- button "1 credit used this turn. View details" [expanded]`;
  expect(displayedCredits(snapshot)).toMatchObject({ round: 1, total: 1,
    items: [{ label: 'Paint', cost: 1, refund: 0 }, { label: 'Paint', cost: 0, refund: 1 }] });
  expect(() => displayedCredits(snapshot + '\n' + snapshot)).toThrow();
});

it('polls the requested turn through refund settlement independently of the latest message', async () => {
  const args = { origin, kind: 'turn', conversation_id: 'c', turn_id: 't' };
  let refund_status = 'REFUND_PENDING';
  const tab = {
    async url() { return origin + '/i-want'; },
    async evaluate() { return { user: JSON.stringify({ token: 'private', userId: 'u', accountId: 'a' }) }; },
    async fetchJson(url) {
      expect(url).toContain('/history/c');
      const row = { role: 'assistant', generation_completed: true };
      return { status_code: 'THS12140000000', data: { data: [
        { ...row, turn_id: 'other', turn_credit_usage: { refund_status: 'NONE' } },
        { ...row, turn_id: 't', turn_credit_usage: { refund_status } },
      ] } };
    },
  };
  expect(await wait.run({ tab, args })).toMatchObject({ state: 'pending', generated: true });
  refund_status = 'REFUNDED';
  expect(await wait.run({ tab, args })).toMatchObject({ state: 'done', usage: { refund_status } });
  expect((await history.run({ tab, args })).rows).toMatchObject([{ turn_id: 't', turn_credit_usage: { refund_status } }]);
});

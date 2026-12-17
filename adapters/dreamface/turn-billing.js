// Decode captured evidence without sending it to the site. The host owns the submitting tab and opens the popover.
import { defineAdapter, errors } from 'opencli-mcp/adapter-sdk';
import { ORIGIN_ARG } from './_shared.js';

export function submittedTurn(stream) {
  const events = stream.replace(/\r\n?/g, '\n').split(/\n\n+/).flatMap(block => {
    const name = /^event:\s*(\S+)/m.exec(block)?.[1];
    if (!['conversation_created', 'session_id', 'turn_start', 'turn_end', 'error'].includes(name)) return [];
    const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
    return [{ name, data: JSON.parse(data) }];
  });
  const starts = events.filter(e => e.name === 'conversation_created');
  const ends = events.filter(e => e.name === 'turn_end');
  const conversation_id = starts[0]?.data?.conversation_id;
  const end = ends[0]?.data;
  if (starts.length !== 1 || ends.length !== 1 || events.some(e => e.name === 'error' || (e.data.turn_id && e.data.turn_id !== end?.turn_id)) ||
      !conversation_id || !end?.turn_id || end.status !== 'completed' || !end.turn_credit_usage ||
      (end.conversation_id && end.conversation_id !== conversation_id)) {
    throw errors.argument('Expected one new conversation and its completed turn with credit details');
  }
  const handle = { kind: 'turn', conversation_id, turn_id: end.turn_id };
  return { job: { kind: 'turn', handle }, usage: end.turn_credit_usage };
}

export function displayedCredits(snapshot) {
  const lines = snapshot.split('\n');
  const buttons = lines.filter(l => /button "\d+(?:\.\d+)? credits? used this turn\. View details"/i.test(l));
  if (buttons.length !== 1) throw errors.argument('Expected exactly one turn cost button');
  const button = buttons[0].split('"')[1];
  const indices = lines.flatMap((l, i) => l.includes('region "Credit details for this turn"') ? [i] : []);
  if (!indices.length) return { button };
  if (indices.length !== 1) throw errors.argument('Ambiguous turn cost popover');
  const index = indices[0];
  const depth = lines[index].search(/\S/);
  const values = [];
  for (const line of lines.slice(index + 1)) {
    if (line.trim() && line.search(/\S/) <= depth) break;
    const value = /\]: (.+)$/.exec(line)?.[1]?.replace(/^"|"$/g, '');
    if (value) values.push(value);
  }
  const total = Number(values.pop());
  if (values.pop() !== 'Total' || !Number.isFinite(total)) throw errors.argument('Missing total in turn details');
  const items = [];
  while (values.length) {
    const label = values.shift();
    const refund = /^(\d+(?:\.\d+)?) credits? refunded$/i.exec(values[0]);
    if (refund) values.shift();
    const cost = Number(values.shift());
    if (!Number.isFinite(cost)) throw errors.argument('Missing tool price in turn details');
    items.push({ label, cost, refund: Number(refund?.[1] || 0) });
  }
  return { button, round: Number(button.split(' ')[0]), total, items };
}

export default defineAdapter({
  description: 'Read one captured ordinary CHAT SSE stream or its accessible Round Cost details. No submission.',
  access: 'read', domain: 'facemojiapp.com',
  args: [
    { name: 'prefix', type: 'string', help: 'Live stream prefix containing conversation and turn ids' },
    { name: 'stream', type: 'string', help: 'Complete SSE response from this submission' },
    { name: 'snapshot', type: 'string', help: 'Submitting page accessibility snapshot' }, ORIGIN_ARG,
  ],
  result: { kind: 'value', description: 'Exact turn job and usage or displayed credit rows' },
  async run({ args }) {
    if (args.prefix) {
      const blocks = args.prefix.replace(/\r/g, '').split('\n\n').slice(0, -1);
      const read = name => {
        const rows = blocks.filter(b => b.split('\n').some(l => l.replace(/ /g, '') === 'event:' + name));
        if (rows.length !== 1) return {};
        return JSON.parse(rows[0].split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n'));
      };
      const { conversation_id } = read('conversation_created');
      const { turn_id } = read('session_id');
      return conversation_id && turn_id ? { job: { kind: 'turn', handle: { kind: 'turn', conversation_id, turn_id } } } : {};
    }
    if (args.stream) return submittedTurn(args.stream);
    return displayedCredits(args.snapshot || '');
  },
});

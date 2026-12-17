import { defineAdapter, errors } from 'opencli-mcp/adapter-sdk';
import { ORIGIN_ARG, session, siteOrigin } from './_shared.js';
import { historyRows, ordinaryHistory } from './_chat.js';
import { waitForGeneration } from './_generation.js';

export default defineAdapter({
  description: 'Read-only poll for CHAT settlement (kind=turn, one read per call), or wait for media from one existing UI/API submission. Never submits or spends credits. Requires the exact task/message identity; probes image decode or video metadata. artifact_available is not proof of full playback or Agent turn completion. （只读等待 本次生成 图片 视频）',
  access: 'read',
  domain: 'facemojiapp.com',
  args: [
    { name: 'kind', type: 'string', required: true, choices: ['image', 'video', 'turn'] },
    { name: 'turn_id', type: 'string', help: 'Ordinary CHAT turn to check once for generation and refund settlement' },
    { name: 'animate_id', type: 'string', help: 'Ordinary editor task id from this submission; exclusive with Agent ids' },
    { name: 'project_id', type: 'string', help: 'Canvas project id from this UI/API submission' },
    { name: 'conversation_id', type: 'string', help: 'CHAT or Canvas conversation id from this submission' },
    { name: 'message_id', type: 'string', help: 'Exact assistant message id for this submitted turn; never use the latest message of an old project' },
    { name: 'count', type: 'int', default: 1, min: 1, max: 4, help: 'Minimum number of readable media items to await; observed_count reports extra candidates' },
    { name: 'timeout_sec', type: 'int', default: 45, min: 0, max: 180, help: '0 reads once without sleeping (a host that polls itself, e.g. the site.json poll role); otherwise keep below your MCP client\'s request timeout (often 60s). A pending result is safe to read again' },
    ORIGIN_ARG,
  ],
  result: { kind: 'value', description: 'artifact_available, pending or failed; exact handle, media readability, and separately reported terminal state', fields: { status: 'string', state: 'pending | done | failed', terminal: 'string', handle: 'object', job: '{ kind, handle }', retryAfterSec: 'number', media: 'media[]' } },
  async run({ tab, args }) {
    const origin = siteOrigin(args);
    if (args.kind !== 'turn') return waitForGeneration(tab, origin, args, args.timeout_sec ?? 45);
    if (!args.turn_id || !args.conversation_id || args.animate_id || args.project_id || args.message_id) {
      throw errors.argument('A CHAT settlement requires only conversation_id and turn_id');
    }
    const history = await ordinaryHistory(tab, origin, await session(tab, origin), args);
    const rows = historyRows(history).filter(row => row.turn_id === args.turn_id && row.role === 'assistant');
    if (rows.length > 1) throw errors.argument('Ambiguous turn credit records');
    const row = rows[0];
    const usage = row?.turn_credit_usage;
    const generated = row?.generation_completed === true;
    const pending = usage?.refund_status === 'REFUND_PENDING' || usage?.tool_items?.some(item => item.status === 'REFUND_PENDING');
    return { state: generated && usage && !pending ? 'done' : 'pending', generated, usage,
      conversation_id: args.conversation_id, turn_id: args.turn_id };
  },
});

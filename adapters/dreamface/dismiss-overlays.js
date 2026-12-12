// Closes the popups DreamFace opens on its own (promotion carousels, notices) so the page underneath can be used.
// The home page's carousel opens several seconds after load with a full-page mask; any click or fill in that window
// fails with `intercepted`. Hosts call this before retrying such a step (flow replay does), and an agent can call it
// when tab_act reports an intercepting overlay. It never touches the login dialog and never confirms anything: only
// each popup's own close button, or Escape.
import { defineAdapter } from 'opencli-mcp/adapter-sdk';
import { ORIGIN_ARG, closeOverlays } from './_shared.js';

export default defineAdapter({
  description: 'Close DreamFace popups that cover the page (promotion carousel, notices) with their own close button or Escape. Leaves the login dialog alone. Use when an action fails with intercepted. （关闭弹窗 遮罩 横幅）',
  access: 'write',
  domain: 'facemojiapp.com',
  args: [
    ORIGIN_ARG,
    { name: 'wait_ms', type: 'int', default: 0, min: 0, max: 15000, help: 'Wait this long for a popup that opens late (the home page carousel opens about 4.5s after load)' },
  ],
  result: { kind: 'value', description: 'Popups closed', fields: { closed: 'string[] (text of each popup closed)', remaining: 'string[] (popups still open)' } },
  async run({ tab, args }) {
    return closeOverlays(tab, { waitMs: args.wait_ms });
  },
});

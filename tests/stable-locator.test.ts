// A recorded flow replays semantic targets only: the generated selector must map back to what targetToSelector emits.
import { describe, expect, it } from 'vitest';
import { stableLocator, targetToSelector } from '../src/shared/engine.js';

describe('stableLocator', () => {
  it('maps the single-engine selectors back to semantic targets', () => {
    expect(stableLocator('internal:role=button[name="生成"i]')).toEqual({ role: 'button', name: '生成' });
    expect(stableLocator('internal:role=textbox[name="Prompt \\"x\\""s]')).toEqual({ role: 'textbox', name: 'Prompt "x"' });
    expect(stableLocator('internal:testid=[data-testid="submit"s]')).toEqual({ testid: 'submit' });
    expect(stableLocator('internal:label="邮箱"i')).toEqual({ label: '邮箱' });
    expect(stableLocator('internal:attr=[placeholder="请输入"i]')).toEqual({ label: '请输入' });
    expect(stableLocator('internal:text="作品"i >> nth=2')).toEqual({ text: '作品', nth: 2 });
    expect(stableLocator('internal:role=dialog')).toEqual({ role: 'dialog' });
  });

  it('round-trips through targetToSelector', () => {
    for (const target of [{ role: 'button', name: '生成' }, { testid: 'a' }, { label: '邮箱' }, { text: '作品', nth: 1 }]) {
      expect(stableLocator(targetToSelector(target))).toEqual(target);
    }
  });

  it('rejects structure-bound, scoped or ref selectors', () => {
    for (const s of [null, '', 'div.card > button', 'aria-ref=e12', '#main >> internal:text="x"i', 'internal:role=button[name="a"i] >> internal:text="b"i']) {
      expect(stableLocator(s)).toBeNull();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { networkDetail, redactHeaders, REDACTED } from '../src/api/network.js';

describe('network header redaction', () => {
  it('masks credential header values and keeps their names', () => {
    expect(redactHeaders({
      token: 'eyJ.secret', Authorization: 'Bearer x', Cookie: 'sid=1', 'set-cookie': 'sid=2', 'x-api-key': 'k', 'X-Auth-User': 'u',
      'client-secret': 's', 'x-session-id': 'i', 'Content-Type': 'application/json', 'Client-Id': 'device-1', 'dream-face-web': 'dream-face-web',
    })).toEqual({
      token: REDACTED, Authorization: REDACTED, Cookie: REDACTED, 'set-cookie': REDACTED, 'x-api-key': REDACTED, 'X-Auth-User': REDACTED,
      'client-secret': REDACTED, 'x-session-id': REDACTED, 'Content-Type': 'application/json', 'Client-Id': 'device-1', 'dream-face-web': 'dream-face-web',
    });
    expect(redactHeaders(undefined)).toEqual({});
  });

  it('applies to both directions of network detail', () => {
    const detail = networkDetail({ seq: 1, requestHeaders: { token: 't', accept: '*/*' }, responseHeaders: { 'Set-Cookie': 'a=b', server: 'x' } });
    expect(detail.requestHeaders).toEqual({ token: REDACTED, accept: '*/*' });
    expect(detail.responseHeaders).toEqual({ 'Set-Cookie': REDACTED, server: 'x' });
  });
});

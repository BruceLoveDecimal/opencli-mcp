/** Bounded, two-stage network evidence for agents. Raw captures stay in the session log. */
export interface NetworkEntry extends Record<string, unknown> { seq: number }

export function networkSummary(e: NetworkEntry): Record<string, unknown> {
  return {
    seq: e.seq,
    requestId: e.requestId,
    url: e.url ?? e.name,
    method: e.method ?? 'GET',
    status: e.responseStatus ?? e.status,
    contentType: e.responseContentType ?? e.contentType ?? e.mimeType,
    resourceType: e.resourceType,
    timestamp: e.timestamp ?? e.startTime ?? e.ts,
    completed: e.done ?? true,
    requestBytes: e.requestBodyFullSize,
    responseBytes: e.responseBodyFullSize,
    responseTruncated: e.responseBodyTruncated ?? false,
    requestTruncated: e.requestBodyTruncated ?? false,
  };
}

/** Header names whose values are credentials. The name stays visible so a caller can see which header carries auth. */
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-csrf-token|x-xsrf-token)$|token|secret|passw|api[-_]?key|session[-_]?id|^x-auth/i;
export const REDACTED = '******';

export function redactHeaders(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== 'object') return {};
  return Object.fromEntries(Object.entries(headers as Record<string, unknown>).map(([k, v]) => [k, SECRET_HEADER.test(k) ? REDACTED : String(v)]));
}

export function networkDetail(e: NetworkEntry, opts: { part?: 'request' | 'response'; start?: number; maxChars?: number } = {}): Record<string, unknown> {
  const part = opts.part ?? 'response';
  const raw = String(part === 'request' ? e.requestBodyPreview ?? '' : e.responsePreview ?? '');
  const fullSize = Number(part === 'request' ? e.requestBodyFullSize ?? raw.length : e.responseBodyFullSize ?? raw.length);
  const start = Math.min(Math.max(0, opts.start ?? 0), raw.length);
  const maxChars = Math.min(Math.max(200, opts.maxChars ?? 8_000), 100_000);
  const nextStart = start + maxChars < raw.length ? start + maxChars : undefined;
  return {
    ...networkSummary(e),
    // credentials never enter the agent's context; page_request can still send them by reference (${name} + secrets)
    requestHeaders: redactHeaders(e.requestHeaders),
    responseHeaders: redactHeaders(e.responseHeaders),
    body: { part, text: raw.slice(start, start + maxChars), start, ...(nextStart !== undefined && { nextStart }), fullSize,
      captureTruncated: part === 'request' ? e.requestBodyTruncated ?? false : e.responseBodyTruncated ?? false },
  };
}

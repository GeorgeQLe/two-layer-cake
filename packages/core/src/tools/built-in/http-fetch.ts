import { z } from 'zod';
import { defineTool } from '../define-tool.js';
import { assertPublicUrl } from './public-address.js';

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// The system resolver does not take an AbortSignal. Stop waiting when the
// request ends and discard a late result without starting the HTTP request.
async function checkAddress(url: URL, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([assertPublicUrl(url), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Follows redirects one at a time, because every hop has to pass the same
 * address check as the first URL. Otherwise as fetch does it: the method becomes
 * GET where the standard says so, and credentials stay with their origin.
 */
async function fetchPublicUrl(
  urlString: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
): Promise<Response> {
  let { method, headers, body } = init;
  let url = new URL(urlString);

  for (let redirects = 0; ; redirects++) {
    await checkAddress(url, init.signal);
    init.signal.throwIfAborted();

    const response = await fetch(redirects === 0 ? urlString : url.href, {
      method,
      headers,
      body,
      signal: init.signal,
      redirect: 'manual',
    });

    const location = response.headers.get('location');
    if (!location || !REDIRECT_STATUSES.has(response.status)) return response;

    await response.body?.cancel();
    if (redirects === MAX_REDIRECTS) {
      throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
    }

    const next = new URL(location, url);
    const dropsBody = response.status === 303 || (response.status < 303 && method === 'POST');
    if (dropsBody) {
      method = 'GET';
      body = undefined;
      headers = withoutHeaders(headers, /^content-/i);
    }
    if (next.origin !== url.origin) {
      headers = withoutHeaders(headers, /^(authorization|cookie|proxy-authorization)$/i);
    }
    url = next;
  }
}

function withoutHeaders(
  headers: Record<string, string> | undefined,
  pattern: RegExp,
): Record<string, string> | undefined {
  return (
    headers && Object.fromEntries(Object.entries(headers).filter(([name]) => !pattern.test(name)))
  );
}

const HttpFetchParams = z.object({
  url: z.string().url(),
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).default('GET'),
  headers: z.record(z.string()).optional(),
  body: z.string().optional(),
  timeout: z.number().positive().optional().default(30000),
});

export const httpFetchTool = defineTool({
  name: 'http-fetch',
  description: 'Makes HTTP requests and returns response data',
  riskLevel: 'network',
  parameters: HttpFetchParams,
  execute: async (params, context) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), params.timeout ?? 30000);

    // Link parent abort signal
    const onParentAbort = () => controller.abort();
    context.abortSignal.addEventListener('abort', onParentAbort, { once: true });
    if (context.abortSignal.aborted) onParentAbort();

    try {
      const response = await fetchPublicUrl(params.url, {
        method: params.method ?? 'GET',
        headers: params.headers,
        body: params.body,
        signal: controller.signal,
      });

      const contentType = response.headers.get('content-type') ?? '';
      let data: unknown;

      if (contentType.includes('application/json')) {
        data = await response.json();
      } else {
        data = await response.text();
      }

      return {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers.entries()),
        data,
      };
    } finally {
      clearTimeout(timeout);
      context.abortSignal.removeEventListener('abort', onParentAbort);
    }
  },
});

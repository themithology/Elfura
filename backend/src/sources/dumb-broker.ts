import net from 'node:net';
import { isSafeUpstreamUrl } from '../security.js';
import { recordNetResult, runWithoutNetTap } from './net-tap.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_REQUEST_HEADER_BYTES = 64 * 1024;
const MAX_UPSTREAM_BODY_BYTES = 10 * 1024 * 1024;
const MAX_BROKER_ENVELOPE_BYTES = 16 * 1024 * 1024;
const MAX_BROKER_ERROR_BYTES = 16 * 1024;

const STRIPPED_UPSTREAM_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-key',
]);

export class DumbBrokerFetchError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'DumbBrokerFetchError';
    this.code = code;
  }
}

export interface DumbBrokerFetchOptions {
  brokerUrl: string;
  fetchKey: string;
  /** Transport used to call Lovable. Injectable so the contract can be tested offline. */
  fetchImpl?: typeof fetch;
  /** The broker's upstream timeout. Its API accepts 1000–30000 ms. */
  timeoutMs?: number;
  /** Only used by tests/local development; never permits a remote HTTP broker. */
  allowLocalHttp?: boolean;
}

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' ||
    (net.isIP(host) === 4 && host.startsWith('127.'));
}

function normalizeBrokerUrl(raw: string, allowLocalHttp: boolean): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DumbBrokerFetchError('Dumb Broker URL is invalid', 'BROKER_CONFIG');
  }
  const localHttp = allowLocalHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !localHttp) {
    throw new DumbBrokerFetchError('Dumb Broker must use HTTPS', 'BROKER_CONFIG');
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new DumbBrokerFetchError('Dumb Broker URL must be an app root without credentials or query parameters', 'BROKER_CONFIG');
  }
  return url.origin;
}

function timeoutValue(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(value!)));
}

function safeErrorCode(value: unknown, fallback = 'BROKER_ERROR'): string {
  if (typeof value !== 'string') return fallback;
  const candidate = value.trim();
  return /^[A-Za-z0-9_-]{1,40}$/.test(candidate) ? candidate.toUpperCase() : fallback;
}

function fetchErrorCode(error: unknown): string {
  let current = error as { code?: unknown; name?: string; cause?: unknown } | null;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    const code = safeErrorCode(current.code, '');
    if (code) return code;
    if (current.name === 'AbortError' || current.name === 'TimeoutError') return 'TIMEOUT';
    current = current.cause as typeof current;
  }
  return 'BROKER_NETWORK_ERROR';
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new DumbBrokerFetchError('Dumb Broker response exceeded the envelope limit', 'BROKER_RESPONSE_TOO_LARGE');
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DumbBrokerFetchError('Dumb Broker response exceeded the envelope limit', 'BROKER_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(item.value));
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function requestHeadersForBroker(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  let bytes = 0;
  request.headers.forEach((value, name) => {
    if (STRIPPED_UPSTREAM_HEADERS.has(name.toLowerCase())) return;
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (bytes > MAX_REQUEST_HEADER_BYTES) {
      throw new DumbBrokerFetchError('Dumb Broker caller headers exceeded 64 KiB', 'BROKER_HEADERS_TOO_LARGE');
    }
    headers[name] = value;
  });
  return headers;
}

async function textRequestBody(request: Request): Promise<string | undefined> {
  if (request.method !== 'POST' || !request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  let complete = false;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) {
        complete = true;
        break;
      }
      bytesRead += item.value.byteLength;
      if (bytesRead > MAX_REQUEST_BODY_BYTES) {
        throw new DumbBrokerFetchError('Dumb Broker caller body exceeded 1 MiB', 'BROKER_REQUEST_TOO_LARGE');
      }
      chunks.push(Buffer.from(item.value));
    }
  } finally {
    // A cloned Request body is a tee; awaiting cancel can wait forever for the
    // unused branch. Cancel opportunistically without holding the resolver open.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytesRead));
  } catch {
    throw new DumbBrokerFetchError('Dumb Broker only accepts UTF-8 text request bodies', 'BROKER_UNSUPPORTED_BODY');
  }
}

async function readBrokerError(response: Response): Promise<string> {
  try {
    const raw = await readBoundedText(response, MAX_BROKER_ERROR_BYTES);
    const parsed = JSON.parse(raw) as { error?: unknown };
    return typeof parsed?.error === 'string' ? parsed.error : '';
  } catch {
    await response.body?.cancel().catch(() => {});
    return '';
  }
}

function brokerHttpErrorCode(status: number, serviceError: string): string {
  if (status === 401) return 'BROKER_UNAUTHORIZED';
  if (status === 404) return 'BROKER_NOT_FOUND';
  if (status === 400) {
    if (serviceError === 'blocked') return 'BROKER_BLOCKED';
    if (serviceError === 'invalid_json') return 'BROKER_INVALID_JSON';
    if (serviceError === 'bad_request') return 'BROKER_BAD_REQUEST';
    return 'BROKER_BAD_REQUEST';
  }
  return `BROKER_HTTP_${status}`;
}

function responseHeadersFromEnvelope(raw: unknown): Headers {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DumbBrokerFetchError('Dumb Broker returned an invalid response envelope', 'BROKER_PROTOCOL');
  }
  const headers = new Headers();
  try {
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
        for (const item of value) headers.append(name, item);
      } else {
        throw new Error('invalid response header');
      }
    }
  } catch {
    throw new DumbBrokerFetchError('Dumb Broker returned invalid response headers', 'BROKER_PROTOCOL');
  }
  return headers;
}

function decodeUpstreamBody(body: string, headers: Headers): Uint8Array {
  let bytes: Buffer;
  if ((headers.get('x-encoding') || '').trim().toLowerCase() === 'base64') {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body)) {
      throw new DumbBrokerFetchError('Dumb Broker returned invalid base64 content', 'BROKER_PROTOCOL');
    }
    bytes = Buffer.from(body, 'base64');
    // The proxy's x-encoding marker describes the envelope representation, not
    // an upstream HTTP header. Remove it after restoring the original bytes.
    headers.delete('x-encoding');
  } else {
    bytes = Buffer.from(body, 'utf8');
  }
  if (bytes.byteLength > MAX_UPSTREAM_BODY_BYTES) {
    throw new DumbBrokerFetchError('Dumb Broker returned a body over its 10 MiB limit', 'BROKER_RESPONSE_TOO_LARGE');
  }
  return new Uint8Array(bytes);
}

function isBodylessResponse(method: string, status: number): boolean {
  return method === 'HEAD' || status === 204 || status === 205 || status === 304;
}

function recordResult(url: string, status: number | undefined, error: string | undefined, started: number): void {
  recordNetResult(url, {
    ...(status === undefined ? {} : { status }),
    ...(error ? { error } : {}),
    ms: Date.now() - started,
  });
}

async function directFetch(
  input: FetchInput,
  init: FetchInit,
  request: Request,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const started = Date.now();
  try {
    // Manual/error redirect modes cannot be represented by Dumb Broker: that
    // service intentionally follows redirects up to five hops. Keep these
    // security-significant requests on the original direct-fetch path.
    const response = await runWithoutNetTap(() => fetchImpl(input, init));
    recordResult(request.url, response.status, undefined, started);
    return response;
  } catch (error) {
    recordResult(request.url, undefined, fetchErrorCode(error), started);
    throw error;
  }
}

export function createDumbBrokerFetch(options: DumbBrokerFetchOptions): typeof fetch {
  const baseUrl = normalizeBrokerUrl(options.brokerUrl, options.allowLocalHttp === true);
  const fetchKey = options.fetchKey;
  if (typeof fetchKey !== 'string' || !fetchKey.trim()) {
    throw new DumbBrokerFetchError('Dumb Broker FETCH_KEY is missing', 'BROKER_CONFIG');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = timeoutValue(options.timeoutMs);
  const endpoint = new URL('/fetch', baseUrl).href;

  return async (input, init = {}) => {
    const request = new Request(input, init);
    if (request.redirect !== 'follow') {
      return directFetch(input, init, request, fetchImpl);
    }

    const target = new URL(request.url);
    if (target.username || target.password || !isSafeUpstreamUrl(target.href)) {
      recordResult(target.href, undefined, 'BROKER_BLOCKED', Date.now());
      throw new DumbBrokerFetchError('Dumb Broker target is blocked', 'BROKER_BLOCKED');
    }
    const method = request.method.toUpperCase();
    if (!['GET', 'POST', 'HEAD'].includes(method)) {
      throw new DumbBrokerFetchError('Dumb Broker supports GET, POST and HEAD only', 'BROKER_METHOD_NOT_SUPPORTED');
    }
    const body = await textRequestBody(request);
    const payload = {
      url: target.href,
      method,
      headers: requestHeadersForBroker(request),
      ...(body === undefined ? {} : { body }),
      timeoutMs,
    };
    const started = Date.now();

    let response: Response;
    try {
      response = await runWithoutNetTap(() => fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-key': fetchKey,
        },
        body: JSON.stringify(payload),
        signal: request.signal,
        // Never forward x-key if the published broker URL starts redirecting.
        redirect: 'error',
      }));
    } catch (error) {
      const code = fetchErrorCode(error);
      recordResult(target.href, undefined, code, started);
      throw new DumbBrokerFetchError('Dumb Broker request failed', code);
    }

    if (!response.ok) {
      const serviceError = await readBrokerError(response);
      const code = brokerHttpErrorCode(response.status, serviceError);
      recordResult(target.href, undefined, code, started);
      throw new DumbBrokerFetchError('Dumb Broker rejected the request', code);
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(await readBoundedText(response, MAX_BROKER_ENVELOPE_BYTES));
    } catch (error) {
      const code = error instanceof DumbBrokerFetchError ? error.code : 'BROKER_PROTOCOL';
      recordResult(target.href, undefined, code, started);
      throw error instanceof DumbBrokerFetchError
        ? error
        : new DumbBrokerFetchError('Dumb Broker returned invalid JSON', 'BROKER_PROTOCOL');
    }

    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      recordResult(target.href, undefined, 'BROKER_PROTOCOL', started);
      throw new DumbBrokerFetchError('Dumb Broker returned an invalid response envelope', 'BROKER_PROTOCOL');
    }
    const result = envelope as { status?: unknown; headers?: unknown; body?: unknown; error?: unknown };
    const upstreamStatus = Number(result.status);
    if (!Number.isInteger(upstreamStatus) || upstreamStatus < 0 || upstreamStatus > 599) {
      recordResult(target.href, undefined, 'BROKER_PROTOCOL', started);
      throw new DumbBrokerFetchError('Dumb Broker returned an invalid upstream status', 'BROKER_PROTOCOL');
    }
    if (upstreamStatus === 0) {
      const code = safeErrorCode(result.error, 'BROKER_NETWORK_ERROR');
      recordResult(target.href, undefined, code, started);
      throw new DumbBrokerFetchError('Dumb Broker could not reach the upstream URL', code);
    }
    if (upstreamStatus < 200) {
      recordResult(target.href, undefined, 'BROKER_PROTOCOL', started);
      throw new DumbBrokerFetchError('Dumb Broker returned an unsupported upstream status', 'BROKER_PROTOCOL');
    }
    if (typeof result.body !== 'string') {
      recordResult(target.href, undefined, 'BROKER_PROTOCOL', started);
      throw new DumbBrokerFetchError('Dumb Broker returned an invalid response body', 'BROKER_PROTOCOL');
    }

    let headers: Headers;
    let bytes: Uint8Array;
    try {
      headers = responseHeadersFromEnvelope(result.headers);
      bytes = decodeUpstreamBody(result.body, headers);
    } catch (error) {
      const code = error instanceof DumbBrokerFetchError ? error.code : 'BROKER_PROTOCOL';
      recordResult(target.href, undefined, code, started);
      throw error instanceof DumbBrokerFetchError
        ? error
        : new DumbBrokerFetchError('Dumb Broker returned an invalid response', 'BROKER_PROTOCOL');
    }

    recordResult(target.href, upstreamStatus, undefined, started);
    return new Response(
      isBodylessResponse(method, upstreamStatus) ? null : bytes,
      { status: upstreamStatus, headers },
    );
  };
}

function createUnavailableBrokerFetch(
  fetchImpl: typeof fetch,
  code: string,
): typeof fetch {
  return async (input, init = {}) => {
    const request = new Request(input, init);
    if (request.redirect !== 'follow') return directFetch(input, init, request, fetchImpl);
    recordResult(request.url, undefined, code, Date.now());
    throw new DumbBrokerFetchError('Dumb Broker is not configured; source request was not sent', code);
  };
}

/**
 * Resolver-only opt-in. With neither variable set, adapters keep using native
 * fetch. A partial/invalid configuration fails closed for broker-eligible
 * requests; requests that require manual/error redirect semantics stay direct.
 */
export function createResolverDiscoveryFetch(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch,
  log: (message: string) => void = console.warn,
): typeof fetch | undefined {
  const brokerUrl = env.BROKER_URL ?? '';
  const fetchKey = env.FETCH_KEY ?? '';
  if (!brokerUrl.trim() && !fetchKey.trim()) return undefined;

  if (!brokerUrl.trim() || !fetchKey.trim()) {
    log('[elfura-broker] BROKER_URL and FETCH_KEY must both be set; broker-eligible source requests will fail closed');
    return createUnavailableBrokerFetch(fetchImpl, 'BROKER_CONFIG');
  }

  try {
    const result = createDumbBrokerFetch({ brokerUrl, fetchKey, fetchImpl });
    log('[elfura-broker] Dumb Broker enabled for source-adapter discovery');
    return result;
  } catch {
    // Do not log the configured URL or key; malformed environment values can
    // contain secrets, and a startup console may be visible to more people than
    // the person configuring the service.
    log('[elfura-broker] Invalid Dumb Broker configuration; broker-eligible source requests will fail closed');
    return createUnavailableBrokerFetch(fetchImpl, 'BROKER_CONFIG');
  }
}

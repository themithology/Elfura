import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { isPublicMediaUrl, isSafeUpstreamUrl, matchesRestrictedOrigin } from './security.js';

/** Conservative IPv4-only egress for untrusted media references. */
export function isPublicMediaAddress(address: string): boolean {
  if (net.isIP(address) !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || b === 2)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

/**
 * Resolve and validate at socket-connect time. This request path must never use
 * an upstream proxy: DNS must be resolved here so a rebinding answer cannot
 * redirect a source-controlled URL into the container's private network.
 */
const guardedLookup = ((
  hostname: string,
  options: unknown,
  callback: (...args: any[]) => void,
) => {
  dns.lookup(hostname, { family: 4, all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error);
      return;
    }
    if (!addresses.length || addresses.some(({ address }) => !isPublicMediaAddress(address))) {
      callback(Object.assign(new Error('blocked media DNS'), { code: 'EACCES' }));
      return;
    }
    const wantsAll = typeof options === 'object' && options !== null &&
      'all' in options && Boolean((options as { all?: boolean }).all);
    callback(null, wantsAll ? addresses : addresses[0].address, wantsAll ? undefined : 4);
  });
}) as NonNullable<https.RequestOptions['lookup']>;

const safeHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
  lookup: guardedLookup,
});
const nativeFetchAtLoad = globalThis.fetch;

function responseHeaders(source: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, raw] of Object.entries(source)) {
    if (raw === undefined || ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'].includes(name.toLowerCase())) continue;
    for (const value of Array.isArray(raw) ? raw : [raw]) headers.append(name, String(value));
  }
  return headers;
}

function decodeBody(source: http.IncomingMessage, headers: Headers): Readable {
  const encoding = (headers.get('content-encoding') || '').trim().toLowerCase();
  let decoder: ReturnType<typeof createGunzip> | ReturnType<typeof createInflate> | ReturnType<typeof createBrotliDecompress> | null = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoder = createGunzip();
  else if (encoding === 'deflate') decoder = createInflate();
  else if (encoding === 'br') decoder = createBrotliDecompress();
  if (!decoder) return source;
  headers.delete('content-encoding');
  headers.delete('content-length');
  return source.pipe(decoder);
}

/** A small Node HTTP/HTTPS transport used only for validated media URLs. */
function requestRestricted(url: URL, init: RequestInit, allowBody = false): Promise<Response> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const headers = new Headers(init.headers);
    for (const name of [
      'connection', 'content-length', 'host', 'keep-alive', 'proxy-connection',
      'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
    ]) headers.delete(name);
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');

    const method = (init.method || 'GET').toUpperCase();
    const rawBody = init.body;
    let requestBody: Buffer | undefined;
    if (rawBody !== null && rawBody !== undefined) {
      if (!allowBody) {
        reject(new TypeError('restricted media requests do not accept a request body'));
        return;
      }
      if (typeof rawBody === 'string') requestBody = Buffer.from(rawBody, 'utf8');
      else if (Buffer.isBuffer(rawBody)) requestBody = rawBody;
      else if (rawBody instanceof Uint8Array) {
        requestBody = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
      } else if (rawBody instanceof ArrayBuffer) requestBody = Buffer.from(rawBody);
      else {
        reject(new TypeError('public upstream requests accept only bounded text or byte bodies'));
        return;
      }
      if (requestBody.byteLength > 128 * 1024) {
        reject(new TypeError('public upstream request body exceeded 128 KiB'));
        return;
      }
      headers.set('content-length', String(requestBody.byteLength));
    }
    const requestHeaders: Record<string, string> = {};
    headers.forEach((value, name) => { requestHeaders[name] = value; });

    const request = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method,
      headers: requestHeaders,
      signal: init.signal ?? undefined,
      lookup: guardedLookup,
      ...(url.protocol === 'https:' ? { agent: safeHttpsAgent, servername: url.hostname } : {}),
    }, (upstream) => {
      const status = upstream.statusCode || 502;
      const responseHeadersBag = responseHeaders(upstream.headers);
      const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
      const bodyStream = noBody ? null : Readable.toWeb(decodeBody(upstream, responseHeadersBag)) as ReadableStream<Uint8Array>;
      if (noBody) upstream.resume();
      const response = new Response(bodyStream, {
        status,
        statusText: upstream.statusMessage || '',
        headers: responseHeadersBag,
      });
      try {
        Object.defineProperty(response, 'url', { value: url.href, configurable: true, enumerable: true });
      } catch {
        /* optional metadata */
      }
      resolve(response);
    });
    request.once('error', reject);
    request.end(requestBody);
  });
}

/**
 * Never route this request through a Worker or proxy. Source-controlled media
 * references are resolved and checked locally at the exact socket connection.
 */
export async function restrictedFetch(
  input: string | URL,
  init: RequestInit = {},
  fetchImpl?: typeof fetch,
): Promise<Response> {
  const url = new URL(String(input));
  if (!isPublicMediaUrl(url.href)) throw new Error('blocked media target');
  // Explicit fixtures and tests that replace global fetch stay injectable; the
  // production default is the direct HTTP/HTTPS transport below, not a global
  // dispatcher, proxy, or fetch wrapper.
  const injectedFetch = fetchImpl ?? (globalThis.fetch !== nativeFetchAtLoad ? globalThis.fetch : undefined);
  if (injectedFetch) return injectedFetch(url.href, { ...init, redirect: 'manual' });
  return requestRestricted(url, { ...init, redirect: 'manual' });
}

/** Follow at most three validated hops, never forwarding secrets cross-origin. */
export async function restrictedFetchWithRedirects(
  raw: string,
  init: RequestInit,
  policy: string,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  let current = raw;
  let headers = new Headers(init.headers);
  for (let hop = 0; hop <= 3; hop += 1) {
    if (!matchesRestrictedOrigin(current, policy)) throw new Error('blocked media target');
    const response = await restrictedFetch(current, { ...init, headers }, fetchImpl);
    if (response.status < 300 || response.status >= 400) {
      if (!response.url) {
        try { Object.defineProperty(response, 'url', { value: current, configurable: true }); } catch { /* optional metadata */ }
      }
      return response;
    }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location || hop === 3) throw new Error('media redirect limit');
    const next = new URL(location, current);
    if (!matchesRestrictedOrigin(next.href, policy)) throw new Error('blocked media redirect');
    if (next.origin !== new URL(current).origin) {
      headers = new Headers(headers);
      for (const name of ['authorization', 'cookie', 'proxy-authorization', 'x-api-key']) headers.delete(name);
    }
    current = next.href;
  }
  throw new Error('media redirect limit');
}

const SAFE_UPSTREAM_REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Follow up to three redirect hops while re-validating every hop against the
 * relay's upstream allow-list (`isSafeUpstreamUrl`), on the same global-fetch
 * transport the ordinary relay path already uses.
 *
 * Native `redirect: 'follow'` only validates the URL the caller supplied: the
 * redirect target is dialed before any check runs, so a public upstream could
 * bounce the relay into loopback or cloud-metadata addresses (blind SSRF), and
 * a mapped-IPv6 target would even survive the post-hoc `res.url` check. Every
 * hop is validated here *before* it is fetched, sensitive headers are dropped
 * across origin changes, and the final response carries `url` so downstream
 * manifest resolution keeps seeing the real final URL.
 */
export async function fetchWithSafeUpstreamRedirects(
  raw: string,
  init: RequestInit,
  maxHops = 3,
): Promise<Response> {
  let current = raw;
  let headers = new Headers(init.headers);
  for (let hop = 0; hop <= maxHops; hop += 1) {
    if (!isSafeUpstreamUrl(current)) throw new Error('blocked unsafe upstream redirect');
    const response = await fetch(current, { ...init, headers, redirect: 'manual' });
    if (!SAFE_UPSTREAM_REDIRECTS.has(response.status)) {
      try {
        Object.defineProperty(response, 'url', { value: current, configurable: true });
      } catch {
        /* optional metadata */
      }
      return response;
    }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location) {
      // A redirect with no Location ends the chain; native follow hands back
      // the 3xx itself, so the relay's status handling stays identical.
      try {
        Object.defineProperty(response, 'url', { value: current, configurable: true });
      } catch {
        /* optional metadata */
      }
      return response;
    }
    if (hop === maxHops) throw new Error('media redirect limit');
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error('blocked unsafe upstream redirect');
    }
    if (next.origin !== new URL(current).origin) {
      headers = new Headers(headers);
      for (const name of ['authorization', 'cookie', 'proxy-authorization', 'x-api-key']) {
        headers.delete(name);
      }
    }
    current = next.href;
  }
  throw new Error('media redirect limit');
}

export interface PublicUpstreamFetchOptions {
  /** Explicit transport injection is for deterministic tests; production uses the direct guarded socket. */
  fetchImpl?: typeof fetch;
  maxRedirects?: number;
  onRequest?: (url: string, method: string) => void | Promise<void>;
  /** Optional observer called after each upstream hop returns its HTTP status. */
  onResponse?: (url: string, method: string, status: number) => void | Promise<void>;
}

const PUBLIC_UPSTREAM_REDIRECTS = new Set([301, 302, 303, 307, 308]);
const FORBIDDEN_PUBLIC_UPSTREAM_HEADERS = [
  'authorization', 'cookie', 'host', 'content-length', 'transfer-encoding',
  'connection', 'keep-alive', 'te', 'trailer', 'upgrade',
  'proxy-authorization', 'proxy-connection', 'proxy-authenticate',
  'x-api-key', 'x-playback-token', 'x-forwarded-for', 'x-real-ip', 'forwarded',
];
const SENSITIVE_REDIRECT_HEADERS = [
  ...FORBIDDEN_PUBLIC_UPSTREAM_HEADERS,
  'referer', 'origin',
];

/**
 * Public HTTPS control-plane request with request-body support. Unlike the media
 * relay transport, this accepts only bounded UTF-8/byte POST bodies. Each URL and
 * redirect hop is revalidated and connected through the IPv4 public-address guard.
 */
export async function publicUpstreamFetchWithRedirects(
  raw: string | URL,
  init: RequestInit = {},
  options: PublicUpstreamFetchOptions = {},
): Promise<Response> {
  let current = new URL(String(raw));
  let method = (init.method || 'GET').toUpperCase();
  let headers = new Headers(init.headers);
  for (const name of FORBIDDEN_PUBLIC_UPSTREAM_HEADERS) headers.delete(name);
  let body = init.body;
  const maxRedirects = Number.isSafeInteger(options.maxRedirects)
    ? Math.max(0, Math.min(3, Number(options.maxRedirects)))
    : 3;
  if (!['GET', 'POST', 'HEAD'].includes(method)) throw new TypeError('public upstream method is not allowed');
  if (body !== null && body !== undefined) {
    let bytes: number;
    if (typeof body === 'string') bytes = Buffer.byteLength(body, 'utf8');
    else if (body instanceof Uint8Array) bytes = body.byteLength;
    else if (body instanceof ArrayBuffer) bytes = body.byteLength;
    else throw new TypeError('public upstream requests accept only text or byte bodies');
    if (bytes > 128 * 1024) throw new TypeError('public upstream request body exceeded 128 KiB');
    if (method === 'GET' || method === 'HEAD') throw new TypeError('GET and HEAD public upstream requests cannot carry a body');
  }

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isPublicMediaUrl(current.href)) throw new Error('blocked public upstream target');
    await options.onRequest?.(current.href, method);
    const requestInit: RequestInit = {
      ...init,
      method,
      headers,
      body: body === undefined || body === null ? undefined : body,
      redirect: 'manual',
    };
    const response = options.fetchImpl
      ? await options.fetchImpl(current.href, requestInit)
      : await requestRestricted(current, requestInit, true);
    await options.onResponse?.(current.href, method, response.status);
    if (!PUBLIC_UPSTREAM_REDIRECTS.has(response.status)) {
      if (!response.url) {
        try { Object.defineProperty(response, 'url', { value: current.href, configurable: true }); } catch { /* optional metadata */ }
      }
      return response;
    }

    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location || hop === maxRedirects) throw new Error('public upstream redirect limit');
    const next = new URL(location, current);
    if (!isPublicMediaUrl(next.href)) throw new Error('blocked public upstream redirect');
    const switchesToGet = response.status === 303 ||
      ((response.status === 301 || response.status === 302) && method === 'POST');
    if (next.origin !== current.origin) {
      if (body !== undefined && body !== null && !switchesToGet) {
        throw new Error('cross-origin public upstream body redirect rejected');
      }
      headers = new Headers(headers);
      for (const name of SENSITIVE_REDIRECT_HEADERS) headers.delete(name);
    }
    if (switchesToGet && method !== 'HEAD') {
      method = 'GET';
      body = undefined;
      headers = new Headers(headers);
      headers.delete('content-type');
      headers.delete('content-length');
    }
    current = next;
  }
  throw new Error('public upstream redirect limit');
}

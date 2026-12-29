import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hostHeaderValidation, localhostHostValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import type { Config } from './config.js';
import { siteLinks } from './links.js';
import { createPublicServer } from './public-tools.js';
import { RateLimiter, tokenKey } from './rate-limit.js';
import { RefSigner } from './refs.js';
import { Suggestions } from './related.js';
import { FORWARD_SECRET_HEADER, ShukalApi, type FetchLike } from './shukal-api.js';
import { createShukalServer, PUBLIC_TOOLS, SERVER_NAME, SERVER_VERSION } from './tools.js';

export const MCP_PATH = '/mcp';
/** Anonymous, read-only prices (public-tools.ts). */
export const PUBLIC_MCP_PATH = '/mcp/public';
const MAX_BODY = { maxRequestBodySize: 256 * 1024 };
const PRM_PATH = '/.well-known/oauth-protected-resource';
/**
 * Shukal personal access tokens start with `spat_` (shown in the Shukal account screen); OAuth access tokens Shukal
 * issues to AI assistants start with `soat_`. Shape check only.
 */
const BEARER = /^Bearer ((?:spat|soat)_[A-Za-z0-9_-]{20,200})$/u;
const OAUTH_SCOPES = ['shukal:read', 'shukal:write'];
/** The OAuth token pre-check waits at most this long, then serves the request (Shukal still verifies every call). */
const PRECHECK_TIMEOUT_MS = 3_000;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function tooMany(res: ServerResponse, wait: number): void {
  const error = { code: -32000, message: 'Too many requests' };
  json(res, 429, { jsonrpc: '2.0', id: null, error }, { 'retry-after': String(wait) });
}

/** RFC 9728 `resource`: the configured public address, else this request's own address (local use). */
function resourceUrl(config: Config, req: IncomingMessage): string {
  return config.publicUrl?.href ?? `http://${req.headers.host ?? `localhost:${config.port}`}${MCP_PATH}`;
}

function metadataUrl(config: Config, req: IncomingMessage): string {
  const resource = new URL(resourceUrl(config, req));
  return `${resource.origin}${PRM_PATH}${resource.pathname}`;
}

/** The value of `Mcp-Name`, decoding the `=?base64?...?=` sentinel form of the 2026-07-28 transport. */
function mcpName(req: IncomingMessage): string | undefined {
  const raw = req.headers['mcp-name'];
  if (typeof raw !== 'string') return undefined;
  const encoded = /^=\?base64\?(.*)\?=$/u.exec(raw);
  return encoded ? Buffer.from(encoded[1], 'base64').toString() : raw;
}

/**
 * 401 with the RFC 6750 / RFC 9728 challenge. Sent for a malformed Authorization header, and for a `tools/call` of a
 * tool that needs a token when none was sent. The routing headers are checked against the body by the SDK
 * (HeaderMismatch, -32020), so a request cannot name a public tool in `Mcp-Name` and call another in the body.
 */
function challenge(res: ServerResponse, config: Config, req: IncomingMessage, error?: string): void {
  const params = [`resource_metadata="${metadataUrl(config, req)}"`];
  if (error) params.unshift(`error="${error}"`);
  if (config.authorizationServer) params.push(`scope="${OAUTH_SCOPES.join(' ')}"`);
  json(res, 401, { error: error ?? 'unauthorized' }, { 'www-authenticate': `Bearer ${params.join(', ')}` });
}

/** Headers of the forwarding contract with the operator's front proxy and the Shukal API (one shared secret). */
export const CLIENT_IP_HEADER = 'x-shukal-client-ip';

const sameSecret = (given: string, expected: string) => {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
};

/**
 * The caller's address, believed only from a request carrying the forwarding secret, and only when it is one
 * syntactically valid IP address (a list, a port or anything else is dropped). Otherwise the socket address.
 */
function clientOf(req: IncomingMessage, config: Config): { address: string; forwarded?: string } {
  const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/u, '');
  const secret = req.headers[FORWARD_SECRET_HEADER];
  const ip = req.headers[CLIENT_IP_HEADER];
  if (!config.forwardSecret || typeof secret !== 'string' || !sameSecret(secret, config.forwardSecret)) return { address: peer };
  if (typeof ip !== 'string' || isIP(ip.trim()) === 0) return { address: peer };
  return { address: ip.trim(), forwarded: ip.trim() };
}

/** What goes to the Shukal API with a token call: the secret and the caller's address, or nothing. */
function forwardHeaders(
  config: Config,
  token: string | undefined,
  forwarded: string | undefined,
): Record<string, string> {
  if (!config.forwardSecret || !token || !forwarded) return {};
  return { [FORWARD_SECRET_HEADER]: config.forwardSecret, [CLIENT_IP_HEADER]: forwarded };
}

/** The two-letter country of the caller, as Shukal's own proxy names it. */
const COUNTRY_HEADER = 'x-shukal-country';
/** What the assistant calls itself. Shukal keeps a name of its fixed list and never this text. */
const ASSISTANT_HEADER = 'x-shukal-assistant';
const MAX_ASSISTANT = 120;

/**
 * What goes with an anonymous price call: the secret, which opens Shukal's price routes, and the name and the country of
 * the assistant for the one line Shukal writes per question. No token, and no caller address, ever goes with it. A client
 * of an older protocol gives its name in `initialize` alone, and no caller is remembered here: its User-Agent names it.
 */
function askerHeaders(config: Config, from: Headers | undefined, clientName: string | undefined): Record<string, string> {
  if (!config.forwardSecret) return {};
  const trusted = sameSecret(from?.get(FORWARD_SECRET_HEADER) ?? '', config.forwardSecret);
  const country = (trusted && from?.get(COUNTRY_HEADER)) || '';
  const assistant = [clientName, from?.get('user-agent')]
    .filter(Boolean)
    .join(' ')
    .replaceAll(/[^\x20-\x7e]/gu, '')
    .slice(0, MAX_ASSISTANT)
    .trim();
  return {
    [FORWARD_SECRET_HEADER]: config.forwardSecret,
    ...(/^[A-Z]{2}$/u.test(country) && { [COUNTRY_HEADER]: country }),
    ...(assistant && { [ASSISTANT_HEADER]: assistant }),
  };
}

export interface AppOptions {
  /** Replaces the global fetch for calls to the Shukal API (tests). */
  fetch?: FetchLike;
}

export function createApp(config: Config, options: AppOptions = {}): Server {
  const refs = new RefSigner(config.refSecret);
  const limiter = new RateLimiter();
  const suggestions = new Suggestions();
  const apiFor = (token: string | undefined, forward: () => Record<string, string>) =>
    new ShukalApi({
      baseUrl: config.apiBaseUrl,
      token,
      timeoutMs: config.timeoutMs,
      userAgent: `${SERVER_NAME}/${SERVER_VERSION}`,
      fetch: options.fetch,
      forwardHeaders: forward,
    });
  const handler = createMcpHandler(
    ({ authInfo }) =>
      createShukalServer({
        api: apiFor(
          authInfo?.token || undefined,
          () => (authInfo?.extra?.forward as Record<string, string> | undefined) ?? {},
        ),
        refs,
        confirmRefs: RefSigner.forToken(authInfo?.token ?? '', config.forwardSecret),
        compareTimeoutMs: config.compareTimeoutMs,
        // Shukal's own origin is its sign-in's: the site and the authorization server are one.
        links: siteLinks(config.authorizationServer, authInfo?.extra?.client as string | undefined),
        suggestions: suggestions.of(authInfo?.token || undefined),
      }),
    MAX_BODY,
  );
  const serveMcp = toNodeHandler(handler);
  const publicLimiter = new RateLimiter();
  const servePublicMcp = toNodeHandler(
    createMcpHandler(({ requestInfo }) => {
      const server = createPublicServer(apiFor(undefined, () => askerHeaders(config, requestInfo?.headers, clientName())));
      const clientName = () => server.server.getClientVersion()?.name;
      return server;
    }, MAX_BODY),
  );
  const checkHost =
    config.allowedHosts.length > 0
      ? hostHeaderValidation(config.allowedHosts)
      : LOOPBACK.has(config.host)
        ? localhostHostValidation()
        : null;

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch {
      // Nothing about the request or the error is logged or echoed: either could carry the token.
      if (!res.headersSent) json(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
      else res.destroy();
    }
  });
  return server;

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    if (req.method === 'GET' && path === '/health') return json(res, 200, { status: 'ok' });
    if (req.method === 'GET' && (path === PRM_PATH || path === `${PRM_PATH}${MCP_PATH}`))
      return json(res, 200, {
        resource: resourceUrl(config, req),
        resource_name: 'Shukal MCP',
        ...(config.authorizationServer
          ? { authorization_servers: [config.authorizationServer], scopes_supported: OAUTH_SCOPES }
          : {}),
        bearer_methods_supported: ['header'],
        resource_documentation: 'https://github.com/ziv-daniel/shukal-mcp#readme',
      });
    const isPublic = config.publicMcp && path === PUBLIC_MCP_PATH;
    if (path !== MCP_PATH && !isPublic) return json(res, 404, { error: 'not_found' });
    if (checkHost && !checkHost(req, res)) return;
    const origin = req.headers.origin;
    if (origin !== undefined && !config.allowedOrigins.includes(origin))
      return json(res, 403, { jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed' } });

    if (isPublic) return routePublic(req, res);

    const header = req.headers.authorization;
    const token = header === undefined ? undefined : BEARER.exec(header)?.[1];
    const client = clientOf(req, config);
    const keys: Array<[string, number]> = [[`a:${client.address}`, config.rateLimitPerAddress]];
    if (token) keys.push([tokenKey(token), config.rateLimitPerToken]);
    // Counted before the 401 below, so a client that keeps calling without a token is limited too.
    const wait = limiter.take(keys);
    if (wait > 0) return tooMany(res, wait);

    if (header !== undefined && token === undefined) return challenge(res, config, req, 'invalid_token');
    // With OAuth on, a request without a token is challenged so the client starts the authorization flow.
    if (config.authorizationServer && !token) return challenge(res, config, req);
    const forward = forwardHeaders(config, token, client.forwarded);
    // An expired OAuth token is caught here, so the client refreshes it instead of every tool failing. The answer's
    // body is discarded; any status but 401 (or no answer) serves the request, and the tools report the rest.
    // ponytail: one upstream call per soat_ request; cache a positive answer per token hash if latency matters.
    const oauth = token?.startsWith('soat_') ?? false;
    let assistant: string | undefined;
    if (config.authorizationServer && oauth) {
      const timeoutMs = Math.min(PRECHECK_TIMEOUT_MS, config.timeoutMs);
      const found = await apiFor(token, () => forward).probe('/v1/entitlements', timeoutMs);
      assistant = found.client;
      if (found.status === 401) return challenge(res, config, req, 'invalid_token');
    }
    const name = mcpName(req);
    if (!token && req.headers['mcp-method'] === 'tools/call' && name !== undefined && !PUBLIC_TOOLS.has(name))
      return challenge(res, config, req);

    // Pass-through only: the token is never verified, stored or logged here. Shukal verifies it on every API call.
    const auth: AuthInfo = { token: token ?? '', clientId: oauth ? 'shukal-oauth' : 'shukal-pat', scopes: [], extra: { forward, client: assistant } };
    (req as IncomingMessage & { auth?: AuthInfo }).auth = auth;
    await serveMcp(req, res);
  }

  /** No sign-in here: an Authorization header is neither read nor challenged, and nothing of it is passed on. */
  async function routePublic(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The address first, so one caller over its own limit does not use up the total for everyone.
    const wait =
      publicLimiter.take([[`a:${clientOf(req, config).address}`, config.rateLimitPublicPerAddress]]) ||
      publicLimiter.take([['total', config.rateLimitPublicTotal]]);
    if (wait > 0) return tooMany(res, wait);
    await servePublicMcp(req, res);
  }
}

/** Stops taking connections, lets requests in flight finish, and gives up after `graceMs`. */
export function shutdown(server: Server, graceMs = 10_000): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      server.closeAllConnections();
      resolve();
    }, graceMs);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
    server.closeIdleConnections();
  });
}

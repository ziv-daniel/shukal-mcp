import { randomBytes } from 'node:crypto';
import { z } from 'zod';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** A one-label name such as `web`: a container on the operator's private network, never a public host. */
const privateName = (hostname: string) => /^[a-z0-9-]+$/u.test(hostname);

/** https only, except localhost or a one-label container name on the operator's private network. */
const apiBaseUrl = z
  .url()
  .default('https://shukal.co.il')
  .transform(value => new URL(value))
  .refine(
    url =>
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && (LOCAL_HOSTS.has(url.hostname) || privateName(url.hostname))),
    { message: 'SHUKAL_API_BASE_URL must use https (http only for localhost or a one-label container name)' },
  );

/** An origin only (no path, query or credentials); https, or http for localhost. */
const authorizationServer = z
  .url()
  .transform(value => new URL(value))
  .refine(
    url =>
      (url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password,
    { message: 'AUTHORIZATION_SERVER_URL must be an https origin (http only for localhost)' },
  )
  .transform(url => url.origin)
  .optional();

const perMinute = (fallback: number) => z.coerce.number().int().min(1).default(fallback);

const list = z
  .string()
  .optional()
  .transform(value =>
    (value ?? '')
      .split(',')
      .map(item => item.trim())
      .filter(Boolean),
  );

const envSchema = z.object({
  SHUKAL_API_BASE_URL: apiBaseUrl,
  /** The public address of the MCP endpoint, e.g. https://mcp.example.com/mcp. Used as the RFC 9728 `resource`. */
  PUBLIC_URL: z.url().optional(),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  /** Browser origins allowed to call the endpoint. Empty: any request carrying an Origin header is refused (403). */
  ALLOWED_ORIGINS: list,
  /** Host header values accepted. Empty: localhost names when bound to loopback, otherwise not checked. */
  ALLOWED_HOSTS: list,
  /** Key that signs product references. Must be set (32+ chars) when more than one instance runs. */
  PRODUCT_REF_SECRET: z.string().min(32).optional(),
  SHUKAL_API_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  SHUKAL_COMPARE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /** MCP requests per minute per access token and per client address (fixed one-minute window, this process). */
  RATE_LIMIT_PER_TOKEN: perMinute(60),
  RATE_LIMIT_PER_ADDRESS: perMinute(120),
  /**
   * The anonymous read-only price endpoint, /mcp/public. Off by default (404), and off without SHUKAL_FORWARD_SECRET,
   * since Shukal answers its anonymous calls only with that secret. Its limits are its own: per client address, and
   * for all of them together.
   */
  PUBLIC_MCP_ENABLED: z.stringbool().default(false),
  RATE_LIMIT_PUBLIC_PER_ADDRESS: perMinute(30),
  RATE_LIMIT_PUBLIC_TOTAL: perMinute(120),
  /**
   * A secret (32+ characters) shared with the operator's front proxy and the Shukal API, for this purpose only. With
   * it the proxy tells this server the caller's address (`X-Shukal-Client-IP`), and this server tells the API, on
   * token calls only (an anonymous price call carries the secret alone). Unset: the socket address is used and nothing is forwarded.
   */
  SHUKAL_FORWARD_SECRET: z.string().min(32).optional(),
  /**
   * The OAuth authorization server (an origin, e.g. https://shukal.co.il). Unset: no OAuth discovery is offered.
   * Set: named in the protected resource metadata, and every request without a token gets the 401 challenge.
   */
  AUTHORIZATION_SERVER_URL: authorizationServer,
});

export interface Config {
  apiBaseUrl: URL;
  publicUrl?: URL;
  host: string;
  port: number;
  allowedOrigins: string[];
  allowedHosts: string[];
  refSecret: string;
  timeoutMs: number;
  compareTimeoutMs: number;
  rateLimitPerToken: number;
  rateLimitPerAddress: number;
  publicMcp: boolean;
  rateLimitPublicPerAddress: number;
  rateLimitPublicTotal: number;
  forwardSecret?: string;
  authorizationServer?: string;
}

/** An empty variable (as Compose passes `${X:-}`) counts as unset. */
const withoutEmpty = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));

/** Reads the environment. Never echoes values back: messages name the variable only. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(withoutEmpty(env));
  if (!parsed.success) {
    const names = parsed.error.issues.map(issue => issue.path.join('.')).join(', ');
    throw new Error(`Invalid configuration: ${names}`);
  }
  const e = parsed.data;
  return {
    apiBaseUrl: e.SHUKAL_API_BASE_URL,
    publicUrl: e.PUBLIC_URL ? new URL(e.PUBLIC_URL) : undefined,
    host: e.HOST,
    port: e.PORT,
    allowedOrigins: e.ALLOWED_ORIGINS,
    allowedHosts: e.ALLOWED_HOSTS,
    // ponytail: a per-process random key breaks refs across instances/restarts; set PRODUCT_REF_SECRET when scaling out.
    refSecret: e.PRODUCT_REF_SECRET ?? randomBytes(32).toString('base64url'),
    timeoutMs: e.SHUKAL_API_TIMEOUT_MS,
    compareTimeoutMs: e.SHUKAL_COMPARE_TIMEOUT_MS,
    rateLimitPerToken: e.RATE_LIMIT_PER_TOKEN,
    rateLimitPerAddress: e.RATE_LIMIT_PER_ADDRESS,
    publicMcp: e.PUBLIC_MCP_ENABLED && e.SHUKAL_FORWARD_SECRET !== undefined,
    rateLimitPublicPerAddress: e.RATE_LIMIT_PUBLIC_PER_ADDRESS,
    rateLimitPublicTotal: e.RATE_LIMIT_PUBLIC_TOTAL,
    forwardSecret: e.SHUKAL_FORWARD_SECRET,
    authorizationServer: e.AUTHORIZATION_SERVER_URL,
  };
}

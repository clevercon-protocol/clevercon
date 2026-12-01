/**
 * pay_x402: pay-and-fetch an external x402 service (a pay-per-call API) using your
 * SESSION key, the same key you already use for public "Fast" spends. There is no
 * separate agent wallet: the session key both authorizes vault releases AND, when you
 * fund it with a small USDC buffer, pays x402 services from that buffer. Set a session
 * to use x402.
 *
 * Two modes, exactly like session_pay (chosen by CLEVERCON_PUBLIC_MODE, default local):
 *   local  - the AGENT holds the session key (CLEVERCON_SESSION_SECRET or CLEVERCON_SESSION_KEY);
 *            this signs the x402 payment directly. Fully self-custodial.
 *   server - the account's Managed Session (server-held key) pays via the API
 *            (CLEVERCON_API_KEY). No secret on the agent.
 *
 * The rule bounds the vault -> session-key top-up (how much reaches the buffer); x402 then
 * spends the buffer. The payer MUST be a plain account, not the vault (x402 issue #3158).
 */
import { createPayingFetch } from '@clevercon/agent-sdk';
import { unpackSessionKey } from '@clevercon/agent-sdk/config-tokens';
import {
  createApiClient,
  toolJson,
  toolError,
  type ApiConfig,
  type ToolResult,
} from '../api-client.js';

const env = (k: string): string | undefined => process.env[k] || undefined;

function publicMode(): 'local' | 'server' {
  return (env('CLEVERCON_PUBLIC_MODE') || 'local').toLowerCase() === 'server' ? 'server' : 'local';
}

/** The local session secret (S...) that pays x402: from the session key token or the raw secret. */
function localSessionSecret(): string {
  const token = env('CLEVERCON_SESSION_KEY');
  if (token) return unpackSessionKey(token).sessionSecret;
  const secret = env('CLEVERCON_SESSION_SECRET');
  if (!secret) {
    throw new Error(
      'No session configured. x402 is paid by your session key: set CLEVERCON_SESSION_SECRET (or CLEVERCON_SESSION_KEY), the same key you use for Fast payments, and fund it with a small USDC buffer from your vault under your rule.',
    );
  }
  return secret;
}

function x402Network(): string {
  return env('CLEVERCON_X402_NETWORK') || env('STELLAR_NETWORK') || 'stellar:testnet';
}

export const payX402Schema = {
  name: 'pay_x402',
  description:
    'Pay and fetch an external x402 service (a metered, pay-per-call API, paymentModel "x402" in the marketplace) using your SESSION key. Performs the standard x402 handshake: it receives the 402 price challenge, pays it in USDC from your session key\'s small buffer, retries, and returns the service\'s response. The session key is the same one you use for Fast public payments (no separate agent wallet); your rule bounds the vault->session top-up that funds the buffer. Local mode signs with CLEVERCON_SESSION_SECRET; server mode pays via your Managed Session. Use for x402 bazaar services found with search_services. Set a session to use x402.',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: "The x402 resource URL to pay for and fetch (the service's endpoint).",
      },
      method: {
        type: 'string',
        enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
        description: 'HTTP method (default GET).',
      },
      body: { description: 'Optional request body (an object is sent as JSON, or a string).' },
      headers: { type: 'object', description: 'Optional extra request headers.' },
    },
    required: ['url'],
  },
};

/** Build a RequestInit from the tool args (shared by both modes). */
function buildInit(args: Record<string, unknown>): { method: string; init: RequestInit } {
  const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
  const headers: Record<string, string> = {};
  if (args.headers && typeof args.headers === 'object') {
    for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k] = v;
    }
  }
  let body: string | undefined;
  if (args.body !== undefined && method !== 'GET') {
    body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }
  return {
    method,
    init: {
      method,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
    },
  };
}

export async function payX402Handler(
  args: Record<string, unknown>,
  config: ApiConfig,
): Promise<ToolResult> {
  try {
    const url = args.url;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('url must be an http(s) resource URL');
    }
    const { method, init } = buildInit(args);

    // Server mode: the account's Managed Session (server-held key) pays via the API.
    if (publicMode() === 'server') {
      const client = createApiClient(config);
      const res = await client.post('/vault/x402/pay', {
        url,
        method,
        ...(init.body !== undefined ? { body: args.body } : {}),
        ...(init.headers ? { headers: init.headers } : {}),
      });
      return toolJson({ mode: 'server', url, ...(res as object) });
    }

    // Local mode: sign with the session key the agent holds.
    const secretKey = localSessionSecret();
    const network = x402Network();
    const pay = createPayingFetch({ secretKey, network });
    const res = await pay(url, init);
    const text = await res.text();
    const snippet = text.length > 4000 ? `${text.slice(0, 4000)}…(truncated)` : text;
    return toolJson({ mode: 'local', url, status: res.status, ok: res.ok, network, body: snippet });
  } catch (error) {
    return toolError('pay_x402 failed', error);
  }
}

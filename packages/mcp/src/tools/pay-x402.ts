/**
 * pay_x402: pay-and-fetch an external x402 service (a pay-per-call API) from the agent's
 * OWN Stellar key, the non-custodial way.
 *
 * The agent key (CLEVERCON_AGENT_SECRET, an S... secret you hold) holds a small USDC
 * buffer you funded from your vault under your rule. This runs the standard x402
 * handshake via the SDK's createPayingFetch: GET the resource, receive the 402 price
 * challenge, pay it from the agent key, retry, and return the result.
 *
 * Why the agent key and not the vault: the x402 `exact` scheme must be paid from a plain
 * ed25519 account; a Soroban contract (the vault) cannot sign it (x402-foundation/x402
 * issue #3158). The vault's job is to bound how much reaches this key, not to pay x402.
 */
import { createPayingFetch } from '@clevercon/agent-sdk';
import { toolJson, toolError, type ToolResult } from '../api-client.js';

const env = (k: string): string | undefined => process.env[k] || undefined;

export const payX402Schema = {
  name: 'pay_x402',
  description:
    'Pay and fetch an external x402 service (a metered, pay-per-call API, paymentModel "x402" in the marketplace) from your agent\'s OWN Stellar key. Performs the standard x402 handshake: it receives the 402 price challenge, pays it in USDC from your agent key, retries, and returns the service\'s response. Use for x402 bazaar services discovered via search_services. Requires CLEVERCON_AGENT_SECRET (your agent key secret, S...) holding a small USDC buffer you funded from your vault under your rule; your rule caps the exposure. The payer is your own key, never the vault.',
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

export async function payX402Handler(args: Record<string, unknown>): Promise<ToolResult> {
  try {
    const url = args.url;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error('url must be an http(s) resource URL');
    }
    const secretKey = env('CLEVERCON_AGENT_SECRET');
    if (!secretKey) {
      throw new Error(
        "CLEVERCON_AGENT_SECRET is not set. This is your agent's own Stellar key (S...) that holds a small x402 buffer. Fund that key from your vault under your rule, then set its secret here.",
      );
    }
    const network = env('CLEVERCON_X402_NETWORK') || env('STELLAR_NETWORK') || 'stellar:testnet';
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
    const init: RequestInit = {
      method,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
    };

    const pay = createPayingFetch({ secretKey, network });
    const res = await pay(url, init);
    const text = await res.text();
    const snippet = text.length > 4000 ? `${text.slice(0, 4000)}…(truncated)` : text;
    return toolJson({ url, status: res.status, ok: res.ok, network, body: snippet });
  } catch (error) {
    return toolError('pay_x402 failed', error);
  }
}

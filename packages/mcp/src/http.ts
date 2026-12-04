/**
 * Hosted (remote) CleverCon MCP server for the public SERVER lane.
 *
 * This is the "connect by URL, no install" entry: an MCP client points at this
 * server's `/mcp` endpoint and authenticates with a scoped API key (the same
 * `cc_<prefix>.<secret>` minted in the dapp Developer console). Every spend goes
 * through the account's Managed Session via the API, bounded on-chain, so the
 * hosted server never holds a key that can move funds outside the user's rule.
 *
 * The private, zero-knowledge lane (`disburse_private`) is deliberately NOT here: it
 * needs a local policy key and client-side proving, so it stays on the local stdio
 * server (`npx -y @clevercon/mcp`). See README "Hosted server".
 *
 * Transport: MCP Streamable HTTP, stateless (a fresh server per request). The API
 * key is read from the request on every call, so no session store is needed.
 */
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from './server.js';
import type { ApiConfig } from './api-client.js';

// The hosted server is inherently the SERVER lane: the tools that branch on mode
// (session_pay, pay_x402) must use the API path, not a local key. Set before any
// request is handled; the handlers read it lazily per call.
process.env.CLEVERCON_PUBLIC_MODE = 'server';

const API_URL = process.env.CLEVERCON_API_URL || 'https://cleverconapi-production.up.railway.app';
const PORT = Number(process.env.PORT || 8080);
const MAX_BODY = 4_000_000;

/**
 * Pull the scoped API key from the request. A header is preferred
 * (`Authorization: Bearer cc_...` or `x-clevercon-api-key`), but we also accept it as a
 * URL query param (`?key=cc_...`) for clients that connect by URL only and cannot set a
 * header, such as the Claude mobile app's custom connector. The key is bounded + revocable,
 * but a URL can be logged, so prefer the header where the client allows it.
 */
function apiKeyFromReq(req: IncomingMessage): string | undefined {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && /^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim();
  }
  const h = req.headers['x-clevercon-api-key'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  if (Array.isArray(h) && h[0]) return String(h[0]).trim();
  const qs = (req.url || '').split('?')[1];
  if (qs) {
    const p = new URLSearchParams(qs);
    const k = p.get('key') || p.get('apiKey') || p.get('api_key');
    if (k && k.trim()) return k.trim();
  }
  return undefined;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const rpcError = (message: string, code = -32000) => ({
  jsonrpc: '2.0' as const,
  error: { code, message },
  id: null,
});

const server = createHttpServer((req, res) => {
  void handle(req, res).catch((e) => {
    if (!res.headersSent) {
      sendJson(res, 500, rpcError(`Internal error: ${(e as Error).message}`, -32603));
    }
  });
});

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url || '').split('?')[0];

  if (req.method === 'GET' && (path === '/health' || path === '/')) {
    sendJson(res, 200, {
      ok: true,
      service: 'clevercon-mcp-http',
      lane: 'server',
      transport: 'streamable-http',
      connect: 'POST /mcp with Authorization: Bearer cc_<prefix>.<secret>',
    });
    return;
  }

  if (path !== '/mcp') {
    sendJson(res, 404, rpcError('Not found. The MCP endpoint is POST /mcp.'));
    return;
  }

  // Stateless: there is no server-initiated stream or session to resume or delete.
  if (req.method === 'GET' || req.method === 'DELETE') {
    res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
    res.end(JSON.stringify(rpcError('Method not allowed. POST JSON-RPC to /mcp.')));
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, rpcError('Method not allowed'));
    return;
  }

  const apiKey = apiKeyFromReq(req);
  if (!apiKey) {
    sendJson(
      res,
      401,
      rpcError(
        'Missing API key. Send "Authorization: Bearer cc_<prefix>.<secret>" (mint one in the dapp Developer console).',
        -32001,
      ),
    );
    return;
  }

  let body: unknown;
  try {
    body = await readBody(req);
  } catch (e) {
    sendJson(res, 400, rpcError((e as Error).message));
    return;
  }

  const config: ApiConfig = { api_url: API_URL, api_key: apiKey };
  const mcp = buildServer(config, { remote: true });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close();
    void mcp.close();
  });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
}

server.listen(PORT, () => {
  console.error(`CleverCon hosted MCP (server lane) listening on :${PORT} -> POST /mcp`);
});

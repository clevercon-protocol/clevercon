/**
 * x402 Bazaar ingest (shared by the API admin trigger and the worker cron).
 *
 * The Bazaar is the open x402 discovery layer: a facilitator exposes
 * `GET /discovery/resources`, a catalog of x402-payable HTTP endpoints. We map each
 * resource into a CleverCon Service (source="x402-bazaar", no owner, metered/x402) so an
 * agent can discover and hire it alongside native services, bounded by the buyer's rule.
 *
 * Discovery and settlement are decoupled: this only READS a catalog and upserts rows.
 * Paying an ingested service is a separate path (agent-key mode); the payment requirement
 * we need for that is stored verbatim on `Service.x402`.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

const STELLAR_ADDR = /^G[A-Z2-7]{55}$/;
// USDC on Soroban has 7 decimals; a best-effort for the DISPLAY price only. The exact
// atomic amount is kept in `x402.maxAmountRequired` and is what the pay path uses.
const DISPLAY_DECIMALS = 1e7;

/** One x402 payment option a resource accepts (we keep the raw values for paying).
 *  The price field is `maxAmountRequired` in the x402 spec, but live facilitators also
 *  use `amount` (e.g. rail402), so we read either. */
export interface BazaarAccept {
  scheme?: string;
  network?: string;
  asset?: string;
  maxAmountRequired?: string | number;
  amount?: string | number;
  payTo?: string;
}

/** A discovery resource as returned by a facilitator's /discovery/resources (defensive). */
export interface BazaarResource {
  resource?: string;
  type?: string;
  x402Version?: number;
  accepts?: BazaarAccept[];
  metadata?: { name?: string; description?: string; category?: string } & Record<string, unknown>;
  name?: string;
  description?: string;
}

export interface MappedBazaarService {
  agentId: string;
  name: string;
  description: string;
  category: string;
  pricePerCall: number;
  stellarAddress: string;
  endpoint: string;
  x402: {
    facilitator: string;
    resource: string;
    scheme: string;
    network: string;
    asset: string;
    maxAmountRequired: string;
    payTo: string;
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A human label for a resource that has no metadata name: "host/path" (e.g.
 *  "demo.rail402.dev/weather"), so the capability is legible and sibling endpoints on
 *  the same host do not all collapse to one indistinguishable name. */
function labelOf(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '');
    return path && path !== '/' ? `${u.host}${path}` : u.host;
  } catch {
    return url;
  }
}

/**
 * Map one Bazaar resource to a CleverCon service, or null if it is not a usable Stellar
 * x402 endpoint (no https resource, no Stellar `accepts` entry, no valid payTo, no price).
 */
export function mapBazaarResource(
  r: BazaarResource,
  facilitator: string,
  opts: { network?: string } = {},
): MappedBazaarService | null {
  const resource = typeof r.resource === 'string' ? r.resource.trim() : '';
  if (!/^https?:\/\//i.test(resource)) return null;

  const accepts = Array.isArray(r.accepts) ? r.accepts : [];
  const want = (opts.network ?? '').toLowerCase();
  const net = (a: BazaarAccept) => String(a?.network ?? '').toLowerCase();
  // When a target network is configured, require an accept on EXACTLY that network (so a
  // testnet deploy never lists a mainnet-payee service it could not pay). Only when no
  // network is configured do we take any Stellar accept.
  const pick = want
    ? accepts.find((a) => net(a) === want)
    : accepts.find((a) => net(a).startsWith('stellar'));
  if (!pick) return null;

  const payTo = typeof pick.payTo === 'string' ? pick.payTo.trim() : '';
  if (!STELLAR_ADDR.test(payTo)) return null;

  const atomic = String(pick.maxAmountRequired ?? pick.amount ?? '');
  const amt = Number(atomic);
  if (!Number.isFinite(amt) || amt <= 0) return null;
  const pricePerCall = Math.round((amt / DISPLAY_DECIMALS) * DISPLAY_DECIMALS) / DISPLAY_DECIMALS;

  const name = String(r.metadata?.name ?? r.name ?? labelOf(resource)).slice(0, 120);
  const description = String(
    r.metadata?.description ?? r.description ?? `External x402 service at ${hostOf(resource)}`,
  ).slice(0, 500);
  const category = String(r.metadata?.category ?? 'x402').slice(0, 60);
  const agentId = 'x402:' + createHash('sha1').update(resource).digest('hex').slice(0, 40);

  return {
    agentId,
    name,
    description,
    category,
    pricePerCall,
    stellarAddress: payTo,
    endpoint: resource,
    x402: {
      facilitator,
      resource,
      scheme: String(pick.scheme ?? 'exact'),
      network: String(pick.network ?? ''),
      asset: String(pick.asset ?? ''),
      maxAmountRequired: atomic,
      payTo,
    },
  };
}

/** Pull the resource array out of whatever envelope the facilitator returns. Facilitators
 *  differ (some return a bare array, some { items }, { resources }, or { data }); as a last
 *  resort we take the first array-of-objects property that looks like resources. */
function extractResources(body: unknown): BazaarResource[] {
  if (Array.isArray(body)) return body as BazaarResource[];
  if (!body || typeof body !== 'object') return [];
  const b = body as Record<string, unknown>;
  for (const v of [b.items, b.resources, b.data])
    if (Array.isArray(v)) return v as BazaarResource[];
  for (const v of Object.values(b)) {
    if (Array.isArray(v) && v.some((x) => x && typeof x === 'object' && 'resource' in x)) {
      return v as BazaarResource[];
    }
  }
  return [];
}

export interface BazaarSyncOptions {
  facilitator: string;
  network?: string;
  /** Max resources to ingest in one run (bounds a huge catalog). */
  limit?: number;
  fetchImpl?: typeof fetch;
}

export interface BazaarSyncResult {
  configured: boolean;
  facilitator: string;
  fetched: number;
  upserted: number;
  deactivated: number;
  error?: string;
}

/**
 * Fetch a facilitator's Bazaar catalog and upsert the usable Stellar x402 resources as
 * services (source="x402-bazaar"). Idempotent (upsert by agentId); any ingested service
 * no longer in the catalog is set INACTIVE (dropped from the directory, never deleted, so
 * history and FKs are preserved). A no-op when no facilitator is configured.
 */
export async function syncBazaar(
  prisma: PrismaClient,
  opts: BazaarSyncOptions,
): Promise<BazaarSyncResult> {
  const facilitator = (opts.facilitator ?? '').trim().replace(/\/+$/, '');
  if (!facilitator) {
    return { configured: false, facilitator: '', fetched: 0, upserted: 0, deactivated: 0 };
  }
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `${facilitator}/discovery/resources?limit=${limit}`;

  let resources: BazaarResource[];
  try {
    const res = await doFetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return {
        configured: true,
        facilitator,
        fetched: 0,
        upserted: 0,
        deactivated: 0,
        error: `facilitator ${res.status}`,
      };
    }
    resources = extractResources(await res.json()).slice(0, limit);
  } catch (err) {
    return {
      configured: true,
      facilitator,
      fetched: 0,
      upserted: 0,
      deactivated: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const seen = new Set<string>();
  let upserted = 0;
  for (const r of resources) {
    const m = mapBazaarResource(r, facilitator, { network: opts.network });
    if (!m || seen.has(m.agentId)) continue;
    seen.add(m.agentId);
    const common = {
      name: m.name,
      description: m.description,
      category: m.category,
      pricePerCall: m.pricePerCall,
      endpoint: m.endpoint,
      stellarAddress: m.stellarAddress,
      x402: m.x402 as unknown as object,
    };
    try {
      await prisma.service.upsert({
        where: { agentId: m.agentId },
        create: {
          agentId: m.agentId,
          pricingModel: 'X402',
          interaction: 'metered',
          paymentModel: 'x402',
          tier: 'T1',
          source: 'x402-bazaar',
          status: 'ACTIVE',
          healthy: true,
          ...common,
          reputation: { create: {} },
        },
        // Only revive/refresh rows WE ingested; never overwrite a native listing that
        // happened to collide (agentId is namespaced with "x402:" so a clash is unlikely).
        update: { status: 'ACTIVE', healthy: true, source: 'x402-bazaar', ...common },
      });
      upserted++;
    } catch {
      // skip a single malformed row; never fail the whole sync
    }
  }

  // Deactivate ingested services that vanished from the catalog.
  let deactivated = 0;
  try {
    const stale = await prisma.service.updateMany({
      where: { source: 'x402-bazaar', status: 'ACTIVE', agentId: { notIn: [...seen] } },
      data: { status: 'INACTIVE' },
    });
    deactivated = stale.count;
  } catch {
    // best-effort pruning
  }

  return { configured: true, facilitator, fetched: resources.length, upserted, deactivated };
}

import { describe, it, expect, vi } from 'vitest';
import { mapBazaarResource, syncBazaar, type BazaarResource } from './bazaar.js';

const PAYEE = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA'; // valid Stellar addr

function resource(over: Partial<BazaarResource> = {}): BazaarResource {
  return {
    resource: 'https://api.example.com/price',
    type: 'http',
    x402Version: 1,
    accepts: [
      {
        scheme: 'exact',
        network: 'stellar:testnet',
        asset: 'USDC-...',
        maxAmountRequired: '1000000',
        payTo: PAYEE,
      },
    ],
    metadata: { name: 'Price Oracle', description: 'Spot prices', category: 'Data & Oracles' },
    ...over,
  };
}

describe('mapBazaarResource', () => {
  it('maps a usable Stellar x402 resource', () => {
    const m = mapBazaarResource(resource(), 'https://fac.example');
    expect(m).not.toBeNull();
    expect(m!.endpoint).toBe('https://api.example.com/price');
    expect(m!.stellarAddress).toBe(PAYEE);
    expect(m!.name).toBe('Price Oracle');
    expect(m!.category).toBe('Data & Oracles');
    // 1,000,000 atomic / 1e7 = 0.1 USDC (display); raw kept for the pay path.
    expect(m!.pricePerCall).toBeCloseTo(0.1, 7);
    expect(m!.x402.maxAmountRequired).toBe('1000000');
    expect(m!.x402.facilitator).toBe('https://fac.example');
    expect(m!.agentId.startsWith('x402:')).toBe(true);
  });

  it('gives a stable agentId for the same resource URL', () => {
    const a = mapBazaarResource(resource(), 'https://fac.example');
    const b = mapBazaarResource(resource({ metadata: { name: 'Renamed' } }), 'https://other');
    expect(a!.agentId).toBe(b!.agentId); // keyed on the resource URL only
  });

  it('rejects a non-Stellar resource', () => {
    const m = mapBazaarResource(
      resource({
        accepts: [{ scheme: 'exact', network: 'base', payTo: PAYEE, maxAmountRequired: '1' }],
      }),
      'f',
    );
    expect(m).toBeNull();
  });

  it('rejects a bad payTo or missing price', () => {
    expect(
      mapBazaarResource(
        resource({
          accepts: [{ network: 'stellar:testnet', payTo: 'nope', maxAmountRequired: '1' }],
        }),
        'f',
      ),
    ).toBeNull();
    expect(
      mapBazaarResource(
        resource({
          accepts: [{ network: 'stellar:testnet', payTo: PAYEE, maxAmountRequired: '0' }],
        }),
        'f',
      ),
    ).toBeNull();
  });

  it('rejects a non-http resource', () => {
    expect(mapBazaarResource(resource({ resource: 'ftp://x' }), 'f')).toBeNull();
  });

  it('reads the live `amount` field (not just the spec `maxAmountRequired`)', () => {
    // Shape observed from a live facilitator (rail402): price in `amount`, scheme "upto".
    const live = resource({
      accepts: [
        {
          scheme: 'upto',
          network: 'stellar:testnet',
          asset: 'CBIELTK6...',
          amount: '10000',
          payTo: PAYEE,
        },
      ],
    });
    const m = mapBazaarResource(live, 'f');
    expect(m).not.toBeNull();
    expect(m!.x402.maxAmountRequired).toBe('10000');
    expect(m!.pricePerCall).toBeCloseTo(0.001, 7);
    expect(m!.x402.scheme).toBe('upto');
  });

  it('picks the accept matching the configured network', () => {
    const multi = resource({
      accepts: [
        { network: 'stellar:pubnet', payTo: PAYEE, maxAmountRequired: '5' },
        { network: 'stellar:testnet', payTo: PAYEE, maxAmountRequired: '7' },
      ],
    });
    const m = mapBazaarResource(multi, 'f', { network: 'stellar:testnet' });
    expect(m!.x402.maxAmountRequired).toBe('7');
  });

  it('drops a resource with no accept on the configured network (no mainnet fallback)', () => {
    const pubnetOnly = resource({
      accepts: [{ network: 'stellar:pubnet', payTo: PAYEE, maxAmountRequired: '5' }],
    });
    expect(mapBazaarResource(pubnetOnly, 'f', { network: 'stellar:testnet' })).toBeNull();
    // With no configured network, any Stellar accept is allowed.
    expect(mapBazaarResource(pubnetOnly, 'f')).not.toBeNull();
  });
});

/** A minimal prisma stub recording upsert + updateMany calls. */
function fakePrisma() {
  const upserts: unknown[] = [];
  const updateMany = vi.fn(async () => ({ count: 2 }));
  const prisma = {
    service: {
      upsert: vi.fn(async (args: unknown) => {
        upserts.push(args);
        return {};
      }),
      updateMany,
    },
  };
  return { prisma, upserts, updateMany };
}

describe('syncBazaar', () => {
  it('is a no-op when no facilitator is configured', async () => {
    const { prisma } = fakePrisma();
    const res = await syncBazaar(prisma as never, { facilitator: '' });
    expect(res.configured).toBe(false);
    expect(res.upserted).toBe(0);
  });

  it('upserts usable resources and prunes the rest', async () => {
    const { prisma, upserts, updateMany } = fakePrisma();
    const body = {
      items: [
        resource({ resource: 'https://a.example/x' }),
        resource({ resource: 'https://b.example/y' }),
        resource({ resource: 'ftp://bad', accepts: [] }), // dropped
      ],
    };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    const res = await syncBazaar(prisma as never, {
      facilitator: 'https://fac.example/',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.configured).toBe(true);
    expect(res.upserted).toBe(2);
    expect(upserts).toHaveLength(2);
    // Prune call carries the seen agentIds to EXCLUDE from deactivation.
    const where = (updateMany.mock.calls[0][0] as { where: { agentId: { notIn: string[] } } })
      .where;
    expect(where.agentId.notIn).toHaveLength(2);
    expect(res.deactivated).toBe(2);
  });

  it('returns an error (and upserts nothing) on a non-2xx facilitator', async () => {
    const { prisma } = fakePrisma();
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 503 }));
    const res = await syncBazaar(prisma as never, {
      facilitator: 'https://fac.example',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.upserted).toBe(0);
    expect(res.error).toMatch(/503/);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { AgentService } from './agent.service.js';

type Ctor = ConstructorParameters<typeof AgentService>;

function makeService(available: number) {
  const prisma = {
    service: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
  } as unknown as Ctor[0];
  const vault = { getForUser: vi.fn(async () => ({ available })) } as unknown as Ctor[1];
  const policies = { list: vi.fn(async () => ({ items: [] })) } as unknown as Ctor[2];
  return new AgentService(prisma, vault, policies);
}

const G = () => Keypair.random().publicKey();

describe('AgentService (fallback, no API key)', () => {
  beforeEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });
  afterEach(() => vi.restoreAllMocks());

  it('extractMilestones falls back to one milestone when no LLM is configured', async () => {
    const svc = makeService(10);
    const ms = await svc.extractMilestones('write a research report', 'Report service', 0.05);
    expect(ms).toHaveLength(1);
    expect(ms[0].title).toBe('Report service');
    expect(ms[0].criteria).toContain('research report');
  });

  it('parses a direct payment with a valid address', async () => {
    const svc = makeService(10);
    const payee = G();
    const plan = await svc.plan('u1', `pay 5 to ${payee} for design`);
    expect(plan.kind).toBe('pay');
    expect(plan.source).toBe('fallback');
    expect(plan.lines).toHaveLength(1);
    expect(plan.lines[0]).toMatchObject({ payee, amount: 5, reason: 'design' });
    expect(plan.warnings).toHaveLength(0);
  });

  it('warns when the amount exceeds available budget', async () => {
    const svc = makeService(2);
    const plan = await svc.plan('u1', `send 5 usdc to ${G()}`);
    expect(plan.kind).toBe('pay');
    expect(plan.warnings.join(' ')).toMatch(/available/i);
  });

  it('returns none for a non-address recipient (never invents one)', async () => {
    const svc = makeService(10);
    const plan = await svc.plan('u1', 'pay 5 to Alice');
    expect(plan.kind).toBe('none');
    expect(plan.lines).toHaveLength(0);
  });

  it('returns none for a non-spending instruction when no x402 service fits', async () => {
    const svc = makeService(10);
    const plan = await svc.plan('u1', "what's the weather today?");
    expect(plan.kind).toBe('none');
  });

  it('safety net: an info request maps to a listed x402 service even when the planner picks none', async () => {
    const prisma = {
      service: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [
          {
            id: 'w1',
            name: 'demo.rail402.dev/weather',
            pricePerCall: 0.001,
            endpoint: 'https://demo.rail402.dev/weather',
            x402: {},
          },
        ]),
      },
    } as unknown as Ctor[0];
    const vault = { getForUser: vi.fn(async () => ({ available: 10 })) } as unknown as Ctor[1];
    const policies = { list: vi.fn(async () => ({ items: [] })) } as unknown as Ctor[2];
    const svc = new AgentService(prisma, vault, policies);
    const plan = await svc.plan('u1', "what's the weather in Abuja?");
    expect(plan.kind).toBe('x402');
    expect(plan.service?.id).toBe('w1');
    expect(plan.x402).toEqual({ url: 'https://demo.rail402.dev/weather', method: 'GET' });
  });

  it('safety net does not fire on a generic path segment (no false positive)', async () => {
    const prisma = {
      service: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [
          {
            id: 'a1',
            name: 'host/api/v1',
            pricePerCall: 0.01,
            endpoint: 'https://host.example/api/v1',
            x402: {},
          },
        ]),
      },
    } as unknown as Ctor[0];
    const vault = { getForUser: vi.fn(async () => ({ available: 10 })) } as unknown as Ctor[1];
    const policies = { list: vi.fn(async () => ({ items: [] })) } as unknown as Ctor[2];
    const svc = new AgentService(prisma, vault, policies);
    const plan = await svc.plan('u1', 'please use the api for me');
    expect(plan.kind).toBe('none');
  });

  it('returns none for an empty instruction', async () => {
    const svc = makeService(10);
    const plan = await svc.plan('u1', '   ');
    expect(plan.kind).toBe('none');
  });
});

describe('AgentService x402 lane (validate)', () => {
  // validate() is the trusted re-check of a model proposal; the x402 kind only comes from
  // the LLM path, so drive validate directly with a mocked x402 service row.
  type Validate = (
    raw: unknown,
    source: string,
    available: number,
    hasAttachment: boolean,
    allowed: unknown[],
  ) => Promise<{
    kind: string;
    service: { id: string; name: string; pricePerCall: number } | null;
    budget: number;
    x402?: { url: string; method: string };
    input?: Record<string, unknown>;
  }>;

  function makeWithX402(row: unknown) {
    const prisma = {
      service: { findFirst: vi.fn(async () => row), findMany: vi.fn(async () => []) },
    } as unknown as Ctor[0];
    const vault = { getForUser: vi.fn(async () => ({ available: 10 })) } as unknown as Ctor[1];
    const policies = { list: vi.fn(async () => ({ items: [] })) } as unknown as Ctor[2];
    return new AgentService(prisma, vault, policies);
  }

  const rawX402 = (serviceParams: Record<string, unknown> = {}) => ({
    kind: 'x402',
    lines: [],
    serviceQuery: 'weather',
    functionKey: '',
    budget: 0,
    rationale: '',
    serviceParams,
  });

  it('resolves a pay-per-call service into an x402 plan with endpoint + method + params', async () => {
    const endpoint = 'https://weather.example/v1/current';
    const svc = makeWithX402({
      id: 'svc1',
      name: 'Weather API',
      pricePerCall: 0.01,
      endpoint,
      x402: { method: 'get' },
    });
    const plan = await (svc as unknown as { validate: Validate }).validate(
      rawX402({ city: 'Abuja' }),
      'llm',
      10,
      false,
      [],
    );
    expect(plan.kind).toBe('x402');
    expect(plan.service).toMatchObject({ id: 'svc1', name: 'Weather API', pricePerCall: 0.01 });
    expect(plan.x402).toEqual({ url: endpoint, method: 'GET' });
    expect(plan.budget).toBe(0.01);
    expect(plan.input).toEqual({ city: 'Abuja' });
  });

  it('defaults the method to GET when the service stores none', async () => {
    const svc = makeWithX402({
      id: 'svc2',
      name: 'Price Feed',
      pricePerCall: 0.005,
      endpoint: 'https://prices.example/btc',
      x402: {},
    });
    const plan = await (svc as unknown as { validate: Validate }).validate(
      rawX402(),
      'llm',
      10,
      false,
      [],
    );
    expect(plan.x402?.method).toBe('GET');
  });

  it('falls through to a native hire when the model mislabels a native service as x402', async () => {
    // The GitHub tool is a native escrow service; the model tagged the request "x402".
    // No x402 service matches, so validate must fall through and hire the native service.
    const github = {
      id: 'gh1',
      name: 'GitHub Tool',
      pricePerCall: 0.2,
      attachmentsIn: null,
      functions: [],
    };
    const prisma = {
      service: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [github]),
      },
    } as unknown as Ctor[0];
    const vault = { getForUser: vi.fn(async () => ({ available: 10 })) } as unknown as Ctor[1];
    const policies = { list: vi.fn(async () => ({ items: [] })) } as unknown as Ctor[2];
    const svc = new AgentService(prisma, vault, policies);
    const plan = await (svc as unknown as { validate: Validate }).validate(
      {
        kind: 'x402',
        lines: [],
        serviceQuery: 'github',
        functionKey: '',
        budget: 0,
        rationale: 'Call the GitHub Tool',
        serviceParams: {},
      },
      'llm',
      10,
      false,
      [],
    );
    expect(plan.kind).toBe('hire');
    expect(plan.service?.id).toBe('gh1');
    expect(plan.x402).toBeUndefined();
  });

  it('returns none when no x402 service matches', async () => {
    const svc = makeWithX402(null);
    const plan = await (svc as unknown as { validate: Validate }).validate(
      rawX402(),
      'llm',
      10,
      false,
      [],
    );
    expect(plan.kind).toBe('none');
    expect(plan.service).toBeNull();
  });
});

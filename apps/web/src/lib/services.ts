import { isDemo } from '../config';
import { apiFetch, apiPost } from './api';
import { demoServices } from './demo';

/** Settlement-gated trust tier, earned by real on-chain settled jobs. */
export type TrustTier = 'new' | 'active' | 'trusted';

/** Verification tier: how a service's delivery is judged before it is paid. */
export type Tier = 'T1' | 'T2' | 'T3';

/** Who lists a service: an organization or an individual provider's profile. */
export interface Owner {
  type: 'org' | 'user';
  id: string;
  handle: string | null;
  name: string;
  verified: boolean;
  links?: Record<string, string> | null;
}

export interface Verification {
  method: string;
}

/** Declared requirement for input files a service needs to be hired. */
export interface AttachmentSpec {
  required?: boolean;
  accept?: string[];
  maxSizeBytes?: number;
  maxCount?: number;
}

/** A usage requirement the buyer must satisfy before hiring (auth/install/key/info). */
export interface Prerequisite {
  kind: 'info' | 'apiKey' | 'install' | 'oauth';
  key: string;
  label: string;
  instructions: string;
  url?: string;
  secret?: boolean;
}

/** How a single function is billed. */
export type PricingKind = 'free' | 'per_call' | 'per_usage' | 'subscription';
export interface FunctionPricing {
  model: PricingKind;
  amount?: number;
  currency?: 'USDC';
  unit?: string;
  period?: 'day' | 'week' | 'month';
}

/** One callable operation of a service, with its own io, requirements, and pricing. */
export interface ServiceFunction {
  key: string;
  label: string;
  description?: string;
  input?: JsonSchema | null;
  output?: JsonSchema | null;
  requires?: string[];
  pricing: FunctionPricing;
  tier?: Tier;
  verification?: Verification | null;
  interaction?: string | null;
}

/** Public contact and identity links for a service and its owner. */
export interface ContactLinks {
  website?: string;
  docs?: string;
  support?: string;
  github?: string;
  x?: string;
  discord?: string;
}

/** The x402 payment requirement an external bazaar service declares. */
export interface X402Info {
  facilitator: string;
  resource: string;
  scheme: string;
  network: string;
  asset: string;
  maxAmountRequired: string;
  payTo: string;
}

/** A human label for a function's pricing, e.g. "Free", "$0.02 / call", "$5 / month". */
export function pricingLabel(p?: FunctionPricing | null): string {
  if (!p || p.model === 'free') return 'Free';
  const amt = p.amount ?? 0;
  const money = `$${amt}`;
  switch (p.model) {
    case 'per_call':
      return `${money} / call`;
    case 'per_usage':
      return `${money} / ${p.unit || 'unit'}`;
    case 'subscription':
      return `${money} / ${p.period || 'month'}`;
    default:
      return money;
  }
}

export interface Service {
  id: string;
  name: string;
  description: string;
  category: string | null;
  pricePerCall: number;
  rating: number;
  provider: string;
  /** Trust earned by real on-chain settlements (anti-spam, our discovery primitive). */
  trust: TrustTier;
  /** Count of real settled jobs behind the trust tier. */
  settlements: number;
  /** Average buyer rating (1-5) from settled-hire reviews, and how many back it. */
  avgRating?: number;
  reviewCount?: number;
  /** Curated: a service we vouch for. */
  verified: boolean;
  /** External x402 service ingested from a Bazaar facilitator (not a native provider). */
  external?: boolean;
  /** The x402 payment requirement for an external service (facilitator, payTo, price). */
  x402?: X402Info | null;
  /** How the service charges: x402 one-shot or MPP metered. */
  pricingModel: string;
  /** Verification tier (T1 trustless / T2 attestable / T3 human). */
  tier: Tier;
  /** How delivery is verified, when declared. */
  verification: Verification | null;
  /** Interaction shape: sync (default) | async | human | metered. */
  interaction?: string | null;
  /** Payment model: escrow (default) | x402 | mpp-session | subscription. */
  paymentModel?: string | null;
  /** Required input files, when the service needs an attachment to be hired. */
  attachmentsIn?: AttachmentSpec | null;
  /** Requirement catalog (every requirement any function may need); gated per function. */
  prerequisites?: Prerequisite[] | null;
  /** The callable functions, each with its own io, requirements, and pricing. */
  functions?: ServiceFunction[] | null;
  /** Who listed this and how to reach them (website, docs, support, socials). */
  contactLinks?: ContactLinks | null;
  /** The owner behind the service (org or provider), for attribution + the tick. */
  owner?: Owner | null;
  /** System-managed endpoint health (auto-recovering); false = temporarily unavailable. */
  healthy?: boolean;
}

interface ApiService {
  id: string;
  name: string;
  description: string;
  category: string | null;
  pricePerCall: number;
  pricingModel: string;
  trust?: TrustTier;
  settlements?: number;
  avgRating?: number;
  reviewCount?: number;
  verified?: boolean;
  external?: boolean;
  x402?: X402Info | null;
  tier?: Tier;
  verification?: Verification | null;
  interaction?: string | null;
  paymentModel?: string | null;
  attachmentsIn?: AttachmentSpec | null;
  prerequisites?: Prerequisite[] | null;
  functions?: ServiceFunction[] | null;
  contactLinks?: ContactLinks | null;
  owner?: Owner | null;
  healthy?: boolean;
  reputation: { score: number } | null;
}

/** Short label for a verification tier. */
export function tierLabel(tier: Tier): string {
  return tier === 'T1' ? 'Verifiable' : tier === 'T2' ? 'Attestable' : 'Human';
}

/** Badge label for a payment model (null = escrow, the default, needs no badge). */
export function paymentModelLabel(pm?: string | null): string | null {
  switch (pm) {
    case 'x402':
      return 'Pay-per-call (x402)';
    case 'mpp-session':
      return 'Streaming (MPP session)';
    case 'subscription':
      return 'Subscription';
    default:
      return null;
  }
}

/** Badge label for an interaction shape (null = sync, the default, needs no badge). */
export function interactionLabel(i?: string | null): string | null {
  switch (i) {
    case 'async':
      return 'Long-running';
    case 'human':
      return 'Human-in-the-loop';
    case 'metered':
      return 'Metered';
    default:
      return null;
  }
}

/**
 * A metered service (per-call / streaming / subscription) is paid directly by the
 * agent from its own wallet, NOT escrowed via a vault hire, so the escrow hire flow
 * does not apply to it.
 */
export function isMetered(s: {
  interaction?: string | null;
  paymentModel?: string | null;
}): boolean {
  return s.interaction === 'metered' || (!!s.paymentModel && s.paymentModel !== 'escrow');
}

/** Plain-language explanation of how a service's delivery is judged before payment. */
export function verificationBlurb(tier: Tier, v: Verification | null): string {
  if (tier === 'T1') {
    switch (v?.method) {
      case 'onchain':
        return 'Trustless: the result is re-derived and checked on-chain before you pay.';
      case 'content-hash':
        return 'Trustless: the result must match the requested content hash before you pay.';
      case 'signature':
        return 'Signed by the provider and verified before you pay.';
      case 'witness':
        return 'Trustless: the result carries a proof your agent re-checks before you pay.';
      default:
        return 'Trustless: the result is verified before you pay.';
    }
  }
  if (tier === 'T2')
    return 'Attestable: checked against the declared result shape, with a dispute window if contested.';
  return 'Human: released on your approval or a milestone.';
}

export type ServiceSort = 'trust' | 'recent' | 'rating' | 'price_asc' | 'price_desc';

export interface ServiceQuery {
  q?: string;
  category?: string;
  tier?: Tier | 'All';
  /** Filter by payment model; 'All' (or omitted) means any. */
  paymentModel?: string;
  /** Filter by interaction shape; 'All' (or omitted) means any. */
  interaction?: string;
  /** Origin: 'native' CleverCon listings or 'x402' external bazaar ingests. */
  source?: 'native' | 'x402';
  sort?: ServiceSort;
  limit?: number;
  offset?: number;
}

export interface ServicePage {
  items: Service[];
  total: number;
}

function mapApiService(s: ApiService): Service {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    category: s.category,
    pricePerCall: s.pricePerCall,
    rating: s.reputation?.score ?? 0,
    avgRating: s.avgRating ?? 0,
    reviewCount: s.reviewCount ?? 0,
    provider: s.pricingModel === 'MPP' ? 'streaming' : 'per-call',
    trust: s.trust ?? 'new',
    settlements: s.settlements ?? 0,
    verified: !!s.verified,
    external: !!s.external,
    x402: s.x402 ?? null,
    pricingModel: s.pricingModel,
    tier: s.tier ?? 'T2',
    verification: s.verification ?? null,
    interaction: s.interaction ?? null,
    paymentModel: s.paymentModel ?? null,
    attachmentsIn: s.attachmentsIn ?? null,
    prerequisites: s.prerequisites ?? null,
    functions: s.functions ?? null,
    contactLinks: s.contactLinks ?? null,
    owner: s.owner ?? null,
    healthy: s.healthy ?? true,
  };
}

function sortClient(list: Service[], sort: ServiceSort): Service[] {
  const sorted = [...list];
  if (sort === 'trust') sorted.sort((a, b) => b.settlements - a.settlements || b.rating - a.rating);
  else if (sort === 'rating') sorted.sort((a, b) => b.rating - a.rating);
  else if (sort === 'price_asc') sorted.sort((a, b) => a.pricePerCall - b.pricePerCall);
  else if (sort === 'price_desc') sorted.sort((a, b) => b.pricePerCall - a.pricePerCall);
  // 'recent' keeps the source order.
  return sorted;
}

/**
 * Marketplace services with server-side search/filter/sort/pagination (so paging
 * is correct against the full set). Demo mode applies the same operations to the
 * demo list client-side so the UI behaves identically.
 */
export async function getServices(params: ServiceQuery = {}): Promise<ServicePage> {
  const {
    q = '',
    category,
    tier,
    paymentModel,
    interaction,
    source,
    sort = 'trust',
    limit = 12,
    offset = 0,
  } = params;
  if (isDemo()) {
    // The backendless demo has no external x402 listings; its services are native.
    if (source === 'x402') return { items: [], total: 0 };
    let list: Service[] = demoServices.map((d) => ({
      id: d.id,
      name: d.name,
      description: d.description,
      category: d.category,
      pricePerCall: d.pricePerCall,
      rating: d.rating,
      provider: d.provider,
      trust: d.rating >= 4.5 ? 'trusted' : d.rating >= 3 ? 'active' : 'new',
      settlements: Math.round(d.rating * 7),
      verified: d.rating >= 4.7,
      pricingModel: d.provider === 'streaming' ? 'MPP' : 'X402',
      tier: d.rating >= 4.7 ? 'T1' : 'T2',
      verification: d.rating >= 4.7 ? { method: 'onchain' } : { method: 'attest' },
    }));
    if (category && category !== 'All') list = list.filter((s) => s.category === category);
    if (tier && tier !== 'All') list = list.filter((s) => s.tier === tier);
    if (q) {
      const t = q.toLowerCase();
      list = list.filter(
        (s) => s.name.toLowerCase().includes(t) || s.description.toLowerCase().includes(t),
      );
    }
    list = sortClient(list, sort);
    return { items: list.slice(offset, offset + limit), total: list.length };
  }
  const usp = new URLSearchParams();
  if (q) usp.set('q', q);
  if (category && category !== 'All') usp.set('category', category);
  if (tier && tier !== 'All') usp.set('tier', tier);
  if (paymentModel && paymentModel !== 'All') usp.set('paymentModel', paymentModel);
  if (interaction && interaction !== 'All') usp.set('interaction', interaction);
  if (source) usp.set('source', source);
  usp.set('sort', sort);
  usp.set('limit', String(limit));
  usp.set('offset', String(offset));
  const res = await apiFetch<{ items: ApiService[]; total: number }>(`/services?${usp.toString()}`);
  return { items: res.items.map(mapApiService), total: res.total };
}

export interface JsonSchema {
  type?: string;
  required?: string[];
  properties?: Record<string, { type?: string; description?: string }>;
}

export interface ServiceDetail extends Service {
  capabilities: string[];
  pricingModel: string;
  currency: string;
  endpoint: string;
  status: string;
  totalJobs: number;
  avgLatencyMs: number | null;
  // What a job takes, so the hire form can collect it.
  inputSchema: JsonSchema | null;
}

interface ApiServiceDetail extends ApiService {
  capabilities: string[];
  currency: string;
  endpoint: string;
  status: string;
  inputSchema?: JsonSchema | null;
  reputation: { score: number; totalJobs: number; avgLatencyMs: number } | null;
}

/** One service's detail: demo data in demo mode, the live API otherwise. */
export async function getService(id: string): Promise<ServiceDetail> {
  if (isDemo()) {
    const d = demoServices.find((s) => s.id === id) ?? demoServices[0];
    return {
      id,
      name: d.name,
      description: d.description,
      category: d.category,
      pricePerCall: d.pricePerCall,
      rating: d.rating,
      provider: d.provider,
      trust: 'trusted',
      settlements: 30,
      verified: true,
      tier: 'T1',
      verification: { method: 'onchain' },
      capabilities: ['demo-capability'],
      pricingModel: 'X402',
      currency: 'USDC',
      endpoint: 'https://demo.example.com',
      status: 'ACTIVE',
      totalJobs: 42,
      avgLatencyMs: 780,
      inputSchema: null,
    };
  }
  const s = await apiFetch<ApiServiceDetail>(`/services/${id}`);
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    category: s.category,
    pricePerCall: s.pricePerCall,
    rating: s.reputation?.score ?? 0,
    avgRating: s.avgRating ?? 0,
    reviewCount: s.reviewCount ?? 0,
    provider: s.pricingModel === 'MPP' ? 'streaming' : 'per-call',
    trust: s.trust ?? 'new',
    settlements: s.settlements ?? 0,
    verified: !!s.verified,
    external: !!s.external,
    x402: s.x402 ?? null,
    tier: s.tier ?? 'T2',
    verification: s.verification ?? null,
    interaction: s.interaction ?? null,
    paymentModel: s.paymentModel ?? null,
    attachmentsIn: s.attachmentsIn ?? null,
    prerequisites: s.prerequisites ?? null,
    functions: s.functions ?? null,
    contactLinks: s.contactLinks ?? null,
    owner: s.owner ?? null,
    healthy: s.healthy ?? true,
    capabilities: s.capabilities ?? [],
    pricingModel: s.pricingModel,
    currency: s.currency,
    endpoint: s.endpoint,
    status: s.status,
    totalJobs: s.reputation?.totalJobs ?? 0,
    avgLatencyMs: s.reputation?.avgLatencyMs ?? null,
    inputSchema: s.inputSchema ?? null,
  };
}

/** The public protocol fee in basis points (0 = none). For disclosure in the UI. */
export async function getPlatformFeeBps(): Promise<number> {
  if (isDemo()) return 0;
  try {
    const { bps } = await apiFetch<{ bps: number }>('/services/fee');
    return bps;
  } catch {
    return 0;
  }
}

export interface SetupRequirement {
  key: string;
  satisfied: boolean;
  /** Echoed non-secret value (never a secret); undefined if unset or secret. */
  value?: string;
}
export interface ServiceSetupStatus {
  prerequisites: Prerequisite[];
  requirements: SetupRequirement[];
}

/** The caller's setup status for a service's usage requirements. */
export async function getServiceSetup(serviceId: string): Promise<ServiceSetupStatus> {
  if (isDemo()) return { prerequisites: [], requirements: [] };
  return apiFetch<ServiceSetupStatus>(`/services/${serviceId}/setup`);
}

/** Save the caller's answers to a service's usage requirements (secrets are encrypted server-side). */
export async function saveServiceSetup(
  serviceId: string,
  values: Record<string, string>,
): Promise<ServiceSetupStatus> {
  return apiPost<ServiceSetupStatus>(`/services/${serviceId}/setup`, { values });
}

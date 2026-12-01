import { Injectable } from '@nestjs/common';
import { TaskStatus, PaymentMethod } from '@clevercon/db';
import { PrismaService } from '../prisma/prisma.service.js';

/** Host of a URL/address for a compact label, falling back to the raw value. */
function shortTo(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

export type ActivityKind =
  | 'task_created'
  | 'task_completed'
  | 'task_failed'
  | 'task_cancelled'
  | 'payment'
  | 'deposit'
  | 'withdraw';

const STROOPS_PER_USDC = 10_000_000;

export interface ActivityItem {
  id: string;
  kind: ActivityKind;
  title: string;
  detail?: string;
  amount?: number;
  asset?: string;
  status?: string;
  txHash?: string | null;
  taskId?: string;
  at: string; // ISO timestamp
}

const TERMINAL_KIND: Partial<Record<TaskStatus, ActivityKind>> = {
  [TaskStatus.COMPLETED]: 'task_completed',
  [TaskStatus.FAILED]: 'task_failed',
  [TaskStatus.CANCELLED]: 'task_cancelled',
};

@Injectable()
export class ActivityService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A buyer-scoped activity timeline: job lifecycle (created, and its terminal
   * outcome) plus payment events, merged and sorted newest-first. On-chain money
   * movements surface here once payments are recorded; until then it reflects job
   * activity, which is honest rather than fabricated.
   */
  async forUser(userId: string, limit = 50): Promise<ActivityItem[]> {
    const [tasks, payments] = await Promise.all([
      this.prisma.task.findMany({
        where: { buyerId: userId },
        orderBy: { updatedAt: 'desc' },
        take: limit,
        select: {
          id: true,
          title: true,
          status: true,
          budget: true,
          asset: true,
          createdAt: true,
          updatedAt: true,
          // The actual priced work, so the ledger shows the charge (sum of step prices)
          // rather than the reserved budget cap.
          steps: { select: { estimatedCost: true } },
        },
      }),
      this.prisma.payment.findMany({
        where: { task: { buyerId: userId } },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          amount: true,
          asset: true,
          status: true,
          txHash: true,
          taskId: true,
          createdAt: true,
          task: { select: { title: true } },
        },
      }),
    ]);

    const items: ActivityItem[] = [];
    for (const t of tasks) {
      // Show the actual price of the work (the sum of the step prices) when the task
      // has priced steps; fall back to the budget cap for a task with none yet.
      const stepTotal = (t.steps ?? []).reduce((sum, s) => sum + Number(s.estimatedCost), 0);
      items.push({
        id: `task-created-${t.id}`,
        kind: 'task_created',
        title: `Job created: ${t.title}`,
        amount: stepTotal > 0 ? stepTotal : Number(t.budget),
        asset: t.asset,
        taskId: t.id,
        at: t.createdAt.toISOString(),
      });
      const kind = TERMINAL_KIND[t.status];
      // Only emit an outcome event if the task actually reached a terminal state
      // (updatedAt differs from createdAt), so a fresh DRAFT does not double-log.
      if (kind && t.updatedAt.getTime() !== t.createdAt.getTime()) {
        items.push({
          id: `task-${t.status}-${t.id}`,
          kind,
          title: `Job ${t.status.toLowerCase()}: ${t.title}`,
          status: t.status,
          taskId: t.id,
          at: t.updatedAt.toISOString(),
        });
      }
    }
    for (const p of payments) {
      items.push({
        id: `payment-${p.id}`,
        kind: 'payment',
        title: `Payment ${p.status.toLowerCase()}`,
        detail: p.task?.title,
        amount: Number(p.amount),
        asset: p.asset,
        status: p.status,
        txHash: p.txHash,
        taskId: p.taskId ?? undefined,
        at: p.createdAt.toISOString(),
      });
    }

    // External x402 spends: actual USDC transfers from the account's session key (the
    // server-held Managed Session key) to a service, NOT a vault release. These have no
    // task, so they are fetched by the key's address and surfaced as their own line.
    // Best-effort: a lookup hiccup must never break the rest of the feed.
    try {
      const delegate = await this.prisma.agentDelegate.findUnique({
        where: { userId },
        select: { publicKey: true },
      });
      if (delegate) {
        const x402 = await this.prisma.payment.findMany({
          where: { fromAddress: delegate.publicKey, method: PaymentMethod.X402 },
          orderBy: { createdAt: 'desc' },
          take: limit,
          select: {
            id: true,
            amount: true,
            asset: true,
            status: true,
            toAddress: true,
            createdAt: true,
          },
        });
        for (const p of x402) {
          items.push({
            id: `x402-${p.id}`,
            kind: 'payment',
            title: 'x402 payment',
            detail: `to ${shortTo(p.toAddress)}`,
            amount: Number(p.amount),
            asset: p.asset,
            status: p.status,
            at: p.createdAt.toISOString(),
          });
        }
      }
    } catch {
      // ignore
    }

    // Vault money movements (deposit/withdraw) + keyless private payments, from the
    // on-chain event log, so the timeline reflects funding and private spend, not only
    // task spend. Best-effort: a lookup hiccup must never break the rest of the feed.
    // A hire settled keyless records a step Payment AND emits a keyless chain event for
    // the SAME tx, so drop the chain copy when a Payment already covers that tx hash.
    try {
      const paidTxHashes = new Set(payments.map((p) => p.txHash).filter((h): h is string => !!h));
      const movements = await this.vaultMovements(userId, limit);
      items.push(
        ...movements.filter(
          (m) => !(m.kind === 'payment' && m.txHash && paidTxHashes.has(m.txHash)),
        ),
      );
    } catch {
      // ignore
    }

    items.sort((a, b) => b.at.localeCompare(a.at));
    return items.slice(0, limit);
  }

  /**
   * The buyer's vault deposits/withdrawals, read from the indexed chain-event log
   * (topics[0] is the account, data.amount is in stroops). We scan a bounded recent
   * window and filter to the user's wallet addresses in memory; at higher volume
   * this should move to a per-address index or a dedicated ledger table.
   */
  private async vaultMovements(userId: string, limit: number): Promise<ActivityItem[]> {
    const wallets = await this.prisma.wallet.findMany({
      where: { userId },
      select: { address: true },
    });
    const addresses = new Set(wallets.map((w) => w.address));
    if (addresses.size === 0) return [];

    const events = await this.prisma.chainEvent.findMany({
      where: {
        type: {
          in: [
            'deposit_event',
            'withdraw_event',
            'release_proved_keyless_event',
            // Public-lane (Managed Session) spend. Without this a public payment is
            // on-chain and indexed but never surfaced in Activity, unlike a keyless one.
            'release_session_event',
          ],
        },
      },
      orderBy: { ledger: 'desc' },
      take: 400,
    });

    const out: ActivityItem[] = [];
    for (const e of events) {
      const p = e.payload as {
        topics?: unknown[];
        data?: { amount?: string; asset?: string } | null;
      } | null;
      // The owner is topics[0] for every type here: deposit/withdraw, a keyless
      // release ([user, commitment]), and a session release ([user, session, payee]).
      const account = typeof p?.topics?.[0] === 'string' ? (p.topics[0] as string) : '';
      if (!addresses.has(account)) continue;
      const raw = p?.data?.amount;
      const amount = raw != null ? Number(BigInt(raw)) / STROOPS_PER_USDC : undefined;
      if (e.type === 'release_proved_keyless_event' || e.type === 'release_session_event') {
        // A spend leaving the vault. Keyless keeps the rule private; a session spend is
        // the public lane. Both surface the amount + the on-chain tx (the receipt).
        const keyless = e.type === 'release_proved_keyless_event';
        out.push({
          id: `chain-${e.id}`,
          kind: 'payment',
          title: keyless ? 'Private payment sent' : 'Payment sent',
          detail: keyless ? 'keyless, rule kept private' : 'via your Managed Session',
          amount,
          asset: 'USDC',
          status: 'SETTLED',
          txHash: e.txHash,
          at: e.createdAt.toISOString(),
        });
      } else {
        const asset = typeof p?.topics?.[1] === 'string' ? (p.topics[1] as string) : undefined;
        const isDeposit = e.type === 'deposit_event';
        out.push({
          id: `chain-${e.id}`,
          kind: isDeposit ? 'deposit' : 'withdraw',
          title: isDeposit ? 'Deposited to vault' : 'Withdrew from vault',
          amount,
          asset,
          txHash: e.txHash,
          at: e.createdAt.toISOString(),
        });
      }
      if (out.length >= limit) break;
    }
    return out;
  }
}

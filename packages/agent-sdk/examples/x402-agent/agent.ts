/**
 * Session-key x402: ONE key both pulls bounded working capital from a CleverCon vault
 * AND pays external x402 services from that buffer. There is no separate agent wallet,
 * the session key you use for public Fast payments is the x402 payer.
 *
 * The vault owner registers this session key (allowlist incl. its own address) under a
 * rule; the agent holds the secret (self-custody). Both legs settle in the same USDC.
 *
 *   CLEVERCON_SESSION_SECRET=S...  ORACLE_URL=http://localhost:4001/query \
 *   npx tsx examples/x402-agent/agent.ts
 */
import {
  createSessionSpender,
  DEFAULT_TESTNET_VAULT_ID,
  DEFAULT_TESTNET_USDC_SAC,
} from '@clevercon/agent-sdk/sessions';
import { createPayingFetch } from '@clevercon/agent-sdk';

const SECRET = process.env.CLEVERCON_SESSION_SECRET;
const ORACLE_URL = process.env.ORACLE_URL ?? 'http://localhost:4001/query';
const NETWORK = process.env.STELLAR_NETWORK ?? 'stellar:testnet';

if (!SECRET) {
  console.error('Set CLEVERCON_SESSION_SECRET (S...), the session key the owner authorized.');
  process.exit(1);
}

async function main() {
  const spender = createSessionSpender({
    sessionSecret: SECRET!,
    vaultId: process.env.CLEVERCON_VAULT_ID ?? DEFAULT_TESTNET_VAULT_ID,
    usdcSac: process.env.CLEVERCON_USDC_SAC ?? DEFAULT_TESTNET_USDC_SAC,
    rpcUrl: process.env.STELLAR_RPC_URL,
  });
  console.log('session key:', spender.publicKey);

  // 1. Top up the session key's own buffer: release from the vault to itself, bounded
  //    on-chain by the rule (the allowlist must include this address).
  const topUp = await spender.pay(spender.publicKey, 0.1);
  console.log('top-up tx:', topUp.txHash);
  await new Promise((r) => setTimeout(r, 5_000));

  // 2. Pay an external x402 service from that buffer with the SAME key. Each 402
  //    challenge settles transparently.
  const pay = createPayingFetch({ secretKey: SECRET!, network: NETWORK });
  const res = await pay(ORACLE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'xlm price' }),
  });
  console.log('x402 service status:', res.status);
  console.log('x402 service data:', await res.text());
}

main().catch((e) => {
  console.error('agent failed:', e?.message ?? e);
  process.exit(1);
});

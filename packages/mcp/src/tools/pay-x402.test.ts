import { describe, it, expect, afterEach } from 'vitest';
import { payX402Handler } from './pay-x402.js';

const cfg = { api_url: 'https://api.test' };
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');

describe('pay_x402 handler guards', () => {
  afterEach(() => {
    delete process.env.CLEVERCON_SESSION_SECRET;
    delete process.env.CLEVERCON_SESSION_KEY;
    delete process.env.CLEVERCON_PUBLIC_MODE;
  });

  it('rejects a missing or non-http url', async () => {
    expect(text(await payX402Handler({}, cfg))).toMatch(/url must be/i);
    expect(text(await payX402Handler({ url: 'ftp://x' }, cfg))).toMatch(/url must be/i);
  });

  it('errors clearly when no session key is configured (local mode)', async () => {
    const r = await payX402Handler({ url: 'https://demo.rail402.dev/weather' }, cfg);
    expect(text(r)).toMatch(/session/i);
    expect(text(r)).toMatch(/CLEVERCON_SESSION_SECRET/);
    expect(text(r)).toMatch(/fund it with a small USDC buffer/i);
  });
});

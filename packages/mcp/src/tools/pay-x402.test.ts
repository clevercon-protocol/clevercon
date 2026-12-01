import { describe, it, expect, afterEach } from 'vitest';
import { payX402Handler } from './pay-x402.js';

const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');

describe('pay_x402 handler guards', () => {
  afterEach(() => {
    delete process.env.CLEVERCON_AGENT_SECRET;
  });

  it('rejects a missing or non-http url', async () => {
    expect(text(await payX402Handler({}))).toMatch(/url must be/i);
    expect(text(await payX402Handler({ url: 'ftp://x' }))).toMatch(/url must be/i);
  });

  it('errors clearly when the agent key secret is not configured', async () => {
    const r = await payX402Handler({ url: 'https://demo.rail402.dev/weather' });
    expect(text(r)).toMatch(/CLEVERCON_AGENT_SECRET/);
    expect(text(r)).toMatch(/fund that key from your vault/i);
  });
});

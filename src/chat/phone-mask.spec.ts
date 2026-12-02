import { maskPhoneNumbers } from './phone-mask.js';

describe('maskPhoneNumbers', () => {
  it.each([
    'كلمني 0551234567',
    'رقمي +966 55 123 4567',
    'واتساب ٠٥٥١٢٣٤٥٦٧',
    'call 055-123-4567',
    '٠٥٥ ١٢٣ ٤٥٦٧ بعد العصر',
    'رقمي 0 5 5 1 2 3 4 5 6 7',
  ])('masks %s', (text) => {
    const { text: out, masked } = maskPhoneNumbers(text);
    expect(masked).toBe(true);
    expect(out).toContain('••••••••');
    expect(out.replace(/[^\d٠-٩]/g, '').length).toBeLessThan(7);
  });

  it('keeps ordinary text, times and small numbers', () => {
    for (const text of ['نحتاج 4 صبابين الساعة 7:30', 'العدد 150 ضيف', 'مرحبا']) {
      expect(maskPhoneNumbers(text)).toEqual({ text, masked: false });
    }
  });

  it('keeps surrounding Arabic text intact', () => {
    expect(maskPhoneNumbers('أهلاً ٠٥٥١٢٣٤٥٦٧ شكراً').text).toBe('أهلاً •••••••• شكراً');
  });

  it('stays fast on adversarial input (no ReDoS)', () => {
    const evil = '1 '.repeat(5000) + 'x' + '1-'.repeat(5000);
    const start = performance.now();
    maskPhoneNumbers(evil);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

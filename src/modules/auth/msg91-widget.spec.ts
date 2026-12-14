import { verifyMsg91WidgetPhone } from './msg91-widget';

describe('MSG91 Widget verification', () => {
  const phone = '+12025550123';
  const token = 'opaque-widget-token';
  const authkey = 'test-only';
  const provider = (type: string, message: string, status = 200) =>
    jest.fn().mockResolvedValue(new Response(JSON.stringify({ type, message }), { status }));

  it('only accepts an upstream success for the same phone', async () => {
    const mock = provider('success', phone.slice(1));
    await expect(verifyMsg91WidgetPhone(phone, token, authkey, mock)).resolves.toBeUndefined();
    const [url, options] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://control.msg91.com/api/v5/widget/verifyAccessToken');
    expect(options.redirect).toBe('error');
    expect(JSON.parse(String(options.body))).toEqual({ authkey, 'access-token': token });
  });

  it.each([
    ['success', '12025550124'],
    ['success', 'test@example.com'],
    ['success', ''],
    ['error', 'Access Token Already Verified'],
  ])('rejects invalid or unrelated verification: %s', async (type, message) => {
    await expect(verifyMsg91WidgetPhone(phone, token, authkey, provider(type, message)))
      .rejects.toThrow('Verification expired or invalid');
  });

  it('does not contact the provider without a key', async () => {
    const mock = jest.fn();
    await expect(verifyMsg91WidgetPhone(phone, token, undefined, mock))
      .rejects.toThrow('SMS verification is currently unavailable');
    expect(mock).not.toHaveBeenCalled();
  });

  it('does not disclose upstream error details', async () => {
    const mock = jest.fn().mockRejectedValue(new Error('should not escape'));
    await expect(verifyMsg91WidgetPhone(phone, token, authkey, mock))
      .rejects.toThrow('SMS verification is currently unavailable');
  });
});

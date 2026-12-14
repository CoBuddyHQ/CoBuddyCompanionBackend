import { sendMsg91Otp } from './msg91-otp';

describe('MSG91 OTP delivery', () => {
  const settings = { authKey: 'test-placeholder', templateId: 'test-template' };
  const phone = '+12025550123';
  const code = '592741';

  it('posts the expected challenge and does not put credentials in the URL', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ type: 'success', request_id: 'test-request' })),
    );
    await expect(sendMsg91Otp(phone, code, 10, settings, fetchMock)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(url.origin).toBe('https://control.msg91.com');
    expect(url.searchParams.get('mobile')).toBe(phone.slice(1));
    expect(url.searchParams.get('otp')).toBe(code);
    expect(url.searchParams.get('otp_expiry')).toBe('10');
    expect(url.toString()).not.toContain(settings.authKey);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { authkey: settings.authKey },
    });
  });

  it('does not request delivery without full settings', async () => {
    const fetchMock = jest.fn();
    await expect(sendMsg91Otp(phone, code, 10, {}, fetchMock))
      .rejects.toThrow('SMS verification is currently unavailable');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails on HTTP 200 with a provider error and hides network diagnostics', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: 'error' })))
      .mockRejectedValueOnce(new Error('private provider request data'));
    for (let i = 0; i < 2; i += 1) {
      await expect(sendMsg91Otp(phone, code, 10, settings, fetchMock))
        .rejects.toThrow('SMS verification is currently unavailable');
    }
  });
});

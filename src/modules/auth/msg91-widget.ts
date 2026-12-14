import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

const VERIFY_URL = 'https://control.msg91.com/api/v5/widget/verifyAccessToken';

export async function verifyMsg91WidgetPhone(
  phone: string,
  accessToken: string,
  authkey: string | undefined,
  send: typeof fetch = fetch,
): Promise<void> {
  if (!authkey?.trim()) {
    throw new ServiceUnavailableException('SMS verification is currently unavailable.');
  }
  let response: Response;
  let result: { type?: unknown; message?: unknown } | null;
  try {
    response = await send(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authkey: authkey.trim(), 'access-token': accessToken }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status >= 500 || response.status === 429) {
      throw new Error('Provider unavailable');
    }
    result = response.ok ? await response.json() : null;
  } catch {
    throw new ServiceUnavailableException('SMS verification is currently unavailable.');
  }

  const identifier = typeof result?.message === 'string' ? result.message.trim() : '';
  if (result?.type !== 'success' ||
      !/^\+?[1-9]\d{9,14}$/.test(identifier) ||
      identifier.replace(/^\+/, '') !== phone.replace(/^\+/, '')) {
    throw new UnauthorizedException('Verification expired or invalid. Request a new code.');
  }
}

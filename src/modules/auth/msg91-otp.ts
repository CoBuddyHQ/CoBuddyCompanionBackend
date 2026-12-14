import { ServiceUnavailableException } from '@nestjs/common';

const SEND_URL = 'https://control.msg91.com/api/v5/otp';
const UNAVAILABLE = 'SMS verification is currently unavailable. Please try again later.';

export async function sendMsg91Otp(
  phone: string,
  otp: string,
  expiry: number,
  settings: { authKey?: string; templateId?: string },
  send: typeof fetch = fetch,
): Promise<void> {
  const authKey = settings.authKey?.trim();
  const templateId = settings.templateId?.trim();
  if (!authKey || !templateId) {
    throw new ServiceUnavailableException(UNAVAILABLE);
  }

  const url = new URL(SEND_URL);
  url.search = new URLSearchParams({
    template_id: templateId,
    mobile: phone.replace(/^\+/, ''),
    otp,
    otp_length: String(otp.length),
    otp_expiry: String(expiry),
  }).toString();

  // Never forward redirects or surface outbound URLs, provider bodies, or headers.
  try {
    const response = await send(url, {
      method: 'POST',
      headers: { authkey: authKey, 'content-type': 'application/json' },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const result = (await response.json()) as { type?: string; request_id?: string };
      if (result.type === 'success' && result.request_id) {
        return;
      }
    }
  } catch {
    // Keep request metadata, credentials and one-time codes out of logs and errors.
  }

  throw new ServiceUnavailableException(UNAVAILABLE);
}

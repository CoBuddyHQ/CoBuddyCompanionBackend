export type PayoutMode = 'test' | 'live' | 'disabled';

function isConfiguredValue(value?: string): boolean {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !/^(?:YOUR[_-]|REPLACE[_-]|PLACEHOLDER|<|changeme|example)/i.test(value.trim())
  );
}

// A missing integration must prevent money movement, including ledger reservations.
export function paymentProviderConfigured(keyId?: string, secret?: string, webhook?: string) {
  return [keyId, secret, webhook].every(isConfiguredValue);
}

export function resolvePayoutMode(
  rawMode?: string,
  nodeEnv?: string,
  allowLivePayouts?: string,
): PayoutMode {
  const mode = String(rawMode || '').trim().toLowerCase();
  if (mode === 'test' || mode === 'sandbox') {
    return 'test';
  }
  if (mode === 'live' || mode === 'production') {
    if (nodeEnv === 'production' && String(allowLivePayouts || '').toLowerCase() === 'true') {
      return 'live';
    }
    return 'disabled';
  }
  return 'disabled';
}

export interface RazorpayXPayoutConfig {
  mode: PayoutMode;
  explicitModeConfigured: boolean;
  keyId: string;
  keySecret: string;
  accountNumber: string;
  webhookSecret: string;
  upiEnabled: boolean;
  dummyBalanceEnabled: boolean;
  configured: boolean;
  reason?: string;
}

/**
 * Separates RazorpayX Payouts credentials from standard Razorpay PG keys.
 * - When PAYOUT_MODE is set ('test' | 'live' | 'disabled'), ONLY RAZORPAYX_* env vars are read.
 * - 'test' mode refuses rzp_live_* keys.
 * - 'live' mode requires NODE_ENV=production, ALLOW_LIVE_PAYOUTS=true, and rzp_live_* keys.
 * - When PAYOUT_MODE is unset, preserves legacy PG-env check for existing unit tests.
 */
export function getRazorpayXPayoutConfig(
  get: (key: string) => string | undefined,
): RazorpayXPayoutConfig {
  const rawMode = get('PAYOUT_MODE');
  const nodeEnv = get('NODE_ENV');
  const allowLive = get('ALLOW_LIVE_PAYOUTS');
  const explicitModeConfigured = typeof rawMode === 'string' && rawMode.trim().length > 0;
  const upiEnabled = String(get('RAZORPAYX_UPI_PAYOUTS_ENABLED') || '').toLowerCase() === 'true';
  const dummyFlag = String(get('DUMMY_PAYOUT_BALANCE_ENABLED') || '').toLowerCase() === 'true';

  if (!explicitModeConfigured) {
    const keyId = (get('RAZORPAYX_KEY_ID') || get('RAZORPAY_KEY_ID') || '').trim();
    const keySecret = (get('RAZORPAYX_KEY_SECRET') || get('RAZORPAY_KEY_SECRET') || '').trim();
    const webhookSecret = (get('RAZORPAYX_WEBHOOK_SECRET') || get('RAZORPAY_WEBHOOK_SECRET') || '').trim();
    const accountNumber = (get('RAZORPAYX_ACCOUNT_NUMBER') || get('RAZORPAY_ACCOUNT_NUMBER') || '').trim();
    const configured =
      paymentProviderConfigured(keyId, keySecret, webhookSecret) && isConfiguredValue(accountNumber);
    return {
      mode: configured ? (keyId.startsWith('rzp_live_') && nodeEnv === 'production' ? 'live' : 'test') : 'disabled',
      explicitModeConfigured: false,
      keyId,
      keySecret,
      accountNumber,
      webhookSecret,
      upiEnabled,
      dummyBalanceEnabled: false,
      configured,
      reason: configured ? undefined : 'PAYOUT_MODE / RazorpayX credentials are not configured.',
    };
  }

  const mode = resolvePayoutMode(rawMode, nodeEnv, allowLive);
  const keyId = String(get('RAZORPAYX_KEY_ID') || '').trim();
  const keySecret = String(get('RAZORPAYX_KEY_SECRET') || '').trim();
  const accountNumber = String(get('RAZORPAYX_ACCOUNT_NUMBER') || '').trim();
  const webhookSecret = String(get('RAZORPAYX_WEBHOOK_SECRET') || '').trim();
  const dummyBalanceEnabled = mode === 'test' && nodeEnv !== 'production' && dummyFlag;

  if (mode === 'disabled') {
    return {
      mode,
      explicitModeConfigured: true,
      keyId,
      keySecret,
      accountNumber,
      webhookSecret,
      upiEnabled: false,
      dummyBalanceEnabled: false,
      configured: false,
      reason:
        String(rawMode).trim().toLowerCase() === 'live'
          ? 'Live payouts require NODE_ENV=production and ALLOW_LIVE_PAYOUTS=true.'
          : 'Payouts are disabled (PAYOUT_MODE=disabled).',
    };
  }

  const hasAll =
    paymentProviderConfigured(keyId, keySecret, webhookSecret) && isConfiguredValue(accountNumber);
  if (!hasAll) {
    return {
      mode,
      explicitModeConfigured: true,
      keyId,
      keySecret,
      accountNumber,
      webhookSecret,
      upiEnabled,
      dummyBalanceEnabled,
      configured: false,
      reason:
        mode === 'test'
          ? 'Set RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_ACCOUNT_NUMBER, and RAZORPAYX_WEBHOOK_SECRET (Test Mode).'
          : 'Set live RazorpayX credentials and account number.',
    };
  }

  if (mode === 'test' && keyId.startsWith('rzp_live_')) {
    return {
      mode: 'disabled',
      explicitModeConfigured: true,
      keyId: '',
      keySecret: '',
      accountNumber: '',
      webhookSecret: '',
      upiEnabled: false,
      dummyBalanceEnabled: false,
      configured: false,
      reason: 'Refused: PAYOUT_MODE=test cannot use a live RazorpayX key (rzp_live_*).',
    };
  }

  if (mode === 'live' && !keyId.startsWith('rzp_live_')) {
    return {
      mode: 'disabled',
      explicitModeConfigured: true,
      keyId: '',
      keySecret: '',
      accountNumber: '',
      webhookSecret: '',
      upiEnabled: false,
      dummyBalanceEnabled: false,
      configured: false,
      reason: 'Refused: PAYOUT_MODE=live requires a live RazorpayX key (rzp_live_*).',
    };
  }

  if (!/^\d{6,20}$/.test(accountNumber)) {
    return {
      mode,
      explicitModeConfigured: true,
      keyId,
      keySecret,
      accountNumber: '',
      webhookSecret,
      upiEnabled,
      dummyBalanceEnabled,
      configured: false,
      reason: 'RAZORPAYX_ACCOUNT_NUMBER must be a numeric RazorpayX source/virtual account number.',
    };
  }

  return {
    mode,
    explicitModeConfigured: true,
    keyId,
    keySecret,
    accountNumber,
    webhookSecret,
    upiEnabled,
    dummyBalanceEnabled,
    configured: true,
  };
}

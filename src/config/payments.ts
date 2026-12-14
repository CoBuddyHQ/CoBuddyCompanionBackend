// A missing integration must prevent money movement, including ledger reservations.
export function paymentProviderConfigured(keyId?: string, secret?: string, webhook?: string) {
  return [keyId, secret, webhook].every((value) =>
    typeof value === 'string' && value.trim().length > 0 &&
    !/^(?:YOUR[_-]|REPLACE[_-]|PLACEHOLDER|<|changeme|example)/i.test(value.trim()),
  );
}

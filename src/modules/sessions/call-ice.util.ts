export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_STUN_SERVERS: IceServerEntry[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
];

export function resolveConfiguredIceServers(): IceServerEntry[] {
  const servers: IceServerEntry[] = [...DEFAULT_STUN_SERVERS];

  const jsonRaw = (process.env.ICE_SERVERS_JSON || '').trim();
  if (jsonRaw) {
    try {
      const parsed = JSON.parse(jsonRaw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry && entry.urls) {
            servers.push(entry);
          }
        }
      }
    } catch {
      // Ignore malformed optional override
    }
  }

  const turnUrlsRaw = (process.env.TURN_URLS || process.env.TURN_URL || '').trim();
  if (turnUrlsRaw) {
    const urls = turnUrlsRaw
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      const username = (process.env.TURN_USERNAME || '').trim() || undefined;
      const credential = (process.env.TURN_CREDENTIAL || '').trim() || undefined;
      servers.push({
        urls: urls.length === 1 ? urls[0] : urls,
        ...(username ? { username } : {}),
        ...(credential ? { credential } : {}),
      });
    }
  }

  return servers;
}

const pendingCompanionCalls = new Map<string, { signal: any; expiresAt: number }>();

export function recordPendingCompanionCallSignal(companionId: string, signal: any): void {
  if (!companionId || !signal?.event) return;
  if (signal.event === 'call_initiate') {
    const withExpiry = signal.expiresAt
      ? signal
      : { ...signal, expiresAt: new Date(Date.now() + 45_000).toISOString() };
    pendingCompanionCalls.set(companionId, {
      signal: withExpiry,
      expiresAt: Date.now() + 45_000,
    });
  } else if (
    signal.event === 'call_accept' ||
    signal.event === 'call_decline' ||
    signal.event === 'call_end' ||
    signal.event === 'call_busy' ||
    signal.event === 'call_missed' ||
    signal.event === 'call_cancel' ||
    signal.event === 'call_expired'
  ) {
    const existing = pendingCompanionCalls.get(companionId);
    if (existing && (!signal.callId || existing.signal?.callId === signal.callId)) {
      pendingCompanionCalls.delete(companionId);
    }
  }
}

export function clearPendingCompanionCall(companionId: string, callId?: string): void {
  const existing = pendingCompanionCalls.get(companionId);
  if (existing && (!callId || existing.signal?.callId === callId)) {
    pendingCompanionCalls.delete(companionId);
  }
}

export function getPendingCompanionCall(companionId: string): any | null {
  const entry = pendingCompanionCalls.get(companionId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    pendingCompanionCalls.delete(companionId);
    return null;
  }
  return entry.signal;
}

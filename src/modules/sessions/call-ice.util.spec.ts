import {
  clearPendingCompanionCall,
  getPendingCompanionCall,
  recordPendingCompanionCallSignal,
  resolveConfiguredIceServers,
} from './call-ice.util';

describe('Companion Call ICE config & pending call recovery', () => {
  it('records call_initiate and clears pending state on terminal signals', () => {
    recordPendingCompanionCallSignal('comp-9', {
      callId: 'call-900',
      event: 'call_initiate',
      fromName: 'Aarav',
    });
    expect(getPendingCompanionCall('comp-9')).toEqual(
      expect.objectContaining({ callId: 'call-900', event: 'call_initiate' }),
    );

    clearPendingCompanionCall('comp-9', 'call-900');
    expect(getPendingCompanionCall('comp-9')).toBeNull();
  });

  it('returns default STUN servers even without TURN env configuration', () => {
    const servers = resolveConfiguredIceServers();
    expect(servers.length).toBeGreaterThanOrEqual(4);
    expect(servers[0].urls).toContain('stun:');
  });
});

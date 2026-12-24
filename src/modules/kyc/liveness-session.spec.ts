import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  LivenessSessionService,
  computeVerifiedAgeEligibility,
  generateRandomizedLivenessChallenges,
} from './liveness-session.service';

describe('Companion LivenessSessionService', () => {
  const svc = new LivenessSessionService();

  it('generates randomized challenges starting with look_straight and ending with hold_center', () => {
    const seq = generateRandomizedLivenessChallenges();
    expect(seq[0]).toBe('look_straight');
    expect(seq[seq.length - 1]).toBe('hold_center');
    expect(seq.length).toBe(5);
    expect(new Set(seq).size).toBe(seq.length);
  });

  it('requires explicit biometric consent before issuing a session nonce', () => {
    expect(() => svc.createSession('comp_1', false)).toThrow(BadRequestException);
  });

  it('enforces user binding, valid nonce, and single-use replay rejection', () => {
    const session = svc.createSession('comp_1', true);
    expect(() => svc.consumeSession('comp_2', session.sessionId, session.nonce)).toThrow(ForbiddenException);
    expect(() => svc.consumeSession('comp_1', session.sessionId, 'bad-nonce')).toThrow(ForbiddenException);
    const consumed = svc.consumeSession('comp_1', session.sessionId, session.nonce);
    expect(consumed.consumedAt).not.toBeNull();
    expect(() => svc.consumeSession('comp_1', session.sessionId, session.nonce)).toThrow(BadRequestException);
  });

  it('rejects expired sessions', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(2_000_000);
    try {
      const session = svc.createSession('comp_exp', true);
      nowSpy.mockReturnValue(2_000_000 + 6 * 60 * 1000);
      expect(() => svc.consumeSession('comp_exp', session.sessionId, session.nonce)).toThrow(BadRequestException);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('computes 18+ eligibility strictly from verified ID DOB', () => {
    const ref = new Date('2026-12-24T00:00:00.000Z');
    expect(computeVerifiedAgeEligibility('1998-06-15', ref).eligible18Plus).toBe(true);
    expect(computeVerifiedAgeEligibility('2009-01-01', ref).eligible18Plus).toBe(false);
    expect(computeVerifiedAgeEligibility(undefined, ref).source).toBe('unavailable');
  });
});

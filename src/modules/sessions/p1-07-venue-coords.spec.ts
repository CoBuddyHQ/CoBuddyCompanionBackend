import { SessionsService } from './sessions.service';

describe('P1 #07: Bhopal venue lat/lng enrichment and missing-coordinate fallback (Companion BE)', () => {
  const baseSession = (venueId: string, venueName: string) => {
    const now = new Date('2026-12-27T12:00:00.000Z');
    return {
      id: 'sess-bpl',
      requestId: 'req-bpl',
      status: 'active',
      category: 'CAFE_CONVERSATION',
      customerId: 'cust-1',
      customerInitials: 'A.S.',
      customerTrustScore: 95,
      customerVerified: true,
      customerSessionCount: 2,
      customerSafetyConsent: true,
      customerIdentityVerified: true,
      venueId,
      venueName,
      venueArea: 'MP Nagar',
      venueCity: 'Bhopal',
      isVenueApproved: true,
      venueType: 'CAFE',
      scheduledStart: now,
      scheduledEnd: new Date(now.getTime() + 60 * 60_000),
      durationMinutes: 60,
      language: 'en',
      baseEarning: 800,
      bonusEarning: 0,
      estimatedTotal: 800,
      safetyTimerActive: false,
      createdAt: now,
      request: { paymentStatus: 'paid', bookingRef: 'CB-BPL' },
    };
  };

  it('includes Bhopal venue.lat/venue.lng from cached master bundle', () => {
    const bridge = {
      getCachedMasterBundle: jest.fn().mockReturnValue({
        venues: [{ id: 'venue-bpl-1', name: 'DB City Mall', lat: 23.2332, lng: 77.4343 }],
      }),
    };
    const service = new SessionsService({} as any, {} as any, bridge as any);
    const out: any = service.toSessionResponse(baseSession('venue-bpl-1', 'DB City Mall'));
    expect(out.venue).toMatchObject({
      lat: 23.2332,
      lng: 77.4343,
      latitude: 23.2332,
      longitude: 77.4343,
    });
  });

  it('omits venue coordinates cleanly when missing instead of defaulting to Delhi', () => {
    const bridge = { getCachedMasterBundle: jest.fn().mockReturnValue({ venues: [] }) };
    const service = new SessionsService({} as any, {} as any, bridge as any);
    const out: any = service.toSessionResponse(baseSession('venue-missing', 'Bhopal Unpinned Venue'));
    expect(out.venue.lat).toBeUndefined();
    expect(out.venue.lng).toBeUndefined();
    expect(out.venue.city).toBe('Bhopal');
  });
});

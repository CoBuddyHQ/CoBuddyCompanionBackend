import { ProgressEngineService } from './progress-engine.service';

describe('ProgressEngineService onboarding limit alignment', () => {
  function makePrisma(overrides: Record<string, any> = {}) {
    return {
      companion: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-1',
          displayName: 'Test Companion',
          dateOfBirth: new Date('1998-01-01'),
          gender: 'male',
          bio: 'Friendly local companion who enjoys great coffee spots and city walks.',
          interestTags: ['coffee'],
          categories: [{ category: 'CAFE' }, { category: 'WALK' }, { category: 'FOOD' }, { category: 'MALL' }],
          languages: [{ language: 'English' }],
          photoUrl: 'https://cdn.example/p.jpg',
          workPreferences: { days: ['Mon'] },
          serviceAreas: [{ area: 'Area 1' }],
          commActivityPrefs: { commStyle: 'friendly' },
          venuePreferences: ['cafe'],
          boundariesAccepted: true,
          termsAccepted: true,
          hourlyRate: 800,
          verificationStatus: 'unverified',
          ...overrides,
        }),
      },
      companionKYC: {
        findUnique: jest.fn().mockResolvedValue({
          companionId: 'comp-1',
          declarationConsents: { eligibilityConfirmed: true, noCriminalRecord: true },
          declarationAgreedAt: new Date(),
          identitySubmittedAt: new Date(),
          selfieSubmittedAt: new Date(),
          addressLine1: '123 Main',
          addressCity: 'Pune',
          addressPinCode: '411001',
          maskedPan: 'ABCDE****F',
          maskedBankAccount: '1234',
          bankIfsc: 'YESB0000262',
          bankVerified: false,
        }),
      },
    } as any;
  }

  it('marks categories incomplete when more than published max (3) are persisted in DB', async () => {
    const masterData = {
      getBundle: jest.fn().mockResolvedValue({
        systemConfig: {
          companionCategorySelectionLimits: { min: 1, max: 3 },
          companionServiceAreaLimits: { min: 1, max: 2 },
          pricing: { baseHourlyRateLimit: { min: 200, max: 2000 } },
        },
      }),
    } as any;
    const service = new ProgressEngineService(makePrisma(), masterData);
    const status = await service.getOnboardingStatus('comp-1');

    expect(status.completedModules).not.toContain('categories');
    expect(status.pendingModules).toContain('categories');
    expect(status.profileCompletion).toBeLessThan(100);
  });

  it('marks service_area and pricing incomplete when exceeding configured bounds', async () => {
    const masterData = {
      getBundle: jest.fn().mockResolvedValue({
        systemConfig: {
          companionCategorySelectionLimits: { min: 1, max: 3 },
          companionServiceAreaLimits: { min: 1, max: 2 },
          pricing: { baseHourlyRateLimit: { min: 200, max: 2000 } },
        },
      }),
    } as any;
    const service = new ProgressEngineService(
      makePrisma({
        categories: [{ category: 'CAFE' }],
        serviceAreas: [{ area: 'A1' }, { area: 'A2' }, { area: 'A3' }],
        hourlyRate: 5000,
      }),
      masterData,
    );
    const status = await service.getOnboardingStatus('comp-1');

    expect(status.completedModules).toContain('categories');
    expect(status.pendingModules).toContain('service_area');
    expect(status.pendingModules).toContain('pricing');
    expect(status.profileCompletion).toBeLessThan(100);
  });
});

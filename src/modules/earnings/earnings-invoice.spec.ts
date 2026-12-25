import { EARNINGS_HOLD_HOURS, EarningsService } from './earnings.service';

describe('EarningsService invoice, GSTIN, pricing model & 48h hold consistency', () => {
  const originalEntity = process.env.LEGAL_ENTITY_NAME;
  const originalGstin = process.env.LEGAL_GSTIN;

  afterEach(() => {
    if (originalEntity === undefined) delete process.env.LEGAL_ENTITY_NAME;
    else process.env.LEGAL_ENTITY_NAME = originalEntity;
    if (originalGstin === undefined) delete process.env.LEGAL_GSTIN;
    else process.env.LEGAL_GSTIN = originalGstin;
  });

  it('uses a single 48-hour hold window matching notifications', () => {
    expect(EARNINGS_HOLD_HOURS).toBe(48);
  });

  it('does not double-deduct commission/GST or emit hardcoded fake GSTIN when legal config is unset', async () => {
    delete process.env.LEGAL_ENTITY_NAME;
    delete process.env.LEGAL_GSTIN;

    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-12345678',
          confirmedEarning: 999,
          estimatedTotal: 999,
          category: 'cafe_conversation',
          venueName: 'Blue Tokai',
          durationMinutes: 60,
          language: 'English',
          completedAt: new Date('2026-12-25T10:00:00Z'),
        }),
      },
      companion: {
        findUnique: jest.fn().mockResolvedValue({ id: 'comp-abcdef', kyc: { maskedPan: 'ABCDE****F' } }),
      },
      earningsTransaction: {
        findMany: jest.fn().mockResolvedValue([
          { type: 'session_earning', amount: 999 },
        ]),
      },
    };
    const service = new EarningsService(prisma as any, {} as any);
    const detail = await service.getInvoiceDetail('comp-abcdef', 'INV-SESS-123');

    expect(detail.pricingModel).toBe('customer_service_fee');
    expect(detail.baseAmount).toBe(999);
    expect(detail.platformFee).toBe(0);
    expect(detail.gst).toBe(0);
    expect(detail.netPayout).toBe(999);
    expect(detail.documentType).toBe('statement');
    expect(detail.taxInvoiceAvailable).toBe(false);
    expect(detail.billedTo).toBeNull();
    expect(detail.gstin).toBeNull();
  });

  it('issues tax_invoice metadata only when verified legal entity name and GSTIN are configured', async () => {
    process.env.LEGAL_ENTITY_NAME = 'Verified Example LLP';
    process.env.LEGAL_GSTIN = '23AAAAA0000A1Z5';

    const prisma = {
      session: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'sess-999',
          confirmedEarning: 1500,
          estimatedTotal: 1500,
          category: 'walking',
          venueName: 'Lake View',
          durationMinutes: 90,
          language: 'Hindi',
          completedAt: new Date('2026-12-25T10:00:00Z'),
        }),
      },
      companion: {
        findUnique: jest.fn().mockResolvedValue({ id: 'comp-1', kyc: { maskedPan: null } }),
      },
      earningsTransaction: {
        findMany: jest.fn().mockResolvedValue([{ type: 'session_earning', amount: 1500 }]),
      },
    };
    const service = new EarningsService(prisma as any, {} as any);
    const detail = await service.getInvoiceDetail('comp-1', 'INV-SESS-999');

    expect(detail.documentType).toBe('tax_invoice');
    expect(detail.taxInvoiceAvailable).toBe(true);
    expect(detail.billedTo).toBe('Verified Example LLP');
    expect(detail.gstin).toBe('23AAAAA0000A1Z5');
  });
});

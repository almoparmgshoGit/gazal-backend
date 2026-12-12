import { createBookingSchema } from './bookings.schemas.js';

describe('booking request venue pin', () => {
  const base = {
    providerId: '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b',
    eventDate: '2026-12-20',
    startTime: '19:00',
    venueName: 'قاعة الندى',
    districtName: 'النرجس',
  };

  it('is optional: requests without it still parse', () => {
    const out = createBookingSchema.parse(base);
    expect(out.venueLat).toBeUndefined();
    expect(out.venueLng).toBeUndefined();
  });

  it('accepts both coordinates within range', () => {
    expect(createBookingSchema.parse({ ...base, venueLat: 24.7136, venueLng: 46.6753 })).toMatchObject({ venueLat: 24.7136, venueLng: 46.6753 });
  });

  it('needs both or neither, and real coordinates', () => {
    expect(createBookingSchema.safeParse({ ...base, venueLat: 24.7 }).success).toBe(false);
    expect(createBookingSchema.safeParse({ ...base, venueLng: 46.6 }).success).toBe(false);
    expect(createBookingSchema.safeParse({ ...base, venueLat: 91, venueLng: 46.6 }).success).toBe(false);
    expect(createBookingSchema.safeParse({ ...base, venueLat: 24.7, venueLng: -181 }).success).toBe(false);
    expect(createBookingSchema.safeParse({ ...base, venueLat: '24.7', venueLng: '46.6' }).success).toBe(false);
  });
});

import { ADMIN_STATUS_TARGETS, adminStatusTargets, PROGRESS_TARGETS, requiredStatusFor, type BookingStatus } from './booking-state.js';

describe('booking progress transitions', () => {
  it('moves one step at a time', () => {
    expect(requiredStatusFor('onTheWay')).toBe('paid');
    expect(requiredStatusFor('arrived')).toBe('onTheWay');
    expect(requiredStatusFor('inProgress')).toBe('arrived');
    expect(requiredStatusFor('completed')).toBe('inProgress');
  });

  it('never allows completing straight from paid or pending', () => {
    expect(PROGRESS_TARGETS.map(requiredStatusFor)).not.toContain('pending');
    expect(requiredStatusFor('completed')).not.toBe('paid');
  });
});

describe('admin status changes', () => {
  const today = '2026-12-10';
  const at = (status: BookingStatus, eventDate = today) => adminStatusTargets({ status, eventDate }, today);

  it('offers only the next field step, plus cancel while unfinished', () => {
    expect(at('paid')).toEqual(['onTheWay', 'cancelled']);
    expect(at('onTheWay')).toEqual(['arrived', 'cancelled']);
    expect(at('arrived')).toEqual(['inProgress', 'cancelled']);
    expect(at('inProgress')).toEqual(['completed', 'cancelled']);
  });

  it('never offers paid (needs a payment) nor provider/scheduler decisions', () => {
    expect(at('pending')).toEqual(['cancelled']);
    expect(at('accepted')).toEqual(['cancelled']);
    expect(ADMIN_STATUS_TARGETS).not.toContain('paid');
    expect(ADMIN_STATUS_TARGETS).not.toContain('accepted');
    expect(ADMIN_STATUS_TARGETS).not.toContain('rejected');
    expect(ADMIN_STATUS_TARGETS).not.toContain('expired');
  });

  it('finished bookings cannot change', () => {
    for (const s of ['completed', 'cancelled', 'rejected', 'expired'] as const) expect(at(s)).toEqual([]);
  });

  it('the trip cannot start before the event day', () => {
    expect(at('paid', '2026-12-11')).toEqual(['cancelled']);
  });
});

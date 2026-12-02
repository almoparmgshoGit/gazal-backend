import { PROGRESS_TARGETS, requiredStatusFor } from './booking-state.js';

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

import { type AuthUser, hasPermission } from '../auth/auth-user.js';
import { ALL_PERMISSIONS, normalizePermissions, type Permission } from './permissions.js';

const staff = (permissions: Permission[], isOwner = false): AuthUser => ({
  id: 'u1',
  phone: '+966500000000',
  name: 'موظف',
  isAdmin: true,
  customerPausedAt: null,
  staff: { roleId: 'r1', roleName: 'رتبة', isOwner, permissions: new Set(permissions) },
});

describe('permissions', () => {
  it('drops unknown keys, adds required view permissions, keeps catalog order', () => {
    expect(normalizePermissions(['finance.payouts', 'nope', 'overview.view', 'finance.payouts'])).toEqual([
      'overview.view',
      'finance.view',
      'finance.payouts',
    ]);
    expect(normalizePermissions(['roles.manage'])).toEqual(['staff.view', 'roles.manage']);
  });

  it('keys are unique', () => {
    expect(new Set(ALL_PERMISSIONS).size).toBe(ALL_PERMISSIONS.length);
  });

  it('grants exactly the role permissions; the owner gets everything', () => {
    const accountant = staff(['finance.view']);
    expect(hasPermission(accountant, 'finance.view')).toBe(true);
    expect(hasPermission(accountant, 'finance.payouts')).toBe(false);
    expect(hasPermission(staff([], true), 'roles.manage')).toBe(true);
  });

  it('denies non-staff and guests', () => {
    const customer: AuthUser = { id: 'c', phone: '+966500000001', name: 'عميل', isAdmin: false, staff: null, customerPausedAt: null };
    expect(hasPermission(customer, 'overview.view')).toBe(false);
    expect(hasPermission(null, 'overview.view')).toBe(false);
  });
});

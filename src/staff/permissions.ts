/**
 * The dashboard's permission catalog: one key per screen or action. Roles
 * hold a subset of these keys; the owner role holds all of them implicitly
 * (including keys added later). Keys are stable identifiers stored in the
 * database: rename one only with a migration.
 */
export const PERMISSION_GROUPS = [
  {
    key: 'overview',
    label: 'لوحة المعلومات',
    permissions: [{ key: 'overview.view', label: 'عرض لوحة المعلومات', description: 'الأرقام والرسوم البيانية والنشاط الأخير' }],
  },
  {
    key: 'bookings',
    label: 'الحجوزات',
    permissions: [
      { key: 'bookings.view', label: 'عرض الحجوزات', description: 'قائمة الحجوزات وتفاصيل كل حجز' },
      { key: 'bookings.manage', label: 'إدارة الحجوزات', description: 'التدخل في الحجز: إلغاء، تحويل، تعديل الحالة' },
    ],
  },
  {
    key: 'providers',
    label: 'مقدّمو الخدمة',
    permissions: [
      { key: 'providers.view', label: 'عرض مقدّمي الخدمة', description: 'الملفات والوثائق والبيانات البنكية (يُسجَّل كل اطلاع)' },
      { key: 'providers.manage', label: 'إيقاف وتفعيل المقدّمين', description: 'إيقاف مقدّم خدمة مؤقتًا أو إعادة تفعيله' },
      { key: 'applications.review', label: 'مراجعة طلبات الانضمام', description: 'قبول أو رفض طلبات مقدّمي الخدمة الجدد' },
      { key: 'teams.view', label: 'عرض الفرق والعمّال', description: 'فرق العمل التابعة لمقدّمي الخدمة' },
      { key: 'teams.manage', label: 'إدارة فرق المقدّمين', description: 'تعديل صلاحيات أعضاء فرق مقدّمي الخدمة أو إزالتهم' },
    ],
  },
  {
    key: 'customers',
    label: 'العملاء',
    permissions: [
      { key: 'customers.view', label: 'عرض العملاء', description: 'قائمة العملاء وبيانات التواصل والإنفاق' },
      { key: 'customers.manage', label: 'إدارة حسابات العملاء', description: 'تعليق الحساب وإعادة تفعيل العميل الموقوف' },
      { key: 'reviews.view', label: 'عرض التقييمات', description: 'تقييمات العملاء لمقدّمي الخدمة' },
      { key: 'reviews.manage', label: 'إدارة التقييمات', description: 'إخفاء التقييمات المخالفة أو إظهارها' },
    ],
  },
  {
    key: 'support',
    label: 'الدعم الفني',
    permissions: [
      { key: 'support.view', label: 'عرض تذاكر الدعم', description: 'صندوق محادثات الدعم مع العملاء ومقدّمي الخدمة' },
      { key: 'support.reply', label: 'الرد على الدعم', description: 'الرد على التذاكر وتغيير حالتها واستلامها' },
      { key: 'support.manage', label: 'إدارة الدعم', description: 'إسناد التذاكر لموظفين آخرين' },
    ],
  },
  {
    key: 'finance',
    label: 'المالية',
    permissions: [
      { key: 'finance.view', label: 'عرض المالية', description: 'المدفوعات والتسويات وطلبات الاسترداد' },
      { key: 'finance.payouts', label: 'تنفيذ التسويات', description: 'تأكيد تحويل مستحقات مقدّمي الخدمة أو فشلها' },
      { key: 'finance.refunds', label: 'تنفيذ الاسترداد', description: 'تأكيد إرجاع المبالغ للعملاء' },
      { key: 'discounts.view', label: 'عرض أكواد الخصم', description: 'الأكواد واستخدامها' },
      { key: 'discounts.manage', label: 'إدارة أكواد الخصم', description: 'إنشاء الأكواد وتعديلها وإيقافها' },
    ],
  },
  {
    key: 'platform',
    label: 'المنصة',
    permissions: [
      { key: 'categories.view', label: 'عرض الأقسام والخدمات', description: 'أقسام الخدمات والخدمات الفرعية' },
      { key: 'categories.manage', label: 'إدارة الأقسام والخدمات', description: 'إضافة الأقسام والخدمات وتعديلها وإيقافها' },
      { key: 'notifications.send', label: 'إرسال الإشعارات', description: 'إرسال إشعار جماعي للعملاء أو المقدّمين' },
      { key: 'locations.view', label: 'عرض الدول والمدن', description: 'الدول المتاحة للتسجيل والمدن في التطبيق' },
      { key: 'locations.manage', label: 'إدارة الدول والمدن', description: 'إضافة الدول والمدن وتعديلها وتفعيلها أو إيقافها' },
      { key: 'banners.view', label: 'عرض البنرات', description: 'بنرات الصفحة الرئيسية في التطبيق وإحصاءات النقر' },
      { key: 'banners.manage', label: 'إدارة البنرات', description: 'إضافة البنرات وتعديلها وترتيبها وجدولتها وإيقافها' },
      { key: 'settings.view', label: 'عرض إعدادات المنصة', description: 'العمولة والرسوم والمهل والتكاملات' },
      { key: 'settings.manage', label: 'تعديل إعدادات المنصة', description: 'تغيير العمولة والرسوم والمهل الزمنية' },
      { key: 'integrations.manage', label: 'إدارة التكاملات', description: 'مفاتيح الخرائط وتسجيل الدخول بجوجل' },
      { key: 'audit.view', label: 'سجل النشاط', description: 'سجل كل الإجراءات الحساسة ومن نفّذها' },
    ],
  },
  {
    key: 'staff',
    label: 'الموظفون والرتب',
    permissions: [
      { key: 'staff.view', label: 'عرض الموظفين', description: 'قائمة الموظفين ورتبهم' },
      { key: 'staff.manage', label: 'إدارة الموظفين', description: 'توظيف، تغيير الرتبة، إيقاف، إعادة تعيين كلمة المرور، إنهاء الخدمة' },
      { key: 'roles.manage', label: 'إدارة الرتب', description: 'إنشاء الرتب وتعديل صلاحياتها وحذفها' },
    ],
  },
] as const;

export type Permission = (typeof PERMISSION_GROUPS)[number]['permissions'][number]['key'];

export const ALL_PERMISSIONS: readonly Permission[] = PERMISSION_GROUPS.flatMap((g) => g.permissions.map((p) => p.key));
const KNOWN = new Set<string>(ALL_PERMISSIONS);
export const isPermission = (v: string): v is Permission => KNOWN.has(v);

/** Granting an action grants what it needs to be usable: you can't approve a payout you can't see. */
const REQUIRES: Partial<Record<Permission, Permission[]>> = {
  'bookings.manage': ['bookings.view'],
  'providers.manage': ['providers.view'],
  'applications.review': ['providers.view'],
  'teams.manage': ['teams.view'],
  'customers.manage': ['customers.view'],
  'reviews.manage': ['reviews.view'],
  'finance.payouts': ['finance.view'],
  'finance.refunds': ['finance.view'],
  'discounts.manage': ['discounts.view'],
  'categories.manage': ['categories.view'],
  'banners.manage': ['banners.view'],
  'locations.manage': ['locations.view'],
  'settings.manage': ['settings.view'],
  'integrations.manage': ['settings.view'],
  'staff.manage': ['staff.view'],
  'roles.manage': ['staff.view'],
};

/** Drops unknown keys, adds required ones, de-duplicates, sorts in catalog order. */
export function normalizePermissions(input: readonly string[]): Permission[] {
  const set = new Set<Permission>();
  for (const p of input) {
    if (!isPermission(p)) continue;
    set.add(p);
    for (const r of REQUIRES[p] ?? []) set.add(r);
  }
  return ALL_PERMISSIONS.filter((p) => set.has(p));
}

/** Role colors are a fixed palette (the dashboard renders them), never free CSS. */
export const ROLE_COLORS = ['amber', 'ink', 'info', 'success', 'warning', 'error', 'muted'] as const;
export type RoleColor = (typeof ROLE_COLORS)[number];

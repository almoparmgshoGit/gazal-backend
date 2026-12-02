# جزل — الباك إند (Gazal API)

NestJS 12 (ESM) + PostgreSQL (Neon) + Drizzle ORM. يغطي كل ما يحاكيه التطبيق حاليًا ببيانات وهمية داخل `JazlProvider`: الحسابات والتحقق بالجوال، مقدّمو الخدمة وطلبات الانضمام، الباقات والتسعير، الحجوزات بمهلها (٥ دقائق للرد، ٧ للدفع)، الدفع، الفريق والعمّال، الشات، الإشعارات، التقييمات، الأرصدة والسحب، ولوحة المالك.

## التشغيل

```bash
cp .env.example .env        # ثم املأ القيم (الأسرار عشوائية ٣٢ بايت فأكثر)
npm install
npm run db:migrate          # يطبّق drizzle/*/migration.sql على قاعدة البيانات
npm run start:dev           # http://localhost:3000/api/v1  — التوثيق: /docs (في التطوير فقط)
npm run admin:create -- <username> 05XXXXXXXX   # إنشاء حساب مالك للوحة (يسأل عن كلمة المرور)
```

| الأمر | الوظيفة |
| --- | --- |
| `npm test` | اختبارات الوحدات (التسعير، الحالات، إخفاء الأرقام، التشفير، الملفات، الإعدادات) |
| `npm run smoke -- server.log` | اختبار شامل + هجمات على سيرفر تطوير محلي (انظر رأس `scripts/smoke-test.mjs`) |
| `npm run lint` / `npm run typecheck` | الفحص الثابت |
| `npm run db:generate -- --name=<التغيير>` | توليد migration بعد تعديل `src/db/schema.ts` (راجع الـ SQL قبل الدمج) |

في الإنتاج: `NODE_ENV=production`، والمتغيرات من مدير الأسرار وليس من ملف. التطبيق **يرفض الإقلاع** إذا كان الدفع أو الـ SMS وهميًا، أو التوثيق مفعّلًا، أو أي سر قصيرًا.

## البنية

```
src/
  auth/           تسجيل، دخول، OTP، refresh tokens، تغيير/استعادة كلمة المرور
  users/          /me، المفضلة
  catalog/        تصفح عام: الفئات، مقدّمو الخدمة، التوفر، التقييمات
  providers/      ملف مقدّم الخدمة: الطلب، الباقات، الأسعار، الجدول، الفريق، الأرباح والسحب
  worker/         دعوات الفريق للعامل
  bookings/       الحجز: التسعير، الحالات، القبول/الرفض، الإلغاء، التقدّم الميداني، التقييم، المؤقتات
  payments/       بدء الدفع، webhook موقّع، بوابة وهمية للتطوير
  chat/           محادثة لكل حجز مع حجب أرقام الجوال
  notifications/  الإشعارات
  files/          رفع وتنزيل الملفات
  admin/          لوحة المالك
  platform/       الإعدادات العامة، سجل التدقيق، تشفير الحقول
  common/ config/ db/ health/
```

## أهم المسارات (`/api/v1`)

- **دخول التطبيق (الجوال أولًا):** `POST auth/phone/start` ← `auth/phone/verify` (حساب موجود = توكنات، رقم جديد = تذكرة) ← `auth/phone/register` · `POST auth/google` (حساب مربوط = توكنات، جديد = `googleLinkToken` يُربط بعد التحقق من الجوال)
- **دخول اللوحة:** `POST auth/admin/login` (للمالك فقط؛ كلمة مرور صحيحة لعميل ترجع نفس الرفض)
- **إعدادات عامة وخرائط:** `GET config/public` · `GET maps/search` · `GET maps/reverse` · المالك: `GET|PATCH admin/integrations` · `POST admin/integrations/maps/test` · `GET admin/customers`
- **Auth (عام):** `POST auth/otp/request` ← `auth/otp/verify` ← `auth/register` · `auth/login` · `auth/login/otp` · `auth/refresh` · `auth/logout` · `auth/logout-all` · `auth/password/reset` · `auth/password/change`
- **عام:** `GET categories` · `GET providers?category&gender&city&q&sort&page` · `GET providers/:id` · `…/availability` · `…/reviews`
- **العميل:** `POST bookings/quote` · `POST bookings` (+ `Idempotency-Key`) · `GET bookings` · `POST bookings/:id/cancel` · `POST bookings/:id/payments` · `POST bookings/:id/rating`
- **مقدّم الخدمة:** `POST provider/application` · `GET provider` · `PUT provider/packages|add-ons|staff-pricing|schedule|bank` · `GET provider/bookings` · `POST bookings/:id/accept|reject|assignments|status` · `provider/team` · `provider/earnings` · `POST provider/payouts`
- **العامل:** `GET worker/invites` · `POST worker/invites/:id/accept` · `GET worker/tasks` · `POST bookings/:id/status`
- **الشات:** `GET conversations` · `GET|POST bookings/:id/messages` · `POST files`
- **المالك:** `admin/config` · `admin/providers/:id/approve|reject|pause|unpause` · `admin/users` · `admin/discounts` · `admin/payouts` · `admin/refunds` · `admin/audit-logs`

المبالغ في الـ API بالريال (رقمان عشريان كحد أقصى)، وتُخزَّن بالهللة (أعداد صحيحة).

## الحماية — مقابل قائمة الثغرات

### الحقن (Injection)
| الثغرة | المعالجة | أين |
| --- | --- | --- |
| SQLi | كل الاستعلامات عبر Drizzle بمعاملات مربوطة؛ لا SQL مبني من نصوص. الترتيب من قائمة ثابتة، والبحث يُهرَّب (`%` و `_`) | `catalog.service.ts`, `common/text.ts` |
| XSS / HTML Injection | الـ API يرجع JSON فقط، و CSP `default-src 'none'` و `nosniff`؛ الملفات تُقدَّم بـ `sandbox` وكمرفق إلا الصور. ممنوع SVG/HTML | `main.ts`, `files/` |
| CRLF / Header / Log Injection | حذف محارف التحكم وbidi من كل نص يدخل؛ السجلات JSON في الإنتاج؛ `X-Request-Id` يُتحقق منه قبل إعادته | `common/text.ts`, `security.middleware.ts` |
| Command Injection, SSTI, EL, LDAP, XPath, XXE, NoSQL | **غير مستخدمة**: لا أوامر نظام، لا قوالب، لا XML، لا LDAP، لا MongoDB | — |
| Prototype Pollution | الـ JSON parser يحذف `__proto__/constructor/prototype`، وكل المدخلات `z.strictObject` | `security.middleware.ts` |

### المصادقة والجلسات
| الثغرة | المعالجة |
| --- | --- |
| Brute force / Credential stuffing / Password spraying | ٥ محاولات/دقيقة لكل IP على مسارات الدخول + قفل الحساب ١٥ دقيقة بعد ٨ أخطاء |
| Account / User enumeration | نفس الرد ونفس زمن التنفيذ (hash وهمي) للمستخدم غير الموجود وكلمة المرور الخاطئة والحساب المقفول؛ طلب OTP يرد ٢٠٢ دائمًا ويُخزن "طُعمًا" للأرقام غير المؤهلة |
| Weak password policy | ٨–١٢٨ حرفًا، حروف وأرقام، قائمة كلمات شائعة، ولا تحتوي اسم المستخدم أو الجوال؛ التخزين scrypt (N=2^17) |
| OTP brute force / SMS flooding / MFA fatigue | ٦ أرقام عشوائية، ٥ دقائق، ٥ محاولات (عداد ذري)، مهلة ٦٠ ثانية، ٥/ساعة لكل رقم و٢٠/ساعة لكل IP، وتُخزن كـ HMAC |
| OTP / Email / Account verification bypass | بعد الرمز الصحيح يصدر السيرفر **تذكرة** لمرة واحدة (١٠ دقائق، مرتبطة بالغرض)؛ التسجيل والاستعادة لا يقبلان غيرها |
| Password reset vulnerability | يمر بالتذكرة نفسها، ويلغي كل الجلسات ويرفض الـ access tokens الأقدم |
| Session hijacking / fixation / insufficient logout / remember-me | access token لمدة ١٥ دقيقة + refresh token معتم، لمرة واحدة، مخزن كـ SHA-256، عمر أقصى ٩٠ يومًا؛ `logout` و `logout-all`؛ تعليق الحساب يوقفه في الطلب التالي |

### JWT
| الثغرة | المعالجة |
| --- | --- |
| alg=none، Algorithm/Key confusion، JWK/JKU/X5U/kid injection | HS256 فقط بمفتاح ثابت من السيرفر؛ لا يُقرأ أي مفتاح أو خوارزمية من ترويسة التوكن (`@nestjs/authentication`) |
| Weak secret | السيرفر يرفض الإقلاع بسر أقل من ٣٢ بايت أو يشبه placeholder |
| Missing exp/iss/aud/typ/nbf validation | كلها مفحوصة، و `typ: at+jwt` يمنع استخدام توكن من نوع آخر |
| Role/claim tampering | الأدوار لا توضع في التوكن؛ المستخدم وصلاحياته تُحمَّل من القاعدة في كل طلب |
| Refresh reuse / rotation failure / concurrent refresh race | التدوير مع كشف إعادة الاستخدام (يُلغى الفرع كاملًا)، و `markRefreshTokenUsed` تحديث شرطي ذري |
| Token in URL / logs | التوكن يُقرأ من ترويسة Authorization فقط، والسجلات تحجب `authorization/password/token/code/iban` |

### التحكم في الوصول (BAC/IDOR/BOLA/BFLA/Privilege escalation)
- `@nestjs/authorization` **يرفض افتراضيًا** أي مسار لم يعلن صلاحيته، فالمسار المنسي يُغلق ولا يُفتح.
- كل استعلام مقيّد بالمالك داخل `WHERE` (العميل وحجوزاته، مقدّم الخدمة وملفه، والعامل المُسنَد إليه)، وحجز الغير يرد **404** وليس 403. مسارات `provider/*` لا تأخذ معرّف مقدّم خدمة أصلًا.
- العامل يحتاج صلاحية `canUpdateStatus` / `canMessageCustomer` / `canViewFinancials`، ودعوة الفريق مرتبطة برقم جوال تم التحقق منه.
- صلاحية المالك تُمنح من السيرفر فقط (`npm run admin:grant`)، ولا يوجد API لذلك. حقل `isAdmin` لا يمكن تمريره (strict schema).
- Mass assignment: كل جسم طلب `strictObject`، والحقول الحساسة (السعر، الحالة، الرصيد، الدور) غير موجودة في أي مدخل.
- Excessive data exposure: عارض لكل دور؛ العميل لا يرى عمولة المنصة، ومقدّم الخدمة يرى الاسم الأول فقط ولا يرى جوال العميل، والـ IBAN والهوية **مشفّرة AES-256-GCM** ولا تُعرض إلا مقنّعة (المالك يراها كاملة مع تسجيل ذلك في سجل التدقيق).

### منطق الأعمال
| الثغرة | المعالجة |
| --- | --- |
| Price / discount manipulation، negative quantity | التسعير كله في السيرفر من أسعار القاعدة (`bookings/pricing.ts`)؛ قيود CHECK على المبالغ والأرصدة؛ الخصم لا يجعل الحجز مجانيًا |
| Payment bypass / status manipulation | الحجز يصبح `paid` **فقط** عبر webhook موقّع HMAC على البايتات الخام، مع نافذة زمنية (replay)، و dedupe لمعرّف الحدث، ومطابقة المبلغ والعملة |
| Race condition / TOCTOU / duplicate transaction | كل انتقال حالة `UPDATE … WHERE status = X` ذري؛ index فريد جزئي يمنع حجزين مؤكدين لنفس اليوم؛ دفعة ناجحة واحدة لكل حجز؛ السحب يقفل صف مقدّم الخدمة |
| Coupon abuse / limit bypass | حجز الكود ذري ضمن `max_uses`، ومرة واحدة لكل عميل، ويُحرَّر عند الرفض/الانتهاء/الإلغاء |
| Workflow bypass | خطوات ميدانية متتالية فقط (paid←onTheWay←arrived←inProgress←completed)، وبدء الرحلة لا يكون قبل يوم المناسبة، والتقييم بعد الاكتمال ومرة واحدة |
| Booking manipulation / timers | المهل تُفرض في السيرفر (cron كل ٣٠ ثانية)؛ ٣ مهل دفع منتهية توقف العميل، وأكثر من رفضين في ٣٠ يومًا يوقف مقدّم الخدمة |
| Duplicate submissions | `Idempotency-Key` على إنشاء الحجز والدفع |

### الملفات
نوع الملف يُحدد من محتواه (magic bytes) وليس من الاسم أو الـ MIME المرسل؛ قائمة سماح لكل غرض (صور، PDF، صوت)؛ حد الحجم وعدد الأجزاء في الـ parser؛ اسم عشوائي على القرص والمسار محصور في مجلد الرفع (path traversal / zip slip)؛ التنزيل بعد فحص الصلاحية. **لا يوجد** فحص فيروسات، ولا إزالة لبيانات EXIF من الصور (انظر "المتبقي").

### الإعدادات والبنية
Helmet (CSP صارم، HSTS، frame deny، no-referrer)، CORS بقائمة سماح بدون credentials (لا كوكيز، فلا CSRF)، `Cache-Control: no-store` على كل الـ API (web cache deception/poisoning)، رفض أي Content-Type غير JSON (415)، حد ٦٤KB للجسم، رفض أفعال HTTP غير المعروفة، `trust proxy` بعدد محدد، مهلات للطلب والاستعلام، رسائل خطأ موحدة بدون stack أو تفاصيل قاعدة البيانات، Swagger معطّل في الإنتاج، TLS مع التحقق من الشهادة إلى القاعدة، و `npm audit` = 0 ثغرات. سكربت `postinstall` الخاص بـ telemetry (`@scarf/scarf`) محجوب.

## Google والخرائط

- المالك يُدخل المفاتيح من **اللوحة ← إعدادات المنصة**: معرّفات OAuth لـ Google (Web/Android/iOS) ومزوّد الخرائط (بدون / Google / Mapbox) ومفاتيحه.
- المفاتيح السرية (مفتاح خادم Google، توكن خادم Mapbox) مشفّرة AES-256-GCM ولا ترجع لأي واجهة (فقط "محفوظ …abcd").
- التحقق من توكن Google في الخادم: توقيع RS256 من مفاتيح Google، المُصدِر، والجمهور = معرّفاتنا فقط، وعمر ≤ ١٠ دقائق. الربط بالـ `sub` فقط وبعد التحقق من الجوال — **لا ربط بالبريد** (منعًا للاستيلاء على الحسابات).
- البحث والعنونة تمر عبر الخادم (مهلة ٥ ث، بدون تحويلات، داخل السعودية، ٣٠ طلب/دقيقة).

## المتبقي قبل الإطلاق (لم يُنفَّذ هنا)

1. **بوابة دفع حقيقية** (Moyasar/HyperPay/Tap/Tabby): تنفيذ `PaymentGateway` وصيغة توقيع الـ webhook الخاصة بها، وتنفيذ الاسترداد الفعلي (حاليًا تُعلَّم `refund_pending` ويؤكدها المالك يدويًا).
2. **مزوّد SMS حقيقي** (Unifonic/Taqnyat…) بدل `ConsoleSmsSender`.
3. **عدة نسخ من السيرفر**: Redis لعدّادات الـ rate limit، وتخزين الملفات في S3/R2 بدل القرص المحلي.
4. **الملفات**: فحص فيروسات، وإعادة ترميز الصور لإزالة EXIF/GPS.
5. **البنية التحتية** (خارج الكود): TLS وموازن الحمل، حماية DDoS/WAF، DNS و subdomain takeover، مستخدم قاعدة بيانات بصلاحيات أقل من `neondb_owner`، ونسخ احتياطية.
6. **ربط تطبيق الموبايل**: التطبيق ما زال يعمل على `JazlProvider` الوهمي (وفيه كلمة مرور موحدة `123456` وحسابات تجريبية)، ويحتاج استبداله بطبقة API تخزن الـ refresh token في `expo-secure-store` وليس AsyncStorage.
7. **محادثة لحظية**: حاليًا polling بـ `afterSeq`؛ إذا أضيف WebSocket يجب التحقق من التوكن عند الاتصال وإغلاقه عند الإلغاء.

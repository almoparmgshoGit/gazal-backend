# نشر جزل على سيرفر (staging) بدون Docker

كل شيء يعمل مباشرة على السيرفر:

- **PostgreSQL** مثبّت من apt ويستمع على localhost فقط.
- **الـ API** خدمة systemd باسم `gazal-api`، تعمل بمستخدم نظام `gazal` بلا صلاحيات.
- **Caddy** أمامها للـ HTTPS التلقائي.

> هذه بيئة **staging**: الدفع وهمي (`PAYMENT_PROVIDER=mock`)، لذلك `NODE_ENV=development`. للإنتاج الحقيقي يلزم ربط بوابة دفع ثم `NODE_ENV=production`.

## المتطلبات

- سيرفر Ubuntu 22.04/24.04 (2 GB رام على الأقل).
- دومين (أو ساب دومين) للـ API يشير بسجل **A** إلى IP السيرفر، مثل `api.gazal.sa`. بدون دومين: `api.<IP>.sslip.io`.
- مفتاح Authentica API (رسائل الـ OTP).

## أول مرة (بصلاحية root)

```bash
# 1) الكود
apt-get update && apt-get install -y git
git clone https://github.com/almoparmgshoGit/gazal-backend.git /opt/gazal

# 2) تثبيت Node 24 وPostgreSQL وCaddy، وإنشاء قاعدة البيانات والمستخدم، وتوليد .env بأسرار عشوائية، والجدار الناري
sh /opt/gazal/deploy/setup-server.sh api.gazal.sa https://admin.gazal.sa

# 3) ضع مفتاح Authentica
nano /opt/gazal/.env

# 4) البناء + تطبيق الـ migrations + التشغيل
sh /opt/gazal/deploy/deploy.sh
curl https://api.gazal.sa/ready      # {"status":"ok"}

# 5) حساب المالك للوحة التحكم (يسأل عن كلمة المرور)
cd /opt/gazal && sudo -u gazal npm run admin:create -- <username> 05XXXXXXXX
```

## التحديث بعد كل تعديل

```bash
sh /opt/gazal/deploy/deploy.sh
```

يسحب آخر كود، ويبني، ويطبق الـ migrations الجديدة، ويعيد تشغيل الخدمة، ثم يتأكد أنها شغالة.

## أوامر مفيدة

| الأمر | الوظيفة |
| --- | --- |
| `systemctl status gazal-api` | حالة الخدمة |
| `journalctl -u gazal-api -f` | سجل الـ API |
| `systemctl restart gazal-api` | إعادة التشغيل |
| `sudo -u postgres psql gazal` | سطر أوامر قاعدة البيانات |
| `sudo -u postgres pg_dump -Fc gazal > /var/backups/gazal-$(date +%F).dump` | نسخة احتياطية |
| `sudo -u postgres pg_restore -d gazal --clean backup.dump` | استرجاع نسخة |

## مهم

- **انسخ ملف `/opt/gazal/.env` احتياطيًا** في مكان آمن: ضياع `DATA_ENCRYPTION_KEY` يجعل أرقام الآيبان والهويات المحفوظة غير مقروءة.
- الملفات المرفوعة في `/var/lib/gazal/uploads`: انسخها احتياطيًا مع قاعدة البيانات.
- نسخة احتياطية يومية (`crontab -e` بصلاحية root):
  `0 3 * * * sudo -u postgres pg_dump -Fc gazal > /var/backups/gazal-$(date +\%F).dump`
- المنفذ 3000 مغلق بالجدار الناري؛ الوصول للـ API يكون عبر Caddy على 443 فقط.
- في التطبيق ولوحة التحكم: عنوان الـ API `https://<الدومين>/api/v1`، والـ WebSocket `wss://<الدومين>/api/ws`.

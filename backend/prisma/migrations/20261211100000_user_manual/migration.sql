-- =============================================================
-- User Manual (Phase 1): section tree + `manual.manage`
-- Every signed-in user reads; IT / System Admin / Administration edit.
-- Idempotent: safe to re-apply after a rolled-back attempt.
-- =============================================================

CREATE TABLE IF NOT EXISTS "manual_sections" (
    "id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "parentId" UUID,
    "titleEn" TEXT NOT NULL,
    "titleMm" TEXT,
    "bodyHtml" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PUBLISHED',
    "keywords" TEXT,
    "updatedById" UUID,
    "updatedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "manual_sections_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "manual_sections_slug_key" ON "manual_sections"("slug");
CREATE INDEX IF NOT EXISTS "manual_sections_parentId_order_idx" ON "manual_sections"("parentId", "order");
CREATE INDEX IF NOT EXISTS "manual_sections_status_idx" ON "manual_sections"("status");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'manual_sections_parentId_fkey'
  ) THEN
    ALTER TABLE "manual_sections"
      ADD CONSTRAINT "manual_sections_parentId_fkey"
      FOREIGN KEY ("parentId") REFERENCES "manual_sections"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- ---------- permission ----------
INSERT INTO "permissions" ("id", "code", "description") VALUES
  (gen_random_uuid(), 'manual.manage', 'Create and update User Manual pages')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("roleId", "permissionId")
SELECT r.id, p.id
FROM "roles" r
JOIN "permissions" p ON p.code = 'manual.manage'
WHERE r.name IN ('ADMINISTRATION', 'SYSTEM_ADMIN')
  AND NOT EXISTS (
    SELECT 1 FROM "role_permissions" rp
    WHERE rp."roleId" = r.id AND rp."permissionId" = p.id
  );

-- ---------- starter content (IT replaces / extends it from the admin screen) ----------
INSERT INTO "manual_sections" ("id", "slug", "parentId", "titleEn", "titleMm", "bodyHtml", "order", "status", "keywords", "updatedAt") VALUES
  ('11111111-1111-4111-8111-111111111101', 'introduction', NULL,
   'Introduction', 'နိဒါန်း',
   '<p>Administration Management System (AMS) သည် ကုမ္ပဏီ၏ စီမံခန့်ခွဲရေးလုပ်ငန်းများကို စနစ်တကျ ဆောင်ရွက်နိုင်ရန် တည်ဆောက်ထားသော Web-based Application ဖြစ်ပါသည်။</p><p>AMS ကို Web Browser နှင့် Telegram Application နှစ်မျိုးလုံးမှ အသုံးပြုနိုင်ပါသည်။ ရုံးအတွင်း အလုပ်များအတွက် Web Browser ကို အဓိက အသုံးပြုပြီး၊ ရုံးပြင်ပ ရောက်နေချိန်တွင် လိုအပ်သော လုပ်ငန်းများအတွက် Telegram ကို အသုံးပြုနိုင်ပါသည်။</p><h3>ဤ Manual တွင် ပါဝင်သော အခန်းများ</h3><ul><li>Telegram Bot ချိတ်ဆက်ခြင်း</li><li>AMS သို့ ဝင်ရောက်ခြင်း (Login)</li><li>ကားတောင်းခံခြင်း (Car Request)</li></ul>',
   1, 'PUBLISHED', 'introduction နိဒါန်း AMS', now()),

  ('11111111-1111-4111-8111-111111111102', 'telegram-bot', NULL,
   'Join the Telegram Bot', 'Telegram Bot ချိတ်ဆက်ခြင်း',
   '<p>AMS ၏ Notification များကို Telegram မှ လက်ခံရရှိနိုင်ရန် Bot ကို အရင် ချိတ်ဆက်ရပါမည်။</p><ol><li>Telegram Application ကို ဖွင့်ပါ။</li><li>Search Box တွင် <b>@glgadmin_bot</b> ဟု ရိုက်ထည့်၍ ရှာပါ။</li><li>Bot Chat ကို ဖွင့်ပြီး <b>Start</b> ကို နှိပ်ပါ။</li><li>Bot မှ ပေးပို့လာသော ညွှန်ကြားချက်များကို လိုက်နာပါ။</li></ol><h3>AMS Account နှင့် ချိတ်ဆက်ခြင်း</h3><p>Join Request ပေးပို့ပြီးနောက် IT Department မှ စစ်ဆေးပြီး သင့် Telegram Account နှင့် AMS Account ကို ချိတ်ဆက်ပေးပါမည်။ ချိတ်ဆက်မှု အောင်မြင်ပြီးမှသာ Notification များ လက်ခံရရှိမည် ဖြစ်ပါသည်။</p>',
   2, 'PUBLISHED', 'telegram bot join glgadmin_bot ချိတ်ဆက်', now()),

  ('11111111-1111-4111-8111-111111111103', 'login', NULL,
   'Sign in to AMS', 'AMS သို့ ဝင်ရောက်ခြင်း',
   '<p>AMS ကို Desktop, Laptop, Tablet နှင့် Mobile Phone တို့မှ ဝင်ရောက်နိုင်ပါသည်။</p><ol><li>Google Chrome, Microsoft Edge သို့မဟုတ် Mozilla Firefox ကို ဖွင့်ပါ။</li><li>Address Bar တွင် AMS Website URL ကို ရိုက်ထည့်ပါ။</li><li>IT Department မှ ပေးပို့ထားသော Username နှင့် Password ကို ဖြည့်ပါ။</li><li><b>Sign In</b> ကို နှိပ်ပါ။</li></ol><h3>Security Notice</h3><p>Password ကို အခြားသူများထံ မမျှဝေပါနှင့်။ ပထမဆုံး Login ဝင်ပြီးပါက Password ကို ချက်ချင်း ပြောင်းပါ။</p>',
   3, 'PUBLISHED', 'login sign in password ဝင်ရောက်', now()),

  ('11111111-1111-4111-8111-111111111104', 'car-request', NULL,
   'Car Request', 'ကားတောင်းခံခြင်း',
   '<p>ခရီးစဉ်အတွက် ကားတောင်းခံရန် Web Browser သို့မဟုတ် Telegram ကို အသုံးပြုနိုင်ပါသည်။</p><p>တောင်းခံမှုကို Administration Department မှ စစ်ဆေးအတည်ပြုပြီးနောက် ကားနှင့် Driver သတ်မှတ်ပေးပါမည်။</p>',
   4, 'PUBLISHED', 'car request vehicle ကားတောင်းခံ', now()),

  ('11111111-1111-4111-8111-111111111105', 'car-request-web', '11111111-1111-4111-8111-111111111104',
   'From the Web Browser', 'Web Browser မှ တောင်းခံခြင်း',
   '<ol><li>Left Sidebar Menu မှ <b>Car Requests</b> ကို ရွေးပါ။</li><li><b>Fleet Availability</b> Tab တွင် လက်ရှိ ကားများ၏ အခြေအနေကို ကြည့်ပါ။ <b>AVAILABLE</b> ဖြစ်နေသော ကားများကိုသာ တောင်းခံနိုင်ပါသည်။</li><li><b>New Car Request</b> ကို နှိပ်ပါ။</li><li>Destination, Pickup Location, Start / End, Time Slot, Passengers, Purpose နှင့် Special Request တို့ကို ဖြည့်ပါ။</li><li><b>Submit Car Request</b> ကို နှိပ်ပါ။</li></ol>',
   1, 'PUBLISHED', 'car request web form fleet availability', now()),

  ('11111111-1111-4111-8111-111111111106', 'car-request-telegram', '11111111-1111-4111-8111-111111111104',
   'From Telegram', 'Telegram မှ တောင်းခံခြင်း',
   '<ol><li>Bot Chat တွင် <b>/car</b> ဟု ရိုက်ပြီး ပို့ပါ။</li><li><b>ရုံးချုပ်ပြန်</b> သို့မဟုတ် <b>အသစ်တောင်းခံမယ်</b> ကို ရွေးပါ။</li><li>Bot မှ ပြသသော Form တွင် ခရီးစဉ်၊ အချိန်၊ ခရီးသည်ဦးရေ စသည်တို့ကို ဖြည့်ပါ။</li><li>အချက်အလက်များ မှန်ကန်ပါက <b>Submit</b> ကို နှိပ်ပါ။</li></ol><h3>တောင်းခံမှု ပယ်ဖျက်ခြင်း</h3><p>Chat တွင် <b>/mytrips</b> ဟု ရိုက်ပါ။ ပယ်ဖျက်လိုသော Request ကို ရွေးပြီး <b>Cancel</b> ကို နှစ်ကြိမ် နှိပ်ပါ။</p>',
   2, 'PUBLISHED', 'car telegram /car /mytrips cancel', now())
ON CONFLICT ("slug") DO NOTHING;

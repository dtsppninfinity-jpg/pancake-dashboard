-- 2026-11-27-issue-logs.sql — หน้า "บันทึกแก้ปัญหา" ของฝ่ายขาย + ระดับสิทธิ์ใหม่ 5 ตำแหน่ง
--
-- ทำไม: ฝ่ายขายอยากจดว่าแต่ละวันเจอปัญหาอะไร แก้ยังไง และประสานงานกับฝ่ายไหน
-- ให้ฝ่ายอื่น (CT-FB / Graphic / ADS) เข้ามาดูได้ โดยเห็นแค่หน้านี้หน้าเดียว
--
-- ระดับสิทธิ์ใหม่ (app_users.role):
--   head_admin   = Head admin   — เห็นทุกหน้าเหมือน exec + แก้/ลบบันทึกได้ทุกอัน
--   deputy_admin = Deputy admin — เหมือน head_admin
--   ct_fb / graphic / ads       — เห็นหน้าบันทึกแก้ปัญหาหน้าเดียว ดูอย่างเดียว
--   exec เดิม (ระดับบริหาร) เปลี่ยนแค่ชื่อที่โชว์เป็น "CEO" — ค่าในฐานข้อมูลยังเป็น 'exec' ไม่ต้องแก้บัญชีเดิม
--
-- รัน 1 ครั้งใน Supabase → SQL Editor (รันซ้ำได้ ไม่พัง)

-- 1) ขยายรายการ role ที่ยอมรับ — ลบตัวตรวจเดิมแล้วสร้างใหม่ (add constraint ไม่มี if not exists)
alter table app_users drop constraint if exists app_users_role_chk;
alter table app_users
  add constraint app_users_role_chk
  check (role in ('superadmin', 'exec', 'admin', 'head_admin', 'deputy_admin', 'ct_fb', 'graphic', 'ads'))
  not valid;

comment on column app_users.role is
  'superadmin=ผู้ดูแลระบบ | exec=CEO | head_admin / deputy_admin = เห็นทุกหน้าเหมือน CEO | '
  'admin=ระดับแอดมิน (ฝ่ายขาย เห็นเฉพาะของตัวเอง + บันทึกแก้ปัญหา) | ct_fb / graphic / ads = ดูบันทึกแก้ปัญหาอย่างเดียว';

-- 2) ตารางบันทึกแก้ปัญหา
create table if not exists issue_logs (
  id              bigserial   primary key,
  log_date        date        not null,                 -- วันที่ของเรื่อง (คนบันทึกเลือกได้ ค่าเริ่มต้น = วันนี้ตามเวลาไทย)
  unit            text        not null,                 -- ยูนิต เช่น UN4 (ตรวจกับหน้าจับคู่ยูนิตตอนบันทึก)
  problem         text        not null,                 -- ปัญหาที่เจอ (ต้องกรอก)
  first_fix       text        not null default '',      -- แนวทางแก้ไขเบื้องต้น
  fix_detail      text        not null default '',      -- รายละเอียดการแก้ไข
  evidence_url    text        not null default '',      -- หลักฐาน: ลิงก์ Canva 1 ลิงก์ ('' = ไม่มี)
  coord_roles     text[]      not null default '{}',    -- ประสานงานกับใคร: Head admin / Deputy admin / CT-FB / Graphic / CEO / ADS
  status          text        not null default 'doing', -- doing = ดำเนินการอยู่ · done = เสร็จแล้ว
  done_at         timestamptz,                          -- เวลาที่เปลี่ยนเป็นเสร็จแล้ว (ระบบจดเอง)
  created_by      text        not null,                 -- username ของคนบันทึก (ใช้ตัดสินสิทธิ์แก้ของตัวเอง)
  created_by_name text        not null default '',      -- ชื่อที่แสดงตอนบันทึก
  created_at      timestamptz not null default now(),
  updated_by_name text        not null default '',      -- ใครแก้ล่าสุด ('' = ยังไม่เคยแก้)
  updated_at      timestamptz not null default now()
);

do $$
begin
  alter table issue_logs add constraint issue_logs_status_chk check (status in ('doing', 'done'));
exception when duplicate_object then null;
end $$;

-- หน้าเว็บอ่านตามช่วงวันที่ + เรื่องที่ยังไม่เสร็จจากก่อนช่วง
create index if not exists issue_logs_log_date_idx on issue_logs (log_date desc, id desc);
create index if not exists issue_logs_doing_idx on issue_logs (log_date desc) where status = 'doing';

comment on table issue_logs is 'บันทึกแก้ปัญหารายวันของฝ่ายขาย — ฝ่ายขายเพิ่ม/แก้ของตัวเอง, หัวหน้า/รอง/CEO แก้ได้ทุกอัน, ฝ่ายอื่นดูอย่างเดียว';

-- ตารางนี้อ่าน/เขียนจากฝั่งเซิร์ฟเวอร์ด้วย service role เท่านั้น (เหมือนตารางอื่นในระบบ)
alter table issue_logs enable row level security;

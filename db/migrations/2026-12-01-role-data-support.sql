-- 2026-12-01-role-data-support.sql — ระดับสิทธิ์ใหม่ data_support (Data Support) · DAT-126
--
-- ทำไม: พีขอเพิ่ม Data Support อีกหนึ่งตำแหน่ง (1 ธ.ค. 69) ให้เลือกในช่อง "ประสานงานกับใคร" ของหน้าบันทึกแก้ปัญหา
-- และสร้างบัญชีให้ทีม Data Support เข้ามาดูได้ — เห็นหน้าบันทึกแก้ปัญหาหน้าเดียว ดูอย่างเดียว เหมือน CT-FB / Graphic / ADS
-- ตัวเลือก "ประสานงานกับใคร" ไม่ต้องแก้ฐานข้อมูล (issue_logs.coord_roles เป็น text[] ไม่มีตัวตรวจค่า)
--
-- รัน 1 ครั้งใน Supabase → SQL Editor (รันซ้ำได้ ไม่พัง) · ก่อนรัน สร้างบัญชีระดับ Data Support ไม่ได้ (ฐานข้อมูลปฏิเสธ)

alter table app_users drop constraint if exists app_users_role_chk;
alter table app_users
  add constraint app_users_role_chk
  check (role in ('superadmin', 'exec', 'admin', 'head_admin', 'deputy_admin', 'ct_fb', 'graphic', 'ads', 'data_support'))
  not valid;

comment on column app_users.role is
  'superadmin=ผู้ดูแลระบบ | exec=CEO | head_admin / deputy_admin = เห็นทุกหน้าเหมือน CEO | '
  'admin=ระดับแอดมิน (ฝ่ายขาย เห็นเฉพาะของตัวเอง + บันทึกแก้ปัญหา) | ct_fb / graphic / ads / data_support = ดูบันทึกแก้ปัญหาอย่างเดียว';

-- 2026-12-12-issue-logs-drive-url.sql — ช่องลิงก์ Google Drive ในบันทึกแก้ปัญหา · PE-223
--
-- ทำไม: พีขอให้แนบลิงก์ Google Drive ได้ด้วย (12 ธ.ค. 69) — เลือกแบบแยกช่องจาก Canva ใส่ช่องเดียวหรือทั้งสองช่องก็ได้
-- เพิ่มคอลัมน์อย่างเดียว ไม่แตะข้อมูลเดิม · รันก่อนขึ้นโค้ดใหม่ได้ (โค้ดเดิมไม่อ่านคอลัมน์นี้)
--
-- รัน 1 ครั้งใน Supabase → SQL Editor (รันซ้ำได้ ไม่พัง) · ต้องรันก่อนขึ้นโค้ดใหม่ ไม่งั้นหน้าบันทึกแก้ปัญหาโหลดไม่ขึ้น

alter table issue_logs add column if not exists drive_url text not null default '';

comment on column issue_logs.drive_url is 'ลิงก์ Google Drive 1 ลิงก์ (drive.google.com / docs.google.com · '''' = ไม่มี) — แยกจาก evidence_url ที่เป็นลิงก์ Canva';
comment on column issue_logs.evidence_url is 'หลักฐาน: ลิงก์ Canva 1 ลิงก์ ('''' = ไม่มี) — ลิงก์ Google Drive อยู่ที่ drive_url';

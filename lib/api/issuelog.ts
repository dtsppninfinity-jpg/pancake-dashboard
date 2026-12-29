// lib/api/issuelog.ts — "บันทึกแก้ปัญหา" รายวันของฝ่ายขาย (หน้า issuelog)
//
// ใครทำอะไรได้ (พีกำหนด 27 พ.ย. 69):
//   ผู้ดูแลระบบ / CEO (exec) / Head admin / Deputy admin = เพิ่มได้ + แก้/ลบได้ทุกบันทึก
//   ระดับแอดมิน (ฝ่ายขาย) = เห็นของทุกคน เพิ่มได้ แก้/ลบได้แค่ของตัวเอง
//   CT-FB / Graphic / ADS / Data Support = ดูอย่างเดียว (Data Support เพิ่ม 1 ธ.ค. 69)
// middleware กรองแค่ "เรียก apiIssueLog ได้ไหม" — สิทธิ์แก้/ลบตัดสินที่นี่ทุกครั้ง โดยอ่านระดับสิทธิ์จาก DB
// (cookie เดิมยังใช้ได้จนหมดอายุแม้ถูกลดสิทธิ์ — อ่านจาก DB ถึงตัดสิทธิ์ได้ทันที)
//
// actions: list (ค่าเริ่มต้น) | create | update | delete
import { db } from '@/lib/db';
import { caller } from '@/lib/api/session';
import { getUMapDoc } from '@/lib/api/umap';
import { fmtDateBkk, fmtDateTimeBkk, daysAgo } from '@/lib/config';
import {
  ROLE_LABEL, ISSUELOG_WRITE_ROLES, ISSUELOG_EDIT_ALL_ROLES, type Role,
} from '@/lib/auth-session';

/** ตัวเลือก "ประสานงานกับใคร" — ชื่อตรงกับ ROLE_LABEL ของแต่ละตำแหน่ง (exec = CEO) */
export const COORD_ROLES = ['Head admin', 'Deputy admin', 'CT-FB', 'Graphic', 'CEO', 'ADS', 'Data Support'];
/** ตัวเลือกยูนิตพิเศษ = เรื่องที่ไม่ได้เป็นของยูนิตใดยูนิตหนึ่ง (พีสั่ง 9 ธ.ค. 69) — ไม่อยู่ในหน้าจับคู่ยูนิต จึงรับแยก */
export const ALL_UNITS = 'ภาพรวมทุกยูนิต';
/** หลักฐาน = ลิงก์ Canva เท่านั้น (พีเลือก 27 พ.ย.) — https เท่านั้น จึงไม่มีทางเป็น javascript: ตอนวาดเป็นลิงก์ */
const CANVA_RE = /^https:\/\/(www\.)?canva\.(com|link)\/\S+$/i;
/** ลิงก์ Google Drive แยกช่องจาก Canva (พีสั่ง 12 ธ.ค. 69 · PE-223) — ไฟล์/โฟลเดอร์ใน Drive + Docs/Sheets/Slides (docs.google.com)
 *  https เท่านั้น และต้องมี / ต่อท้ายโดเมนทันที (กัน drive.google.com.evil.com / drive.google.com@evil.com)
 *  ไม่รับ docs.google.com/url?q=… (ตัวพาไปเว็บอื่นของ Google — ปุ่มบนการ์ดจะพาออกนอก Drive) */
const DRIVE_RE = /^https:\/\/(drive|docs)\.google\.com\/(?!url(?:[?#/]|$))\S+$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LEN = { problem: 2000, firstFix: 2000, fixDetail: 4000, evidence: 500, drive: 500 };
/** เลือกช่วงเองได้ยาวสุดกี่วัน · ย้อนหลังได้ไกลสุดกี่วัน (กันพิมพ์ปีผิด เช่น 2016) */
const MAX_RANGE_DAYS = 92;
const MAX_BACKDATE_DAYS = 366;
/** แถวสูงสุดต่อครั้ง (ใหม่สุดก่อน) — กันช่วงยาวกินโควตา egress · เกินแล้วหน้าเว็บบอกให้เลือกช่วงแคบลง
 *  ทีมบันทึกราว 50 เรื่อง/วัน → เดือนหนึ่ง ~1,500 ยังไม่ถึง */
const ROW_CAP = 2000;
/** เรื่องที่ยังไม่เสร็จจากก่อนช่วงที่เลือก — เอาล่าสุดเท่านี้ */
const STALE_LIMIT = 100;
const COLS = 'id,log_date,unit,problem,first_fix,fix_detail,evidence_url,drive_url,coord_roles,status,done_at,' +
  'created_by,created_by_name,created_at,updated_by_name,updated_at';

/** pnCode = รหัสให้หน้าเว็บแยกกรณี (conflict = มีคนแก้ตัดหน้า · gone = ถูกลบไปแล้ว) — route ส่งต่อเฉพาะตัวนี้ */
function err_(msg: string, status = 400, pnCode = ''): never {
  const e: any = new Error(msg);
  e.status = status;
  if (pnCode) e.pnCode = pnCode;
  throw e;
}

/** ยังไม่ได้รัน migration (ตารางไม่มี) — PostgREST ตอบ PGRST205 (รุ่นใหม่) หรือ 42P01 (รุ่นเก่า) */
function isMissingTable_(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '');
  return code === 'PGRST205' || code === '42P01' || (/issue_logs/.test(msg) && /does not exist|schema cache/.test(msg));
}

/* ---------------- วันที่ (วันตามปฏิทินไทย เป็นสตริง YYYY-MM-DD ล้วน) ---------------- */

function todayBkk_(): string { return fmtDateBkk(new Date()); }

/** บวก/ลบวันของสตริงวันที่ — คิดแบบ UTC ทั้งไปและกลับ จึงไม่คลาดเพราะโซนเวลา */
function addDays_(ymd: string, n: number): string {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** วันที่มีจริงไหม (2026-02-30 = ไม่มี) */
function isRealDate_(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

interface DayRange { from: string; to: string; label: string; clamped: boolean }

/** ช่วงวันที่จาก preset ชุดเดียวกับทั้งเว็บ (RANGE_PRESETS ใน lib/ui/helpers.ts) */
function resolveDays_(p: any): DayRange {
  const today = todayBkk_();
  let from = today, to = today, label = 'วันนี้', clamped = false;
  switch (String((p && p.preset) || 'today')) {
    case 'yesterday': from = to = fmtDateBkk(daysAgo(1)); label = 'เมื่อวานนี้'; break;
    case '3d': from = fmtDateBkk(daysAgo(2)); label = '3 วันล่าสุด'; break;
    case '7d': from = fmtDateBkk(daysAgo(6)); label = '7 วันล่าสุด'; break;
    case '30d': from = fmtDateBkk(daysAgo(29)); label = '30 วันล่าสุด'; break;
    case 'month': from = today.slice(0, 8) + '01'; label = 'เดือนนี้'; break;
    case 'custom': {
      const f = String(p.from || ''), t = String(p.to || '');
      from = isRealDate_(f) ? f : today;
      to = isRealDate_(t) ? t : today;
      if (to > today) to = today;          // ไม่มีบันทึกล่วงหน้า
      if (from > to) from = to;            // เลือกสลับกัน
      const minFrom = addDays_(to, -(MAX_RANGE_DAYS - 1));
      if (from < minFrom) { from = minFrom; clamped = true; }
      label = from === to ? from : from + ' ถึง ' + to;
      break;
    }
    default: break;                        // today
  }
  return { from, to, label, clamped };
}

/* ---------------- ตัวตนคนเรียก (อ่านจาก DB) ---------------- */

interface Me {
  username: string;
  name: string;
  role: Role;
  adminUserId: string;
  canAdd: boolean;
  canEditAll: boolean;
}

async function me_(): Promise<Me> {
  const c = await caller();
  if (!c.username) err_('ยังไม่ได้เข้าสู่ระบบ', 401);
  // username ใน session = ค่าที่เก็บใน DB ตอน login (ตัวพิมพ์ตรงกัน) จึงเทียบตรงได้ ไม่ต้องใช้ ilike
  const { data, error } = await db
    .from('app_users')
    .select('username,name,role,admin_user_id,enabled')
    .eq('username', c.username)
    .limit(1)
    .maybeSingle();
  if (error) err_('ตรวจสิทธิ์ไม่สำเร็จ ลองใหม่อีกครั้ง', 500);
  if (!data || !data.enabled) err_('บัญชีนี้ใช้งานไม่ได้แล้ว — ติดต่อผู้ดูแลระบบ', 403);
  const role = String(data.role || '') as Role;
  if (!ROLE_LABEL[role]) err_('สิทธิ์ของคุณเข้าถึงส่วนนี้ไม่ได้', 403);
  return {
    username: String(data.username),
    name: String(data.name || '').trim() || String(data.username),
    role,
    adminUserId: String(data.admin_user_id || ''),
    canAdd: ISSUELOG_WRITE_ROLES.indexOf(role) >= 0,
    canEditAll: ISSUELOG_EDIT_ALL_ROLES.indexOf(role) >= 0,
  };
}

/* ---------------- ยูนิตจากหน้าจับคู่ยูนิต (U Map) ---------------- */

interface UnitInfo { units: string[]; unitsOfAdmin: Record<string, string[]> }
let unitCache_: { at: number; v: UnitInfo } | null = null;
const UNIT_TTL_MS = 5 * 60 * 1000;

/** UN1, UN1LOAS, UN2 … UN12 — เรียงตามเลขก่อน แล้วค่อยตามตัวอักษรท้าย */
function unitSort_(a: string, b: string): number {
  const ma = a.match(/^(\D*)(\d+)(.*)$/), mb = b.match(/^(\D*)(\d+)(.*)$/);
  if (ma && mb && ma[1] === mb[1]) {
    const d = Number(ma[2]) - Number(mb[2]);
    if (d) return d;
    return ma[3].localeCompare(mb[3]);
  }
  return a.localeCompare(b);
}

/** รายชื่อยูนิต + ยูนิตของแอดมินแต่ละคน — จำไว้ 5 นาที (เอกสาร U Map ทั้งก้อนไม่ต้องดึงทุกครั้งที่เปิดหน้า) */
async function units_(): Promise<UnitInfo> {
  if (unitCache_ && Date.now() - unitCache_.at < UNIT_TTL_MS) return unitCache_.v;
  const doc: any = await getUMapDoc().catch(() => null);
  const set: Record<string, 1> = {};
  const unitsOfAdmin: Record<string, string[]> = {};
  ((doc && doc.units) || []).forEach((u: any) => {
    const code = String((u && u.u) || '').trim();
    if (!code) return;
    set[code] = 1;
    ((u && u.admins) || []).forEach((m: any) => {
      const id = String((m && m.id) || '');
      if (id) (unitsOfAdmin[id] = unitsOfAdmin[id] || []).push(code);
    });
  });
  const v: UnitInfo = { units: Object.keys(set).sort(unitSort_), unitsOfAdmin };
  // ดึงไม่สำเร็จ = ไม่จำ (รอบหน้าลองใหม่)
  if (doc) unitCache_ = { at: Date.now(), v };
  return v;
}

/** ยูนิตเริ่มต้นในฟอร์ม = ยูนิตที่บัญชีนี้ถูกจับคู่ไว้ในหน้าจับคู่ยูนิต (หลายยูนิต = อันแรก · ไม่มี = '') */
function defaultUnitOf_(u: UnitInfo, me: { adminUserId?: string | null }): string {
  return ((me.adminUserId && u.unitsOfAdmin[me.adminUserId]) || []).slice().sort(unitSort_)[0] || '';
}

/* ---- ใช้ร่วมกับหน้า "ข้อความตอบลูกค้า" (lib/api/replyscripts.ts) — ตัวตนจาก DB และยูนิตจาก U Map ชุดเดียวกัน ---- */

/** คนที่เรียกอยู่ (อ่านสิทธิ์จาก DB) — canAdd = ฝ่ายขาย (ผู้ดูแลระบบ / CEO / Head / Deputy / ระดับแอดมิน) */
export const currentUser = me_;
export { unitSort_ as unitSort };

/** รายชื่อยูนิตทั้งหมด + ยูนิตที่บัญชีนี้ถูกจับคู่ไว้ ('' = ไม่มี) */
export async function unitsFor(me: { adminUserId: string }): Promise<{ units: string[]; own: string }> {
  const u = await units_();
  return { units: u.units, own: defaultUnitOf_(u, me) };
}

/* ---------------- แถว DB → ของที่ส่งให้หน้าเว็บ ---------------- */

export interface IssueEntry {
  id: number;
  date: string;          // log_date
  unit: string;
  problem: string;
  firstFix: string;
  fixDetail: string;
  evidence: string;
  drive: string;         // ลิงก์ Google Drive หรือ ''
  coord: string[];
  status: 'doing' | 'done';
  byName: string;
  createdAt: string;     // เวลาไทย 'YYYY-MM-DDTHH:mm:ss'
  doneAt: string;        // เวลาไทย หรือ ''
  editedAt: string;      // เวลาไทยของการแก้ล่าสุด หรือ '' (ยังไม่เคยแก้)
  editedByName: string;
  ver: string;           // updated_at ดิบ — ส่งกลับมาตอนแก้/ลบ ใช้จับว่ามีคนแก้ตัดหน้าไหม
  mine: boolean;
  canEdit: boolean;
}

function bkk_(iso: unknown): string {
  if (!iso) return '';
  const d = new Date(String(iso));
  return isNaN(d.getTime()) ? '' : fmtDateTimeBkk(d);
}

function toEntry_(r: any, me: Me): IssueEntry {
  const mine = String(r.created_by || '').toLowerCase() === me.username.toLowerCase();
  const editedBy = String(r.updated_by_name || '');
  return {
    id: Number(r.id),
    date: String(r.log_date || '').slice(0, 10),
    unit: String(r.unit || ''),
    problem: String(r.problem || ''),
    firstFix: String(r.first_fix || ''),
    fixDetail: String(r.fix_detail || ''),
    evidence: String(r.evidence_url || ''),
    drive: String(r.drive_url || ''),
    coord: Array.isArray(r.coord_roles) ? r.coord_roles.map(String) : [],
    status: r.status === 'done' ? 'done' : 'doing',
    byName: String(r.created_by_name || '') || 'ไม่ทราบชื่อ',
    createdAt: bkk_(r.created_at),
    doneAt: r.status === 'done' ? bkk_(r.done_at) : '',
    editedAt: editedBy ? bkk_(r.updated_at) : '',
    editedByName: editedBy,
    ver: String(r.updated_at || ''),
    mine,
    canEdit: me.canEditAll || (me.canAdd && mine),
  };
}

/* ---------------- ตรวจข้อมูลที่ส่งมา ---------------- */

/** ข้อความหลายบรรทัด: ตัดช่องว่างหัวท้าย · \r\n → \n · ตัด NUL (Postgres เก็บไม่ได้) · ยาวเกิน = แจ้งชื่อช่อง */
function cleanText_(v: unknown, max: number, field: string): string {
  const s = String(v === undefined || v === null ? '' : v)
    .replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  if (s.length > max) err_(field + 'ยาวเกิน ' + max.toLocaleString('en-US') + ' ตัวอักษร');
  return s;
}

interface CleanInput {
  log_date: string; unit: string; problem: string; first_fix: string; fix_detail: string;
  evidence_url: string; drive_url: string; coord_roles: string[]; status: 'doing' | 'done';
}

/** keep = ค่าเดิมของบันทึกที่กำลังแก้ (เพิ่มใหม่ = ค่าว่าง) — ค่าเดิมผ่านเสมอ แม้กติกาจะเปลี่ยนไปแล้ว */
async function cleanInput_(p: any, keep: { unit: string; date: string; drive: string }): Promise<CleanInput> {
  const today = todayBkk_();
  const d = String(p.date || '').trim();
  if (!isRealDate_(d)) err_('วันที่ไม่ถูกต้อง');
  if (d > today) err_('เลือกวันที่ล่วงหน้าไม่ได้');
  if (d !== keep.date && d < addDays_(today, -MAX_BACKDATE_DAYS)) err_('ย้อนหลังได้ไม่เกิน 1 ปี');

  const unit = String(p.unit || '').trim();
  if (!unit) err_('เลือกยูนิตก่อนบันทึก');
  // ยูนิตต้องมีในหน้าจับคู่ยูนิต — ยกเว้นค่าเดิมของบันทึกที่กำลังแก้ (ยูนิตถูกลบจาก U Map ทีหลัง ต้องยังแก้เรื่องอื่นได้)
  // ดึง U Map ไม่ได้/ยังไม่มียูนิตเลย = รับรหัสที่หน้าตาเป็นรหัสยูนิต (ไม่ให้บันทึกไม่ได้ทั้งทีมเพราะหน้าอื่นล่ม)
  const { units } = await units_();
  if (unit !== keep.unit && unit !== ALL_UNITS) {
    if (units.length ? units.indexOf(unit) < 0 : !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,23}$/.test(unit)) {
      err_('ไม่พบยูนิตนี้ในหน้าจับคู่ยูนิต');
    }
  }

  const problem = cleanText_(p.problem, MAX_LEN.problem, 'ปัญหาที่เจอ');
  if (!problem) err_('กรอกปัญหาที่เจอก่อนบันทึก');
  const first_fix = cleanText_(p.firstFix, MAX_LEN.firstFix, 'แนวทางแก้ไขเบื้องต้น');
  const fix_detail = cleanText_(p.fixDetail, MAX_LEN.fixDetail, 'รายละเอียดการแก้ไข');

  const evidence_url = String(p.evidence || '').trim();
  if (evidence_url) {
    if (evidence_url.length > MAX_LEN.evidence) err_('ลิงก์หลักฐานยาวเกินไป');
    if (!CANVA_RE.test(evidence_url)) err_('หลักฐานต้องเป็นลิงก์ Canva ที่ขึ้นต้นด้วย https://www.canva.com หรือ https://canva.link');
  }
  // ไม่ส่งช่อง drive มาเลย = คงค่าเดิม (ไม่ใช่ล้าง) — หน้าเว็บที่เปิดค้างตั้งแต่ก่อนมีช่องนี้ยังเป็นโค้ดเก่า
  // ถ้าตีความว่า "ล้าง" คนที่กดแก้จากหน้าเก่าจะลบลิงก์ Drive ที่คนอื่นเพิ่งใส่ไปโดยไม่รู้ตัว
  const drive_url = p.drive === undefined ? keep.drive : String(p.drive || '').trim();
  if (drive_url && drive_url !== keep.drive) {
    if (drive_url.length > MAX_LEN.drive) err_('ลิงก์ Google Drive ยาวเกินไป');
    if (!DRIVE_RE.test(drive_url)) err_('ช่อง Google Drive ต้องเป็นลิงก์ที่ขึ้นต้นด้วย https://drive.google.com หรือ https://docs.google.com');
  }

  // ตัวเลือกที่ไม่รู้จักทิ้งเงียบๆ · เรียงตามลำดับมาตรฐานเสมอ (ไม่ขึ้นกับลำดับที่กด)
  const picked: string[] = Array.isArray(p.coord) ? p.coord.map(String) : [];
  const coord_roles = COORD_ROLES.filter((r) => picked.indexOf(r) >= 0);

  const st = String(p.status || 'doing');
  if (st !== 'doing' && st !== 'done') err_('สถานะไม่ถูกต้อง');

  return { log_date: d, unit, problem, first_fix, fix_detail, evidence_url, drive_url, coord_roles, status: st as 'doing' | 'done' };
}

function cleanId_(v: unknown): number {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) err_('ไม่พบบันทึกนี้', 404);
  return id;
}

/** อ่านบันทึก 1 อันพร้อมเช็คว่าแก้/ลบได้ไหม + มีคนแก้ตัดหน้าไหม */
async function loadForWrite_(id: number, ver: unknown, me: Me): Promise<any> {
  // COLS เป็นสตริงต่อกัน — ชนิดข้อมูลของ supabase-js อ่านไม่ออก (ได้ GenericStringError) จึงระบุเป็น any เอง
  const { data, error } = (await db.from('issue_logs').select(COLS).eq('id', id).maybeSingle()) as { data: any; error: any };
  if (error) {
    if (isMissingTable_(error)) err_('ยังไม่ได้เปิดใช้หน้าบันทึกแก้ปัญหา — แจ้งผู้ดูแลระบบ', 503);
    err_('อ่านบันทึกไม่สำเร็จ ลองใหม่อีกครั้ง', 500);
  }
  if (!data) err_('บันทึกนี้ถูกลบไปแล้ว', 404, 'gone');
  const mine = String(data.created_by || '').toLowerCase() === me.username.toLowerCase();
  if (!(me.canEditAll || (me.canAdd && mine))) err_('แก้หรือลบได้เฉพาะบันทึกของตัวเอง', 403);
  if (ver && String(ver) !== String(data.updated_at)) {
    const who = String(data.updated_by_name || data.created_by_name || '');
    const at = bkk_(data.updated_at).slice(11, 16);
    err_('บันทึกนี้เพิ่งถูกแก้' + (who ? 'โดย ' + who : '') + (at ? ' เมื่อ ' + at + ' น.' : '') +
      ' — ปิดหน้าต่างแล้วกดแก้ไขอีกครั้ง', 409, 'conflict');
  }
  return data;
}

/* ---------------- actions ---------------- */

/**
 * ลายนิ้วมือของข้อมูลที่หน้านี้กำลังดู: จำนวนแถว + เวลาแก้ล่าสุด (ทั้งในช่วง และเรื่องค้างก่อนช่วง) + ตัวตนคนดู
 * คำขอเล็กมาก (แถวเดียว + ตัวนับ) — รีเฟรชอัตโนมัติทุก 5 นาทีส่งลายนิ้วมือเดิมมา ถ้าเหมือนเดิมตอบแค่ "ไม่เปลี่ยน"
 * เหตุผล: ฝ่ายอื่นเปิดหน้านี้ค้างทั้งวัน · โหลดข้อความทั้งช่วงซ้ำทุก 5 นาทีกินโควตา egress ของ Supabase
 * เพิ่ม/ลบ = จำนวนเปลี่ยน · แก้ = เวลาแก้ล่าสุดเปลี่ยน · เรื่องเก่าเปลี่ยนเป็นเสร็จ = จำนวนเรื่องค้างเปลี่ยน
 */
async function stamp_(r: DayRange, me: Me): Promise<{ key: string; total: number }> {
  const [a, b]: any[] = await Promise.all([
    db.from('issue_logs').select('updated_at', { count: 'exact' })
      .gte('log_date', r.from).lte('log_date', r.to)
      .order('updated_at', { ascending: false }).limit(1),
    db.from('issue_logs').select('updated_at', { count: 'exact' })
      .eq('status', 'doing').lt('log_date', r.from)
      .order('updated_at', { ascending: false }).limit(1),
  ]);
  if (a.error) throw a.error;
  if (b.error) throw b.error;
  const top = (x: any) => String((x.data && x.data[0] && x.data[0].updated_at) || '');
  const total = Number(a.count) || 0;
  return {
    key: [r.from, r.to, me.role, me.name, me.adminUserId, total, top(a), Number(b.count) || 0, top(b)].join('|'),
    total,
  };
}

/** บันทึกในช่วง ใหม่ → เก่า ไม่เกิน ROW_CAP แถว
 *  ⚠️ Supabase ตัดคำตอบที่ 1,000 แถวเงียบๆ — ช่วงยาว (เดือน / เลือกเอง 92 วัน) เกินได้ จึงไล่ทีละหน้า
 *  เรียงด้วย id ปิดท้าย (ไม่ซ้ำ) ลำดับจึงนิ่ง ไม่ข้าม/ซ้ำแถวรอยต่อหน้า */
async function newestRows_(r: DayRange): Promise<any[]> {
  const PAGE = 1000;
  const out: any[] = [];
  for (let off = 0; off < ROW_CAP; off += PAGE) {
    const want = Math.min(PAGE, ROW_CAP - off);
    const res: any = await db.from('issue_logs').select(COLS)
      .gte('log_date', r.from).lte('log_date', r.to)
      .order('log_date', { ascending: false }).order('created_at', { ascending: false }).order('id', { ascending: false })
      .range(off, off + want - 1);
    if (res.error) throw res.error;
    const rows = (res.data || []) as any[];
    out.push(...rows);
    if (rows.length < want) break;
  }
  return out;
}

async function staleRows_(r: DayRange): Promise<any[]> {
  const res: any = await db.from('issue_logs').select(COLS)
    .eq('status', 'doing').lt('log_date', r.from)
    .order('log_date', { ascending: false }).order('created_at', { ascending: false })
    .limit(STALE_LIMIT + 1);
  if (res.error) throw res.error;
  return (res.data || []) as any[];
}

async function list_(p: any, me: Me) {
  const r = resolveDays_(p);
  const today = todayBkk_();
  let rows: any[] = [];
  let srows: any[] = [];
  let missing = false;
  let stamp = { key: '', total: 0 };
  let uInfo: UnitInfo = { units: [], unitsOfAdmin: {} };
  try {
    // รายชื่อยูนิตอยู่ในลายนิ้วมือด้วย — เดิมไม่อยู่ ทีมเพิ่มยูนิตใหม่ในหน้าจับคู่ยูนิต (U6 / U30, 9 ธ.ค. 69)
    // แล้วหน้าที่เปิดค้างไว้ได้ "ไม่มีอะไรเปลี่ยน" ทุกรอบ ฟอร์มจึงไม่มียูนิตใหม่จนกว่าจะกดรีเฟรชเบราว์เซอร์
    // units_ จำไว้ 5 นาทีต่อเครื่อง จึงไม่ได้อ่าน U Map ทุกรอบรีเฟรช
    [stamp, uInfo] = await Promise.all([stamp_(r, me), units_()]);
    // + ยูนิตเริ่มต้นของคนที่เปิด (ย้ายแอดมินไปยูนิตอื่นในหน้าจับคู่ยูนิต ฟอร์มก็ตามทัน)
    stamp.key += '|' + uInfo.units.join(',') + '|' + defaultUnitOf_(uInfo, me);
    // รีเฟรชอัตโนมัติ + ไม่มีอะไรเปลี่ยน = ไม่ส่งรายการซ้ำ (หน้าเว็บใช้ของที่วาดอยู่ต่อ)
    if (p.since && String(p.since) === stamp.key) return { unchanged: true, stamp: stamp.key };
    [rows, srows] = await Promise.all([newestRows_(r), staleRows_(r)]);
  } catch (e) {
    if (!isMissingTable_(e)) err_('โหลดบันทึกไม่สำเร็จ ลองใหม่อีกครั้ง', 500);
    missing = true;
    uInfo = await units_();   // units_ ไม่โยน error (U Map ล่ม = รายชื่อว่าง)
  }
  const base = {
    today,
    range: r,
    units: uInfo.units,
    allUnits: ALL_UNITS,
    coordOptions: COORD_ROLES,
    me: {
      name: me.name,
      roleLabel: ROLE_LABEL[me.role],
      // ตำแหน่งที่ตรงกับตัวเลือก "ประสานงานกับใคร" ('' = ไม่มี เช่น ระดับแอดมิน / ผู้ดูแลระบบ)
      coordLabel: COORD_ROLES.indexOf(ROLE_LABEL[me.role]) >= 0 ? ROLE_LABEL[me.role] : '',
      canAdd: me.canAdd,
      canEditAll: me.canEditAll,
      // ยูนิตเริ่มต้นในฟอร์ม = ยูนิตที่บัญชีนี้ถูกจับคู่ไว้ในหน้าจับคู่ยูนิต (หลายยูนิต = อันแรก · ไม่มี = ให้เลือกเอง)
      defaultUnit: defaultUnitOf_(uInfo, me),
    },
  };
  if (missing) {
    return { ...base, setupNeeded: true, entries: [], total: 0, stale: [], staleTruncated: false, stamp: '' };
  }
  return {
    ...base,
    setupNeeded: false,
    entries: rows.map((x) => toEntry_(x, me)),
    // total = จำนวนจริงทั้งช่วง (มากกว่า entries ได้เมื่อเกิน ROW_CAP — หน้าเว็บบอกให้เลือกช่วงแคบลง)
    total: Math.max(stamp.total, rows.length),
    stale: srows.slice(0, STALE_LIMIT).map((x) => toEntry_(x, me)),
    staleTruncated: srows.length > STALE_LIMIT,
    stamp: stamp.key,
  };
}

async function create_(p: any, me: Me) {
  if (!me.canAdd) err_('บัญชีนี้ดูบันทึกได้อย่างเดียว', 403);
  const v = await cleanInput_(p, { unit: '', date: '', drive: '' });
  const now = new Date().toISOString();
  const { data, error } = await db.from('issue_logs').insert({
    ...v,
    done_at: v.status === 'done' ? now : null,
    created_by: me.username,
    created_by_name: me.name,
    created_at: now,
    updated_at: now,
  }).select(COLS).single();
  if (error) {
    if (isMissingTable_(error)) err_('ยังไม่ได้เปิดใช้หน้าบันทึกแก้ปัญหา — แจ้งผู้ดูแลระบบ', 503);
    err_('บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง', 500);
  }
  return { ok: true, entry: toEntry_(data, me) };
}

async function update_(p: any, me: Me) {
  if (!me.canAdd) err_('บัญชีนี้ดูบันทึกได้อย่างเดียว', 403);
  const id = cleanId_(p.id);
  const row = await loadForWrite_(id, p.ver, me);
  const v = await cleanInput_(p, {
    unit: String(row.unit || ''), date: String(row.log_date || '').slice(0, 10), drive: String(row.drive_url || ''),
  });
  const now = new Date().toISOString();
  // เวลาที่เสร็จ = ตอนที่เปลี่ยนเป็นเสร็จครั้งแรก — แก้ข้อความทีหลังเวลาเดิมไม่เลื่อน · เปลี่ยนกลับเป็นดำเนินการอยู่ = ล้าง
  const done_at = v.status === 'done' ? (row.status === 'done' && row.done_at ? row.done_at : now) : null;
  const { data, error } = await db.from('issue_logs')
    .update({ ...v, done_at, updated_by_name: me.name, updated_at: now })
    .eq('id', id)
    .eq('updated_at', row.updated_at)   // มีคนแก้ระหว่างที่เราอ่าน-เขียน = ไม่ทับของเขา
    .select(COLS);
  if (error) err_('บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง', 500);
  if (!data || !data.length) {
    err_('บันทึกนี้เพิ่งถูกแก้หรือลบโดยคนอื่น — ปิดหน้าต่างแล้วกดแก้ไขอีกครั้ง', 409, 'conflict');
  }
  return { ok: true, entry: toEntry_(data[0], me) };
}

async function delete_(p: any, me: Me) {
  if (!me.canAdd) err_('บัญชีนี้ดูบันทึกได้อย่างเดียว', 403);
  const id = cleanId_(p.id);
  await loadForWrite_(id, p.ver, me);
  const { error } = await db.from('issue_logs').delete().eq('id', id);
  if (error) err_('ลบไม่สำเร็จ ลองใหม่อีกครั้ง', 500);
  return { ok: true, id };
}

export async function apiIssueLog(params?: any) {
  const p = params || {};
  const me = await me_();
  switch (String(p.action || 'list')) {
    case 'list': return list_(p, me);
    case 'create': return create_(p, me);
    case 'update': return update_(p, me);
    case 'delete': return delete_(p, me);
    default: err_('ไม่รู้จักคำสั่งนี้');
  }
}

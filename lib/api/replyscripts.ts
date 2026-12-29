// lib/api/replyscripts.ts — หน้า "ข้อความตอบลูกค้า" (หน้า scripts · PE-357)
//
// ย้ายมาจาก Google Sheet 2 ไฟล์ของฝ่ายขาย: Step การตอบ (ข้อความ+รูปที่ส่งตามลำดับ) และ Bot บิ้ว (ตอบตามคีย์เวิร์ด)
// ใครทำอะไรได้ (พีกำหนด 29 ธ.ค. 69): ทุกคนในฝ่ายขาย (รวมระดับแอดมิน) แก้ได้ทุกยูนิต · ฝ่ายอื่นไม่เห็นหน้านี้
// ทุกการแก้เขียนประวัติพร้อมกันใน transaction เดียว (ฟังก์ชัน reply_edit ใน db/migrations/2026-12-29-reply-scripts.sql)
// ⚠️ แก้ที่นี่ไม่ได้เปลี่ยนบอทใน Botcake — ยังต้องมีคนเอาข้อความไปใส่เอง
//
// เหตุผลที่แก้ (ไม่บังคับ): เก็บใน reply_history.meta.why — ใส่พร้อมการแก้ หรือใส่/แก้ทีหลังได้เฉพาะรายการของตัวเอง (พีสั่ง 29 ธ.ค. 69)
//
// actions: load (ค่าเริ่มต้น) | history | badge | seen | edit | why
import { db } from '@/lib/db';
import { currentUser, unitsFor, unitSort } from '@/lib/api/issuelog';
import { fmtDateTimeBkk } from '@/lib/config';

type Me = Awaited<ReturnType<typeof currentUser>>;

/** ความยาวสูงสุดของแต่ละช่อง — ต้องตรงกับ MAX_LEN ใน lib/views/replyscripts.ts */
const MAX_LEN: Record<string, number> = { text: 5000, name: 1000, kw: 3000, ban: 3000, note: 3000, setName: 80, why: 300 };
const FIELD_LABEL: Record<string, string> = { name: 'ชื่อ', kw: 'คีย์เวิร์ด', ban: 'คำที่ห้ามมี', note: 'หมายเหตุ' };

/** pnCode = รหัสให้หน้าเว็บแยกกรณี (conflict = มีคนแก้ตัดหน้า · gone = ถูกลบไปแล้ว) */
function err_(msg: string, status = 400, pnCode = ''): never {
  const e: any = new Error(msg);
  e.status = status;
  if (pnCode) e.pnCode = pnCode;
  throw e;
}

/** ยังไม่ได้รัน migration (ฟังก์ชัน/ตารางไม่มี) */
function isMissing_(error: any): boolean {
  const code = String((error && error.code) || '');
  return code === 'PGRST202' || code === 'PGRST205' || code === '42P01' || code === '42883';
}

async function rpc_(fn: string, p: Record<string, unknown>): Promise<any> {
  const { data, error } = await db.rpc(fn, { p });
  if (error) throw error;
  return data;
}

function bkk_(iso: unknown): string {
  const d = new Date(String(iso || ''));
  return isNaN(d.getTime()) ? '' : fmtDateTimeBkk(d);
}
const withTime_ = (h: any) => ({ ...h, at: bkk_(h.at) });

/* ---------------- ตรวจของที่ส่งมา ---------------- */

/** ตัด NUL (Postgres เก็บไม่ได้) · \r\n → \n · ตัดบรรทัดว่างหัวท้าย (ช่องว่างหน้าบรรทัดแรกเก็บไว้ ทีมใช้จัดหน้า) */
function clean_(v: unknown, max: number, field: string): string {
  const s = String(v === undefined || v === null ? '' : v)
    .replace(/\u0000/g, '').replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
  if (s.length > max) err_(field + 'ยาวเกิน ' + max.toLocaleString('en-US') + ' ตัวอักษร');
  return s;
}

function id_(v: unknown): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) err_('ไม่พบรายการนี้ — กดรีเฟรชแล้วลองใหม่', 404, 'gone');
  return n;
}

const DRIVE_HOST = /^https:\/\/(drive\.google\.com|lh3\.googleusercontent\.com)\//i;
/** รหัสไฟล์จากลิงก์ Google Drive (หรือรหัสล้วน) · ไม่ใช่ลิงก์ไฟล์ = '' — ต้องตรงกับ driveId ใน lib/views/replyscripts.ts */
export function driveId(v: unknown): string {
  const s = String(v || '').trim();
  if (/^[\w-]{20,120}$/.test(s)) return s;
  if (!DRIVE_HOST.test(s) || /\/folders\//i.test(s)) return '';
  const m = s.match(/(?:\/d\/|[?&]id=)([\w-]{20,120})/);
  return m ? m[1] : '';
}

function size_(v: unknown): number | null {
  const n = Math.round(Number(v));
  return n > 0 && n <= 30000 ? n : null;
}

/** คำสั่งแก้ 1 ครั้ง → พารามิเตอร์ของ reply_edit (ส่งเฉพาะช่องที่รู้จัก ไม่ส่งของที่เบราว์เซอร์ใส่มาเกิน) */
async function editParams_(p: any, me: Me): Promise<Record<string, unknown>> {
  const op = String(p.op || '');
  const base = { op, user: me.username, name: me.name };
  const rev = p.rev === undefined || p.rev === null ? {} : { rev: Number(p.rev) || 0 };
  const dir = Number(p.dir) < 0 ? -1 : 1;
  const kind = p.kind === 'bot' ? 'bot' : 'step';
  const text = () => {
    const v = clean_(p.val, MAX_LEN.text, 'ข้อความ');
    if (!v.trim()) err_('ข้อความว่าง ถ้าไม่ใช้แล้วให้กด “ลบ”');
    return v;
  };
  const image = () => {
    const v = driveId(p.val);
    if (!v) err_('ลิงก์นี้ไม่ใช่ลิงก์ไฟล์ใน Google Drive');
    return { val: v, w: size_(p.w), h: size_(p.h) };
  };
  switch (op) {
    case 'item_update':
      return { ...base, id: id_(p.id), ...rev, ...(p.itemKind === 'i' ? image() : { val: text() }) };
    case 'item_add':
      return { ...base, rowId: id_(p.rowId), kind: p.itemKind === 'i' ? 'i' : 't', ...(p.itemKind === 'i' ? image() : { val: text() }) };
    case 'item_delete': return { ...base, id: id_(p.id), ...rev };
    case 'item_move': case 'row_move': return { ...base, id: id_(p.id), dir };
    case 'row_set': {
      const field = String(p.field || '');
      if (!FIELD_LABEL[field]) err_('ไม่รู้จักช่องที่แก้');
      return { ...base, id: id_(p.id), ...rev, field, val: clean_(p.val, MAX_LEN[field], FIELD_LABEL[field]).trim() };
    }
    case 'row_add': {
      const val = clean_(p.val, MAX_LEN.name, 'ชื่อ').trim();
      if (p.setId) return { ...base, setId: id_(p.setId), val };
      return { ...base, unit: await unit_(p.unit, me), kind, val };
    }
    case 'row_delete': case 'set_delete': return { ...base, id: id_(p.id) };
    // strict = "เลิกทำ" ที่เพิ่งกด — คนอื่นแก้จุดเดียวกันต่อแล้วจะไม่ทับ (ตอบ conflict)
    case 'revert': return { ...base, id: id_(p.id), ...(p.strict ? { strict: true } : {}) };
    case 'set_add': {
      const val = clean_(p.val, MAX_LEN.setName, 'ชื่อชุด').trim();
      if (!val) err_('ใส่ชื่อชุดก่อน');
      return { ...base, unit: await unit_(p.unit, me), kind, val, ...(p.copyFrom ? { copyFrom: id_(p.copyFrom) } : {}) };
    }
    case 'set_name': {
      const val = clean_(p.val, MAX_LEN.setName, 'ชื่อชุด').trim();
      if (!val) err_('ใส่ชื่อชุดก่อน');
      return { ...base, id: id_(p.id), val };
    }
    default: err_('ไม่รู้จักคำสั่งนี้');
  }
}

/** ยูนิตที่จะเพิ่มของใหม่เข้าไป ต้องมีในหน้าจับคู่ยูนิต หรือมีข้อความอยู่แล้ว */
async function unit_(v: unknown, me: Me): Promise<string> {
  const u = String(v || '').trim();
  const [{ units }, cur] = await Promise.all([unitsFor(me), db.from('reply_sets').select('id').eq('unit', u).limit(1)]);
  if (!u || (units.indexOf(u) < 0 && !(cur.data && cur.data.length))) err_('ไม่พบยูนิตนี้ในหน้าจับคู่ยูนิต');
  return u;
}

/* ---------------- actions ---------------- */

async function load_(p: any, me: Me) {
  const u = await unitsFor(me);
  // รายชื่อยูนิตจาก U Map อยู่ในลายนิ้วมือด้วย — ทีมเพิ่มยูนิตใหม่แล้วหน้าที่เปิดค้างต้องเห็น (บทเรียนจากหน้าบันทึกแก้ปัญหา)
  const tail = '||' + u.units.join(',');
  const since = String(p.since || '');
  let d: any;
  try {
    d = await rpc_('reply_load', {
      user: me.username, unit: String(p.unit || '').slice(0, 40), def: u.own,
      since: since.endsWith(tail) ? since.slice(0, since.length - tail.length) : '',
    });
  } catch (e) {
    if (isMissing_(e)) return { setupNeeded: true };
    throw e;
  }
  if (d.unchanged) return { unchanged: true };
  const has: Record<string, 1> = {};
  (d.units as any[]).forEach((x) => { has[x.u] = 1; });
  return {
    ...d,
    stamp: d.stamp + tail,
    // ยูนิตที่ยังไม่มีข้อความ (จากหน้าจับคู่ยูนิต) อยู่ท้ายรายการ — เลือกแล้วเริ่มเพิ่มได้เลย
    units: (d.units as any[]).sort((a, b) => unitSort(a.u, b.u))
      .concat(u.units.filter((x) => !has[x]).map((x) => ({ u: x, name: '', fresh: 0, empty: true }))),
    hist: (d.hist as any[]).map(withTime_),
    me: { name: me.name },
  };
}

async function history_(p: any, me: Me) {
  const d = await rpc_('reply_hist', {
    user: me.username, unit: String(p.unit || ''), by: String(p.by || ''), type: String(p.type || ''),
    before: Number(p.before) || 0, limit: 30,
  });
  return { ...d, rows: (d.rows as any[]).map(withTime_) };
}

const whyOf_ = (v: unknown): string => clean_(v, MAX_LEN.why, 'เหตุผล').replace(/\s*\n\s*/g, ' ').trim();

/** ใส่/แก้/ลบเหตุผลของประวัติ 1 รายการ — เฉพาะรายการที่คนนี้แก้เอง (ข้อความเดิม/ใหม่ในประวัติแก้ไม่ได้) · meta ช่องอื่น (ขนาดรูป) ต้องอยู่ครบ */
async function why_(id: number, why: string, me: Me) {
  const mine = () => db.from('reply_history');
  const { data, error } = await mine().select('meta').eq('id', id).eq('by_user', me.username).maybeSingle();
  if (error) throw error;
  if (!data) err_('ใส่เหตุผลได้เฉพาะรายการที่ตัวเองแก้', 403);
  const meta = { ...((data as any).meta || {}) };
  if (why) meta.why = why; else delete meta.why;
  const { error: upErr } = await mine().update({ meta }).eq('id', id).eq('by_user', me.username);
  if (upErr) throw upErr;
  return { ok: true, id, why };
}

async function edit_(p: any, me: Me) {
  const why = whyOf_(p.why);   // ตรวจก่อนแก้ — ยาวเกินต้องไม่แก้ไปแล้วครึ่งทาง
  const d = await rpc_('reply_edit', await editParams_(p, me));
  if (d && d.code === 'gone') err_('รายการนี้ถูกลบไปแล้ว', 404, 'gone');
  if (d && d.code === 'conflict') {
    const at = bkk_(d.at).slice(11, 16);
    err_('เพิ่งถูกแก้' + (d.by ? 'โดย ' + d.by : '') + (at ? ' เมื่อ ' + at + ' น.' : ''), 409, 'conflict');
  }
  // การแก้สำเร็จไปแล้ว — เหตุผลเก็บไม่เข้า ห้ามตอบว่าแก้ไม่สำเร็จ (คนจะกดซ้ำ) แค่บอกให้ใส่ใหม่
  let whyFailed = false;
  if (why && d.hist) {
    try { await why_(d.histId, why, me); d.hist.meta = { ...d.hist.meta, why }; }
    catch (e: any) { whyFailed = true; console.error('[apiReplyScripts] why', e?.code, e?.message); }
  }
  return { ...d, ...(d.hist ? { hist: withTime_(d.hist) } : {}), ...(whyFailed ? { whyFailed } : {}) };
}

export async function apiReplyScripts(p: any): Promise<unknown> {
  const params = p || {};
  const action = String(params.action || 'load');
  const me = await currentUser();
  if (!me.canAdd) err_('สิทธิ์ของคุณเข้าถึงส่วนนี้ไม่ได้', 403);
  try {
    switch (action) {
      case 'load': return await load_(params, me);
      case 'history': return await history_(params, me);
      case 'badge': return { count: Number(await rpc_('reply_badge', { user: me.username })) || 0 };
      case 'seen': return await rpc_('reply_mark_seen', { user: me.username, id: Math.max(0, Number(params.id) || 0) });
      case 'edit': return await edit_(params, me);
      case 'why': return await why_(id_(params.id), whyOf_(params.val), me);
      default: err_('ไม่รู้จักคำสั่งนี้');
    }
  } catch (e: any) {
    if (e && e.status) throw e;
    if (isMissing_(e)) return action === 'badge' ? { count: 0 } : { setupNeeded: true };
    console.error('[apiReplyScripts]', action, e?.code, e?.message);
    err_(action === 'edit' || action === 'why' ? 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง' : 'โหลดไม่สำเร็จ ลองใหม่อีกครั้ง', 500);
  }
}

// lib/api/sales.ts — พอร์ตจาก WebApi.gs::apiSales (อ่านจาก Sheet → อ่านจาก Postgres)
// server-side เท่านั้น: import { db, fetchAll } จาก @/lib/db
// เปลี่ยนแค่แหล่งอ่าน (readTable_ → fetchAll) + กรองช่วงเวลาใน query เพื่อเลี่ยง 1000-row cap
import { db, fetchAll, fetchAllSliced, fetchAllDateSliced, dbStats, type FetchCancel } from '@/lib/db';
import { chatDailyRpc } from '@/lib/api/chatagg';
import { getPageUnitMap, getUnitNotes, getUnitPages } from './umap';
import { nicknameByName } from './adminsettings';
import {
  EXCLUDED_STATUSES,
  NEED_CHECK_STATUSES,
  ORDER_STATUS_TH,
  BKK_OFFSET_MS,
  num,
  money_,
  isPlaceholderOrder,
  parsePancakeTime,
  fmtDateBkk,
  startOfDayBkk,
  daysAgo,
  UNIT_CLOSE_TARGET,
  AD_VAT_RATE,
  LAK_MONEY_SCALE,
  FX_LAK_STATE_KEY,
} from '@/lib/config';

type Row = Record<string, any>;

export interface Range {
  start: Date;
  end: Date;
  prevStart: Date;
  prevEnd: Date;
  label: string;
  prevLabel: string;   // ชื่อสั้นของหน้าต่างเทียบ เช่น '1 วันที่แล้ว' (ทูลทิปกราฟใช้)
  prevWindow: string;  // ช่วงจริงที่เทียบ เช่น '24 ก.ค. 00:00–14:32 น.' (legend/caption ใช้)
}

/* ---------------- utilities (พอร์ตจาก WebApi.gs) ---------------- */

/** ค่าจาก DB อาจเป็น number/string — แปลงเป็นตัวเลขเสมอ (0 เมื่อ NaN) */
function toNum_(v: unknown): number {
  return num(v);
}

/** boolean column คืน true/false อยู่แล้ว แต่รองรับ string 'TRUE' ด้วย */
function toBool_(v: unknown): boolean {
  return v === true || String(v).toUpperCase() === 'TRUE';
}

/** timestamptz เป็น ISO string / date เป็น 'YYYY-MM-DD' → Date (เวลาไทย) */
function toDate_(v: unknown): Date | null {
  if (v instanceof Date) return v;
  return parsePancakeTime(v);
}

function toDateStr_(v: unknown): string {
  const d = toDate_(v);
  return d ? fmtDateBkk(d) : '';
}

/** ชั่วโมงของวัน (0-23) ตามเวลาไทย — แทน Date.getHours() เดิม (GAS รันบนโซนไทย) */
function bkkHour_(d: Date): number {
  return new Date(d.getTime() + BKK_OFFSET_MS).getUTCHours();
}

const TH_MON_ = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

/** 'HH:mm' เวลาไทย */
function bkkHm_(d: Date): string {
  const t = new Date(d.getTime() + BKK_OFFSET_MS);
  return ('0' + t.getUTCHours()).slice(-2) + ':' + ('0' + t.getUTCMinutes()).slice(-2);
}

/** '24 ก.ค. 14:32' (หรือ '24 ก.ค.' เมื่อ withTime=false) — เวลาไทย ไว้บอกช่วงให้คนอ่านเข้าใจ */
function bkkDT_(d: Date, withTime = true): string {
  const ymd = fmtDateBkk(d);
  const s = Number(ymd.slice(8, 10)) + ' ' + (TH_MON_[Number(ymd.slice(5, 7)) - 1] || '');
  return withTime ? s + ' ' + bkkHm_(d) : s;
}

/**
 * platform string → กลุ่มช่องทาง 'facebook' | 'line' | 'other'
 * ใช้กติกาเดียวกันทุกหน้า (facebook รวม instagram/messenger)
 */
function platformChannel_(pf: unknown): string {
  const s = String(pf || '').toLowerCase();
  if (s === 'line') return 'line';
  if (s === 'facebook' || s === 'instagram' || s === 'messenger') return 'facebook';
  return s ? 'other' : 'facebook';
}

/** platform ของออเดอร์ → 'facebook' | 'line' | 'other' */
function orderChannel_(o: Row): string {
  return platformChannel_(o.platform);
}

function pctChange_(cur: number, prev: number): number | null {
  if (!prev) return null;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
}

function inRange_(d: Date | null, r: Range): boolean {
  return !!d && d.getTime() >= r.start.getTime() && d.getTime() <= r.end.getTime();
}

function inPrevRange_(d: Date | null, r: Range): boolean {
  return !!d && d.getTime() >= r.prevStart.getTime() && d.getTime() < r.prevEnd.getTime();
}

/** cutoff 24 ชม. สำหรับข้อมูลบทสนทนา */
function convCutoff_(): number {
  return Date.now() - 24 * 3600 * 1000;
}

/**
 * แปลง params ช่วงเวลา → {start, end, prevStart, prevEnd, label}
 * preset: today | yesterday | 3d | 7d | 30d | month | custom (from/to = 'yyyy-MM-dd')
 * ⚠️ ต้องมีครบทุก key ใน RANGE_PRESETS (lib/ui/helpers.ts) — key ที่ไม่มี case จะตกไป default = วันนี้ เงียบๆ
 */
export function resolveRange_(params: any): Range {
  const p = params || {};
  const preset = p.preset || 'today';
  const now = new Date();
  let start: Date;
  let end: Date = now;
  let label: string;
  switch (preset) {
    case 'yesterday':
      // เมื่อวาน = ทั้งวัน 00:00:00.000–23:59:59.999 เวลาไทย
      // (ไม่ตัดที่ "ตอนนี้" เหมือน preset อื่น — วันมันจบไปแล้ว ต้องได้ยอดเต็มวัน)
      start = daysAgo(1);
      end = new Date(startOfDayBkk(now).getTime() - 1);
      label = 'เมื่อวานนี้';
      break;
    case '3d':
      start = daysAgo(2); // 3 วันล่าสุด "รวมวันนี้" — กติกาเดียวกับ 7d/30d
      label = '3 วันล่าสุด';
      break;
    case '7d':
      start = daysAgo(6);
      label = '7 วันล่าสุด';
      break;
    case '30d':
      start = daysAgo(29);
      label = '30 วันล่าสุด';
      break;
    case 'month': {
      const ymd = fmtDateBkk(now); // YYYY-MM-DD (ไทย)
      start = new Date(`${ymd.slice(0, 7)}-01T00:00:00+07:00`);
      label = 'เดือนนี้';
      break;
    }
    case 'custom':
      start = parsePancakeTime((p.from || fmtDateBkk(now)) + 'T00:00:00') as Date;
      end = parsePancakeTime((p.to || fmtDateBkk(now)) + 'T23:59:59') as Date;
      if (end.getTime() > now.getTime()) end = now;
      label = (p.from || '') + ' ถึง ' + (p.to || '');
      break;
    default: // today
      start = startOfDayBkk(now);
      label = 'วันนี้';
  }
  const span = end.getTime() - start.getTime();
  // ช่วงเปรียบเทียบ: 'prev' = เลื่อนถอยเท่าช่วงที่เลือก | 'prevN' = เลื่อนถอย N วันตรงๆ
  // (เช่น "วันนี้ + เทียบ 7 วันที่แล้ว" = เทียบกับวันเดียวกันสัปดาห์ก่อน)
  // clamp ไม่ให้เลื่อนน้อยกว่าความยาวช่วง — ไม่งั้นหน้าต่างเทียบซ้อนกับช่วงที่เลือกเอง เทรนด์เพี้ยน
  // (เลือก 30 วัน + เทียบ 7 วันที่แล้ว → ถอยเท่าช่วงแทน = เทียบช่วงก่อนหน้าปกติ)
  let shiftMs = span;
  // 'yesterday' จบที่ 23:59:59.999 → span สั้นกว่าวันจริง 1ms ถ้าเลื่อนถอยเท่า span
  // ช่วงเทียบจะเริ่ม 00:00:00.001 แล้วออเดอร์ตอนเที่ยงคืนตรงของวันก่อนหน้าหลุด — เลื่อนเต็มวันแทน
  if (preset === 'yesterday') shiftMs = 86400000;
  // prev1/prev3 (บอสสั่งเพิ่ม) ใช้กติกาเดียวกับ prev7/prev30 เป๊ะ — คง clamp ไว้เหมือนเดิม
  const shiftDaysWant = ({ prev1: 1, prev3: 3, prev7: 7, prev30: 30 } as Record<string, number>)[String(p.compare)];
  if (shiftDaysWant) shiftMs = Math.max(shiftDaysWant * 86400000, span);
  const prevStart = new Date(start.getTime() - shiftMs);
  const prevEnd = new Date(prevStart.getTime() + span);
  // ---- ป้ายบอกว่า "เทียบกับอะไร" (เดิมหน้าเว็บเขียน "ช่วงก่อนหน้า" ตายตัว ทั้งที่อาจเทียบ 7/30 วัน) ----
  // clamp อาจดันหน้าต่างเทียบให้ถอยไกลกว่าที่ผู้ใช้เลือก → บอกตามจริงว่ากลายเป็นช่วงก่อนหน้า
  const shiftDaysReal = Math.round(shiftMs / 86400000);
  const prevLabel = (shiftDaysWant && shiftDaysReal <= shiftDaysWant)
    ? shiftDaysWant + ' วันที่แล้ว'
    : 'ช่วงก่อนหน้า';
  // ⚠️ เคสที่คนอ่านผิดบ่อย: preset=today + เทียบช่วงก่อนหน้า → span = แค่ชั่วโมงที่ผ่านไปวันนี้
  //    หน้าต่างเทียบเลยเป็น "เมื่อวานช่วงบ่าย-ดึก" ไม่ใช่ทั้งวัน — จึงส่งช่วงจริงไปโชว์เสมอ
  const prevWindow = fmtDateBkk(prevStart) === fmtDateBkk(prevEnd)
    ? bkkDT_(prevStart) + '–' + bkkHm_(prevEnd) + ' น.'
    : bkkDT_(prevStart) + ' – ' + bkkDT_(prevEnd) + ' น.';
  return {
    start,
    end,
    prevStart,
    prevEnd,
    label,
    prevLabel,
    prevWindow,
  };
}

/** items_json อาจเป็น jsonb (array แล้ว) หรือ string — คืน array เสมอ */
function parseItems_(v: any): any[] {
  if (Array.isArray(v)) return v;
  try {
    return JSON.parse(String(v || '[]'));
  } catch (e) {
    return [];
  }
}

/* ---------------- โหลดออเดอร์ (เฉพาะช่วงที่ต้องใช้) ---------------- */

// ช่วงเปรียบเทียบใช้แค่ยอดรวม → คอลัมน์เบา | ช่วงปัจจุบันต้องทำ Top เพจ/สินค้า → เพิ่ม page+items
// (แยกกันเพื่อไม่ให้ payload บวม: items_json ของช่วง prev 30 วันไม่มีใครใช้)
// items_count ต้องมีเสมอ — isPlaceholderOrder() ใช้ตัดออเดอร์เปล่า ถ้าไม่ดึงมาจะอ่านเป็น 0
// แล้วออเดอร์จริงที่ราคา 0 (ของแถม/แลกแต้ม) จะถูกทิ้งทั้งที่มีของ
const LIGHT_COLS = 'inserted_at,status,status_name,total_price,items_count,customer_id,ad_id,platform';
// คอลัมน์ที่ใช้ทำ "ตารางออเดอร์ที่ต้องตรวจ" (modal) — ต้องมีในช่วงที่เลือก + ช่วงวันนี้ แต่ไม่ต้องมีในช่วงเทียบ
const DETAIL_COLS = 'id,display_id,customer_name,seller_name,creator_name';
const FULL_COLS = LIGHT_COLS + ',page_id,account_name,items_json,' + DETAIL_COLS;
// ก้อน "วันนี้" ไม่ต้องมี items_json (ไม่ได้ทำ Top สินค้า) แต่ต้องมีชื่อเพจ + รายละเอียดออเดอร์
const TODAY_COLS = LIGHT_COLS + ',page_id,account_name,' + DETAIL_COLS;

/**
 * อ่านออเดอร์จาก Postgres แปลงชนิดข้อมูลให้พร้อมใช้ (แถวละ object)
 * untilIso = null → ไม่จำกัดขอบบน (ถึงปัจจุบัน)
 */
async function loadOrders_(sinceIso: string, untilIso: string | null, cols: string, cancel?: FetchCancel): Promise<Row[]> {
  // หั่นช่วงเป็นก้อนดึงขนาน — ช่วงยาวๆ OFFSET ลึกช้าและชน statement timeout (ดู fetchAllSliced)
  const rows = await fetchAllSliced<Row>(
    // ตัดออเดอร์เปล่าที่ฐานด้วย (เท่ากับ !isPlaceholderOrder ทุกกรณีรวม NULL — ตัวกรองใน JS ข้างล่างยังอยู่เป็นตาข่ายกันพลาด)
    // เดิมดึงมาทิ้งทุกครั้งที่เปิดหน้า/รีเฟรช 75 วิ · ลำดับแถวที่เหลือเหมือนเดิม (inserted_at,id)
    (f, t) => db.from('orders').select(cols).or('items_count.neq.0,total_price.neq.0').gte('inserted_at', f).lt('inserted_at', t),
    new Date(sinceIso),
    untilIso ? new Date(new Date(untilIso).getTime() - 1) : new Date(), // -1ms: ก้อนใช้ [from,to) อยู่แล้ว คงความหมาย lt เดิม
    { cancel },
  );
  return rows
    .map((o) => {
      o._at = toDate_(o.inserted_at);
      o.status = toNum_(o.status);
      o._placeholder = isPlaceholderOrder(o); // ต้องเช็คก่อนแปลงหน่วยเงิน (ใช้ค่าดิบ)
      o.total_price = money_(o.total_price);
      o._excluded = EXCLUDED_STATUSES.indexOf(o.status) >= 0;
      o._needCheck = NEED_CHECK_STATUSES.indexOf(o.status) >= 0;
      // 🧠 แตก items_json เป็น {name, qty} เล็กๆ แล้วทิ้งก้อนดิบทันที — jsonb ต่อแถวหลาย KB
      // ช่วงยาว 50k+ แถวถือรวมกันหลายร้อย MB จน function ตายเงียบ (OOM ไม่มี error ไม่มี log)
      if (o.items_json !== undefined) {
        o._items = parseItems_(o.items_json)
          .map((it: any) => ({ name: it && it.name, qty: (it && it.qty) || 1, price: (it && it.price) || 0 }));
        delete o.items_json;
      }
      return o;
    })
    // ตัด "ออเดอร์เปล่า" ที่ Pancake สร้างให้ทุกแชทจากแอด (43% ของตาราง) ทิ้งตั้งแต่ต้นทาง
    // — ไม่ใช่ออเดอร์จริง ไม่มีสินค้า ไม่มีเงิน ถ้านับรวมจะทำให้ทุกตัวเลขนับหัวเพี้ยน
    .filter((o) => o._at && !o._placeholder);
}

/* ---------------- ร้านลาว (เงินกีบ) — ตาราง orders_laos แยกจาก orders ----------------
 * ยอดกีบ "ไม่บวก" เข้ายอดบาทที่ไหนเลย (ยอดรวม/ROAS รวม/กำไร ยังเป็นบาทล้วนเหมือนเดิม)
 * ใช้แค่ 3 จุดบนหน้านี้: แถวยูนิตในตาราง · หน้าต่างเจาะยูนิต · บรรทัดยอดกีบในกล่องช่องทาง
 * ROAS / หลังหักค่าแอด ของยูนิตลาวต้องแปลงกีบเป็นบาทก่อน (ค่าแอด Meta จ่ายเป็นบาท)
 * — แปลงรายออเดอร์ด้วยอัตราของ "วันที่สั่ง" (งาน orders-laos เก็บอัตรารายวันไว้ใน sync_state)
 */
interface LaosData {
  orders: Row[];                                    // อยู่ในช่วงที่เลือก ไม่ถูกยกเลิก ไม่ใช่ออเดอร์เปล่า · total_price = กีบจริง
  rateOf: (ymd: string) => number | null;           // กีบต่อ 1 บาท ของวันนั้น (ไม่มี → วันก่อนหน้าที่ใกล้สุด → วันแรกที่มี)
  latest: { rate: number; date: string; source: string } | null;
}

/** ยอดกีบของยูนิตเดียว (ในแท็บช่องทางหนึ่ง) — thb = แปลงเป็นบาทแล้ว (null = ไม่มีอัตราให้แปลง) */
interface LakUnit {
  revenue: number;
  orders: number;
  thb: number | null;
  pages: Record<string, { revenue: number; orders: number }>;
}

/** null = ยังไม่ได้รัน migration orders_laos / อ่านไม่ได้ → หน้าเว็บเหมือนเดิมทุกอย่าง */
async function loadLaos_(r: Range, cancel?: FetchCancel): Promise<LaosData | null> {
  let rows: Row[];
  try {
    rows = await fetchAllSliced<Row>(
      (f, t) => db.from('orders_laos').select('inserted_at,status,total_price,items_count,customer_id,page_id,platform')
        .gte('inserted_at', f).lt('inserted_at', t),
      // ร้านลาวขายวันละไม่กี่ใบ — ก้อนละ 60 วันพอ (ไม่ต้องหั่น 4 วันเหมือนตาราง orders หลักหมื่นแถว)
      r.start, r.end, { cancel, sliceDays: 60 },
    );
  } catch (e) {
    return null;
  }
  const orders = rows
    .map((o) => {
      o._at = toDate_(o.inserted_at);
      o.status = toNum_(o.status);
      o._placeholder = isPlaceholderOrder(o);         // ต้องเช็คก่อนแปลงหน่วยเงิน (ใช้ค่าดิบ)
      o.total_price = toNum_(o.total_price) / LAK_MONEY_SCALE;
      o._excluded = EXCLUDED_STATUSES.indexOf(o.status) >= 0;
      o._needCheck = NEED_CHECK_STATUSES.indexOf(o.status) >= 0;
      return o;
    })
    .filter((o) => o._at && !o._placeholder && !o._excluded && inRange_(o._at, r));

  let doc: any = null;
  try {
    const { data } = await db.from('sync_state').select('value').eq('key', FX_LAK_STATE_KEY).maybeSingle();
    doc = data && data.value ? JSON.parse(String(data.value)) : null;
  } catch (e) { doc = null; }
  const rates: Record<string, number> = (doc && doc.rates) || {};
  const days = Object.keys(rates).filter((d) => Number(rates[d]) > 0).sort();
  const rateOf = (ymd: string): number | null => {
    if (!days.length) return null;
    if (rates[ymd]) return Number(rates[ymd]);
    let pick = days[0];                                // ก่อนวันแรกที่มีอัตรา → ใช้อัตราวันแรก
    for (const d of days) { if (d <= ymd) pick = d; else break; }
    return Number(rates[pick]);
  };
  const last = days.length ? days[days.length - 1] : '';
  return {
    orders,
    rateOf,
    latest: last ? { rate: Number(rates[last]), date: last, source: String((doc && doc.source) || '') } : null,
  };
}

/** สรุปยอดกีบรายยูนิตของแท็บช่องทางหนึ่ง — นับเฉพาะออเดอร์ยืนยันแล้ว (นิยามเดียวกับยอดบาท) */
function laosByUnit_(
  laos: LaosData | null,
  chanKey: 'all' | 'facebook' | 'line',
  pageUnit: Record<string, { u: string; product: string }>,
  pageNames: Record<string, string>,
  unmappedKey: string,
): Record<string, LakUnit> {
  const out: Record<string, LakUnit> = {};
  if (!laos) return out;
  laos.orders.forEach((o) => {
    if (o._needCheck) return;
    if (chanKey !== 'all' && orderChannel_(o) !== chanKey) return;
    const pid = String(o.page_id || '');
    const um = pageUnit[pid];
    const k = um ? um.u : unmappedKey;
    const pg = pageNames[pid] || 'ไม่ระบุเพจ';
    const x = out[k] || (out[k] = { revenue: 0, orders: 0, thb: 0, pages: {} });
    x.revenue += o.total_price;
    x.orders++;
    const rate = laos.rateOf(fmtDateBkk(o._at));
    x.thb = rate && x.thb !== null ? x.thb + o.total_price / rate : null;
    const p = x.pages[pg] || (x.pages[pg] = { revenue: 0, orders: 0 });
    p.revenue += o.total_price;
    p.orders++;
  });
  return out;
}

/* ---------------- สถิติลูกค้าแบบเดียวกับหน้า Pancake (chat_engagement_daily) ---------------- */

interface Engagement {
  total: number;      // ลูกค้าที่มีปฏิสัมพันธ์ทั้งหมด (inbox+comment ตัดซ้ำ) — ไว้อ้างอิง
  reached: number;    // "คนทัก" = อินบ็อกซ์ใหม่ + คอมเมนต์ = ตัวหารของ %ปิดการขาย (ตามที่บอสกำหนด)
  newInbox: number;   // ลูกค้าที่เปิดบทสนทนาอินบ็อกซ์ใหม่
  comment: number;    // ลูกค้าที่ทักผ่านคอมเมนต์
  orders: number;     // "สร้างคำสั่งซื้อ" (ออเดอร์ที่สร้างจากแชท) — ตัวตั้ง
  oldOrders: number;  // ออเดอร์จากลูกค้าเก่า
  byCh: Record<string, { total: number; reached: number; newInbox: number; comment: number; orders: number }>;
}

const emptyChEng_ = () => ({ total: 0, reached: 0, newInbox: 0, comment: 0, orders: 0 });
const emptyEng_ = (): Engagement => ({
  total: 0, reached: 0, newInbox: 0, comment: 0, orders: 0, oldOrders: 0,
  byCh: { facebook: emptyChEng_(), line: emptyChEng_(), other: emptyChEng_() },
});

/**
 * รวมสถิติลูกค้าของช่วงที่เลือก จาก chat_engagement_daily
 * (ตัวเลขชุดนี้มาจาก statistics/customer_engagements — แหล่งเดียวกับที่ Pancake โชว์)
 *
 * "คนทัก" (reached) = อินบ็อกซ์ใหม่ + คอมเมนต์ — ตามที่บอสระบุว่าเป็น "คนทักจริง"
 * (ไม่ใช่ total ที่รวม inbox เดิมของลูกค้าเก่าด้วย)
 * คืน null เมื่อยังไม่ได้รัน migration → หน้าเว็บโชว์ "—" ไม่ใช่ 0
 */
async function loadEngagement_(r: Range, cancel?: FetchCancel): Promise<Engagement | null> {
  try {
    const rows = await fetchAll<Row>(() =>
      db.from('chat_engagement_daily')
        .select('key,date,platform,total,comment,new_inbox,order_count,old_order_count')
        .gte('date', fmtDateBkk(r.start))
        .lte('date', fmtDateBkk(r.end)),
      'key', true, { cancel }
    );
    const e = emptyEng_();
    rows.forEach((row) => {
      const ch = platformChannel_(row.platform);
      const total = toNum_(row.total);
      const ni = toNum_(row.new_inbox);
      const cm = toNum_(row.comment);
      const reached = ni + cm;   // คนทัก
      const oc = toNum_(row.order_count);
      e.total += total; e.reached += reached; e.newInbox += ni; e.comment += cm;
      e.orders += oc; e.oldOrders += toNum_(row.old_order_count);
      const b = e.byCh[ch];
      b.total += total; b.reached += reached; b.newInbox += ni; b.comment += cm; b.orders += oc;
    });
    return e;
  } catch {
    return null; // ยังไม่มีตาราง chat_engagement_daily
  }
}

/* ---------------- ค่าแอดจริงรายวัน (ad_daily) ---------------- */

interface AdCost {
  spend: number;
  spendPrev: number | null;
  trend: number | null;
  roas: number | null;        // ยอดขาย / ค่าแอด (ใส่ทีหลังที่ผู้เรียก)
  activeAds: number;
  syncedAt: string | null;    // เวลาที่ sync ค่าแอดล่าสุด (ให้หน้าเว็บบอก "สดถึงเมื่อไหร่")
  worst: { name: string; spend: number }[];
  // ตัวเลข Meta pixel (ให้ ROAS/%ปิด ตรงหน้า Meta Ads dashboard)
  metaValue: number;          // ยอดขายที่ Meta ตี (บาทจริง)
  metaValuePrev: number;      // ช่วงก่อนหน้า
  metaPurchases: number;      // "ซื้อ" ที่ Meta ตี
  metaMsgs: number;           // "ทัก" (messaging_conversation_started_7d)
  adPageIds: string[];        // page_id ของเพจที่มีค่าแอด (spend>0) ในช่วง — ใช้ทำ ROAS ใหม่
}

/**
 * รวมค่าแอดจาก ad_daily ตามช่วงวันที่ (เวลาไทย)
 * คืน null เมื่อตารางยังไม่ถูกสร้าง — หน้าเว็บต้องโชว์ "-" ไม่ใช่ 0
 * (0 จะอ่านเหมือน "วัดแล้วได้ศูนย์" ซึ่งไม่จริง)
 */
async function loadAdCost_(r: Range, compare: boolean, sharedCurP?: Promise<Row[] | null>, cancel?: FetchCancel): Promise<AdCost | null> {
  const dateOf = (d: Date) => fmtDateBkk(d);
  try {
    // meta_purchases/value อาจยังไม่มีคอลัมน์ (ยังไม่รัน migration 2026-07-24) → ลองแบบเต็มก่อน
    // หั่นตามวัน — ช่วงนี้กิน "ช่วงที่เลือก + ช่วงเทียบ" (เลือก 35 วัน = ดึง 70 วัน ~56k แถว)
    // OFFSET ลึกช้าและโดน statement timeout ตัดจนหน้า 500 ทั้งหน้า (ดู fetchAllDateSliced)
    const curFrom = dateOf(r.start), curTo = dateOf(r.end);
    // ช่วงเทียบของค่าแอด (รายวัน) = ทุกวันที่ช่วงเวลาเทียบแตะ [prevStart, prevEnd) รวมวันสุดท้ายที่แตะแค่บางส่วน
    // ⚠️ บั๊กเดิม (แก้ 28 ก.ย.): เคยใช้ d < วันที่ของ prevEnd — "เมื่อวาน" และ "วันนี้ + เทียบ N วัน" ช่วงเทียบจบกลางวัน
    //    จึงเหลือ 0 วัน → ค่าแอดช่วงเทียบ = 0 → ROAS/แนวโน้มค่าแอดเทียบเป็น "—" เสมอ · 3 วัน/7 วัน + เทียบ N วันขาดไป 1 วัน
    //    ช่วงที่ prevEnd ตรงเที่ยงคืนพอดี (วันนี้/7 วัน/30 วัน เทียบช่วงก่อนหน้า = ค่าเริ่มต้น) ได้วันเท่าเดิมทุกตัว
    //    ไม่ทับช่วงที่เลือก: prevEnd ≤ start (เที่ยงคืนเสมอ) → วันสุดท้ายของช่วงเทียบ < curFrom
    const prevFrom = dateOf(r.prevStart);
    const prevLast = r.prevEnd.getTime() > r.prevStart.getTime() ? dateOf(new Date(r.prevEnd.getTime() - 1)) : '';
    // ⚡ แยกดึง 2 ช่วงพร้อมกัน — เดิมดึง [ต้นช่วงเทียบ..ท้ายช่วงที่เลือก] ก้อนเดียวด้วยคอลัมน์เต็ม 11 ตัว
    //    แต่ช่วงเทียบใช้แค่ spend + meta_purchase_value และใช้เฉพาะวัน [prevFrom..prevLast] (วันคั่นกลางถูกทิ้ง)
    //    → ช่วงเทียบดึง 4 คอลัมน์ (ไม่มีชื่อแอด/สถานะ/เวลา) · 30 วัน = ข้อมูลช่วงเทียบเล็กลงหลายเท่า
    //    ลำดับแถวในแต่ละช่วงเหมือนเดิม (date,ad_id) · วันเดียวกันไม่มีทางอยู่ทั้งสองช่วง (prevLast < curFrom)
    const loadAds_ = (cols: string, colsNoMeta: string, f0: string, t0: string): Promise<Row[]> => fetchAllDateSliced<Row>((f, t) =>
      db.from('ad_daily').select(cols).gte('date', f).lte('date', t), f0, t0, { orderColumn: 'date,ad_id', cancel }
    ).catch((e2: any) => {
      if (!String((e2 && e2.message) || '').includes('meta_purchase')) throw e2;
      return fetchAllDateSliced<Row>((f, t) =>
        db.from('ad_daily').select(colsNoMeta).gte('date', f).lte('date', t), f0, t0, { orderColumn: 'date,ad_id', cancel });
    });
    // ช่วงที่เลือก: ใช้แถวที่อ่านร่วมกับต้นทุนรายยูนิต (loadAdDailyCur_) — อ่านไม่สำเร็จ (null) = ถอยไปอ่านเองแบบเดิม
    const loadCur_ = () => loadAds_('date,ad_id,page_id,name,status,spend,pos_orders,meta_purchases,meta_purchase_value,msgs_started,updated_at',
      'date,ad_id,page_id,name,status,spend,pos_orders,msgs_started,updated_at', curFrom, curTo);
    const [curRows, prevRows] = await Promise.all([
      sharedCurP ? sharedCurP.then((rows) => rows || loadCur_()) : loadCur_(),
      prevLast && prevLast >= prevFrom && prevLast < curFrom ? loadAds_('date,ad_id,spend,meta_purchase_value', 'date,ad_id,spend', prevFrom, prevLast)
        : Promise.resolve([] as Row[]),
    ]);
    const rows = prevRows.concat(curRows);
    let spend = 0, spendPrev = 0, syncedAt: string | null = null;
    let metaValue = 0, metaValuePrev = 0, metaPurchases = 0, metaMsgs = 0;
    const activeIds: Record<string, 1> = {};
    const adPageSet: Record<string, 1> = {};   // เพจที่มี spend>0 ในช่วง
    const byAd: Record<string, { name: string; spend: number; orders: number }> = {};
    rows.forEach((a) => {
      const d = String(a.date || '').slice(0, 10);
      const sp = toNum_(a.spend);
      if (d >= curFrom && d <= curTo) {
        spend += sp;
        metaValue += toNum_(a.meta_purchase_value);
        metaPurchases += toNum_(a.meta_purchases);
        metaMsgs += toNum_(a.msgs_started);
        if (sp > 0 && a.page_id) adPageSet[String(a.page_id)] = 1;
        if (String(a.status || '').toUpperCase() === 'ACTIVE') activeIds[String(a.ad_id)] = 1;
        const id = String(a.ad_id);
        if (!byAd[id]) byAd[id] = { name: String(a.name || ''), spend: 0, orders: 0 };
        byAd[id].spend += sp;
        byAd[id].orders += toNum_(a.pos_orders);
        const u = String(a.updated_at || '');
        if (u && (!syncedAt || u > syncedAt)) syncedAt = u;
      } else if (prevLast && d >= prevFrom && d <= prevLast) {
        spendPrev += sp;
        metaValuePrev += toNum_(a.meta_purchase_value);
      }
    });
    const worst = Object.keys(byAd)
      .map((id) => byAd[id])
      .filter((a) => a.spend > 800 && a.orders === 0)
      .sort((a, b) => b.spend - a.spend)
      .slice(0, 5);
    return {
      spend,
      spendPrev: compare ? spendPrev : null,
      trend: compare ? pctChange_(spend, spendPrev) : null,
      roas: null,
      activeAds: Object.keys(activeIds).length,
      syncedAt,
      worst,
      metaValue,
      metaValuePrev,
      metaPurchases,
      metaMsgs,
      adPageIds: Object.keys(adPageSet),
    };
  } catch (e: any) {
    const m = String((e && e.message) || e || '');
    // ตารางยังไม่ถูกสร้าง = ยังไม่ได้รัน migration → ไม่ใช่ error ของระบบ
    if (m.includes('ad_daily') && (m.includes('does not exist') || m.includes('schema cache'))) return null;
    throw e;
  }
}

/* ---------------- สินค้าตีกลับ (ตาราง returns) ---------------- */

/**
 * รวมสินค้าตีกลับในช่วงที่เลือก แยกตามเดือน / คน / สินค้า
 *
 * ที่มาของข้อมูลคือชีทที่ทีมกรอกมือ ไม่ใช่ Pancake (Pancake ไม่มีใบตีกลับเลยสักใบ)
 * คืน null เมื่อยังไม่ได้รัน migration returns → หน้าเว็บซ่อนการ์ดนี้แทนที่จะโชว์ 0 ที่ไม่จริง
 */
async function loadReturns_(r: Range, cancel?: FetchCancel) {
  const from = fmtDateBkk(r.start), to = fmtDateBkk(r.end);
  const rows = await fetchAll<Row>(() =>
    db.from('returns').select('key,month,staff,is_crm,price,qty,product,return_date')
      .gte('return_date', from).lte('return_date', to), 'key', true, { cancel });

  const byMonth: Record<string, { orders: number; value: number }> = {};
  const byStaff: Record<string, { orders: number; value: number }> = {};
  const byProduct: Record<string, { orders: number; value: number }> = {};
  let value = 0, crmOrders = 0, crmValue = 0;
  rows.forEach((x) => {
    const v = toNum_(x.price) * (toNum_(x.qty) || 1);
    value += v;
    if (x.is_crm) { crmOrders++; crmValue += v; }
    const add = (b: Record<string, { orders: number; value: number }>, k: string) => {
      const key = k || 'ไม่ระบุ';
      if (!b[key]) b[key] = { orders: 0, value: 0 };
      b[key].orders++; b[key].value += v;
    };
    add(byMonth, String(x.month || ''));
    add(byStaff, String(x.staff || ''));
    add(byProduct, String(x.product || ''));
  });
  const list = (b: Record<string, { orders: number; value: number }>, sortByName?: boolean) =>
    Object.keys(b)
      .map((k) => ({ name: k, orders: b[k].orders, value: Math.round(b[k].value) }))
      .sort((a, x) => (sortByName ? (a.name < x.name ? -1 : 1) : x.orders - a.orders));

  return {
    orders: rows.length,
    value: Math.round(value),
    crmOrders,
    crmValue: Math.round(crmValue),
    adminOrders: rows.length - crmOrders,
    adminValue: Math.round(value - crmValue),
    byMonth: list(byMonth, true),
    byStaff: list(byStaff).slice(0, 60),
    byProduct: list(byProduct).slice(0, 40),
  };
}

/* ---------------- ต้นทุน/คนทัก แยกตามยูนิต ---------------- */

/** วันจันทร์ของสัปดาห์ที่วันนั้นอยู่ (เวลาไทย) เป็น 'YYYY-MM-DD' */
function bkkWeekStart_(d: Date): string {
  // ยึดเที่ยงวันไทยเป็นหลัก — บวกลบวันข้ามเดือน/ข้ามปีแล้วไม่หลุดไปวันข้างเคียง
  const noon = new Date(fmtDateBkk(d) + 'T12:00:00+07:00');
  const dow = (noon.getUTCDay() + 6) % 7;   // จันทร์ = 0
  return fmtDateBkk(new Date(noon.getTime() - dow * 86400000));
}

// engOldOrders = ในออเดอร์จากแชทนั้น มาจากแชทที่เปิดวันก่อนกี่ราย — ต้องตัดออกจากตัวเศษของ %ปิด
// (นิยามเดียวกับหน้า Admin Performance ตั้งแต่ 2026-08-17 — สองหน้าต้องได้เลขเดียวกัน)
// engNewInbox/engComment = ฐาน "รวมคนทัก" = ตัวหารของ %ปิด/ค่าทัก (Pancake customer_engagements ของเพจ Facebook)
// adInq/adComment = ทัก (messaging_first_reply) + คอมเมนต์ จาก Meta — เก็บไว้เทียบใน tooltip เท่านั้น
// adInqPancake = first_replies จาก Pancake statistics/ads (อ้างอิง)
export interface UnitCost {
  spend: number; msgs: number; reached: number; engOrders: number; engOldOrders: number;
  engNewInbox: number; engComment: number;
  adInq: number; adComment: number; adInqPancake: number;
}
type UnitCostByChannel = Record<string, Record<string, UnitCost>>;

/**
 * ค่าแอด (ad_daily) + คนทัก (chat_engagement_daily) รวมเป็นรายยูนิต
 *
 * ทั้งสองตารางเก็บเป็น "รายเพจต่อวัน" จึงจับเข้ายูนิตผ่าน pageUnit ได้ตรงๆ
 * แยกเก็บ 3 ช่อง (all / facebook / line) ตาม platform ของเพจ เพื่อให้สลับแท็บช่องทาง
 * แล้วตัวเลขต้นทุนขยับตามยอดขาย ไม่ใช่ค้างเป็นยอดรวมทุกช่อง
 *
 * เพจที่ยังไม่จับคู่ยูนิตตกกลุ่ม UNMAPPED เหมือนฝั่งยอดขาย — ตัวเลขจึงบวกกลับได้ครบเสมอ
 */
/** แถวดิบของค่าแอด/คนทักรายเพจ — null = ดึงไม่ได้ (ยังไม่มีตาราง ฯลฯ) ให้ส่วนนั้นเป็น 0 แบบเดิม
 *  ดึงสองก้อนพร้อมกัน และไม่ต้องรอแผนที่เพจ→ยูนิต (เดิมรอ pages + U Map เสร็จก่อนค่อยเริ่ม แล้วยังดึงทีละก้อน) */
interface UnitCostRaw { ads: Row[] | null; eng: Row[] | null }
function loadUnitCostRaw_(r: Range, sharedAdsP?: Promise<Row[] | null>, cancel?: FetchCancel): Promise<UnitCostRaw> {
  const from = fmtDateBkk(r.start), to = fmtDateBkk(r.end);
  // คอลัมน์ meta_first_replies/meta_comments เพิ่ม 2026-09-18 (ฐาน %ปิด ของทีมแอด)
  // ถ้ายังไม่ได้รัน migration PostgREST จะฟ้องทั้งคำขอ → ถอยไปอ่านชุดเดิม ดีกว่าทิ้งค่าแอดทั้งก้อน
  const AD_COLS = 'ad_id,date,page_id,spend,msgs_started,first_replies';
  const loadAds_ = (cols: string) => fetchAllDateSliced<Row>((f, t) =>
    db.from('ad_daily').select(cols).gte('date', f).lte('date', t), from, to, { orderColumn: 'date,ad_id', cancel });
  const ownAds_ = (): Promise<Row[] | null> => loadAds_(AD_COLS + ',meta_first_replies,meta_comments')
    .catch(() => loadAds_(AD_COLS))
    .catch(() => null);   // ยังไม่มีตาราง ad_daily — ปล่อยค่าเป็น 0 แล้วให้ฝั่ง UI โชว์ "—"
  // ใช้แถวที่อ่านร่วมกับค่าแอดรวม (loadAdDailyCur_) — อ่านไม่สำเร็จ (null) = ถอยไปอ่านเองแบบเดิม
  const adsP: Promise<Row[] | null> = sharedAdsP ? sharedAdsP.then((rows) => rows || ownAds_()) : ownAds_();
  const engP: Promise<Row[] | null> = fetchAll<Row>(() =>
    db.from('chat_engagement_daily').select('key,date,page_id,new_inbox,comment,order_count,old_order_count')
      .gte('date', from).lte('date', to), 'key', true, { cancel })
    .catch(() => null);   // ยังไม่มีตาราง chat_engagement_daily
  return Promise.all([adsP, engP]).then(([ads, eng]) => ({ ads, eng }));
}

/**
 * ⚡ ad_daily ของช่วงที่เลือก อ่านครั้งเดียวใช้ 2 ที่: ค่าแอดรวม (loadAdCost_) + ต้นทุนรายยูนิต (loadUnitCostRaw_)
 * เดิมสองตัวอ่านช่วงวันเดียวกันแยกกันคนละรอบ — ตอนนี้อ่านรอบเดียวด้วยคอลัมน์รวมของทั้งคู่
 * ช่วงวัน/การหั่นก้อน/ลำดับแถว (date,ad_id) เหมือนที่ทั้งสองตัวเคยอ่านเองทุกอย่าง → ผลรวมทุกตัวเท่าเดิม
 * พลาด (เช่น ยังไม่ได้รัน migration คอลัมน์ใด) = null แล้วแต่ละตัวถอยไปอ่านเองตามทางเดิม (มีทางถอยของตัวเองครบ)
 */
function loadAdDailyCur_(r: Range, cancel?: FetchCancel): Promise<Row[] | null> {
  const from = fmtDateBkk(r.start), to = fmtDateBkk(r.end);
  return fetchAllDateSliced<Row>((f, t) =>
    db.from('ad_daily')
      .select('date,ad_id,page_id,name,status,spend,pos_orders,meta_purchases,meta_purchase_value,msgs_started,updated_at,' +
        'first_replies,meta_first_replies,meta_comments')
      .gte('date', f).lte('date', t), from, to, { orderColumn: 'date,ad_id', cancel })
    .catch(() => null);
}

async function loadUnitCost_(
  r: Range,
  pageUnit: Record<string, { u: string; product: string }>,
  pagePlatform: Record<string, string>,
  unmappedKey: string,
  rawP?: Promise<UnitCostRaw>,
): Promise<{
  byChannel: UnitCostByChannel;
  days: Record<string, { spend: number; metaBase: number; pancakeBase: number }>;
  noUnitPages: Record<string, { spend: number; metaBase: number; pancakeBase: number }>;
}> {
  const out: UnitCostByChannel = { all: {}, facebook: {}, line: {} };
  // ค่าแอด + ตัวเลข Meta + ตัวเลข Pancake แยกรายวัน — ใช้ตัดสินว่าฐาน Meta ครบทั้งช่วงไหม (ดู metaBaseComplete_)
  const days: Record<string, { spend: number; metaBase: number; pancakeBase: number }> = {};
  const touchDay_ = (ymd: string) => (days[ymd] = days[ymd] || { spend: 0, metaBase: 0, pancakeBase: 0 });
  /* เพจที่ "จ่ายค่าแอดจริง แต่ยังไม่ได้จับเข้ายูนิตใน U Map"
   * ทีมเปิดเพจใหม่เรื่อยๆ (18/23/26 ก.ย. เจอ 2/3/4 เพจ) ถ้าไม่เตือน เงินกับออเดอร์จะไหลไปกอง
   * ที่แถว "ยังไม่จัดกลุ่ม" เงียบๆ แล้ว ROAS/%ปิด ของยูนิตที่ควรได้เครดิตจะดูแย่กว่าความจริง */
  const noUnitPages: Record<string, { spend: number; metaBase: number; pancakeBase: number }> = {};
  const touchNoUnit_ = (pid: string) => (noUnitPages[pid] = noUnitPages[pid] || { spend: 0, metaBase: 0, pancakeBase: 0 });
  const bump = (pageId: string, patch: Partial<UnitCost>) => {
    const um = pageUnit[pageId];
    const key = um ? um.u : unmappedKey;
    const ch = platformChannel_(pagePlatform[pageId] || '');
    for (const bucket of ['all', ch]) {
      if (!out[bucket]) continue;   // ch = 'other' ไม่มีถัง — นับเฉพาะ all
      if (!out[bucket][key]) out[bucket][key] = {
        spend: 0, msgs: 0, reached: 0, engOrders: 0, engOldOrders: 0, engNewInbox: 0, engComment: 0,
        adInq: 0, adComment: 0, adInqPancake: 0,
      };
      const t = out[bucket][key];
      t.spend += patch.spend || 0;
      t.msgs += patch.msgs || 0;
      t.reached += patch.reached || 0;
      t.engOrders += patch.engOrders || 0;
      t.engOldOrders += patch.engOldOrders || 0;
      t.engNewInbox += patch.engNewInbox || 0;
      t.engComment += patch.engComment || 0;
      t.adInq += patch.adInq || 0;
      t.adComment += patch.adComment || 0;
      t.adInqPancake += patch.adInqPancake || 0;
    }
  };

  const raw = await (rawP || loadUnitCostRaw_(r));
  if (raw.ads) try {
    raw.ads.forEach((a) => {
      const pid = String(a.page_id || '');
      if (!pid) return;   // แอดที่ Pancake ยังไม่ผูกเพจ — ยัดเข้ายูนิตไหนก็มั่ว ทิ้งดีกว่าเดา
      const spend = toNum_(a.spend);
      const mBase = toNum_(a.meta_first_replies) + toNum_(a.meta_comments);
      const ymd = String(a.date || '').slice(0, 10);
      if (ymd) { const dd = touchDay_(ymd); dd.spend += spend; dd.metaBase += mBase; }
      if (!pageUnit[pid]) { const np = touchNoUnit_(pid); np.spend += spend; np.metaBase += mBase; }
      bump(pid, {
        spend, msgs: toNum_(a.msgs_started),
        adInq: toNum_(a.meta_first_replies), adComment: toNum_(a.meta_comments),
        adInqPancake: toNum_(a.first_replies),
      });
    });
  } catch { /* แถวเพี้ยน — เก็บส่วนที่รวมไปแล้ว (เหมือนเดิม) */ }

  if (raw.eng) try {
    raw.eng.forEach((e) => {
      const pid = String(e.page_id || '');
      if (!pid) return;
      // นับเฉพาะเพจ Facebook ให้ตรงกับตัวหารจริง ไม่งั้นอัตราส่วน Meta/Pancake จะเพี้ยนเพราะอินบ็อกซ์ LINE
      const ymd = String(e.date || '').slice(0, 10);
      if (ymd && platformChannel_(pagePlatform[pid] || '') === 'facebook') {
        touchDay_(ymd).pancakeBase += toNum_(e.new_inbox) + toNum_(e.comment);
      }
      if (!pageUnit[pid] && noUnitPages[pid]) {
        noUnitPages[pid].pancakeBase += toNum_(e.new_inbox) + toNum_(e.comment);
      }
      bump(pid, { reached: toNum_(e.new_inbox) + toNum_(e.comment), engOrders: toNum_(e.order_count),
        engOldOrders: toNum_((e as any).old_order_count),
        engNewInbox: toNum_(e.new_inbox), engComment: toNum_(e.comment) });
    });
  } catch { /* แถวเพี้ยน — เก็บส่วนที่รวมไปแล้ว (เหมือนเดิม) */ }

  return { byChannel: out, days, noUnitPages };
}

/**
 * %ซื้อซ้ำ + ระยะห่างรอบซื้อ ของลูกค้ากลุ่มหนึ่ง (นับ "ภายในช่วงที่เลือก" เท่านั้น)
 *
 * ⚠️ ตัวเลขนี้ต่ำกว่าความจริงเสมอเมื่อช่วงสั้น — ลูกค้าที่ซื้อครั้งแรกเดือนก่อนแล้วซื้อซ้ำเดือนนี้
 * จะถูกนับเป็น "ซื้อครั้งเดียว" หน้าเว็บจึงต้องเขียนกำกับว่าเป็นการซื้อซ้ำในช่วงที่เลือก
 * (ตัวเลข "ลูกค้าเก่า" ที่มองย้อน 95 วันอยู่ที่ KPI ด้านบน คนละนิยามกัน)
 *
 * รอบซื้อใช้ค่ามัธยฐาน ไม่ใช่ค่าเฉลี่ย — ลูกค้าที่ซื้อรัวๆ วันเดียวกันจะดึงค่าเฉลี่ยเพี้ยน
 */
function repeatStats_(byCustomer: Record<string, number[]>) {
  const ids = Object.keys(byCustomer);
  let repeat = 0;
  const gaps: number[] = [];
  ids.forEach((id) => {
    const ts = byCustomer[id];
    if (ts.length < 2) return;
    repeat++;
    ts.sort((a, b) => a - b);
    for (let i = 1; i < ts.length; i++) gaps.push((ts[i] - ts[i - 1]) / 86400000);
  });
  gaps.sort((a, b) => a - b);
  const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
  return {
    customers: ids.length,
    repeat,
    rate: ids.length ? Math.round((repeat / ids.length) * 1000) / 10 : null,
    cycleDays: median === null ? null : Math.round(median * 10) / 10,
  };
}

/**
 * เป้า %ปิดรายยูนิต — ชีท KPI แท็บ "ตัวชี้วัด" เขียนว่า %ปิด ขั้นต่ำ 40% (ทั้งแอดมินและค่าเฉลี่ยยูนิตของรอง)
 * ค่าเดียวกับค่าเริ่มต้นหน้า Admin Performance (lib/scoring.ts DEFAULT_KPI_TARGETS.closeRate)
 */
// เป้า %ปิด ย้ายไปอยู่ lib/config.ts แล้ว (หน้า ผลงานราย Unit ใช้ค่าเดียวกัน)

/** เป้าจากชีท KPI ที่งาน kpi-sheet เก็บไว้ใน sync_state 'unit_goals' (scripts/sync/jobs.ts syncKpiSheet) */
interface UnitGoals {
  year: number;
  sheetId: string;
  targets: Record<string, number[]>;   // เป้ายอดขายรายเดือน [ม.ค. .. ธ.ค.] แท็บ "เป้ายอดขาย"
  perBill: Record<string, number>;     // เป้าเปอร์บิล แท็บ "data"
  setPrice: Record<string, number>;    // ราคาเซ็ต แท็บ "data" (บอกในทูลทิปว่าเป้ามาจากไหน)
  updatedAt: string;
}

/**
 * อ่านเป้าก้อนเล็กที่แยกไว้ให้หน้านี้โดยเฉพาะ — ไม่อ่าน kpi_scores ทั้งก้อน (คะแนนแอดมินทุกเดือน)
 * เพราะหน้า Sales รีเฟรชเองทุก 75 วิ อ่านก้อนใหญ่ = เผา egress ทุกรอบ
 */
async function loadUnitGoals_(): Promise<UnitGoals | null> {
  try {
    const { data } = await db.from('sync_state').select('value').eq('key', 'unit_goals').maybeSingle();
    if (!data || !data.value) return null;
    const g = JSON.parse(String(data.value));
    return {
      year: Number(g.year) || 0,
      sheetId: String(g.sheetId || ''),
      targets: g.targets || {},
      perBill: g.perBill || {},
      setPrice: g.setPrice || {},
      updatedAt: String(g.updatedAt || ''),
    };
  } catch {
    return null;   // งาน kpi-sheet ยังไม่เคยเขียนก้อนนี้ — ตารางยังโชว์ได้ปกติ แค่ไม่มีเป้าและสี
  }
}

/** 'YYYY-MM-DD' ของวันถัดไป — คิดบนปฏิทินล้วน (UTC) ไม่ผ่านโซนเวลา กันวันเลื่อน */
function nextYmd_(ymd: string): string {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * เป้ายอดขายของ "ช่วงวันที่ที่เลือก" รายยูนิต
 *
 * ชีทให้เป้าเป็นรายเดือน → แตกเป็นรายวัน = เป้าเดือน ÷ จำนวนวันในเดือนนั้น แล้วบวกเฉพาะวันในช่วง
 * ช่วงคร่อมเดือนจึงถูกเอง (30 ส.ค.–2 ก.ย. = เป้ารายวันของ ส.ค. 2 วัน + ของ ก.ย. 2 วัน)
 *
 * วันที่เดือนนั้นไม่มีเป้า (ชีทเขียน '-' หรือคนละปีกับชีท) ไม่ถูกนับ และจดไว้ใน days —
 * %บรรลุ ต้องเทียบเฉพาะยอดของวันที่มีเป้า ไม่งั้นยูนิตที่เริ่มมีเป้ากลางช่วงจะได้ % พองเกินจริง
 */
function rangeTargets_(goals: UnitGoals, fromYmd: string, toYmd: string) {
  const target: Record<string, number> = {};
  const days: Record<string, Record<string, 1>> = {};
  let totalDays = 0;
  // เพดาน 1,000 วันกันลูปไม่จบถ้าวันที่เพี้ยน (ช่วงยาวสุดที่หน้าเว็บให้เลือกสั้นกว่านี้มาก)
  for (let d = fromYmd; d <= toYmd && totalDays < 1000; d = nextYmd_(d)) {
    totalDays++;
    const y = Number(d.slice(0, 4));
    const m = Number(d.slice(5, 7));
    if (y !== goals.year) continue;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    for (const u of Object.keys(goals.targets)) {
      const monthly = Number((goals.targets[u] || [])[m - 1]) || 0;
      if (monthly <= 0) continue;
      target[u] = (target[u] || 0) + monthly / daysInMonth;
      (days[u] = days[u] || {})[d] = 1;
    }
  }
  return { target, days, totalDays };
}

/* ---------------- ตาราง "ยอดขายรายวัน" (แถว = วัน, คอลัมน์ = ยูนิต) ---------------- */

/** อย่างน้อย 7 วันเสมอ — เลือก "วันนี้" แล้วเห็นแถวเดียวจะเทียบวันต่อวันไม่ได้ (พีเคาะ 21 ก.ย.) */
const DAILY_MIN_DAYS = 7;

/** เลื่อนวัน 'YYYY-MM-DD' บนปฏิทินล้วน (UTC) ไม่ผ่านโซนเวลา กันวันเลื่อน */
function ymdShift_(ymd: string, n: number): string {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** ต้นวันตามเวลาไทยของ 'YYYY-MM-DD' เป็น ISO (ขอบให้ RPC) */
function bkkDayIso_(ymd: string): string {
  return new Date(ymd + 'T00:00:00+07:00').toISOString();
}

/**
 * เรียงรหัสยูนิตแบบที่ทีมอ่าน: U1 → U99 แล้วค่อย UN1 → UN99 (พีสั่ง 21 ก.ย.)
 * ไม่ใช่เรียงตัวอักษรล้วน ไม่งั้นได้ U10 ก่อน U4 — และ U4CG ต้องอยู่ติดหลัง U4
 */
function unitCodeOrder_(a: string, b: string): number {
  const parse = (k: string) => {
    const m = /^([A-Za-z]*)(\d+)(.*)$/.exec(k.trim());
    if (!m) return { pre: 'zzz', num: Number.MAX_SAFE_INTEGER, suf: k };
    return { pre: m[1].toUpperCase(), num: Number(m[2]), suf: (m[3] || '').toUpperCase() };
  };
  const rank = (pre: string) => (pre === 'U' ? 0 : pre === 'UN' ? 1 : 2);
  const x = parse(a), y = parse(b);
  if (rank(x.pre) !== rank(y.pre)) return rank(x.pre) - rank(y.pre);
  if (rank(x.pre) === 2 && x.pre !== y.pre) return x.pre.localeCompare(y.pre);
  if (x.num !== y.num) return x.num - y.num;
  return x.suf.localeCompare(y.suf);
}

/** เป้ารายวันของยูนิต = เป้าเดือนในชีท KPI ÷ จำนวนวันของเดือนนั้น (กติกาเดียวกับ rangeTargets_) */
function dailyTargetOf_(goals: UnitGoals | null, ymd: string, u: string): number {
  if (!goals) return 0;
  const y = Number(ymd.slice(0, 4));
  if (y !== goals.year) return 0;
  const m = Number(ymd.slice(5, 7));
  const monthly = Number((goals.targets[u] || [])[m - 1]) || 0;
  if (monthly <= 0) return 0;
  return monthly / new Date(Date.UTC(y, m, 0)).getUTCDate();
}

interface DailyRaw {
  rows: any[] | null;                        // null = โหลดไม่ได้ (ดู failed ว่าเพราะอะไร)
  failed: 'migration' | 'error' | null;      // migration = ยังไม่ได้รัน SQL · error = ฐานข้อมูลพลาด/ช้า
  startYmd: string;        // วันแรกที่โชว์
  endYmd: string;          // วันสุดท้ายที่โชว์
  widened: boolean;        // true = ช่วงที่เลือกสั้นกว่า DAILY_MIN_DAYS จึงย้อนให้ครบเอง
}

/** ยังไม่ได้รัน migration (ไม่มีฟังก์ชันในฐานข้อมูล) ≠ ฟังก์ชันมีแต่รอบนี้ล้ม — คนละข้อความบนจอ */
function isMissingFunction_(err: any): boolean {
  const code = String((err && err.code) || '');
  const msg = String((err && err.message) || err || '');
  return code === 'PGRST202' || /schema cache|does not exist|could not find the function/i.test(msg);
}

/**
 * ยอดขายรายวันต่อเพจ — รวมให้เสร็จฝั่ง Postgres (db/migrations/2026-09-21-sales-daily-by-page.sql)
 *
 * ทำไมไม่รวมจากออเดอร์ที่โหลดอยู่แล้ว: ตารางนี้ต้องมีอย่างน้อย 7 วันเสมอ แต่พรีเซ็ตที่คนเปิดค้างไว้
 * ทั้งวันคือ "วันนี้" ซึ่งโหลดแค่ 1-2 วัน การลากออเดอร์เพิ่มอีก 6 วันทุกรอบรีเฟรช (75 วิ) = เผา egress
 * RPC คืนแค่ วัน × เพจ × ช่องทาง (หลักร้อยแถว) แล้วมาจับเข้ายูนิตด้วย u_map ฝั่งนี้ที่เดียวเหมือนเดิม
 *
 * ดึงเกินไป 1 วันก่อนวันแรก — ใช้เป็นตัวหารของ % เทียบวันก่อนหน้าของแถวบนสุดเท่านั้น ไม่โชว์เป็นแถว
 */
async function loadDailyByPage_(r: Range): Promise<DailyRaw> {
  const endYmd = fmtDateBkk(r.end);
  const selStart = fmtDateBkk(r.start);
  const minStart = ymdShift_(endYmd, -(DAILY_MIN_DAYS - 1));
  const startYmd = selStart < minStart ? selStart : minStart;
  const widened = startYmd < selStart;
  // ⚠️ PostgREST ตัดผลลัพธ์ทุกคิวรีที่ 1,000 แถว รวม RPC ด้วย — ต้องแบ่งหน้าเอง
  // (เจอจริง 21 ก.ย.: ช่วง 30 วัน = 2,074 แถว ได้มา 1,000 → ตารางโชว์ยอดหายไป 53% แบบเงียบๆ
  //  ตัวเลขยังดู "สมเหตุสมผล" เพราะหายกระจายทุกวัน ไม่ใช่หายทั้งวัน)
  // ต้องสั่ง order ครบทุกคอลัมน์ที่ group by ด้วย ไม่งั้นแบ่งหน้าแล้วแถวข้าม/ซ้ำ (group by ไม่การันตีลำดับ)
  // ⚡ ช่วงยาว (30 วัน ~2,000 แถว) แบ่งเป็นก้อนละ 10 วันยิงพร้อมกัน — เดิมขอทีละหน้า และทุกหน้าให้ฐานรวมยอดทั้งช่วงใหม่
  //    (OFFSET บนผล GROUP BY) · ก้อนแบ่งที่เส้นวัน (วันอยู่ในคีย์กลุ่ม) ต่อก้อนเรียงตามวัน = ลำดับเดียวกับ ORDER BY ทั้งช่วง
  //    ช่วงสั้น (วันนี้ = 10 วัน) ยังเป็นก้อนเดียวเหมือนเดิม · ก้อนไหนพลาด = ทั้งชุดพลาดแบบเดิม
  const PAGE = 1000;
  const loadWin = async (fromYmd: string, toYmd: string): Promise<{ rows: any[] | null; failed: 'migration' | 'error' | null }> => {
    const rows: any[] = [];
    for (let off = 0; off <= 60000; off += PAGE) {
      const { data, error } = await db.rpc('sales_daily_by_page', {
        p_from: bkkDayIso_(fromYmd),
        p_to: bkkDayIso_(ymdShift_(toYmd, 1)),
        p_excluded: EXCLUDED_STATUSES,
        p_needcheck: NEED_CHECK_STATUSES,
      })
        .order('d', { ascending: true })
        .order('page_id', { ascending: true })
        .order('channel', { ascending: true })
        .range(off, off + PAGE - 1)
        .abortSignal(AbortSignal.timeout(20_000));
      if (error) return { rows: null, failed: isMissingFunction_(error) ? 'migration' : 'error' };
      const got = (data || []) as any[];
      rows.push(...got);
      if (got.length < PAGE) break;
    }
    return { rows, failed: null };
  };
  try {
    const firstYmd = ymdShift_(startYmd, -1);
    const wins: Array<[string, string]> = [];
    for (let f = firstYmd; f <= endYmd; f = ymdShift_(f, 10)) {
      const t = ymdShift_(f, 9);
      wins.push([f, t < endYmd ? t : endYmd]);
    }
    const parts = await Promise.all(wins.map(([f, t]) => loadWin(f, t)));
    if (parts.some((p) => p.failed === 'migration')) return { rows: null, failed: 'migration', startYmd, endYmd, widened };
    if (parts.some((p) => p.failed)) return { rows: null, failed: 'error', startYmd, endYmd, widened };
    const rows: any[] = [];
    parts.forEach((p) => { rows.push(...(p.rows || [])); });
    return { rows, failed: null, startYmd, endYmd, widened };
  } catch {
    return { rows: null, failed: 'error', startYmd, endYmd, widened };
  }
}

/**
 * ประกอบตารางรายวัน: แถว = วัน (ใหม่ → เก่า) · คอลัมน์ = ยูนิตที่มียอดในหน้าต่างนี้ (มาก → น้อย)
 * % ใต้ตัวเลข = เทียบ "วันก่อนหน้า" ของช่องเดียวกัน · เป้า/สถานะมีเฉพาะแท็บ 🌐 ทั้งหมด (เป้าในชีทเป็นยอดรวมทุกช่องทาง)
 */
function buildDailySales_(
  raw: DailyRaw,
  pageUnit: Record<string, { u: string; product: string }>,
  channel: string,
  goals: UnitGoals | null,
  productOf: Record<string, string>,
  unmappedKey: string
) {
  const withTargets = !channel;
  if (!raw.rows) {
    return {
      needMigration: raw.failed === 'migration',
      loadFailed: raw.failed === 'error',
      withTargets, widened: raw.widened, days: 0, units: [], rows: [], totals: null, minDays: DAILY_MIN_DAYS,
    };
  }
  // ทุกวันในหน้าต่าง (รวมวันที่ยอด 0) เรียงเก่า → ใหม่
  // เพดาน 400 แถวกันตารางบวม/ลูปไม่จบถ้าวันที่เพี้ยน — ตัด "วันเก่า" ทิ้ง วันใหม่ต้องอยู่เสมอ
  const days: string[] = [];
  for (let dd = raw.startYmd; dd <= raw.endYmd && days.length < 4000; dd = ymdShift_(dd, 1)) days.push(dd);
  if (days.length > 400) days.splice(0, days.length - 400);
  const prevOfFirst = ymdShift_(days[0] || raw.startYmd, -1);

  const rev: Record<string, Record<string, number>> = {};   // ymd → unitKey → ยอดขาย (บาท)
  const ord: Record<string, Record<string, number>> = {};   // ymd → unitKey → จำนวนออเดอร์
  raw.rows.forEach((row) => {
    const ch = String(row.channel || 'facebook');
    if (channel && ch !== channel) return;
    const ymd = String(row.d || '').slice(0, 10);
    if (!ymd) return;
    const um = pageUnit[String(row.page_id || '')];
    const key = um ? um.u : unmappedKey;
    (rev[ymd] = rev[ymd] || {})[key] = (rev[ymd][key] || 0) + money_(row.revenue);
    (ord[ymd] = ord[ymd] || {})[key] = (ord[ymd][key] || 0) + toNum_(row.orders);
  });

  // คอลัมน์ = ยูนิตที่มียอดในหน้าต่างนี้ เรียงยอดรวมมาก → น้อย (แถว "ยังไม่จัดกลุ่ม" ท้ายสุดเสมอ)
  const sumOf: Record<string, number> = {};
  const ordOf: Record<string, number> = {};
  days.forEach((ymd) => {
    Object.keys(rev[ymd] || {}).forEach((k) => {
      sumOf[k] = (sumOf[k] || 0) + rev[ymd][k];
      ordOf[k] = (ordOf[k] || 0) + ((ord[ymd] || {})[k] || 0);
    });
  });
  const keys = Object.keys(sumOf)
    .filter((k) => sumOf[k] > 0)
    .sort((a, b) => {
      if (a === unmappedKey) return 1;
      if (b === unmappedKey) return -1;
      return unitCodeOrder_(a, b);
    });
  const units = keys.map((k) => ({
    key: k,
    u: k === unmappedKey ? '' : k,
    product: k === unmappedKey ? 'ยังไม่จัดกลุ่ม' : (productOf[k] || ''),
    mapped: k !== unmappedKey,
    revenue: Math.round(sumOf[k]),
    orders: ordOf[k] || 0,
  }));

  // เป้ารวมของแถวต้องนับ "ทุกยูนิตที่มีเป้าในชีท" ไม่ใช่เฉพาะยูนิตที่มีคอลัมน์
  // (ยูนิตมีเป้าแต่ขายไม่ได้เลยทั้งช่วงจะไม่มีคอลัมน์ — ถ้าตัดเป้าเขาทิ้งด้วย ป้ายสถานะจะหลวมเกินจริง
  //  กติกาเดียวกับตารางยูนิต 🧩 ที่โชว์ยูนิตมีเป้าแม้ยอด 0)
  const targetKeys = withTargets && goals
    ? Object.keys(goals.targets).filter((u) => (goals.targets[u] || []).some((m) => Number(m) > 0))
    : [];

  const pct_ = (v: number, prev: number): number | null =>
    prev > 0 ? Math.round(((v - prev) / prev) * 1000) / 10 : null;

  // เรียงเก่า → ใหม่ (พีสั่ง 21 ก.ย.) — แถวถัดลงมาคือวันถัดไป % จึงอ่านคู่กับแถวบนได้ตรงๆ
  const rows = days.map((ymd) => {
    const prevYmd = ymdShift_(ymd, -1);
    // วันก่อนหน้าของแถวล่างสุดคือวันที่ดึงเกินมา 1 วัน — ถ้าไม่มีในชุดข้อมูลเลยถือว่าไม่รู้ ไม่ใช่ 0
    const prevKnown = prevYmd >= prevOfFirst;
    const cur = rev[ymd] || {};
    const prv = rev[prevYmd] || {};
    let total = 0, prevTotal = 0;
    const target = targetKeys.reduce((a, u) => a + dailyTargetOf_(goals, ymd, u), 0);
    const cells = keys.map((k) => {
      const v = cur[k] || 0;
      const p = prv[k] || 0;
      total += v;
      prevTotal += p;
      const t = withTargets ? dailyTargetOf_(goals, ymd, k) : 0;
      return {
        v: Math.round(v),
        orders: (ord[ymd] || {})[k] || 0,
        pct: prevKnown ? pct_(v, p) : null,
        target: t > 0 ? Math.round(t) : null,
      };
    });
    const attain = target > 0 ? total / target : null;
    return {
      date: ymd,
      total: Math.round(total),
      pct: prevKnown ? pct_(total, prevTotal) : null,
      target: target > 0 ? Math.round(target) : null,
      // เกณฑ์เดียวกับรูปที่ทีมใช้: ถึงเป้า / ใกล้เป้า 80-99% / ต่ำกว่าเป้า
      status: attain === null ? null
        : attain >= 1 ? { label: 'ถึงเป้า', cls: 'ai' }
          : attain >= 0.8 ? { label: 'ใกล้เป้า', cls: 'info' }
            : { label: 'ต่ำกว่าเป้า', cls: 'urgent' },
      cells,
    };
  });

  return {
    needMigration: false,
    loadFailed: false,
    withTargets,
    widened: raw.widened,
    minDays: DAILY_MIN_DAYS,
    from: raw.startYmd,
    to: raw.endYmd,
    days: days.length,
    units,
    rows,
    totals: {
      total: Math.round(keys.reduce((a, k) => a + sumOf[k], 0)),
      cells: keys.map((k) => ({ v: Math.round(sumOf[k]), orders: ordOf[k] || 0 })),
    },
  };
}

/** เป้าที่ส่งเข้า unitRows_ — คำนวณครั้งเดียวใช้ร่วมทั้ง 3 แท็บช่องทาง */
interface UnitGoalInput {
  withTargets: boolean;                        // เป้ายอดโชว์เฉพาะแท็บ "ทั้งหมด" (เป้าในชีทเป็นยอดรวมทุกช่องทาง)
  target: Record<string, number>;              // เป้ายอดของช่วงที่เลือก
  revenue: Record<string, number>;             // ยอดของ "วันที่มีเป้า" = ตัวตั้งของ %บรรลุ
  days: Record<string, Record<string, 1>>;     // วันที่มีเป้าต่อยูนิต
  totalDays: number;                           // จำนวนวันในช่วงที่เลือก
  perBill: Record<string, number>;
  setPrice: Record<string, number>;
  productOf: Record<string, string>;           // ชื่อสินค้าของยูนิตที่มีเป้าแต่ยังไม่มียอด/แอดในช่วงนี้
}

/**
 * %ปิด แบบการ์ดเว็บ ADS SUMMARY ของทีมแอด (พีเลือก 2026-09-18)
 *   %ปิด = ออเดอร์ POS ÷ รวมคนทัก   โดย รวมคนทัก = อินบ็อกซ์ใหม่ + คอมเมนต์ ของ "เพจ Facebook" ในยูนิต
 *   (Pancake statistics/customer_engagements = chat_engagement_daily)
 *
 * ⚠️ เอกสารสเปกของทีมแอดเขียนว่าใช้ Meta (messaging_first_reply + comment) แต่การ์ดจริงของเขา
 *    ใช้ตัวเลข Pancake — พิสูจน์ 17 ก.ย.: UN6 344+13=357 · U4 (ไม่รวมคอลลาเจน) 305+10=315 ตรงการ์ดเป๊ะ
 *    ส่วน Meta ได้ 319+50 / 295+15 ลองทุก attribution window แล้วไม่มีแบบไหนได้เลขเขา
 *    ค่าของ Meta ยังเก็บใน ad_daily.meta_* และโชว์ใน tooltip ไว้เทียบ
 * ⚠️ ตัวหารเป็นของเพจ Facebook เสมอ แม้อยู่แท็บ "ทั้งหมด" (การ์ดเขาไม่นับอินบ็อกซ์ของเพจ LINE)
 *    ส่วนตัวตั้งนับออเดอร์ของทุกช่องทางตามแท็บ — ผู้เรียกส่ง baseCost ของถัง facebook มาให้
 *
 * ไม่มีทั้งคนทักและค่าแอด → null ให้โชว์ "—" (สเปกข้อ "ดึงไม่ได้ ห้ามใส่ 0") · ตัวหาร 0 แต่มีค่าแอด → 0.00%
 */
/**
 * ช่วงที่เลือกนี้ "ใช้ฐาน Meta ได้ครบทุกวัน" หรือยัง
 *
 * ทำไมต้องตรวจจากข้อมูลจริง ไม่ใช่ hardcode วันที่: คอลัมน์ meta_first_replies/meta_comments
 * เพิ่งเริ่มเก็บ 17 ก.ย. 69 และกำลังทยอย backfill ย้อนหลัง — ถ้าฝังวันที่ไว้ในโค้ด
 * พอ backfill เสร็จก็ต้องกลับมาแก้โค้ดอีก (และถ้าลืมแก้ = ใช้ Pancake ต่อไปเงียบๆ)
 *
 * ด่าน 1 — **ทุกวันที่มีค่าแอด ต้องมีตัวเลข Meta ด้วย** วันที่จ่ายเงินแล้ว Meta เป็น 0 คือข้อมูลขาด
 *   (ทั้งบริษัทยิงวันละ ~฿300k ได้คนทัก ~4,500 — จ่ายเงินแล้วได้ 0 คน ไม่ใช่ของจริง)
 *
 * ด่าน 2 — **ฐาน Meta ต้องไม่เล็กกว่า Pancake ผิดปกติ** กันกรณีที่ด่าน 1 จับไม่ได้:
 *   งานดึง Meta ล้มเป็นราย "บัญชีโฆษณา" (เจอจริงตอน backfill: 5/165 บัญชีคืน "Service temporarily unavailable")
 *   วันนั้นบัญชีอื่นยังมีเลข ด่าน 1 จึงผ่าน แต่ยูนิตที่อยู่บัญชีที่ล้มจะได้ตัวหาร 0 แล้ว %ปิด กลายเป็น 0.00%
 *   วัดจริงหลัง backfill (ส.ค.-ก.ย.): Meta/Pancake = 0.94-1.01 (Pancake สูงกว่านิดเพราะนับคนทักออร์แกนิกด้วย)
 *   ตั้งพื้นไว้ 0.70 — หลุดเมื่อไหร่แปลว่าหายไปเป็นก้อน ไม่ใช่ความต่างตามธรรมชาติ
 *   ⚠️ **ต้องตรวจรายวันด้วย ไม่ใช่แค่ทั้งช่วง** — วันดีเจือจางวันเสียได้: ก.ค. 69 ทั้งเดือนได้ 0.806 (ผ่าน)
 *      ทั้งที่ข้างในมี 16 วัน (27 มิ.ย.-14 ก.ค.) ต่ำถึง 0.56 เพราะบัญชีใหญ่ดึงไม่มา (เจอตอนตรวจซ้ำ 26 ก.ย.)
 *   ข้ามวันที่ฐาน Pancake ยังน้อยกว่า META_DAY_MIN_BASE (ต้นวัน) — ตัวเลขหลักสิบ รอบ sync ห่างกัน 15 นาที
 *   ก็ทำอัตราส่วนแกว่งเกิน 0.70 ได้แล้ว ทั้งช่วงจะสลับไปมาระหว่าง Meta กับ Pancake ทุกเช้า
 *
 * ⚠️ ห้ามตัดสินรายวันแล้วสลับไปมาในช่วงเดียว — ตัวหารจะมาจากคนละแหล่งในเลขก้อนเดียว
 */
const META_BASE_MIN_RATIO = 0.70;
const META_DAY_MIN_BASE = 200;   // ~5% ของคนทักทั้งวัน (บริษัทได้ 3,000-5,000/วัน)

function metaBaseComplete_(days: Record<string, { spend: number; metaBase: number; pancakeBase: number }>): boolean {
  const keys = Object.keys(days);
  if (!keys.length) return false;
  let spentDays = 0, meta = 0, pancake = 0;
  for (const d of keys) {
    const x = days[d];
    meta += x.metaBase;
    pancake += x.pancakeBase;
    if (x.spend <= 0) continue;           // วันที่ไม่ได้ยิงแอด ไม่มีอะไรให้ Meta รายงาน
    spentDays++;
    if (x.metaBase <= 0) return false;                                   // ด่าน 1
    if (x.pancakeBase >= META_DAY_MIN_BASE &&
        x.metaBase / x.pancakeBase < META_BASE_MIN_RATIO) return false;  // ด่าน 2 รายวัน
  }
  if (!spentDays) return false;
  if (pancake > 0 && meta / pancake < META_BASE_MIN_RATIO) return false; // ด่าน 2 ทั้งช่วง
  return true;
}

/**
 * %ปิด + ตัวหาร "รวมคนทัก" ของหนึ่งยูนิต
 *
 * ฐานหลัก = **Meta** (messaging_first_reply + comment) ตามที่พีสั่ง 26 ก.ย. 69
 *   เหตุผลที่ทีมแอดให้: Meta อัปเดตเร็วกว่า Pancake (ฝั่ง Pancake เข้าเป็นรอบ ~17 นาที
 *   ต้นวันตัวหารจึงต่ำกว่าจริง แล้ว %ปิด เด้งสูงเกิน) · จอ ADS SUMMARY ของเขาก็ใช้ Meta แล้ว
 *   พิสูจน์ 23 ก.ย.: U10 จอเขา ทัก 107 + คอมเมนต์ 16 = คอลัมน์ meta_* ของเราเป๊ะทั้งคู่
 * ฐาน Pancake (customer_engagements new_inbox + comment) ยังคำนวณคู่ไว้เสมอ — ใช้เมื่อ
 *   (ก) ข้อมูล Meta ในช่วงที่เลือกยังไม่ครบ (ดู metaBaseComplete_)  (ข) แท็บ LINE (เพจ LINE ไม่มีแอด Meta)
 *   และโชว์ใน tooltip ไว้เทียบทุกกรณี
 *
 * ⚠️ ห้ามผสมสองฐานในตารางเดียว — ยูนิตที่ไม่มีแอดเลยให้เป็น null ("—") ไม่ใช่ถอยไปหยิบเลข Pancake
 *    มาแถวเดียว ไม่งั้นแถวนั้นเทียบกับแถวอื่นไม่ได้ และยอดรวมจะบวกคนละหน่วย
 *
 * ไม่มีทั้งคนทักและค่าแอด → null ให้โชว์ "—" (สเปกข้อ "ดึงไม่ได้ ห้ามใส่ 0") · ตัวหาร 0 แต่มีค่าแอด → 0.00%
 */
function closeRateOf_(base: UnitCost | undefined, c: UnitCost, posOrders: number, useMeta: boolean) {
  const rate_ = (b: number) => (b > 0 ? Math.round((posOrders / b) * 10000) / 100 : null);
  // ฝั่ง Pancake — ตัวหารเป็นของถังเพจ (facebook เสมอ ยกเว้นแท็บ LINE)
  const pInq = base ? base.engNewInbox : 0;
  const pComment = base ? base.engComment : 0;
  const pTotal = pInq + pComment;
  // ฝั่ง Meta — มากับแถวค่าแอดของยูนิตนั้นเอง
  const mInq = c.adInq, mComment = c.adComment;
  const mTotal = mInq + mComment;
  const alt = {
    metaInq: mInq, metaComment: mComment, metaRate: rate_(mTotal),
    pancakeInq: pInq, pancakeComment: pComment, pancakeBase: pTotal, pancakeRate: rate_(pTotal),
    src: (useMeta ? 'meta' : 'pancake') as 'meta' | 'pancake',
  };
  const inq = useMeta ? mInq : pInq;
  const comment = useMeta ? mComment : pComment;
  const total = useMeta ? mTotal : pTotal;
  if (total <= 0 && c.spend <= 0) return { rate: null, base: null, inq: null, comment: null, ...alt };
  return {
    // ทศนิยม 2 ตำแหน่งตามสเปก (ปัดตอนคำนวณครั้งเดียว หน้าเว็บ format ต่อ)
    rate: total > 0 ? Math.round((posOrders / total) * 10000) / 100 : 0,
    base: total, inq, comment, ...alt,
  };
}

/**
 * ประกอบแถว "ยูนิต" ที่ส่งให้หน้าเว็บ — ยอดขาย + ต้นทุนแอด + คนทัก + รายสัปดาห์ + เป้า
 *
 * ตัวหาร 0 คืน null ไม่ใช่ 0 ทุกจุด — หน้าเว็บจะได้แสดง "—" แทนเลขที่อ่านเหมือนวัดแล้วได้ศูนย์
 * (เช่นยูนิตที่ไม่ยิงแอดเลย ROAS ไม่ใช่ 0 แต่ "ไม่มีค่า")
 */
function unitRows_(
  unitAgg: Record<string, { u: string; product: string; revenue: number; orders: number }>,
  unitPages: Record<string, Record<string, { revenue: number; orders: number }>>,
  unitWeekly: Record<string, Record<string, number>>,
  unitCust: Record<string, Record<string, number[]>>,
  cost: Record<string, UnitCost>,
  baseCost: Record<string, UnitCost>,   // ถังของ "รวมคนทัก" — facebook เสมอ ยกเว้นแท็บ LINE (ดู closeRateOf_)
  unmappedKey: string,
  goal: UnitGoalInput,
  noAds = false,                       // แท็บ LINE: เพจ LINE ไม่มีค่าแอด → ค่าทักเป็น null ("—") ไม่ใช่ ฿0.00
  useMeta = false,                     // ฐาน "รวมคนทัก" = Meta หรือ Pancake (ดู closeRateOf_)
  lak: Record<string, LakUnit> = {}    // ยอดกีบของยูนิตลาว (ดู laosByUnit_) — ไม่บวกเข้า revenue (บาท)
) {
  // ยูนิตที่ "ยิงแอดแต่ยังไม่มียอด" ต้องโผล่ด้วย ไม่งั้นค่าแอดที่จ่ายไปหายจากหน้าจอเงียบๆ
  // ยูนิตที่ "มีเป้าแต่ยังขายไม่ได้เลย" ก็เช่นกัน — คือยูนิตที่ห่างเป้าที่สุด ต้องเห็นเป็น 0%
  const targetKeys = goal.withTargets ? Object.keys(goal.target).filter((k) => goal.target[k] > 0) : [];
  const keys = Array.from(new Set(Object.keys(unitAgg).concat(Object.keys(cost), targetKeys, Object.keys(lak))));
  const grand = keys.reduce((s, k) => s + ((unitAgg[k] && unitAgg[k].revenue) || 0), 0);
  return keys
    .map((k) => {
      const mapped = k !== unmappedKey;
      const agg = unitAgg[k] || {
        u: mapped ? k : '', product: mapped ? (goal.productOf[k] || '') : 'ยังไม่จัดกลุ่ม', revenue: 0, orders: 0,
      };
      const c = cost[k] || {
        spend: 0, msgs: 0, reached: 0, engOrders: 0, engOldOrders: 0, adInq: 0, adComment: 0, adInqPancake: 0,
      };
      const revenue = Math.round(agg.revenue);
      const spend = Math.round(c.spend);
      const rep = repeatStats_(unitCust[k] || {});
      const tgt = mapped && goal.withTargets && goal.target[k] > 0 ? goal.target[k] : 0;
      // ยูนิตลาว: ออเดอร์กีบนับรวมในจำนวนออเดอร์/%ปิด ได้ตรงๆ (นับใบ ไม่ใช่เงิน)
      // ส่วนเงิน: ROAS / หลังหักค่าแอด ใช้ยอดกีบที่แปลงเป็นบาทแล้ว · แปลงไม่ได้ (ไม่มีอัตรา) = "—" ไม่เดา
      const lk = lak[k];
      const ordersAll = agg.orders + (lk ? lk.orders : 0);
      const lkThb = lk ? lk.thb : 0;
      const cl = closeRateOf_(baseCost[k], c, ordersAll, useMeta);
      return {
        key: k,
        u: agg.u,
        product: agg.product,
        revenue,
        orders: ordersAll,
        mapped,
        spend,
        spendExact: Math.round(c.spend * 100) / 100,   // tooltip ค่าทัก — ค่าทักคิดจากตัวนี้ ไม่ใช่ spend ที่ปัดเป็นบาท
        // ROAS = ยอดขาย POS ÷ ค่าแอดจริงจาก Meta (ไม่ใช่ ROAS ที่ Meta ตีเองจาก pixel)
        roas: c.spend > 0 && lkThb !== null ? Math.round(((agg.revenue + lkThb) / c.spend) * 100) / 100 : null,
        // "ค่าทัก" = ค่าแอด ÷ รวมคนทัก — ฐานเดียวกับ %ปิด ตามการ์ดทีมแอด (ต้นทุนทัก = งบ ÷ รวมคนเข้า)
        // costPerMsgMeta = ถ้าหารด้วยฐานของ Meta แทน — เก็บไว้ให้ tooltip เทียบ
        costPerMsg: !noAds && cl.base && cl.base > 0 ? Math.round((c.spend / cl.base) * 100) / 100 : null,
        costPerMsgMeta: (cl.metaInq + cl.metaComment) > 0
          ? Math.round((c.spend / (cl.metaInq + cl.metaComment)) * 100) / 100 : null,
        costPerMsgPancake: cl.pancakeBase > 0 ? Math.round((c.spend / cl.pancakeBase) * 100) / 100 : null,
        msgs: Math.round(c.msgs),
        reached: Math.round(c.reached),
        // ---- %ปิด แบบการ์ดทีมแอด — ดู closeRateOf_ ----
        closeRate: cl.rate,
        closeOrders: ordersAll,           // ตัวตั้ง = ออเดอร์ POS ของยูนิต (ไม่หักลูกค้าเก่า) รวมใบร้านลาว
        closeBase: cl.base,               // ตัวหาร = รวมคนทัก ของฐานที่ใช้จริง (ดู closeBaseSrc)
        closeInq: cl.inq,
        closeComment: cl.comment,
        closeBaseSrc: cl.src,             // 'meta' | 'pancake' — หน้าเว็บต้องเขียนกำกับว่าเลขมาจากไหน
        // ฐาน Meta (messaging_first_reply + comment) — ฐานหลักตั้งแต่ 26 ก.ย. 69
        closeMetaInq: cl.metaInq,
        closeMetaComment: cl.metaComment,
        closeRateMeta: cl.metaRate,
        // ฐาน Pancake (customer_engagements) — เก็บไว้เทียบใน tooltip + ใช้จริงเมื่อ Meta ในช่วงนั้นไม่ครบ
        closePancakeInq: cl.pancakeInq,
        closePancakeComment: cl.pancakeComment,
        closePancakeBase: cl.pancakeBase,
        closeRatePancake: cl.pancakeRate,
        // สูตรเดิมของเรา (Pancake: ออเดอร์จากแชทใหม่ ÷ คนทัก) — เก็บไว้ให้ tooltip เทียบ ไม่ได้โชว์เป็นตัวหลักแล้ว
        closeRateChat: c.reached > 0
          ? Math.round((Math.max(0, c.engOrders - c.engOldOrders) / c.reached) * 1000) / 10
          : null,
        chatOrders: Math.round(c.engOrders),
        chatOldOrders: Math.round(c.engOldOrders),
        // สัดส่วนยอดของยูนิตนี้ต่อยอดรวมทั้งหมดในช่วง
        // ยูนิตที่ขายเป็นกีบล้วน = "—" (ยอดรวมทั้งหมดเป็นบาทล้วน เทียบสัดส่วนกันไม่ได้)
        share: lk && !agg.revenue ? null : grand > 0 ? Math.round((agg.revenue / grand) * 1000) / 10 : null,
        // กำไรขั้นต้นแบบหยาบ: ยอดขาย - ค่าแอด (ยังไม่มีต้นทุนสินค้าในระบบ ห้ามเรียกว่า "กำไร")
        afterAds: c.spend > 0 && lkThb !== null ? revenue + Math.round(lkThb) - spend : null,
        // ยอดเงินกีบของยูนิตนี้ (ร้าน POS ลาว) — null = ยูนิตปกติ · thb = แปลงเป็นบาทด้วยอัตรารายวัน (null = ไม่มีอัตรา)
        lak: lk ? { revenue: Math.round(lk.revenue), orders: lk.orders, thb: lkThb === null ? null : Math.round(lkThb) } : null,
        customers: rep.customers,
        repeatCustomers: rep.repeat,
        repeatRate: rep.rate,
        repeatCycleDays: rep.cycleDays,
        // เป้ายอดของ "ช่วงวันที่ที่เลือก" จากชีท KPI (ดู rangeTargets_) — null = ไม่มีเป้า / แท็บ Facebook, LINE
        target: tgt > 0 ? Math.round(tgt) : null,
        // %บรรลุ = ยอดของวันที่มีเป้า ÷ เป้า (ปกติทุกวันในช่วงมีเป้า = ยอดขายทั้งช่วง)
        // ยูนิตที่มียอดกีบ: เป้าในชีทเป็นบาท แต่ยอดบาทของยูนิตนี้ไม่รวมกีบ → %บรรลุจะขึ้น 0% ผิดๆ จึงเป็น "—"
        // (แถวรวมนับเป้าเฉพาะแถวที่มี %บรรลุ จึงไม่ดึง %บรรลุรวมลงด้วย)
        attain: tgt > 0 && !lk ? Math.round(((goal.revenue[k] || 0) / tgt) * 1000) / 10 : null,
        // ช่วงนี้มีเป้ากี่วัน เทียบกับจำนวนวันที่เลือก — น้อยกว่า = หน้าเว็บบอกว่า % นับเฉพาะวันที่มีเป้า
        targetDays: tgt > 0 ? Object.keys(goal.days[k] || {}).length : 0,
        rangeDays: goal.totalDays,
        // เกณฑ์ระบายสี %ปิด/เปอร์บิล — แถว "ยังไม่จัดกลุ่ม" ไม่มีเกณฑ์ (ไม่รู้ว่าเป็นสินค้าอะไร)
        closeTarget: mapped ? UNIT_CLOSE_TARGET : null,
        perBillTarget: mapped ? (goal.perBill[k] || null) : null,
        setPrice: mapped ? (goal.setPrice[k] || null) : null,
        weekly: Object.keys(unitWeekly[k] || {})
          .sort()
          .map((w) => ({ week: w, revenue: Math.round(unitWeekly[k][w]) })),
        pages: (Object.keys(unitPages[k] || {})
          .map((nm) => ({ name: nm, revenue: Math.round(unitPages[k][nm].revenue), orders: unitPages[k][nm].orders } as any))
          .sort((a: any, b: any) => b.revenue - a.revenue))
          // เพจร้านลาว ต่อท้าย (เงินกีบ — cur บอกหน้าเว็บให้ใส่ ₭ และไม่ให้กดเจาะสินค้า)
          .concat(Object.keys((lk && lk.pages) || {})
            .map((nm) => ({ name: nm, revenue: Math.round(lk!.pages[nm].revenue), orders: lk!.pages[nm].orders, cur: 'LAK' }))
            .sort((a, b) => b.revenue - a.revenue)),
        _sortRev: agg.revenue + (lkThb || 0),
      };
    })
    // แถว "ยังไม่จัดกลุ่ม" ที่ว่างทั้งแถว (ไม่มียอด/ออเดอร์/ค่าแอด/คนทัก) = แถว ฿0 กับ "—" ค้างท้ายตาราง ไม่บอกอะไร → ตัดทิ้ง
    // เกิดได้เพราะ cost มีคีย์ของเพจที่ยังไม่จับคู่แต่ค่าเป็นศูนย์ (เห็นจริงหลังตัดค่าแอดเพจบริษัท PE-266 21 ธ.ค. 69)
    // ยูนิตที่จับคู่แล้วไม่ตัด — ยูนิตที่มีเป้า/ยิงแอดแต่ยังขายไม่ได้ต้องเห็นเป็น 0 (ดูคอมเมนต์ต้นฟังก์ชัน)
    .filter((row) => row.mapped || row.revenue !== 0 || row.orders !== 0 || row.spendExact !== 0 ||
      !!row.closeBase || row.msgs !== 0 || !!row.lak)
    // ยูนิตลาวเรียงตามยอดที่แปลงเป็นบาทแล้ว (ไม่งั้นตกไปท้ายตารางเพราะยอดบาท = 0)
    .sort((a, b) => (a.mapped === b.mapped) ? (b._sortRev - a._sortRev) : (a.mapped ? -1 : 1))
    .map(({ _sortRev, ...row }) => row);
}

/* ================================================================
 * apiSales
 * ================================================================ */

export async function apiSales(params: any) {
  const r = resolveRange_(params);
  const channel = (params && params.channel) || '';
  const compare = (params && params.compare) !== 'none';

  // timing trace — ช่วงวันยาวเคยวิ่งเกิน 300s แล้วตายเงียบ (Intl ต่อ call — แก้แล้วใน lib/config)
  // เขียน sync_log เฉพาะ preset custom: หน้า "วันนี้" auto-refresh ทุก 75 วิ ถ้า log ทุกครั้งจะสแปมหมื่นแถว/วัน
  // (vercel logs live-tail ใช้ไม่ได้จริง — trace ใน DB คือทางเดียวที่เห็นจุดตายจากระยะไกล)
  const t0 = Date.now();
  const traceDb = (params && params.preset) === 'custom';
  const mark_ = (s: string) => {
    const line = `apiSales[${r.label}] ${s} | ${dbStats()} | rss=${Math.round(process.memoryUsage().rss / 1e6)}MB`;
    console.log(line, Date.now() - t0 + 'ms');
    if (traceDb) db.from('sync_log').insert({ job: 'trace-apiSales', ok: true, message: line, ms: Date.now() - t0 })
      .then(() => undefined, () => undefined);
  };
  mark_('start');

  // ⚡ ตัวโหลดอิสระ (ไม่พึ่งผล orders) ยิงตั้งแต่ตอนนี้ — เดิมรอกันเป็นทอดๆ ท้ายฟังก์ชัน
  // ช่วงยาว 35 วันเวลารวมทะลุ 100s จน 504 (semaphore ใน lib/db คุมไม่ให้ถล่มฐานเอง)
  // ⚡ ออเดอร์ (ด้านล่าง) ดึงไม่สำเร็จ = ทั้งหน้า error อยู่ดี → ตั้ง cancelled ให้ตัวโหลดที่ส่ง cancel ไปเลิกหน้าที่เหลือ
  //    ไม่ถือคิว semaphore (12 ช่องทั้งโปรเซส) ให้คำขออื่นรอเปล่า · ทางปกติไม่มีอะไรเปลี่ยน
  const cancel: FetchCancel = { cancelled: false };
  const engP = loadEngagement_(r, cancel).then((v) => { mark_('eng'); return v; });
  const returnsP = loadReturns_(r, cancel).catch(() => null).then((v) => { mark_('returns'); return v; });
  const adDailyCurP = loadAdDailyCur_(r, cancel);
  const adCostP = loadAdCost_(r, compare, adDailyCurP, cancel).then((v) => { mark_('adCost'); return v; });
  // ตารางรายวัน — รวมยอดฝั่ง Postgres (ดู loadDailyByPage_) ยิงคู่ขนานไปเลย ไม่ต้องรอออเดอร์
  const dailyRawP = loadDailyByPage_(r).then((v) => { mark_('dailyRaw' + (v.rows ? '' : '-missing')); return v; });
  // ร้านลาว (เงินกีบ) — ตารางเล็ก ยิงคู่ขนาน · พลาด/ยังไม่มีตาราง = null (หน้าเว็บเหมือนเดิม)
  const laosP = loadLaos_(r, cancel).catch(() => null);
  // ⚡ ชุดที่ 2 — ตัวโหลดที่ไม่พึ่งออเดอร์และไม่พึ่งกันเอง เดิม await ทีละตัวหลังออเดอร์เสร็จ (ต่อกัน ~10 รอบ)
  // ยิงตั้งแต่ตอนนี้ แล้วค่อย await ที่บรรทัดเดิมทุกตัว — คิวรี/การคำนวณ/ลำดับแถว/ทางพลาดเหมือนเดิมทุกอย่าง
  // ตัวที่ไม่มี catch ของตัวเอง ต้องแปะ catch เปล่าไว้ก่อน (ไม่งั้นพลาดระหว่างรอ = unhandled rejection)
  // ตอน await จริงยังโยน error ต่อเหมือนเดิม
  const noop_ = () => undefined;
  const unitGoalsP = loadUnitGoals_();
  const unitNotesP = getUnitNotes().catch(() => ({} as Record<string, string>));
  const unitRosterP = getUnitPages().catch(() => ({} as Record<string, Array<{ id: string; name: string }>>));
  const nickByP = nicknameByName().catch(() => ({} as Record<string, string>));
  const todayStr = fmtDateBkk(new Date());
  const chatSince = fmtDateBkk(r.start) < todayStr ? fmtDateBkk(r.start) : todayStr;
  // ⚡ ฐานรวมรายวันต่อ platform มาให้ (dash_chat_daily) — ลูปข้างล่างบวก new_inbox/new_customer ต่อวัน ใช้ได้เหมือนแถวดิบ
  //    ยังไม่ได้รัน migration / พลาด = อ่านแถวรายชั่วโมงแบบเดิม
  const chatRowsP = chatDailyRpc(chatSince, todayStr).then((agg) => agg || fetchAllDateSliced<Row>((f, t) =>
    db
      .from('chat_hourly')
      .select('date,platform,new_inbox_count,new_customer_count')
      .gte('date', f).lte('date', t),
    chatSince, todayStr, { cancel }
  ));
  chatRowsP.catch(noop_);
  const pageRowsP = fetchAll<Row>(() => db.from('pages').select('page_id,name,platform'), 'page_id', true, { cancel });
  pageRowsP.catch(noop_);
  const pageUnitP = getPageUnitMap().catch(() => ({} as Record<string, { u: string; product: string }>));
  const unitCostRawP = loadUnitCostRaw_(r, adDailyCurP, cancel);
  const lossAlertRowP = db.from('sync_state').select('value').eq('key', 'unit_loss_alerts').maybeSingle()
    .then((x) => x, () => null);
  const metaLagRowP = db.from('sync_state').select('value').eq('key', 'meta_spend_lag').maybeSingle()
    .then((x) => x, () => null);
  // แชทค้างรอตอบ (24 ชม.) — cutoff คิดตอนนี้แทนท้ายฟังก์ชัน (ต่างกันไม่กี่วินาที)
  const alertCutoff = convCutoff_();
  const waitingRowsP = fetchAll<Row>(() =>
    db.from('conversations').select('id,type').eq('waiting', true).gte('updated_at', new Date(alertCutoff).toISOString()),
    'id', true, { cancel }
  );
  waitingRowsP.catch(noop_);
  // ---- ลูกค้าเก่า (RPC สแกนออเดอร์ย้อน 95 วัน) — เริ่มพร้อมตัวอื่นตั้งแต่ต้น ----
  // (RPC ไม่ผ่าน semaphore ใน db.ts) เดิมรอท้ายฟังก์ชันหลังทุกอย่างเสร็จ — ช่วง 30 วันตัวนี้ใช้ ~5 วิ ต่อท้ายออเดอร์
  mark_('before-rpc');
  const rpcLookback = new Date(r.start.getTime() - 95 * 86400000);
  // abort 30s — RPC สแกน orders ย้อน 95 วัน ช่วงยาวอาจอืด และ supabase-js ไม่มี timeout เอง
  // ถ้าแขวนจะลากทั้ง apiSales ค้างเกิน maxDuration (%ซื้อซ้ำเป็นการ์ดรอง เสียได้ ไม่คุ้มพังทั้งหน้า)
  const returningRpcP = Promise.resolve(db.rpc('sales_returning_customers', {
    p_start: r.start.toISOString(),
    p_end: r.end.toISOString(),
    p_lookback: rpcLookback.toISOString(),
    p_channel: channel,
    p_excluded: EXCLUDED_STATUSES,
  }).abortSignal(AbortSignal.timeout(30_000)));
  returningRpcP.catch(noop_);
  // adCostP (ข้างบน) โยน error ต่อได้ — แปะ catch เปล่ากัน unhandled ระหว่างรอออเดอร์ (await จริงข้างล่างยังโยนต่อเหมือนเดิม)
  adCostP.catch(noop_);

  // orders ทั้งหมดที่อาจใช้ → กรองที่ query แยก 3 ก้อนกัน payload บวม:
  //   [prevStart, start)   คอลัมน์เบา (ช่วงเปรียบเทียบ)
  //   [start, end+1s)      คอลัมน์เต็ม (ทำ Top เพจ/สินค้า — จำกัดขอบบนตามช่วงที่เลือก
  //                        ไม่งั้น custom range ในอดีตจะลาก items_json หลายเดือนมาทิ้ง)
  //   [วันนี้ 00:00, now)  คอลัมน์เบา+รายละเอียด เฉพาะเมื่อช่วงที่เลือกจบก่อนวันนี้ (การ์ด "ธุรกิจวันนี้" ใช้)
  const startIso = r.start.toISOString();
  const endExclusiveIso = new Date(r.end.getTime() + 1000).toISOString(); // inRange_ รวม r.end — บวก 1 วิกันแถวตรงขอบหลุด
  const todayStartForFetch = startOfDayBkk(new Date());
  const needTodayChunk = r.end.getTime() < todayStartForFetch.getTime();
  const [prevRows, curRows, todayChunk] = await Promise.all([
    r.prevStart.getTime() < r.start.getTime()
      ? loadOrders_(r.prevStart.toISOString(), startIso, LIGHT_COLS, cancel)
      : Promise.resolve([] as Row[]),
    loadOrders_(startIso, endExclusiveIso, FULL_COLS, cancel),
    needTodayChunk
      ? loadOrders_(todayStartForFetch.toISOString(), null, TODAY_COLS, cancel)
      : Promise.resolve([] as Row[]),
  ]).catch((e) => { cancel.cancelled = true; throw e; });
  const orders = prevRows.concat(curRows, todayChunk);
  mark_(`orders prev=${prevRows.length} cur=${curRows.length}`);


  // เป้ายอด/เปอร์บิลรายยูนิตจากชีท KPI — เทียบกับ "ช่วงวันที่ที่เลือก" (ดู rangeTargets_)
  // เดิมเป็นเป้ากรอกมือใน U Map เทียบกับเดือนปัจจุบันเสมอ ซึ่งไม่มีใครกรอก และต้องยิงคิวรีออเดอร์ทั้งเดือนเพิ่ม
  const unitGoals = await unitGoalsP;
  // หมายเหตุยูนิต (เช่น "รอรีแบรนด์") — แปะทั้งตารางยูนิตและการ์ดแจ้งเตือน
  const unitNotes = await unitNotesP;
  // เพจทั้งหมดของยูนิตตาม U Map — เพจที่ยังไม่มียอดในช่วงต้องโผล่เป็น ฿0 (ทีมทัก: ผูก 4 เพจแต่เห็น 3)
  const unitRoster = await unitRosterP;
  // ชื่อเล่นแอดมิน — ทีมขอให้แสดงชื่อเล่นเป็นหลัก (ชื่อจริงยังเก็บไว้ ส่งไปด้วยเป็น fullName)
  const nickBy = await nickByP;
  const nick_ = (n: unknown) => {
    const nm = String(n || '').replace(/\s+/g, ' ').trim();
    return nm ? (nickBy[nm] || nm) : '';
  };
  function matchChannel(o: Row): boolean {
    return !channel || orderChannel_(o) === channel;
  }

  const cur = orders.filter((o) => inRange_(o._at, r) && !o._excluded);
  const prev = orders.filter((o) => inPrevRange_(o._at, r) && !o._excluded);
  const curCh = cur.filter(matchChannel);
  const prevCh = prev.filter(matchChannel);

  function summarize(list: Row[]) {
    // ยอดขาย = เฉพาะออเดอร์ "ยืนยันแล้ว" (ตรงนิยาม Pancake POS ที่นับ "รวมสินค้าปิดการขาย")
    // ออเดอร์ใหม่/รอยืนยัน (_needCheck = status 0,17) ยังไม่ปิดการขาย จึงไม่นับเป็นยอดขาย
    // — แต่ยังนับใน orders (จำนวนใบ) และโชว์เป็น "ต้องตรวจ" ให้เห็น
    const s: any = { revenue: 0, allRevenue: 0, orders: list.length, confirmed: 0, customers: {}, needCheck: 0, adRevenue: 0 };
    list.forEach((o) => {
      s.allRevenue += o.total_price;
      if (o.customer_id) s.customers[o.customer_id] = 1;
      if (o._needCheck) {
        s.needCheck++;
      } else {
        s.confirmed++;
        s.revenue += o.total_price;               // ยอดขาย = เฉพาะยืนยันแล้ว
        if (o.ad_id) s.adRevenue += o.total_price;
      }
    });
    s.customers = Object.keys(s.customers).length;
    return s;
  }

  const sCur = summarize(curCh);
  const sPrev = summarize(prevCh);

  // channel boxes (ไม่สน channel filter — โชว์ทั้ง 3 เสมอ)
  // lak = ยอดเงินกีบของร้านลาวในช่องทางนั้น (กล่อง Facebook โชว์แยกบรรทัด) — ไม่บวกเข้า revenue
  //       กล่อง "ทั้งหมด" ไม่ใส่ (ยอดรวมเป็นบาทล้วน) · ไม่มีออเดอร์กีบ = null
  function chanSummary(ch: string, laos: LaosData | null) {
    const list = ch ? cur.filter((o) => orderChannel_(o) === ch) : cur;
    const listPrev = ch ? prev.filter((o) => orderChannel_(o) === ch) : prev;
    const s = summarize(list);
    const sp = summarize(listPrev);
    const lakList = ch && laos ? laos.orders.filter((o) => orderChannel_(o) === ch) : [];
    return {
      revenue: s.revenue,
      orders: s.orders,
      customers: s.customers,
      trend: compare ? pctChange_(s.revenue, sp.revenue) : null,
      lak: lakList.length ? {
        revenue: Math.round(lakList.reduce((t, o) => t + (o._needCheck ? 0 : o.total_price), 0)),
        orders: lakList.length,
      } : null,
    };
  }

  // ยอดขายรายชั่วโมง (รวมทุกวันในช่วง bucket ตามชั่วโมงของวัน) — เฉพาะยืนยันแล้ว
  function hourlyBuckets(list: Row[]): number[] {
    const h: number[] = [];
    for (let i = 0; i < 24; i++) h.push(0);
    list.forEach((o) => {
      if (o._needCheck) return;   // ยอดขาย = เฉพาะออเดอร์ยืนยันแล้ว (ตรง Pancake)
      h[bkkHour_(o._at)] += o.total_price;
    });
    return h.map((v) => Math.round(v));
  }

  // สถิติแชท (ตัวหาร closeRate) — chat_hourly ~1,200 แถว/วัน หั่นตามวันกัน OFFSET ลึก (เริ่มดึงไว้ตั้งแต่ต้นฟังก์ชัน)
  const chatRows = await chatRowsP;
  mark_('chat_hourly ' + chatRows.length);
  let newConvs = 0;
  const newConvsByCh: Record<string, number> = { facebook: 0, line: 0, other: 0 };
  let todayNewCust = 0;
  chatRows.forEach((c) => {
    const d = toDate_(c.date);
    if (!d) return;
    const dayStart = startOfDayBkk(d).getTime();
    if (dayStart >= startOfDayBkk(r.start).getTime() && dayStart <= r.end.getTime()) {
      const n = toNum_(c.new_inbox_count);
      newConvs += n;
      newConvsByCh[platformChannel_(c.platform)] += n;
    }
    if (toDateStr_(c.date) === todayStr) todayNewCust += toNum_(c.new_customer_count);
  });
  // ---- %ปิดการขาย = ออเดอร์ที่สร้างจากแชท ÷ คนทัก ----
  // "คนทัก" (reached) = บทสนทนาอินบ็อกซ์ใหม่ + คอมเมนต์ ตามที่บอสระบุว่าเป็น "คนทักจริง"
  // ทั้งตัวตั้ง (order_count) และตัวหารมาจาก statistics/customer_engagements ของ Pancake
  // (สูตรเก่าใช้ total = รวม inbox ของลูกค้าเก่าด้วย ทำให้ตัวหารใหญ่เกิน %ต่ำผิด)
  const eng = await engP;
  const engCh = eng
    ? (channel ? eng.byCh[channel]
       : { total: eng.total, reached: eng.reached, newInbox: eng.newInbox, comment: eng.comment, orders: eng.orders })
    : null;
  const closeRate = engCh && engCh.reached ? Math.round((engCh.orders / engCh.reached) * 10000) / 100 : null;
  // ตัวหารเดิม (บทสนทนาที่เปิดใหม่) ยังใช้ต่อในกล่องช่องทาง/ป้ายกำกับ
  const convBase = channel ? newConvsByCh[channel] || 0 : newConvs;

  // แผงข้อมูลวันนี้ (ไม่สนฟิลเตอร์)
  const todayRange = resolveRange_({ preset: 'today' });
  const todayOrders = orders.filter((o) => inRange_(o._at, todayRange) && !o._excluded);
  const sToday = summarize(todayOrders);
  let todayFb = 0;
  let todayLine = 0;
  let todayNeedCheck = 0;
  todayOrders.forEach((o) => {
    if (o._needCheck) { todayNeedCheck++; return; }   // ยอดขาย = เฉพาะยืนยันแล้ว
    const ch = orderChannel_(o);
    if (ch === 'line') todayLine += o.total_price;
    else if (ch === 'facebook') todayFb += o.total_price;
  });

  // แหล่งที่มา FB / LINE / อื่นๆ
  const sources = (['facebook', 'line', 'other'] as const)
    .map((ch) => {
      const list = cur.filter((o) => orderChannel_(o) === ch);
      const s = summarize(list);
      // ใช้สูตรเดียวกับ KPI ด้านบน (ออเดอร์จากแชท ÷ คนทัก = อินบ็อกซ์ใหม่ + คอมเมนต์)
      const e = eng ? eng.byCh[ch] : null;
      const cRate = e && e.reached ? Math.round((e.orders / e.reached) * 10000) / 100 : null;
      let status;
      if (!s.orders) status = { label: '—', cls: 'neutral' };
      else if (cRate !== null && cRate >= 20) status = { label: '✅ ดี', cls: 'ai' };
      else if (cRate !== null && cRate < 5) status = { label: '🛠 ต้องปรับ', cls: 'admin' };
      else status = { label: '👀 เฝ้าดู', cls: 'info' };
      return {
        key: ch,
        label: ch === 'facebook' ? '📘 Facebook' : ch === 'line' ? '🟢 LINE OA' : '🌐 อื่นๆ',
        revenue: Math.round(s.revenue),
        orders: s.orders,
        customers: s.customers,
        closeRate: cRate,
        status: status,
      };
    })
    .filter((s) => s.key !== 'other' || s.orders > 0);

  // ---- Top เพจ / Top สินค้า ของช่วงที่เลือก (ใช้ทั้ง hbar บนหน้า + drilldown modal) ----
  const pageNames: Record<string, string> = {};
  const pagePlatform: Record<string, string> = {};
  {
    const pageRows = await pageRowsP;
    pageRows.forEach((p) => {
      pageNames[String(p.page_id)] = String(p.name || '');
      pagePlatform[String(p.page_id)] = String(p.platform || '');
    });
  }
  mark_('pages');
  // ---- รายออเดอร์ "ต้องตรวจ" (สถานะ ใหม่/รอยืนยัน) ให้หน้าเว็บกดดูได้ว่าเป็นใบไหนบ้าง ----
  // เดิมส่งมาแค่ตัวเลข กดแล้วไม่มีอะไรให้ดู แอดมินต้องไปไล่หาเองใน Pancake
  // จำกัด 200 แถวล่าสุด (ใหม่→เก่า) กัน payload บวมตอนเลือกช่วงยาว
  const NEEDCHK_LIMIT = 200;
  function needCheckList_(list: Row[]) {
    return list
      .filter((o) => o._needCheck)
      .sort((a, b) => b._at.getTime() - a._at.getTime())
      .slice(0, NEEDCHK_LIMIT)
      .map((o) => ({
        id: String(o.id || ''),
        // display_id = เลขที่ออเดอร์ที่แอดมินเห็นในจอ Pancake (บางใบยังไม่มี → ใช้ id แทน)
        code: String(o.display_id || '') || String(o.id || ''),
        at: bkkDT_(o._at),
        customer: String(o.customer_name || ''),
        page: pageNames[String(o.page_id || '')] || String(o.account_name || ''),
        total: Math.round(o.total_price),
        items: toNum_(o.items_count),
        status: o.status,                                   // 0 = ใหม่ | 17 = รอยืนยัน
        statusName: String(o.status_name || '') || ORDER_STATUS_TH[o.status] || String(o.status),
        // "คนขาย" ของ Pancake = seller ; ออเดอร์ใหม่บางใบมีแค่คนสร้าง (แอดมินที่กดสร้างจากแชท)
        seller: nick_(o.seller_name || o.creator_name),
        sellerFull: String(o.seller_name || o.creator_name || ''),
      }));
  }

  // แผนที่ เพจ→ยูนิต (U/สินค้า) จาก U Map — ใช้จัดกลุ่มยอดขายตามยูนิตแบบทีมแอด
  // เพจที่ยังไม่จับคู่ = กลุ่ม "ยังไม่จัดกลุ่ม" (บอสไปจับใน U Map ได้)
  let pageUnit: Record<string, { u: string; product: string }> = {};
  pageUnit = await pageUnitP;
  const UNMAPPED = '__none__';
  // ค่าแอด/คนทัก รายยูนิต — โหลดครั้งเดียว ใช้ร่วมกันทั้ง 3 แท็บช่องทาง
  const unitCostRes = await loadUnitCost_(r, pageUnit, pagePlatform, UNMAPPED, unitCostRawP);
  const unitCost = unitCostRes.byChannel;
  mark_('unitCost');

  // เป้าของช่วงที่เลือก + ยอดของ "วันที่มีเป้า" ต่อยูนิต (ตัวตั้งของ %บรรลุ)
  // ชุดออเดอร์เดียวกับยอดขายแท็บ "ทั้งหมด" เป๊ะ: อยู่ในช่วง ไม่ถูกยกเลิก และยืนยันแล้ว
  const rangeGoal = unitGoals
    ? rangeTargets_(unitGoals, fmtDateBkk(r.start), fmtDateBkk(r.end))
    : { target: {} as Record<string, number>, days: {} as Record<string, Record<string, 1>>, totalDays: 0 };
  const goalRevenue: Record<string, number> = {};
  cur.forEach((o) => {
    if (o._needCheck) return;
    const um = pageUnit[String(o.page_id || '')];
    const dd = um ? rangeGoal.days[um.u] : null;
    if (dd && dd[fmtDateBkk(o._at)]) goalRevenue[um!.u] = (goalRevenue[um!.u] || 0) + o.total_price;
  });
  const productOf: Record<string, string> = {};
  Object.keys(pageUnit).forEach((pid) => {
    const x = pageUnit[pid];
    if (x.product && !productOf[x.u]) productOf[x.u] = x.product;
  });
  // ตารางยอดขายรายวันแยกยูนิต (แถว = วัน) — จับเพจเข้ายูนิตด้วย u_map ชุดเดียวกับตารางยูนิตด้านบน
  const dailySales = buildDailySales_(await dailyRawP, pageUnit, channel, unitGoals, productOf, UNMAPPED);

  const goalInput = (chanKey: 'all' | 'facebook' | 'line'): UnitGoalInput => ({
    withTargets: chanKey === 'all',
    target: rangeGoal.target,
    revenue: goalRevenue,
    days: rangeGoal.days,
    totalDays: rangeGoal.totalDays,
    perBill: unitGoals ? unitGoals.perBill : {},
    setPrice: unitGoals ? unitGoals.setPrice : {},
    productOf,
  });

  /* ฐาน "รวมคนทัก" ของช่วงที่เลือก — Meta ใช้ได้ต่อเมื่อ "ทุกวันที่ยิงแอด" มีตัวเลข Meta
   * ถ้าขาดแม้วันเดียว ตัวหารจะหายเงียบๆ แล้ว %ปิด พุ่งเกินจริง → ถอยไปใช้ Pancake ทั้งช่วง */
  const metaBaseOk = metaBaseComplete_(unitCostRes.days);

  /* ---- เพจที่ยิงแอดแต่ยังไม่มียูนิต — ส่งให้หน้าเว็บขึ้นแถบเตือนเหนือตารางยูนิต ----
   * เรียงตามเงินที่จ่ายไป มาก→น้อย · เพจที่ไม่มีในตาราง pages = ยังไม่ได้ต่อเข้า Pancake
   * (จับใน U Map ไม่ได้ ต้องให้ทีมต่อเพจก่อน) ต้องบอกให้ชัด ไม่งั้นพีหาในหน้า U Map ไม่เจอแล้วงง */
  const noUnitAdPages = Object.keys(unitCostRes.noUnitPages)
    .map((pid) => {
      const v = unitCostRes.noUnitPages[pid];
      return {
        pageId: pid,
        name: pageNames[pid] || '',
        inPancake: !!pageNames[pid],
        spend: Math.round(v.spend),
        base: Math.round(metaBaseOk ? v.metaBase : v.pancakeBase),
      };
    })
    .filter((x) => x.spend > 0)
    .sort((a, b) => b.spend - a.spend);
  const noUnitAds = {
    pages: noUnitAdPages,
    spend: noUnitAdPages.reduce((t, x) => t + x.spend, 0),
    base: noUnitAdPages.reduce((t, x) => t + x.base, 0),
    linkable: noUnitAdPages.filter((x) => x.inPancake).length,
  };

  const laos = await laosP;
  mark_('laos ' + (laos ? laos.orders.length : 'off'));

  function topAgg(list: Row[], chanKey: 'all' | 'facebook' | 'line' = 'all') {
    const pages: Record<string, { revenue: number; orders: number }> = {};
    const products: Record<string, { qty: number; value: number; orders: number }> = {};
    // cross-tab สำหรับ drilldown: เพจ→สินค้า และ สินค้า→เพจ (นับยอดขายรายคู่)
    const pageProd: Record<string, Record<string, { qty: number; value: number; orders: number }>> = {};
    const prodPage: Record<string, Record<string, { qty: number; value: number; orders: number }>> = {};
    // จัดกลุ่มตามยูนิต: unitAgg = ยอดรวมต่อยูนิต, unitPages = เพจในยูนิต (สำหรับเจาะ U→เพจ)
    const unitAgg: Record<string, { u: string; product: string; revenue: number; orders: number }> = {};
    const unitPages: Record<string, Record<string, { revenue: number; orders: number }>> = {};
    // ยอดรายสัปดาห์ต่อยูนิต (key = วันจันทร์ของสัปดาห์) — บรีฟขอ "ยอดขายรายสัปดาห์ของเดือน"
    const unitWeekly: Record<string, Record<string, number>> = {};
    // เวลาซื้อของลูกค้าแต่ละคนในยูนิต — ใช้คิด %ซื้อซ้ำ + ระยะห่างรอบซื้อ
    const unitCust: Record<string, Record<string, number[]>> = {};
    list.forEach((o) => {
      if (o._needCheck) return;   // Top เพจ/สินค้า นับเฉพาะยืนยันแล้ว (ตรงกับยอดขายหลัก)
      const pg = pageNames[String(o.page_id || '')] || String(o.account_name || '') || 'ไม่ระบุเพจ';
      if (!pages[pg]) pages[pg] = { revenue: 0, orders: 0 };
      pages[pg].revenue += o.total_price;
      pages[pg].orders++;
      // รวมตามยูนิต
      const um = pageUnit[String(o.page_id || '')];
      const ukey = um ? um.u : UNMAPPED;
      if (!unitAgg[ukey]) {
        unitAgg[ukey] = { u: um ? um.u : '', product: um ? um.product : 'ยังไม่จัดกลุ่ม', revenue: 0, orders: 0 };
      }
      unitAgg[ukey].revenue += o.total_price;
      unitAgg[ukey].orders++;
      if (!unitPages[ukey]) unitPages[ukey] = {};
      if (!unitPages[ukey][pg]) unitPages[ukey][pg] = { revenue: 0, orders: 0 };
      unitPages[ukey][pg].revenue += o.total_price;
      unitPages[ukey][pg].orders++;
      const wk = bkkWeekStart_(o._at);
      if (!unitWeekly[ukey]) unitWeekly[ukey] = {};
      unitWeekly[ukey][wk] = (unitWeekly[ukey][wk] || 0) + o.total_price;
      const cid = String(o.customer_id || '');
      if (cid) {
        if (!unitCust[ukey]) unitCust[ukey] = {};
        (unitCust[ukey][cid] = unitCust[ukey][cid] || []).push(o._at.getTime());
      }
      (o._items || []).forEach((it: any) => {
        const nm = String((it && it.name) || '').trim();
        if (!nm) return;
        const qty = toNum_(it.qty) || 1;
        const val = money_(it.price) * qty; // มูลค่าตามราคาขาย (ประมาณ — ไม่หักส่วนลดท้ายบิล)
        if (!products[nm]) products[nm] = { qty: 0, value: 0, orders: 0 };
        products[nm].qty += qty;
        products[nm].value += val;
        products[nm].orders++;
        // เพจ→สินค้า
        if (!pageProd[pg]) pageProd[pg] = {};
        if (!pageProd[pg][nm]) pageProd[pg][nm] = { qty: 0, value: 0, orders: 0 };
        pageProd[pg][nm].qty += qty; pageProd[pg][nm].value += val; pageProd[pg][nm].orders++;
        // สินค้า→เพจ
        if (!prodPage[nm]) prodPage[nm] = {};
        if (!prodPage[nm][pg]) prodPage[nm][pg] = { qty: 0, value: 0, orders: 0 };
        prodPage[nm][pg].qty += qty; prodPage[nm][pg].value += val; prodPage[nm][pg].orders++;
      });
    });
    // เพจ→สินค้า: เรียงตามมูลค่า top 25 ต่อเพจ (แต่ละเพจมักมีสินค้าไม่กี่ตัว payload เล็ก)
    const pageProducts: Record<string, any[]> = {};
    Object.keys(pageProd).forEach((pg) => {
      pageProducts[pg] = Object.keys(pageProd[pg])
        .map((nm) => ({ name: nm, qty: pageProd[pg][nm].qty, value: Math.round(pageProd[pg][nm].value), orders: pageProd[pg][nm].orders }))
        .sort((a, b) => (b.value - a.value) || (b.qty - a.qty))
        .slice(0, 25);
    });
    // สินค้า→เพจ: เรียงตามมูลค่า top 25 ต่อสินค้า
    const productPages: Record<string, any[]> = {};
    Object.keys(prodPage).forEach((nm) => {
      productPages[nm] = Object.keys(prodPage[nm])
        .map((pg) => ({ page: pg, qty: prodPage[nm][pg].qty, value: Math.round(prodPage[nm][pg].value), orders: prodPage[nm][pg].orders }))
        .sort((a, b) => (b.value - a.value) || (b.qty - a.qty))
        .slice(0, 25);
    });
    return {
      // ทุกเพจที่มียอด (ไม่จำกัด 10) — ใช้ปุ่ม "ดูทุกเพจ" ; เพจไม่มียอดไม่โผล่อยู่แล้ว
      pagesFull: Object.keys(pages)
        .map((nm) => ({ name: nm, revenue: Math.round(pages[nm].revenue), orders: pages[nm].orders }))
        .sort((a, b) => b.revenue - a.revenue),
      pages: Object.keys(pages)
        .map((nm) => ({ name: nm, revenue: Math.round(pages[nm].revenue), orders: pages[nm].orders }))
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10),
      products: Object.keys(products)
        .map((nm) => ({ name: nm, qty: products[nm].qty, value: Math.round(products[nm].value), orders: products[nm].orders }))
        .sort((a, b) => (b.value - a.value) || (b.qty - a.qty))
        .slice(0, 10),
      // ยอดขายจัดกลุ่มตามยูนิต (U/สินค้า) — เจาะ U→เพจ→สินค้า ได้ (กลุ่ม "ยังไม่จัดกลุ่ม" ต่อท้ายเสมอ)
      units: unitRows_(unitAgg, unitPages, unitWeekly, unitCust, unitCost[chanKey] || {},
        (chanKey === 'line' ? unitCost.line : unitCost.facebook) || {}, UNMAPPED, goalInput(chanKey),
        chanKey === 'line',
        // แท็บ LINE ใช้ Pancake เสมอ — เพจ LINE ไม่มีแอด Meta จึงไม่มีตัวหารฝั่ง Meta ให้ใช้
        metaBaseOk && chanKey !== 'line',
        laosByUnit_(laos, chanKey, pageUnit, pageNames, UNMAPPED)),
      pageProducts,   // เพจ→รายการสินค้าที่ขายได้
      productPages,   // สินค้า→เพจที่ขายได้
    };
  }

  const top = {
    all: topAgg(cur, 'all'),
    facebook: topAgg(cur.filter((o) => orderChannel_(o) === 'facebook'), 'facebook'),
    line: topAgg(cur.filter((o) => orderChannel_(o) === 'line'), 'line'),
  };

  /**
   * %ปิด ระดับช่องทาง = Σ ออเดอร์ ÷ Σ รวมคนทัก ของแถวยูนิตชุดเดียวกับที่โชว์ในตาราง
   * สเปททีมแอดย้ำว่าห้ามเฉลี่ย %รายยูนิต ต้องบวกตัวตั้ง/ตัวหารแยกกันก่อนแล้วค่อยหาร
   * ตัวตั้งนับออเดอร์ "ทุกยูนิต" ตามสเปก (Σ ออเดอร์ทุกยูนิต) รวมยูนิตที่ไม่มีตัวหาร (%ปิด "—")
   * เช่นแท็บ LINE: ยูนิตมีออเดอร์ LINE แต่วันนั้นไม่มีคนทัก LINE ใหม่ — เดิมโดนทิ้งทั้งยูนิต %ปิดรวมเลยต่ำกว่าจริง
   * missing/missingOrders = ยูนิตแบบนั้นกี่ยูนิต กี่ใบ ให้ tooltip บอกได้
   * ⚠️ ผูกการ์ดบน/กล่องช่องทางกับตารางยูนิตไว้ที่นี่จุดเดียว — บทเรียนจาก 17 ส.ค. ที่แก้สูตร
   *    เฉพาะตารางยูนิต แล้วหน้าเดียวกันโชว์ %ปิด สองค่า (35.0% กับ 27.7%) อยู่เดือนนึง
   */
  const closeFromUnits_ = (units: any[], chanKey = '') => {
    let orders = 0, base = 0, missing = 0, missingOrders = 0, inq = 0, comment = 0;
    let metaBase = 0, pancakeBase = 0;
    // ค่าเริ่มต้นตอนแท็บนั้นไม่มียูนิตเลย — ต้องตรงกับกติกาเดียวกับ unitRows_ (LINE = Pancake เสมอ)
    let src: 'meta' | 'pancake' = metaBaseOk && chanKey !== 'line' ? 'meta' : 'pancake';
    (units || []).forEach((u) => {
      orders += u.closeOrders || 0;
      metaBase += (u.closeMetaInq || 0) + (u.closeMetaComment || 0);
      pancakeBase += u.closePancakeBase || 0;
      if (u.closeBaseSrc) src = u.closeBaseSrc;
      if (u.closeBase === null || u.closeBase === undefined) {
        if (u.closeOrders) { missing++; missingOrders += u.closeOrders; }
        return;
      }
      base += u.closeBase || 0;
      inq += u.closeInq || 0;
      comment += u.closeComment || 0;
    });
    const r_ = (b: number) => (b > 0 ? Math.round((orders / b) * 10000) / 100 : null);
    return {
      rate: r_(base), orders, base, missing, missingOrders, inq, comment, src,
      metaBase, metaRate: r_(metaBase),
      pancakeBase, pancakeRate: r_(pancakeBase),
    };
  };
  const closeAds = closeFromUnits_(((top as any)[channel || 'all'] || {}).units || [], channel || 'all');

  // กล่อง "แหล่งที่มา" ใช้สูตรเดียวกัน — LINE/อื่นๆ ไม่มีค่าแอดจึงเป็น null แล้วโชว์ "—"
  // เกณฑ์ป้ายสถานะขยับตามสเกลใหม่ (เป้า 40%): ≥40 ดี · <20 ต้องปรับ
  sources.forEach((row: any) => {
    const t = (top as any)[row.key];
    const c = t ? closeFromUnits_(t.units || [], row.key) : { rate: null };
    row.closeRate = c.rate;
    row.status = !row.orders ? { label: '—', cls: 'neutral' }
      : c.rate === null ? { label: '👀 เฝ้าดู', cls: 'info' }
        : c.rate >= UNIT_CLOSE_TARGET ? { label: '✅ ดี', cls: 'ai' }
          : c.rate < UNIT_CLOSE_TARGET / 2 ? { label: '🛠 ต้องปรับ', cls: 'admin' }
            : { label: '👀 เฝ้าดู', cls: 'info' };
  });
  (['all', 'facebook', 'line'] as const).forEach((k) => {
    (top[k].units || []).forEach((u: any) => {
      u.note = unitNotes[u.key] || '';
      // เติมเพจที่ผูกไว้ใน U Map แต่ยังไม่มียอดในช่วงนี้ (โชว์ ฿0) — เห็นครบว่ายูนิตมีกี่เพจ
      //  • ยึด page_id เป็นตัวระบุ แล้วเอา "ชื่อปัจจุบันจากตาราง pages" มาแสดง/เทียบ
      //    (ชื่อใน u_map เป็นสำเนาตอนจับคู่ ถ้าทีมเปลี่ยนชื่อเพจจะกลายเป็นแถวผี ฿0 ซ้ำกับแถวที่มียอด)
      //  • เติมเฉพาะเพจช่องทางเดียวกับที่กำลังดู — ไม่งั้นดูแท็บ Facebook แล้วเห็นเพจ LINE โผล่ ฿0
      //    (ทีมทัก 2026-08-08: U3 ผูกไว้ 5 เพจ = FB 4 + LINE 1 แต่ในมุมมอง Facebook ควรเห็น 4)
      const roster = unitRoster[u.key];
      if (roster && u.mapped) {
        const have = new Set((u.pages || []).map((p: any) => String(p.name)));
        roster.forEach((pg) => {
          if (k !== 'all' && platformChannel_(pagePlatform[pg.id]) !== k) return;
          const nm = pageNames[pg.id] || pg.name;
          if (!nm || have.has(nm)) return;
          have.add(nm);
          u.pages.push({ name: nm, revenue: 0, orders: 0 });
        });
      }
    });
  });

  /* ---- ออเดอร์ที่ "ไม่เป็นยอด": ยกเลิก / ตีกลับ / ลบ ----
   * บรีฟขอภาพรวมสินค้าตีกลับ (รวม รายคน รายเดือน) แต่ Pancake /orders_returned คืน 0 ใบเสมอ
   * — ทีมไม่ได้เดินสถานะตีกลับในระบบจริง ตัวที่ "มีข้อมูลจริง" คือสถานะยกเลิก/ตีกลับบนใบออเดอร์
   * จึงรายงานจากตรงนั้นแทน และเขียนกำกับบนหน้าเว็บว่านับจากสถานะใบออเดอร์ ไม่ใช่ใบคืนสินค้า
   */
  const cancels = (() => {
    const list = orders.filter((o) => inRange_(o._at, r) && o._excluded && matchChannel(o));
    const byStatus: Record<string, { orders: number; value: number }> = {};
    const byPerson: Record<string, { orders: number; value: number }> = {};
    const byMonth: Record<string, { orders: number; value: number }> = {};
    let value = 0;
    list.forEach((o) => {
      value += o.total_price;
      const st = String(o.status_name || '') || ORDER_STATUS_TH[o.status] || String(o.status);
      const person = nick_(o.seller_name || o.creator_name) || 'ไม่ระบุคนขาย';
      const month = fmtDateBkk(o._at).slice(0, 7);
      for (const [bucket, key] of [[byStatus, st], [byPerson, person], [byMonth, month]] as const) {
        const b = bucket as Record<string, { orders: number; value: number }>;
        if (!b[key]) b[key] = { orders: 0, value: 0 };
        b[key].orders++; b[key].value += o.total_price;
      }
    });
    const toList = (b: Record<string, { orders: number; value: number }>) =>
      Object.keys(b).map((k) => ({ name: k, orders: b[k].orders, value: Math.round(b[k].value) }));
    const okOrders = curCh.length;
    return {
      orders: list.length,
      value: Math.round(value),
      // สัดส่วนต่อ "ใบทั้งหมดในช่วง" (ใบที่ยังอยู่ + ใบที่ยกเลิก) — ไม่ใช่ต่อยอดขาย
      rate: (okOrders + list.length) ? Math.round((list.length / (okOrders + list.length)) * 10000) / 100 : null,
      byStatus: toList(byStatus).sort((a, b) => b.orders - a.orders),
      byPerson: toList(byPerson).sort((a, b) => b.orders - a.orders).slice(0, 50),
      byMonth: toList(byMonth).sort((a, b) => (a.name < b.name ? -1 : 1)),
    };
  })();

  /* ---- สินค้าตีกลับจริง (ตาราง returns — มาจากชีทรายเดือนของทีม) ----
   * คนละเรื่องกับ "ยกเลิก" ด้านบน: ยกเลิก = ปิดใบก่อนส่ง / ตีกลับ = ส่งไปแล้วของกลับมา
   * นับตาม "วันที่รับตีกลับ" ไม่ใช่วันที่สั่ง — ของที่สั่งเดือนก่อนแล้วกลับมาเดือนนี้ต้องอยู่เดือนนี้
   */
  const returns = await returnsP;

  /* ---- แจ้งเตือน "ยูนิตขาดทุน" — งาน sync คำนวณไว้แล้ว หน้าเว็บแค่อ่านผล ----
   * ตัวเลขตัดสินจาก "วันที่จบแล้ว" จึงเปลี่ยนวันละครั้ง ไม่ต้องคำนวณใหม่ทุกครั้งที่เปิดหน้า
   * และไม่ขึ้นกับช่วงวันที่ที่ผู้ใช้เลือก — เป็นการเตือนสถานะปัจจุบันเสมอ
   */
  const unitAlerts = await (async () => {
    try {
      const row = await lossAlertRowP;
      const data = row && row.data;
      if (!data || !data.value) return null;
      const j = JSON.parse(String(data.value));
      // แปะหมายเหตุยูนิตสดๆ ตอนตอบ (ไม่รอรอบ sync) — ทีมแก้หมายเหตุแล้วเห็นผลทันทีที่รีเฟรช
      const alerts = (j.alerts || []).map((a: any) => ({ ...a, note: unitNotes[a.u] || '' }));
      return { throughDate: j.throughDate || '', computedAt: j.computedAt || '', alerts };
    } catch { return null; }
  })();

  /* ---- ป้ายเตือน "Meta ส่งค่าแอดวันนี้ช้า" (พีขอ 22 ต.ค. 69 คู่กับตัวกันอัตโนมัติ) ----
   * งาน meta-ads-recent เขียนสถานะทุกรอบ (scripts/sync/jobs.ts keepLaggedSpend_) — ป้ายจึงหายเองเมื่อ Meta ส่งครบ
   * ขึ้นเฉพาะเมื่อ: วันที่ตัวกันทำงานอยู่ในช่วงที่เลือก · สถานะไม่เก่ากว่า 45 นาที (งานหยุดเดิน = ไม่รู้ ห้ามเตือนค้าง)
   * · เติมจาก Pancake รวมตั้งแต่ ฿1,000 (ต่ำกว่านั้นคือ Meta กับ Pancake ตัดยอดคนละจังหวะตามปกติ)
   */
  const metaLag = await (async () => {
    try {
      const from = fmtDateBkk(r.start), to = fmtDateBkk(r.end);
      const row = await metaLagRowP;
      const v = row && row.data && row.data.value;
      if (!v) return null;
      const j = JSON.parse(String(v));
      const age = Date.now() - new Date(j.ts).getTime();
      if (!(age >= 0 && age < 45 * 60000)) return null;
      // วันที่ตัวกันทำงาน (วันนี้ / เมื่อวานช่วงตี 0-6) ที่อยู่ในช่วงที่เลือก
      const dates = Object.keys(j.days || {}).filter((d) => d >= from && d <= to && Number(j.days[d].amount) > 0).sort();
      const amount = dates.reduce((t, d) => t + (Number(j.days[d].amount) || 0), 0);
      if (amount < 1000) return null;
      const acc = new Set<string>(), byName: Record<string, number> = {};
      dates.forEach((d) => {
        (j.days[d].accIds || []).forEach((id: unknown) => acc.add(String(id)));
        (j.days[d].top || []).forEach((x: any) => { const k = String(x.name || x.id || ''); byName[k] = (byName[k] || 0) + (Number(x.amount) || 0); });
      });
      const top = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, amt]) => ({ name, amount: amt }));
      return { amount, accounts: acc.size, dates, today: todayStr, ts: String(j.ts), top };
    } catch { return null; }
  })();

  // ---- ลูกค้าเก่า (เคยซื้อภายใน 95 วันก่อนช่วงที่เลือก) — นับฝั่ง Postgres ผ่าน RPC ----
  // RPC ยังไม่ถูกสร้าง (migration ไม่ได้รัน) → คืน null ให้หน้าเว็บแสดง "—" ไม่ใช่เลขปลอม
  let returning: { total: number; returning: number; pct: number | null } | null = null;
  {
    const { data: rc, error: rcErr } = await returningRpcP;
    mark_('rpc' + (rcErr ? '-err:' + String(rcErr.message || '').slice(0, 40) : ''));
    if (!rcErr && rc) {
      const row = Array.isArray(rc) ? rc[0] : rc;
      if (row) {
        const total = toNum_(row.total_customers);
        const ret = toNum_(row.returning_customers);
        returning = { total, returning: ret, pct: total ? Math.round((ret / total) * 1000) / 10 : null };
      }
    }
  }

  // สถานะออเดอร์ในช่วง (รวมที่ถูก exclude ด้วย เพื่อให้เห็นยกเลิก/ตีกลับ)
  const statusCount: Record<string, number> = {};
  orders
    .filter((o) => inRange_(o._at, r) && matchChannel(o))
    .forEach((o) => {
      const nm = String(o.status_name || o.status);
      statusCount[nm] = (statusCount[nm] || 0) + 1;
    });

  // แจ้งเตือน
  const alerts: any[] = [];
  if (todayNeedCheck > 0) {
    alerts.push({
      icon: '🧾',
      title: 'ออเดอร์รอตรวจ/รอยืนยัน',
      reason: 'วันนี้มี ' + todayNeedCheck + ' ออเดอร์ที่ยังไม่ยืนยัน',
      level: 'orange',
      // drill = เปิด modal รายออเดอร์ในหน้าเดิม (เดิมใส่ view:'sales' → กดแล้วสลับมาหน้าเดียวกัน = ไม่เกิดอะไร)
      drill: 'needcheck',
    });
  }
  // conversations เกิน 1000 แถวได้ → กรอง waiting + updated_at >= cutoff ที่ query แล้วนับ (เริ่มดึงไว้ตั้งแต่ต้นฟังก์ชัน)
  // ดึง type มาด้วยเพื่อแยก อินบ็อกซ์ / คอมเมนต์ (เดิมนับรวมกันหมด บอสอ่านแล้วแยกไม่ออกว่าค้างตรงไหน)
  const waitingRows = await waitingRowsP;
  let waitingInbox = 0;
  let waitingComment = 0;
  waitingRows.forEach((c) => {
    // type ที่เจอจริง: INBOX / COMMENT / RATING — RATING มีแค่หลักหน่วย รวมไปกับอินบ็อกซ์
    // (เป็นข้อความในกล่องแชทเหมือนกัน ไม่คุ้มที่จะตั้งกลุ่มที่ 3 ให้หน้าจอรก)
    if (String(c.type || '').toUpperCase() === 'COMMENT') waitingComment++;
    else waitingInbox++;
  });
  const waitingConvs = waitingRows.length;
  const waitingSplit = 'อินบ็อกซ์ ' + waitingInbox + ' • คอมเมนต์ ' + waitingComment;
  if (waitingConvs >= 10) {
    alerts.push({
      icon: '💬',
      title: 'แชทค้างรอตอบ ' + waitingConvs,
      reason: waitingSplit + ' — ลูกค้ารอการตอบกลับ (24 ชม.ล่าสุด)',
      level: 'red',
      view: 'dashboard',
    });
  } else if (waitingConvs > 0) {
    alerts.push({
      icon: '💬',
      title: 'แชทค้างรอตอบ ' + waitingConvs,
      reason: waitingSplit + ' — รอการตอบกลับ (24 ชม.ล่าสุด)',
      level: 'yellow',
      view: 'dashboard',
    });
  }
  // ---- ค่าแอดจริง (ad_daily) + ROAS ของช่วงที่เลือก ----
  // spend ใน ad_daily เป็นบาทจริง (ทศนิยม) ไม่ใช่สตางค์ — ห้ามหาร MONEY_SCALE
  // ตารางอาจยังไม่ถูกสร้าง (ยังไม่รัน migration) → คืน null ให้หน้าเว็บโชว์ "-" ไม่ใช่ 0
  const adCost = await adCostP;

  // ---- ยอดขายแยกช่องทาง (ไม่สน channel filter — ใช้ทำ ROAS หลายแบบ) ----
  // เพจ = Facebook, ไลน์ = LINE — คิดจาก cur (ทุกช่องทางในช่วง) ตัดออเดอร์ยกเลิกแล้ว
  let fbRev = 0, lineRev = 0, adPagesRev = 0;
  const adPageSet = new Set((adCost && adCost.adPageIds) || []);
  cur.forEach((o) => {
    if (o._needCheck) return;   // ยอดขาย = เฉพาะยืนยันแล้ว (ตรง Pancake)
    const chn = orderChannel_(o);
    if (chn === 'facebook') fbRev += o.total_price;
    else if (chn === 'line') lineRev += o.total_price;
    // ยอดขายของ "เพจที่ยิงแอด" — เฉพาะเพจที่มีค่าแอด>0 ในช่วงนี้ (ทำ ROAS ใหม่)
    if (o.page_id && adPageSet.has(String(o.page_id))) adPagesRev += o.total_price;
  });
  const fbLineRev = fbRev + lineRev;

  const badAds = (adCost && adCost.worst) ? adCost.worst : [];
  if (badAds.length) {
    alerts.push({
      icon: '🕳',
      title: 'แอดจ่ายแล้วไม่มีออเดอร์',
      reason:
        badAds.length +
        ' แอดใช้เงิน >฿800 แต่ยังไม่มีออเดอร์ เช่น "' +
        String(badAds[0].name).slice(0, 40) +
        '"',
      level: 'red',
      view: 'contentads',
    });
  }
  // ROAS แบบ Meta (ยอดที่ Meta ตี ÷ ค่าแอด) — ต่ำกว่า 1 = ขายได้น้อยกว่าค่าแอด
  const adRoas = (adCost && adCost.spend > 0 && adCost.metaValue > 0)
    ? adCost.metaValue / adCost.spend : null;
  if (adCost && adRoas !== null && adRoas < 1) {
    alerts.push({
      icon: '📉',
      title: 'ROAS ต่ำกว่าทุน',
      reason: 'ช่วงนี้ยอดขายจากแอด(Meta) ฿' + Math.round(adCost.metaValue).toLocaleString('th-TH') +
        ' จากค่าแอด ฿' + Math.round(adCost.spend).toLocaleString('th-TH') +
        ' (ROAS ' + adRoas.toFixed(2) + 'x)',
      level: 'red',
      view: 'contentads',
    });
  }

  mark_('done');
  return {
    rangeLabel: r.label,
    // ป้ายหน้าต่างเปรียบเทียบ (null เมื่อ "ไม่เปรียบเทียบ") — หน้าเว็บเอาไปใส่ legend/ทูลทิปกราฟ
    prevLabel: compare ? r.prevLabel : null,
    prevWindow: compare ? r.prevWindow : null,
    // รายออเดอร์ที่ต้องตรวจของช่วงที่เลือก (ตามช่องทางที่กรอง) — modal ในการ์ด "คำสั่งซื้อ"
    needCheckOrders: needCheckList_(curCh),
    // แชทค้างรอตอบ แยกตามชนิด (RATING รวมอยู่ใน inbox)
    waiting: { total: waitingConvs, inbox: waitingInbox, comment: waitingComment },
    // ยกเลิก (ปิดใบก่อนส่ง) ของช่วงที่เลือก — รวม + รายสถานะ + รายคน + รายเดือน
    cancels: cancels,
    // สินค้าตีกลับจริง (ส่งไปแล้วของกลับมา) จากชีทของทีม — null = ยังไม่ได้รัน migration returns
    returns: returns,
    // ยูนิตที่ขาดทุนติดต่อกัน (คำนวณโดยงาน sync รายชั่วโมง) — ไม่ขึ้นกับฟิลเตอร์ช่วงวันที่
    unitAlerts: unitAlerts,
    // ตาราง "ยอดขายรายวัน" (แถว = วัน, คอลัมน์ = ยูนิต) — needMigration = ยังไม่ได้รัน RPC sales_daily_by_page
    dailySales,
    // ที่มาของเป้าในตารางยูนิต — หน้าเว็บทำลิงก์ "แก้เป้าในชีท KPI" + คำอธิบายสี (null = งาน kpi-sheet ยังไม่เขียนเป้า)
    unitGoal: unitGoals
      ? {
        sheetId: unitGoals.sheetId, updatedAt: unitGoals.updatedAt, closeTarget: UNIT_CLOSE_TARGET,
        // ช่วงที่จบ "วันนี้" (วันนี้ / 3-30 วัน / เดือนนี้ / กำหนดเองถึงวันนี้) นับเป้าวันนี้เต็มวัน
        // ทั้งที่ยอดวันนี้ยังไม่จบ — หน้าเว็บต้องบอก ไม่งั้น %บรรลุ ดูต่ำผิดตอนเช้า
        rangeEndsToday: fmtDateBkk(r.end) === fmtDateBkk(new Date()),
      }
      : null,
    kpis: {
      revenue: Math.round(sCur.revenue),
      orders: sCur.orders,
      // ออเดอร์ที่แอดมินยืนยันแล้ว — Pancake นับตัวนี้เป็น "สร้างคำสั่งซื้อ"
      confirmedOrders: sCur.confirmed,
      customers: sCur.customers,
      // เฉลี่ย/ออเดอร์ = ยอดขายยืนยันแล้ว ÷ จำนวนออเดอร์ยืนยันแล้ว (ให้สอดคล้องกับยอดขาย)
      avgOrder: sCur.confirmed ? Math.round(sCur.revenue / sCur.confirmed) : 0,
      needCheck: sCur.needCheck,
      adRevenue: Math.round(sCur.adRevenue),
      // %ปิดการขาย = แบบการ์ดทีมแอด: Σ ออเดอร์ POS ÷ Σ รวมคนทัก (ฐาน Meta ตั้งแต่ 26 ก.ย. 69)
      closeRate: closeAds.rate,
      closeBase: closeAds.base,                     // รวมคนทัก = ตัวหาร (ของฐานที่ใช้จริง)
      closeOrders: closeAds.orders,                 // ออเดอร์ POS = ตัวตั้ง
      closeBaseInbox: closeAds.inq,                 // ในรวมคนทัก: ทัก/อินบ็อกซ์ใหม่
      closeBaseComment: closeAds.comment,           // ในรวมคนทัก: คอมเมนต์
      closeBaseSrc: closeAds.src,                   // 'meta' | 'pancake' — หน้าเว็บต้องเขียนกำกับ
      closeUnitsNoData: closeAds.missing,           // ยูนิตที่มีออเดอร์แต่ไม่มีตัวหาร (%ปิด "—") — ออเดอร์ยังนับในตัวตั้ง
      closeOrdersNoData: closeAds.missingOrders,    // ออเดอร์ของยูนิตกลุ่มนั้นรวมกี่ใบ
      closeMetaBase: closeAds.metaBase,             // ฐาน Meta — ไว้เทียบเมื่อกำลังใช้ Pancake
      closeRateMeta: closeAds.metaRate,
      closePancakeBase: closeAds.pancakeBase,       // ฐาน Pancake — ไว้เทียบเมื่อกำลังใช้ Meta
      closeRatePancake: closeAds.pancakeRate,
      // สูตรเดิมฝั่ง Pancake (ออเดอร์จากแชท ÷ คนทัก) — เก็บไว้เทียบใน tooltip ไม่ใช่ตัวหลักแล้ว
      closeRateChat: closeRate,
      closeChatBase: engCh ? engCh.reached : null,
      closeChatOrders: engCh ? engCh.orders : null,
      closeNewInbox: engCh ? engCh.newInbox : null, // ในคนทัก: อินบ็อกซ์ใหม่กี่คน
      closeComment: engCh ? engCh.comment : null,   // ในคนทัก: คอมเมนต์กี่คน
      engTotal: engCh ? engCh.total : null,         // ลูกค้าคุยทั้งหมด (อ้างอิง)
      newInbox: engCh ? engCh.newInbox : null,
      newConvs: convBase,
    },
    // ค่าแอด + ROAS ของช่วงที่เลือก — null = ยังไม่ได้รัน migration ad_daily (หน้าเว็บโชว์ "-")
    // ⚠️ ROAS นับยอดขาย "ทุกช่องทาง" หารค่าแอดทั้งหมด (ไม่ได้จับคู่รายแอด)
    //    ค่าแอดไม่ได้แยก FB/LINE จึงไม่กรองตาม channel filter — ป้ายบนหน้าเว็บบอกไว้แล้ว
    adCost: adCost ? {
      spend: Math.round(adCost.spend),
      trend: adCost.trend,
      activeAds: adCost.activeAds,
      syncedAt: adCost.syncedAt,
      // ROAS = ยอดขายที่ Meta ตี ÷ ค่าแอด (ตรงหน้า Meta Ads dashboard)
      // เดิมใช้ยอดขายรวมทุกช่องทาง (รวม organic/LINE/ลูกค้าเก่า) หารค่าแอด → พองเกินจริง
      roas: adCost.spend > 0 && adCost.metaValue > 0
        ? Math.round((adCost.metaValue / adCost.spend) * 100) / 100 : null,
      roasPrev: (compare && adCost.spendPrev && adCost.spendPrev > 0 && adCost.metaValuePrev > 0)
        ? Math.round((adCost.metaValuePrev / adCost.spendPrev) * 100) / 100 : null,
      // ยอดขายจากแอด (Meta) + %ปิดแบบ Meta = ซื้อ ÷ ทัก
      adRevenueMeta: Math.round(adCost.metaValue),
      adCloseRate: adCost.metaMsgs > 0
        ? Math.round((adCost.metaPurchases / adCost.metaMsgs) * 10000) / 100 : null,
      adPurchases: adCost.metaPurchases,
      adMsgs: adCost.metaMsgs,
      // ---- ROAS แบบยอดขาย POS จริง (บอสสั่งเพิ่ม 2026-07-24) ----
      // ROAS ใหม่  = ยอดขายเฉพาะเพจที่ยิงแอด ÷ ค่าแอด
      // ROAS รวม  = ยอดขายทั้งหมดของ Facebook ÷ ค่าแอด
      roasNew: adCost.spend > 0 ? Math.round((adPagesRev / adCost.spend) * 100) / 100 : null,
      roasAll: adCost.spend > 0 ? Math.round((fbRev / adCost.spend) * 100) / 100 : null,
      adPagesRev: Math.round(adPagesRev),
      // ---- ค่าแอดรวม VAT (ทีมขายขอ 8 ต.ค. 69) — เงินที่จ่าย Meta จริง ----
      // roasAllVat ตัวตั้งเดียวกับ roasAll (ยอดขาย Facebook ทั้งหมด) แค่หารด้วยค่าแอดรวม VAT
      // คิดจากค่าแอดไม่ปัด ไม่ใช่ roasAll ÷ 1.07 (roasAll ปัดแล้ว หารต่อจะคลาดหลักสุดท้ายได้)
      vatRate: AD_VAT_RATE,
      spendVat: Math.round(adCost.spend * (1 + AD_VAT_RATE)),
      roasAllVat: adCost.spend > 0 ? Math.round((fbRev / (adCost.spend * (1 + AD_VAT_RATE))) * 100) / 100 : null,
    } : null,
    // ยอดขายแยกช่องทาง (ไม่ขึ้นกับ channel filter — โชว์ครบเสมอ)
    salesBreak: {
      total: Math.round(fbLineRev),   // เพจ + ไลน์
      fb: Math.round(fbRev),          // ยอดขายเพจ (Facebook)
      line: Math.round(lineRev),      // ยอดขายไลน์
    },
    trends: {
      revenue: compare ? pctChange_(sCur.revenue, sPrev.revenue) : null,
      orders: compare ? pctChange_(sCur.orders, sPrev.orders) : null,
    },
    channels: {
      all: chanSummary('', laos),
      facebook: chanSummary('facebook', laos),
      line: chanSummary('line', laos),
    },
    // อัตราแลกเปลี่ยนล่าสุดที่ใช้แปลงยอดกีบ (tooltip ยูนิตลาวบอกที่มา) — null = ไม่มีร้านลาว/ยังไม่มีอัตรา
    laosFx: laos && laos.orders.length ? laos.latest : null,
    hourly: hourlyBuckets(curCh),
    hourlyPrev: compare ? hourlyBuckets(prevCh) : null,
    today: {
      revenue: Math.round(sToday.revenue),
      orders: sToday.orders,
      fb: Math.round(todayFb),
      line: Math.round(todayLine),
      newCust: todayNewCust,
      needCheck: todayNeedCheck,
      // รายออเดอร์ที่ต้องตรวจของ "วันนี้" (ทุกช่องทาง) — modal ในการ์ดธุรกิจวันนี้ + ปุ่มในแจ้งเตือน
      needCheckOrders: needCheckList_(todayOrders),
      hourly: hourlyBuckets(todayOrders),
    },
    sources: sources,
    top: top,
    returning: returning,
    statusBreakdown: Object.keys(statusCount)
      .map((nm) => {
        return { name: nm, count: statusCount[nm] };
      })
      .sort((a, b) => b.count - a.count),
    alerts: alerts.slice(0, 3),
    noUnitAds,
    metaLag,
  };
}

/* ============================================================
   sales — ภาพรวมยอดขาย (POS-style Sales Dashboard)
   port จาก JsSales.html → ลงทะเบียนเป็น export const sales
   ดึงข้อมูลจริงผ่าน apiSales
   ทุก param (preset/from/to/channel/compare) เป็น server-side
   → เปลี่ยน filter เมื่อไหร่ ต้องเรียก server ใหม่เสมอ
   ============================================================ */

import {
  serverCall,
  esc,
  THB,
  fmtNum,
  pct1,
  pct2,
  roasFmt,
  dash,
  dateTh,
  monthTh,
  relTime,
  rangeControlsHtml,
  bindRangeControls,
  showError,
  toast,
  withBusy,
  infoTip,
  stateHtml,
  modalCloseBtn,
  downloadCSV,
  downloadXLS,
  downloadMenuHtml,
  bindDownloadMenu,
  openModal,
  closeModal,
} from '@/lib/ui/helpers';
import { svgHourlyLine, miniBars, hbarRows, chartKey, bindChartTips, hideChartTip } from '@/lib/ui/charts';
import { salesSkel } from '@/lib/ui/skeletons';
import { icon, brandIcon, statusPill, statIcon, ICON_FOR, type StatKey, type StatusKind } from '@/lib/ui/icons';
import {
  attainKind, closeRateKind, pctKind, kindClass, tintVal, salesRoasKind, costPerChatKind,
  SALES_ROAS_GOOD, SALES_ROAS_WARN, COST_PER_CHAT_GOOD, COST_PER_CHAT_WARN, type ColorKind,
} from '@/lib/ui/color-rules';
import { makeSortable, sortTh } from '@/lib/ui/table-sort';

declare global {
  // app-core (JsCommon) แนบ App / VIEW_META ไว้บน global — view อ้างถึงตรงๆ (ห้าม import กัน cycle)
  // eslint-disable-next-line no-var
  var App: { switchView: (view: string) => void };
  // eslint-disable-next-line no-var
  var VIEW_META: Record<string, { title: string; sub: string }>;
}

interface SalesState {
  preset: string;
  from: string;
  to: string;
  channel: string;
  compare: string;
}

interface SalesData {
  rangeLabel?: string;
  prevLabel?: string | null;    // ชื่อหน้าต่างเทียบ เช่น '1 วันที่แล้ว' (server คำนวณให้)
  prevWindow?: string | null;   // ช่วงจริงที่เทียบ เช่น '24 ก.ค. 00:00–14:32 น.'
  needCheckOrders?: any[];      // รายออเดอร์ "ต้องตรวจ" ของช่วงที่เลือก (สูงสุด 200 ใบล่าสุด)
  waiting?: { total: number; inbox: number; comment: number } | null;
  // ยกเลิก/ตีกลับ ของช่วงที่เลือก — รายการย่อยแยกตามสถานะ / คนขาย / เดือน
  cancels?: {
    orders: number; value: number; rate: number | null;
    byStatus: any[]; byPerson: any[]; byMonth: any[];
  } | null;
  // ยูนิตที่ขาดทุนติดต่อกัน (งาน sync คำนวณไว้) — ไม่ขึ้นกับฟิลเตอร์ช่วงวันที่
  unitAlerts?: { throughDate: string; computedAt: string; alerts: any[] } | null;
  // ที่มาของเป้าในตารางยูนิต (ชีท KPI) — null = งาน kpi-sheet ยังไม่เขียนเป้า
  unitGoal?: { sheetId: string; updatedAt: string; closeTarget: number; rangeEndsToday?: boolean } | null;
  // สินค้าตีกลับจริง (ส่งไปแล้วของกลับมา) จากชีทของทีม — null = ยังไม่ได้รัน migration returns
  returns?: {
    orders: number; value: number;
    crmOrders: number; crmValue: number; adminOrders: number; adminValue: number;
    byMonth: any[]; byStaff: any[]; byProduct: any[];
  } | null;
  kpis?: any;
  trends?: any;
  channels?: any;
  hourly?: number[];
  hourlyPrev?: number[] | null;
  today?: any;
  sources?: any[];
  statusBreakdown?: any[];
  alerts?: any[];
  top?: any;        // { all|facebook|line: { pages: [...], products: [...] } }
  returning?: any;  // { total, returning, pct } | null (null = ยังไม่รัน migration)
  // ค่าแอดจริง + ROAS | null = ยังไม่รัน migration ad_daily → หน้าเว็บโชว์ "—"
  adCost?: {
    spend: number; trend: number | null; activeAds: number;
    syncedAt: string | null; roas: number | null; roasPrev: number | null;
    adRevenueMeta?: number; adCloseRate?: number | null;
    adPurchases?: number; adMsgs?: number;
    roasNew?: number | null; roasAll?: number | null; adPagesRev?: number;
    // ค่าแอดรวม VAT (lib/config.ts AD_VAT_RATE) — roasAllVat = ยอดขาย Facebook ÷ ค่าแอดรวม VAT
    vatRate?: number; spendVat?: number; roasAllVat?: number | null;
  } | null;
  salesBreak?: { total: number; fb: number; line: number };
  noUnitAds?: {
    pages: Array<{ pageId: string; name: string; inPancake: boolean; spend: number; base: number }>;
    spend: number; base: number; linkable: number;
  } | null;
  // Meta ส่งค่าแอดช้า → ระบบเติมจาก Pancake ไปแล้วเท่าไหร่ (null = ปกติ / ช่วงที่เลือกไม่มีวันที่ช้า)
  metaLag?: {
    amount: number; accounts: number; dates: string[]; today: string; ts: string;
    top: Array<{ name: string; amount: number }>;
  } | null;
  // อัตรากีบต่อบาทล่าสุดที่ใช้แปลงยอดยูนิตลาว (null = ช่วงนี้ไม่มีออเดอร์ร้านลาว / ยังไม่มีอัตรา)
  laosFx?: { rate: number; date: string; source: string } | null;
}

let lastData: SalesData | null = null;
// container ล่าสุดที่ render — โมดัลที่บันทึกข้อมูลแล้วต้องสั่งโหลดใหม่ ต้องรู้ว่าจะ render ที่ไหน
let lastContainer: HTMLElement | null = null;
// default = Facebook: ยอดขายส่วนใหญ่มาจาก FB และแอดทั้งหมดอยู่บน FB (บอสสั่ง 2026-07-24)
// LINE/อื่นๆ ดูได้โดยคลิกช่องช่องทางด้านล่าง
const state: SalesState = { preset: 'today', from: '', to: '', channel: 'facebook', compare: 'prev' };

// ชื่อช่องทางแบบตัวหนังสือล้วน — ใช้ในที่ที่ใส่รูปไม่ได้ (toast / ทูลทิป / ไฟล์ CSV-Excel)
const CH_LABELS: Record<string, string> = { '': 'ทั้งหมด', 'facebook': 'Facebook', 'line': 'LINE OA' };
/**
 * ชื่อช่องทางแบบมีโลโก้ — ใช้ในเนื้อหน้าเว็บ (HTML) เท่านั้น
 * เดิมใช้อีโมจิสมุดสีน้ำเงิน/วงกลมเขียวแทน Facebook/LINE ซึ่งแต่ละเครื่องวาดไม่เหมือนกัน
 * และวงกลมเขียวไปชนกับความหมาย "สถานะดี" ของป้ายสถานะ
 * ตัวหนังสือยังเป็นคำเดิมทุกตัว (เทสใน temp/audit15 รอคำว่า "LINE OA" ใน .card-sub)
 */
function chLabelHtml_(key: string): string {
  const pic = key === 'facebook' ? brandIcon('facebook') : key === 'line' ? brandIcon('line') : icon('globe', { size: 14 });
  return pic + ' ' + esc(CH_LABELS[key] || CH_LABELS['']);
}

/** ป้าย "ยังไม่จัดกลุ่ม" (เพจที่ยังไม่ได้ผูกยูนิตใน U Map) — ไอคอนเตือนสีส้มนำหน้าคำ */
const UNMAPPED_HTML = '<span class="tx-warn">' + icon(ICON_FOR.alert, { size: 14 }) + '</span> ยังไม่จัดกลุ่ม';

/**
 * การ์ด "สิ่งที่ควรตรวจวันนี้": server (lib/api/sales.ts) ยังส่งอีโมจิมาในช่อง icon
 * แปลงเป็นไอคอนลายเส้นตรงนี้แทน — เขียนอีโมจิเป็นรหัส \u{...} เพื่อไม่ให้ไฟล์นี้มีอีโมจิเหลือ
 * ตัวที่ไม่รู้จัก = กระดิ่ง (ไม่โชว์อีโมจิดิบออกไป)
 */
const ALERT_ICON_BY_EMOJI: Record<string, string> = {
  '\u{1F9FE}': ICON_FOR.orders,     // ออเดอร์รอตรวจ
  '\u{1F4AC}': ICON_FOR.chats,      // แชทค้างรอตอบ
  '\u{1F573}': ICON_FOR.adSpend,    // แอดจ่ายแล้วไม่มีออเดอร์
  '\u{1F4C9}': ICON_FOR.trendDown,  // ROAS ต่ำกว่าทุน
};
function alertIconHtml_(raw: unknown): string {
  const key = String(raw || '').replace(/\u{FE0F}/gu, '').trim();
  return icon(ALERT_ICON_BY_EMOJI[key] || 'bell', { size: 18 });
}

/**
 * ตัดอีโมจิออกจากข้อความที่ server (lib/api/sales.ts) ประกอบมาให้ — หัวข้อ/เหตุผลของแจ้งเตือน,
 * ชื่อแหล่งที่มา, ป้ายสถานะ (เช่น รูปนาฬิกาหน้า "แชทค้างรอตอบ", รูปติ๊กเขียวหน้า "ดี")
 * ใช้กับข้อความที่ระบบเราเขียนเองเท่านั้น ห้ามใช้กับข้อมูลจาก Pancake (ชื่อเพจ/ลูกค้า/แท็ก)
 * ลูกศร ↔↗↘ อยู่ในกลุ่ม Extended_Pictographic ด้วย แต่เป็นเครื่องหมายที่เว็บใช้ปกติ → เก็บไว้
 */
function stripEmoji_(s: unknown): string {
  return String(s || '')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, function (ch) {
      const cp = ch.codePointAt(0) || 0;
      return cp >= 0x2190 && cp <= 0x21ff ? ch : '';   // ช่วงลูกศร (Arrows block)
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* ---- "รวมคนทัก" รอบนี้มาจากฐานไหน (API ตัดสินให้ตามข้อมูลจริง + ช่องทาง — ดู metaBaseComplete_) ----
 * ตั้งแต่ 26 ก.ย. 69 ฐานหลักคือ Meta (พีสั่ง หลังทีมแอดยืนยันว่า Meta อัปเดตเร็วกว่า Pancake)
 * ทุกข้อความบนจอต้องอ่านค่านี้ ห้าม hardcode ชื่อแหล่ง — ช่วงที่ข้อมูล Meta ไม่ครบ / แท็บ LINE ระบบถอยไป Pancake เอง */
let closeSrc_: 'meta' | 'pancake' = 'meta';
const srcName_ = (): string => (closeSrc_ === 'meta' ? 'Meta' : 'Pancake');
const srcParts_ = (): string => (closeSrc_ === 'meta' ? 'ทัก + คอมเมนต์' : 'อินบ็อกซ์ใหม่ + คอมเมนต์');
const srcOtherName_ = (): string => (closeSrc_ === 'meta' ? 'Pancake' : 'Meta');
// ชื่อก้อนแรกของตัวหาร — Meta เรียก "ทัก" (messaging_first_reply) · Pancake เรียก "อินบ็อกซ์ใหม่" (new_inbox)
// คนละตัวแปรกันจริง ห้ามเรียกชื่อเดียวกัน ไม่งั้นทีมเอาไปเทียบกับจอ ADS SUMMARY ผิดคอลัมน์
const inqLabel_ = (): string => (closeSrc_ === 'meta' ? 'ทัก' : 'อินบ็อกซ์ใหม่');
const otherInqLabel_ = (): string => (closeSrc_ === 'meta' ? 'อินบ็อกซ์ใหม่' : 'ทัก');

/* ---------------- data helpers ---------------- */

function buildParams() {
  return {
    preset: state.preset,
    from: state.from,
    to: state.to,
    channel: state.channel,
    compare: state.compare,
  };
}

/** บังคับให้เป็น array ตัวเลข 24 ช่องเสมอ (กันข้อมูลขาด) */
function arr24(a: any): number[] {
  const out: number[] = [];
  a = a || [];
  for (let i = 0; i < 24; i++) out.push(Number(a[i]) || 0);
  return out;
}

/* ---------------- small view helpers ---------------- */

/**
 * chip เทรนด์: ▲ +x% เขียว / ▼ x% แดง / — เทา (null = ไม่เปรียบเทียบ)
 * neutral = ตัวเลขที่ขึ้นหรือลงไม่ได้แปลว่าดีหรือแย่ (เช่น ค่าแอด) → ลูกศรสีเทาเสมอ
 * (กติกาสีกลาง: เขียวต้องแปลว่า "ดี" เท่านั้น — ค่าแอดลดลงไม่ใช่ข่าวร้าย จะทาแดงไม่ได้)
 */
function trendChip(v: any, neutral = false): string {
  if (v === null || v === undefined || isNaN(v)) return '<span class="sr-trend flat">—</span>';
  const r = Math.round(Number(v) * 10) / 10;
  if (r > 0) return '<span class="sr-trend ' + (neutral ? 'flat' : 'up') + '">▲ +' + r + '%</span>';
  if (r < 0) return '<span class="sr-trend ' + (neutral ? 'flat' : 'down') + '">▼ ' + Math.abs(r) + '%</span>';
  return '<span class="sr-trend flat">—</span>';
}

function chBoxHtml(key: string, ch: any, tip?: TipSpec): string {
  ch = ch || {};
  const on = state.channel === key;
  const main = '<div class="t">' + chLabelHtml_(key) + '</div>' +
    '<div class="v">' + THB(ch.revenue || 0) + '</div>' +
    '<div class="s">' + fmtNum(ch.orders || 0) + ' ออเดอร์ • ' +
      fmtNum(ch.customers || 0) + ' ลูกค้า' + trendChip(ch.trend) + '</div>';
  // ยอดเงินกีบ (ยูนิตที่ขายผ่านร้าน POS ลาว) — แยกช่อง ไม่บวกเข้ายอดบาทด้านซ้าย (พีขอ 20 พ.ย. 69)
  const lak = ch.lak && ch.lak.orders ? ch.lak : null;
  const fx = lak
    ? '<div class="sr-chbox-fx" title="ยอดขายของยูนิตที่ขายเป็นเงินกีบ (ร้าน POS ลาว) — แยกจากยอดบาท ไม่ได้บวกรวม">' +
        '<div class="t">ยอดเงินกีบ</div>' +
        '<div class="v">' + LAK_(lak.revenue) + '</div>' +
        '<div class="s">' + fmtNum(lak.orders) + ' ออเดอร์</div>' +
      '</div>'
    : '';
  return '<button type="button" class="sr-chbox' + (on ? ' active' : '') + (fx ? ' has-fx' : '') +
    '" data-ch="' + key + '" aria-pressed="' + (on ? 'true' : 'false') + '"' + tipAttrs(tip) + '>' +
    (fx ? '<div class="sr-chbox-in"><div class="sr-chbox-main">' + main + '</div>' + fx + '</div>' : main) +
    '</button>';
}

/** เงินกีบ ₭1,010,000 (รูปแบบเดียวกับ THB) — ใช้กับยูนิตร้าน POS ลาวเท่านั้น */
function LAK_(n: unknown): string {
  const v = Math.round(Number(n) || 0);
  return (v < 0 ? '-' : '') + '₭' + Math.abs(v).toLocaleString('th-TH');
}

/** ที่มาของการแปลงกีบ→บาท (tooltip ยูนิตลาว) */
function laosFxNote_(): string {
  const fx = lastData && lastData.laosFx;
  return fx
    ? 'แปลงกีบเป็นบาทด้วยอัตรารายวันของวันที่สั่ง (ล่าสุด 1 บาท = ' + fmtNum(fx.rate) + ' กีบ วันที่ ' + dateTh(fx.date) + ')'
    : 'ยังไม่มีอัตราแลกเปลี่ยน — ROAS และหลังหักค่าแอดจึงยังคิดไม่ได้';
}

/**
 * กล่องตัวเลขรอง 1 กล่อง ในกลุ่ม "ลูกค้าและแชท" / "โฆษณา" — ใช้กล่องตัวเลขกลาง (.stat-box.dense)
 * si = ไอคอนหมวดนำหน้าชื่อกล่อง (STAT ใน lib/ui/icons.ts) — สมัยอีโมจิทุกกล่องมีรูป พีขอให้คงไว้
 * สูตร/ที่มาอยู่ในกรอบลอย (data-tip) ของทั้งกล่อง — ชี้เมาส์หรือแตะที่กล่องเพื่ออ่าน
 * valCls = สีตัวเลขจากกติกาสีกลาง (v-bad ฯลฯ) ใส่ที่ span ครอบตัวเลข (พื้นจางๆ ต้องหดเท่าตัวเลข) · ไม่ส่ง = สีปกติ (ตัวเลขที่ไม่ได้ตัดสินอะไร)
 */
function boxHtml_(si: StatKey, label: string, valueHtml: string, tip?: TipSpec, subHtml?: string, valCls?: string): string {
  return '<div class="stat-box dense"' + tipAttrs(tip) + '>' +
    '<div class="sb-label">' + statIcon(si) + '<span>' + label + '</span></div>' +
    '<div class="sb-value">' + (valCls ? '<span class="' + valCls + '">' + valueHtml + '</span>' : valueHtml) + '</div>' +
    (subHtml ? '<div class="sb-sub">' + subHtml + '</div>' : '') +
  '</div>';
}

/** สี ROAS ทุกจุดของหน้านี้ (กล่องบน + ตารางยูนิต + แถวรวม) = เกณฑ์ทีมขาย มากกว่า 3 เขียว · 2.5–3 ส้ม · ต่ำกว่า 2.5 แดง
 *  (ทีมขายกำหนด 29 ก.ย. 69 แทนเกณฑ์เดิม "แดงเมื่อต่ำกว่า 1" — ตัวเลขอยู่ที่ color-rules.ts ที่เดียว) */
function roasCls_(v: number | null | undefined): string {
  return kindClass(salesRoasKind(v));
}

/** ค่าดิบสำหรับ data-sort ของตาราง — ไม่มีข้อมูล = '' (ตัวเรียงกลางวางไว้ท้ายเสมอ) */
function sv_(v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  return isFinite(n) ? String(n) : '';
}

/** สเปกของ tooltip อธิบายสูตร: หัวข้อ / สูตร / คำอธิบาย / แหล่งข้อมูล */
interface TipSpec { title?: string; formula?: string; body?: string; src?: string; }
function tipAttrs(t?: TipSpec): string {
  if (!t) return '';
  let s = '';
  if (t.title) s += ' data-tip-title="' + esc(t.title) + '"';
  if (t.formula) s += ' data-tip-formula="' + esc(t.formula) + '"';
  if (t.src) s += ' data-tip-src="' + esc(t.src) + '"';
  // data-tip เป็นตัวกระตุ้นหลัก — ต้องมีเสมอ (ใช้ body ถ้ามี ไม่งั้นใช้ title)
  s += ' data-tip="' + esc(t.body || t.title || '') + '"';
  return s;
}

/** กล่องที่ข้อมูลยังไม่พร้อม (ตารางค่าแอดยังไม่ถูกสร้างในฐานข้อมูล) — โชว์ "—" ไม่ใช่ 0 (0 จะอ่านเหมือนวัดแล้วได้ศูนย์)
 *  ข้อความเป็นภาษาคน ชื่อไฟล์ .sql อยู่ในคอมเมนต์นี้แทน: db/migrations/2026-07-23-ad-daily.sql
 *  และ db/migrations/2026-07-24-ad-daily-meta-purchase.sql (ตรวจ UI ข้อ D3 — ห้ามคำเทคนิคบนจอ) */
const NOT_READY_TIP: TipSpec = { title: 'ยังไม่พร้อม', body: 'ส่วนนี้ยังไม่พร้อม กรุณาแจ้งผู้ดูแลระบบ' };
const NO_SPEND_TIP: TipSpec = { title: 'ROAS', body: 'ช่วงนี้ยังไม่มีค่าแอด จึงคำนวณ ROAS ไม่ได้' };

function adSpendBox_(d: SalesData): string {
  const a = d.adCost;
  if (!a) return boxHtml_('adSpend', 'ค่าแอด', dash(), NOT_READY_TIP);
  const when = a.syncedAt ? ' • อัปเดตล่าสุด ' + relTime(a.syncedAt) : '';
  // ลูกศรเทียบช่วงก่อนเป็นสีเทาเสมอ — ค่าแอดขึ้นหรือลงไม่ได้แปลว่าดีหรือแย่
  const cmp = a.trend === null || a.trend === undefined ? '' : trendChip(a.trend, true);
  // ยอดรวม VAT = เงินที่จ่าย Meta จริง (ทีมขายขอ 8 ต.ค. 69) — ตัวใหญ่ยังเป็นยอดก่อน VAT ตรงกับ Ads Manager
  const hasVat = a.spendVat !== undefined && a.spendVat !== null && a.vatRate;
  const vatLine = hasVat ? '<span class="sr-vat">รวม VAT ' + THB(a.spendVat) + '</span>' : '';
  return boxHtml_('adSpend', 'ค่าแอด', THB(a.spend), {
    title: 'ค่าแอด', formula: 'ค่าแอด = ผลรวมค่าใช้จ่ายทุกแอด (บาทจริง ก่อน VAT ตรงกับ Ads Manager)',
    body: 'แอดที่กำลังยิง ' + fmtNum(a.activeAds || 0) + ' ตัว' + when +
      (hasVat ? ' • รวม VAT ' + vatPct_(a) + ' = ' + THB(a.spendVat) + ' (เงินที่จ่าย Meta จริง)' : '') +
      ' • ไม่ได้แยก Facebook/LINE จึงไม่เปลี่ยนตามช่องทางที่กรอง',
    src: 'Meta (รายงานโฆษณา)',
  }, vatLine + cmp);
}

/** "7%" จากอัตราที่ API ส่งมา — ตัวเลขอยู่ที่ lib/config.ts AD_VAT_RATE ที่เดียว */
function vatPct_(a: NonNullable<SalesData['adCost']>): string {
  return Math.round((a.vatRate || 0) * 1000) / 10 + '%';
}

/** ROAS รวม VAT = ยอดขาย Facebook ทั้งหมด ÷ ค่าแอดรวม VAT — ตัวตั้งเดียวกับ "ROAS รวม" (ทีมขายขอ 8 ต.ค. 69) */
function roasVatBox_(d: SalesData): string {
  const a = d.adCost;
  // ไม่ใส่วงเล็บ: "ROAS รวม (VAT)" ขึ้น 2 บรรทัดที่จอ 1200–1235 (กล่องแคบ ~107px) ตัวเลขเลยต่ำกว่ากล่องข้างๆ
  const label = 'ROAS รวม VAT';
  if (!a) return boxHtml_('roas', label, dash(), NOT_READY_TIP);
  const v = a.roasAllVat;
  if (v === null || v === undefined) return boxHtml_('roas', label, dash(), NO_SPEND_TIP);
  return boxHtml_('roas', label, roasFmt(v), {
    title: 'ROAS รวม VAT', formula: 'ROAS รวม VAT = ยอดขายทั้งหมดของ Facebook ÷ ค่าแอดรวม VAT ' + vatPct_(a),
    body: 'ยอดขายเพจ Facebook ทุกเพจ (ยืนยันแล้ว) ' + THB((d.salesBreak && d.salesBreak.fb) || 0) +
      ' ÷ ค่าแอดรวม VAT ' + THB(a.spendVat || 0) + ' (ค่าแอด ' + THB(a.spend) + ' + VAT ' + vatPct_(a) + ')' +
      ' • ตัวตั้งเดียวกับ ROAS รวม ต่างกันแค่หารด้วยเงินที่จ่าย Meta จริง',
    src: 'ออเดอร์จริงใน Pancake (ยืนยันแล้ว) + ค่าแอดจาก Meta',
  }, '', roasCls_(v));
}

function roasMetaBox_(d: SalesData): string {
  const a = d.adCost;
  if (!a) return boxHtml_('roas', 'ROAS จาก Meta', dash(), NOT_READY_TIP);
  if (a.roas === null || a.roas === undefined) return boxHtml_('roas', 'ROAS จาก Meta', dash(), NO_SPEND_TIP);
  const prev = (a.roasPrev !== null && a.roasPrev !== undefined) ? 'ก่อนหน้า ' + roasFmt(a.roasPrev) : '';
  return boxHtml_('roas', 'ROAS จาก Meta', roasFmt(a.roas), {
    title: 'ROAS จาก Meta', formula: 'ROAS = ยอดขายที่ Meta นับ ÷ ค่าแอด',
    body: 'ยอดขายจากแอด (Meta) ' + THB(a.adRevenueMeta || 0) + ' ÷ ค่าแอด ' + THB(a.spend) +
      ' • ตรงกับหน้า Ads Manager ของ Meta (ไม่ใช่ยอดรวมทุกช่องทาง)',
    src: 'Meta (ยอดซื้อที่ Meta นับ)',
  }, prev, roasCls_(a.roas));
}

/** ช่วงที่เลือกกินวันนี้ด้วยไหม — ตัวเลขฝั่ง Meta ของ "วันนี้" ยังไหลอยู่ ตีความคนละแบบกับช่วงที่จบแล้ว */
function rangeIncludesToday_(): boolean {
  if (state.preset === 'custom') {
    const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    return !state.to || state.to >= today;
  }
  return state.preset !== 'yesterday';
}

function adCloseBox_(d: SalesData): string {
  const a = d.adCost;
  const label = '%ปิดจากแอด';
  if (!a || a.adCloseRate === null || a.adCloseRate === undefined) {
    return boxHtml_('closeRate', label, dash(), NOT_READY_TIP, 'นับโดย Meta');
  }
  // เกิน 100% = เป็นไปไม่ได้ ต้องอธิบายให้ตรงเหตุ ไม่ใช่ขึ้น "รอ Meta" ทุกกรณี
  //  • ช่วงที่รวมวันนี้ → Meta ส่ง "คนทัก" ช้ากว่า "ยอดซื้อ" ระหว่างวัน (เคยเจอ 2272%) = รอได้
  //  • ช่วงที่จบไปแล้ว → รอไปก็ไม่เปลี่ยน แปลว่าข้อมูลคนทักของช่วงนั้นเก็บมาไม่ครบ ต้องบอกตรงๆ
  //    (วิธีดึงย้อนหลังสำหรับผู้ดูแล: npm run backfill:meta-ads — ไม่เขียนบนจอ)
  if (Number(a.adCloseRate) > 100) {
    const live = rangeIncludesToday_();
    return boxHtml_('closeRate', label, live
      ? '<span class="tx-muted">รอ Meta</span>'
      : '<span class="tx-warn">' + icon('triangle-alert', { size: 14 }) + '</span> ข้อมูลไม่ครบ', {
      title: '%ปิดจากแอด (Meta)',
      body: live
        ? 'Meta รายงานยอดซื้อ ' + fmtNum(a.adPurchases || 0) + ' แต่คนทักเพิ่งมา ' + fmtNum(a.adMsgs || 0) +
          ' — ระหว่างวันตัวเลขคนทักของ Meta มาช้ากว่ายอดซื้อ %ปิดจึงยังคำนวณไม่ได้ ' +
          'จะนิ่งช่วงสิ้นวัน (ดูของเมื่อวานแทนได้เลย)'
        : 'ช่วงนี้จบไปแล้วแต่ยอดซื้อ ' + fmtNum(a.adPurchases || 0) + ' มากกว่าคนทัก ' + fmtNum(a.adMsgs || 0) +
          ' — แปลว่าข้อมูลคนทักของช่วงนี้เก็บมาไม่ครบ (แจ้งผู้ดูแลให้ดึงย้อนหลังได้) ยังใช้ตัดสินใจไม่ได้',
      src: 'Meta (ยอดซื้อ ÷ คนทักจากแอด)',
    }, 'นับโดย Meta');
  }
  return boxHtml_('closeRate', label, pct2(a.adCloseRate), {
    title: '%ปิดจากแอด (Meta)', formula: '%ปิดจากแอด = ซื้อ ÷ คนทักจากแอด',
    body: 'ซื้อ ' + fmtNum(a.adPurchases || 0) + ' ÷ คนทักจากแอด ' + fmtNum(a.adMsgs || 0) +
      ' • เป็นตัวเลขฝั่ง Meta ล้วน ไม่เท่ากับ "%ปิดการขาย" ด้านบน (ของ Pancake) — ปกติต่างกัน 2-4 จุด ' +
      'เพราะ Meta นับ "ซื้อ" ตามหน้าต่างวัดผลของโฆษณา ส่วน Pancake นับออเดอร์ที่เปิดในแชทวันนั้น ' +
      '• ระหว่างวันฝั่ง Meta จะต่ำกว่าเพราะรายงานช้ากว่า',
    src: 'Meta (ยอดซื้อ ÷ คนทักจากแอด)',
  }, 'นับโดย Meta');
}

/** ROAS จากยอดขายจริงใน Pancake — kind='new' (เฉพาะเพจที่ยิงแอด) | 'all' (ทั้ง Facebook) */
function roasPosBox_(d: SalesData, kind: 'new' | 'all'): string {
  const a = d.adCost;
  const label = kind === 'new' ? 'ROAS ใหม่' : 'ROAS รวม';
  if (!a) return boxHtml_('roas', label, dash(), NOT_READY_TIP);
  const v = kind === 'new' ? a.roasNew : a.roasAll;
  if (v === null || v === undefined) return boxHtml_('roas', label, dash(), NO_SPEND_TIP);
  const tip: TipSpec = kind === 'new'
    ? { title: 'ROAS ใหม่', formula: 'ROAS ใหม่ = ยอดขายเฉพาะเพจที่ยิงแอด ÷ ค่าแอด',
        body: 'ยอดขายจริงของเพจที่มีค่าแอด ' + THB(a.adPagesRev || 0) + ' ÷ ค่าแอด ' + THB(a.spend) +
          ' • นับเฉพาะเพจที่กำลังยิงแอด (ตัดเพจที่ไม่ได้ยิงออก)',
        src: 'ออเดอร์จริงใน Pancake (ยืนยันแล้ว)' }
    // ยอดขายเพจ/ไลน์ (เคยเป็นกล่องแยก — ซ้ำกับกล่องช่องทาง Facebook / LINE จึงตัดออก ตรวจ UI ข้อ B2)
    // ตัวตั้งของ ROAS รวม = ยอดขายเพจ ยังบอกไว้ในกรอบนี้
    : { title: 'ROAS รวม', formula: 'ROAS รวม = ยอดขายทั้งหมดของ Facebook ÷ ค่าแอด',
        body: 'ยอดขายเพจ Facebook ทุกเพจ (ยืนยันแล้ว) ' + THB((d.salesBreak && d.salesBreak.fb) || 0) +
          ' ÷ ค่าแอด ' + THB(a.spend) + ' • รวมเพจที่ไม่ได้ยิงแอดด้วย (blended / MER)',
        src: 'ออเดอร์จริงใน Pancake (ยืนยันแล้ว)' };
  return boxHtml_('roas', label, roasFmt(v), tip, '', roasCls_(v));
}

/**
 * แถว "แชทค้างรอตอบ" ในการ์ดธุรกิจวันนี้ — แยกอินบ็อกซ์/คอมเมนต์ให้เห็นว่าค้างตรงไหน
 * (แถว RATING ถูกรวมไว้ในอินบ็อกซ์ตั้งแต่ฝั่ง server — มีแค่หลักหน่วย ไม่คุ้มตั้งกลุ่มที่ 3)
 * นับจาก 24 ชม.ล่าสุด ไม่ใช่ "ตั้งแต่เที่ยงคืน" — บอกไว้ในทูลทิปกันเข้าใจผิด
 */
function waitingRowHtml(d: SalesData): string {
  const w = d.waiting;
  if (!w) return '';
  return '<div class="sr-today-row"' + tipAttrs({
    title: 'แชทค้างรอตอบ',
    formula: 'บทสนทนาที่ลูกค้าทักล่าสุดแล้วเพจยังไม่ตอบ',
    body: 'อินบ็อกซ์ ' + fmtNum(w.inbox) + ' + คอมเมนต์ ' + fmtNum(w.comment) +
      ' • นับบทสนทนาที่ขยับใน 24 ชม.ล่าสุด (ไม่ใช่เฉพาะวันนี้) • คะแนนรีวิว (RATING) นับรวมในอินบ็อกซ์',
    src: 'แชทใน Pancake ที่ลูกค้ายังรอคำตอบ',
  }) + '><span>แชทค้างรอตอบ' +
      '<i class="sr-today-note">อินบ็อกซ์ ' + fmtNum(w.inbox) +
        ' • คอมเมนต์ ' + fmtNum(w.comment) + '</i>' +
    '</span><b' + (Number(w.total) >= 10 ? ' class="sr-red"' : '') + '>' + fmtNum(w.total) + '</b></div>';
}

/* ---------------- render ---------------- */

/** ป้ายสถานะจาก server (ชื่อคลาส .badge เดิม) → ป้ายสถานะกลาง statusPill (จุดสี + คำ) สีเดิมทุกตัว */
const SRC_PILL: Record<string, StatusKind> = { ai: 'good', admin: 'warn', info: 'info', urgent: 'bad', neutral: 'muted' };

/** ตัวเลือก "เทียบกับ" — prev1/prev3 เพิ่มตามที่บอสสั่ง: เคส "วันนี้ + ช่วงก่อนหน้า" จะเทียบกับเมื่อวานแค่บางช่วง
 *  (span = ชม.ที่ผ่านไปวันนี้) ถ้าอยากเทียบวันต่อวันเต็มๆ ให้เลือก "1 วันที่แล้ว" */
const COMPARE_OPTS: Array<[string, string]> = [
  ['prev', 'เปรียบเทียบช่วงก่อนหน้า'], ['prev1', 'เทียบ 1 วันที่แล้ว'], ['prev3', 'เทียบ 3 วันที่แล้ว'],
  ['prev7', 'เทียบ 7 วันที่แล้ว'], ['prev30', 'เทียบ 30 วันที่แล้ว'], ['none', 'ไม่เปรียบเทียบ'],
];

function render(container: HTMLElement, dArg?: SalesData | null): void {
  const kSrc_ = ((dArg || lastData || {}) as any).kpis || {};
  closeSrc_ = kSrc_.closeBaseSrc === 'pancake' ? 'pancake' : 'meta';
  const d: SalesData = dArg || {};
  const k = d.kpis || {};
  const t = d.trends || {};
  const ch = d.channels || {};
  const fb = ch.facebook || {};
  const ln = ch.line || {};
  const today = d.today || {};
  const sources = d.sources || [];
  const alerts = d.alerts || [];
  const hourly = arr24(d.hourly);
  const hourlyPrev = d.hourlyPrev ? arr24(d.hourlyPrev) : null;
  const todayHourly = arr24(today.hourly);
  const rangeLabel = d.rangeLabel || '';
  // ชื่อ + ช่วงจริงของหน้าต่างเทียบ (server คำนวณให้) — ต้องบอกเสมอ ไม่งั้นคนอ่านนึกว่าเทียบ "เมื่อวานทั้งวัน"
  // ทั้งที่ preset=today + ช่วงก่อนหน้า จะเทียบแค่ "เมื่อวานช่วงเดียวกับที่ผ่านไปวันนี้"
  const prevName = d.prevLabel || 'ช่วงก่อนหน้า';
  const prevWinTxt = d.prevWindow ? ' (' + d.prevWindow + ')' : '';

  /* --- 1. แถวเครื่องมือ (ตรวจ UI ข้อ C4) ---
   * ซ้าย = ช่วงเวลา → ตัวกรองของหน้า (เทียบกับช่วงไหน) → ขวาสุด = ปุ่มดาวน์โหลดปุ่มเดียว (CSV / Excel)
   * หัวข้อ "ภาพรวมยอดขาย" เดิมซ้ำกับชื่อหน้าบนหัวเว็บจึงเอาออก · ปุ่ม ⟳ เอาออก (หัวเว็บมีปุ่มรีเฟรชอยู่แล้ว)
   * บนมือถือ ปุ่มช่วงเวลา 7 ปุ่มยุบเป็นปุ่มเดียวเองจากตัวช่วยกลาง (rangeControlsHtml) */
  let html = '<div class="toolbar">' +
      '<div class="tb-range">' + rangeControlsHtml(state, 'sr') + '</div>' +
      '<div class="tb-filters">' +
        '<select class="input" id="sr-compare" aria-label="เปรียบเทียบกับ">' +
          COMPARE_OPTS.map(function (o) {
            return '<option value="' + o[0] + '"' + (state.compare === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
          }).join('') +
        '</select>' +
      '</div>' +
      '<div class="tb-actions">' + downloadMenuHtml('sr-dl', { excel: true }) + '</div>' +
    '</div>';
  // บรรทัด "ข้อมูลมาจากไหน/สดแค่ไหน" ใต้แถวเครื่องมือ — ตำแหน่งเดียวกันทุกหน้า
  // บอกหน้าต่างเทียบไว้ที่นี่ด้วย: ลูกศร ▲▼ ทุกกล่องบนหน้าเทียบกับช่วงนี้ (เดิมบอกแค่ในการ์ดกราฟรายชั่วโมง)
  const a0 = d.adCost;
  html += '<div class="data-asof">' + icon(ICON_FOR.time, { size: 14 }) +
    '<span>' + (rangeLabel ? esc(rangeLabel) + ' • ' : '') + 'ยอดขายจาก Pancake' +
      (a0 && a0.syncedAt ? ' • ค่าแอดจาก Meta อัปเดต ' + esc(relTime(a0.syncedAt)) : '') + '</span>' +
    (state.compare !== 'none' && d.prevLabel
      ? '<span>• ▲▼ เทียบกับ ' + esc(prevName + prevWinTxt) + '</span>'
      : '') +
  '</div>';

  /* --- 1.5 แจ้งเตือนยูนิตขาดทุน — อยู่บนสุดใต้แถวเครื่องมือ ทีมขอให้ "ขึ้นทันที" --- */
  html += lossAlertHtml_(d.unitAlerts);

  /* --- 2. KPI cards (2 ใบ — การ์ด "รายได้รวม" ถูกลบตามที่บอสสั่ง) --- */
  const closeRateBig = (k.closeRate === null || k.closeRate === undefined || isNaN(k.closeRate))
    ? dash()
    : pct2(k.closeRate) + '<span class="sr-big-unit"> ปิดการขาย</span>';

  // "1,429 (ยืนยันแล้ว 1,391)" — ตัวหลังคือตัวที่ Pancake นับ ให้บอสเทียบจอต่อจอได้
  // (กล่อง "ยืนยันแล้ว" แยกเดิมซ้ำกับบรรทัดนี้ จึงตัดกล่องทิ้ง — ตรวจ UI ข้อ B2)
  function confirmedSuffix(kk: any): string {
    if (kk.confirmedOrders === null || kk.confirmedOrders === undefined) return '';
    return '<span class="sr-big-sub"> • ยืนยันแล้ว ' + fmtNum(kk.confirmedOrders) + '</span>';
  }

  function closeRateTip(kk: any): string {
    if (kk.closeBase === null || kk.closeBase === undefined)
      return 'ยังไม่มีข้อมูลคนทักในช่วงที่เลือก';
    const bits = ['ออเดอร์ ' + fmtNum(kk.closeOrders || 0) + ' ÷ รวมคนทัก ' + fmtNum(kk.closeBase || 0) +
      ' (' + inqLabel_() + ' ' + fmtNum(kk.closeBaseInbox || 0) + ' + คอมเมนต์ ' + fmtNum(kk.closeBaseComment || 0) +
      ' จาก ' + srcName_() +
      ' ' + baseScope_() + ')' + adsCardNote_()];
    if (kk.closeUnitsNoData) {
      bits.push('ในตัวตั้งมีออเดอร์ ' + fmtNum(kk.closeOrdersNoData || 0) + ' ใบ จาก ' + fmtNum(kk.closeUnitsNoData) +
        ' แถวในตารางยูนิตที่ไม่มีคนทัก ' + baseScope_() + ' ในช่วงที่เลือก (%ปิด ในตารางเป็น —)' +
        ' — นับด้วยตามสเปก ผลรวมออเดอร์ทุกยูนิต');
    }
    // อีกฐานหนึ่งไว้เทียบเสมอ — ทีมจะได้เห็นว่าสองแหล่งห่างกันแค่ไหนโดยไม่ต้องเปิดอีกเว็บ
    const altBase = closeSrc_ === 'meta' ? kk.closePancakeBase : kk.closeMetaBase;
    const altRate = closeSrc_ === 'meta' ? kk.closeRatePancake : kk.closeRateMeta;
    if (altRate !== null && altRate !== undefined) {
      bits.push('ถ้าใช้ตัวเลขของ ' + srcOtherName_() + ' (' + fmtNum(altBase || 0) + ' คน) = ' + pct2(altRate));
    }
    return bits.join(' • ');
  }

  // แถบบอกช่องทางที่กำลังดู — default = Facebook จึงต้องบอกชัด ไม่ให้เข้าใจผิดว่าเป็นยอดรวมทุกช่องทาง
  if (state.channel) {
    html += '<div class="sr-chan-banner"' + tipAttrs({
      title: 'กำลังกรองช่องทาง',
      body: 'ยอดขาย / ออเดอร์ / %ปิด นับเฉพาะ ' + CH_LABELS[state.channel] +
        ' • ค่าแอด/ROAS เป็นของ Facebook เสมอ (แอดทั้งหมดอยู่บน Facebook) • คลิกช่องด้านล่าง (หรือ "ทั้งหมด") เพื่อเปลี่ยน',
    }) + '>' + icon(ICON_FOR.filter, { size: 14 }) + ' กำลังดูเฉพาะ <b>' + chLabelHtml_(state.channel) + '</b>' +
      '<span class="sr-chan-hint">— ยอดขาย/ออเดอร์/%ปิด นับเฉพาะช่องทางนี้ • เปลี่ยนได้ที่ช่องด้านล่าง</span></div>';
  }
  html += '<div class="sr-cards">' +
    '<div class="sr-card"' + tipAttrs({
      title: 'คำสั่งซื้อ',
      formula: 'คำสั่งซื้อ = นับออเดอร์ที่มีสินค้าจริง',
      body: 'ตัดออเดอร์เปล่าที่ Pancake สร้างให้ทุกแชทจากแอดทิ้งแล้ว • "ยืนยันแล้ว" = ออเดอร์ที่แอดมินกดยืนยัน = ตัวที่ Pancake นับเป็น "สร้างคำสั่งซื้อ"',
      src: 'ออเดอร์จริงใน Pancake',
    }) + '>' +
      '<div class="label">คำสั่งซื้อ</div>' +
      '<div class="big">' + fmtNum(k.orders || 0) + confirmedSuffix(k) + '</div>' +
      // โลโก้แทนชื่อช่องทาง (label:true ให้โปรแกรมอ่านจอยังอ่านว่า Facebook / LINE)
      '<div class="foot">' + brandIcon('facebook', { label: true }) + ' ' + THB(fb.revenue || 0) +
        ' · ' + brandIcon('line', { label: true }) + ' ' + THB(ln.revenue || 0) +
        // "ต้องตรวจ" กดได้ → เปิดตารางรายออเดอร์ (เดิมเป็นตัวเลขเฉยๆ ไม่รู้ว่าใบไหน)
        (Number(k.needCheck) > 0
          ? ' <button type="button" class="sr-needcheck" data-needcheck="range"' +
              ' title="คลิกดูรายออเดอร์ที่ยังไม่ยืนยัน / รอสินค้า (ยังไม่นับเป็นยอดขาย)">' +
              icon(ICON_FOR.alert, { size: 14 }) + ' ต้องตรวจ ' + fmtNum(k.needCheck) + '</button>'
          : ' ✓ ไม่มีค้างตรวจ') +
        trendChip(t.orders) +
      '</div>' +
    '</div>' +
    '<div class="sr-card"' + tipAttrs({
      title: '%ปิดการขาย',
      formula: '%ปิดการขาย = ออเดอร์ ÷ รวมคนทัก (' + srcParts_() + ' จาก ' + srcName_() + ')',
      body: closeRateTip(k),
      src: closeBaseSrcLine_() + ' + ออเดอร์จาก Pancake',
    }) + '>' +
      '<div class="label">%ปิดการขาย (ต่อรวมคนทัก)</div>' +
      '<div class="big">' + closeRateBig + '</div>' +
      '<div class="foot">ยอดขายจากแอด ' + THB(k.adRevenue || 0) +
        ' • เฉลี่ย ' + THB(k.avgOrder || 0) + '/ออเดอร์</div>' +
    '</div>' +
  '</div>';

  /* --- 3. channel boxes (คลิกเพื่อกรอง — server-side) ---
   * กล่อง "ยอดขายรวม (เพจ+ไลน์) / ยอดขายเพจ / ยอดขายไลน์" เดิมซ้ำกับ 3 กล่องนี้ (ตรวจ UI ข้อ B2)
   * การแยกเพจ+ไลน์ ย้ายมาอยู่ในกรอบลอยของกล่อง "ทั้งหมด" — ถ้ามีช่องทางอื่นนอกจาก Facebook/LINE จะบอกส่วนต่างด้วย */
  const sb = d.salesBreak || { total: 0, fb: 0, line: 0 };
  const otherRev = Math.round((Number((ch.all || {}).revenue) || 0) - (Number(sb.total) || 0));
  const allTip: TipSpec = {
    title: 'ยอดขายทุกช่องทาง', formula: 'ยอดขาย = เฉพาะออเดอร์ที่ยืนยันแล้ว',
    body: 'เพจ Facebook ' + THB(sb.fb || 0) + ' + ไลน์ ' + THB(sb.line || 0) + ' = ' + THB(sb.total || 0) +
      (otherRev > 0 ? ' • ช่องทางอื่น ' + THB(otherRev) : '') + ' • คลิกเพื่อดูทุกช่องทาง',
    src: 'ออเดอร์จริงใน Pancake (ยืนยันแล้ว)',
  };
  html += '<div class="sr-channels">' +
    chBoxHtml('', ch.all, allTip) +
    chBoxHtml('facebook', fb) +
    chBoxHtml('line', ln) +
  '</div>';

  /* --- 4. กล่องตัวเลขรอง 2 กลุ่มมีหัวข้อ (ตรวจ UI ข้อ B2) ---
   * ตัดกล่องที่ซ้ำกับชั้นบนแล้ว: ยอดขายรวม/เพจ/ไลน์ (= กล่องช่องทาง), ออเดอร์ + ยืนยันแล้ว (= การ์ดคำสั่งซื้อ),
   * %ปิดการขาย (= การ์ด %ปิด) — สูตรของกล่องที่ตัดยังอยู่ในกรอบลอยของการ์ดชั้นบนครบ */
  const rr = d.returning;
  const retBox = rr
    ? boxHtml_('returning', 'ลูกค้าเก่า (95 วัน)', fmtNum(rr.returning), {
        title: 'ลูกค้าเก่า (95 วัน)',
        body: 'ลูกค้าในช่วงที่เลือกที่เคยซื้อภายใน 95 วันก่อนหน้า — ' + fmtNum(rr.returning) + ' จาก ' + fmtNum(rr.total) + ' คน',
      }, rr.pct !== null && rr.pct !== undefined ? pct1(rr.pct) + ' ของลูกค้า' : '')
    : boxHtml_('returning', 'ลูกค้าเก่า (95 วัน)', dash(), NOT_READY_TIP);
  const custBoxes =
    boxHtml_('customers', 'ลูกค้า', fmtNum(k.customers || 0), {
      title: 'ลูกค้า', formula: 'ลูกค้า = นับลูกค้าไม่ซ้ำคน',
      body: 'จำนวนลูกค้าที่มีออเดอร์ในช่วงนี้ (คนเดียวสั่งหลายครั้งนับ 1)' }) +
    boxHtml_('perBill', 'เฉลี่ยต่อออเดอร์', THB(k.avgOrder || 0), {
      title: 'เฉลี่ยต่อออเดอร์', formula: 'เฉลี่ยต่อออเดอร์ = ยอดขายยืนยันแล้ว ÷ ออเดอร์ยืนยันแล้ว',
      body: 'มูลค่าเฉลี่ยต่อ 1 ออเดอร์ที่ปิดการขายแล้ว' }) +
    boxHtml_('inquiries', 'รวมคนทัก', k.closeBase === null || k.closeBase === undefined ? dash() : fmtNum(k.closeBase), {
      title: 'รวมคนทัก', formula: 'รวมคนทัก = ' + srcParts_() + ' จาก ' + srcName_() + ' (' + baseScope_().replace('ของ', '') + ')',
      body: (state.channel === 'line'
          ? 'ตัวหารของ %ปิดการขาย (เพจ LINE ไม่มีค่าแอด จึงไม่มีค่าทัก)'
          : 'ตัวหารของ %ปิดการขายและค่าทัก') +
        ' — ' + inqLabel_() + ' ' + fmtNum(k.closeBaseInbox || 0) + ' + คอมเมนต์ ' + fmtNum(k.closeBaseComment || 0) +
        (state.channel === 'line' ? ''
          : ' • ตัวเลขของ ' + srcOtherName_() + ' = ' +
            fmtNum((closeSrc_ === 'meta' ? k.closePancakeBase : k.closeMetaBase) || 0)) +
        ' • ลูกค้าที่คุยทั้งหมด ' + fmtNum(k.engTotal || 0),
      src: closeSrc_ === 'meta' ? 'Meta (ทัก + คอมเมนต์)' : 'สถิติลูกค้าของ Pancake' }) +
    boxHtml_('newInbox', 'อินบ็อกซ์ใหม่',
      k.closeNewInbox === null || k.closeNewInbox === undefined ? fmtNum(k.newConvs || 0) : fmtNum(k.closeNewInbox), {
      title: 'อินบ็อกซ์ใหม่', formula: 'อินบ็อกซ์ใหม่ = ลูกค้าที่เปิดแชทอินบ็อกซ์ใหม่ในช่วงนี้',
      body: 'นับทุกเพจของช่องทางที่เลือก (แท็บ “ทั้งหมด” รวมเพจ LINE ด้วย)' +
        ' จึงอาจมากกว่าอินบ็อกซ์ใหม่ใน “รวมคนทัก” ซึ่งนับเฉพาะ' + baseScope_().replace('ของ', ''),
      src: 'สถิติลูกค้าของ Pancake' }) +
    retBox;
  const adBoxes =
    adSpendBox_(d) +
    roasVatBox_(d) +   // ชิดกล่องค่าแอด (ทีมขายสั่ง 8 ต.ค. 69) — ทุกขนาดจออยู่แถวเดียวกับค่าแอด
    roasPosBox_(d, 'new') +
    roasPosBox_(d, 'all') +
    roasMetaBox_(d) +
    adCloseBox_(d);
  html += metaLagBanner_(d);
  html += '<div class="sr-groups">' +
    '<section class="sr-group">' +
      '<h3 class="sr-group-title">ลูกค้าและแชท' + infoTip(
        'รวมคนทัก = ' + srcParts_() + ' ' + baseScope_() + ' จาก ' + srcName_() +
        ' • รวมคนทักเป็นตัวหารของ %ปิดการขายและค่าทัก' +
        ' • อินบ็อกซ์ใหม่นับทุกเพจของช่องทางที่เลือก จึงอาจมากกว่าส่วนที่อยู่ในรวมคนทัก' +
        ' • ชี้หรือแตะที่กล่องเพื่อดูตัวเลขที่ใช้คิด', 'ลูกค้าและแชท') + '</h3>' +
      '<div class="stat-boxes sr-gboxes">' + custBoxes + '</div>' +
    '</section>' +
    '<section class="sr-group">' +
      '<h3 class="sr-group-title">โฆษณา' + infoTip(
        'ค่าแอดและ ROAS เป็นของเพจ Facebook เสมอ (แอดทั้งหมดอยู่บน Facebook) ไม่เปลี่ยนตามช่องทางที่เลือก' +
        ' • ROAS ใหม่ = ยอดขายเฉพาะเพจที่ยิงแอด ÷ ค่าแอด' +
        ' • ROAS รวม = ยอดขาย Facebook ทั้งหมด ÷ ค่าแอด' +
        ' • ROAS รวม VAT = ยอดขาย Facebook ทั้งหมด ÷ ค่าแอดรวม VAT (เงินที่จ่าย Meta จริง)' +
        ' • ROAS จาก Meta = ยอดซื้อที่ Meta นับ ÷ ค่าแอด' +
        ' • สี ROAS: เขียว มากกว่า ' + SALES_ROAS_GOOD + ' · ส้ม ' + SALES_ROAS_WARN + '–' + SALES_ROAS_GOOD + ' · แดง ต่ำกว่า ' + SALES_ROAS_WARN + ' (เกณฑ์ทีมขาย)' +
        ' • ชี้หรือแตะที่กล่องเพื่อดูตัวเลขที่ใช้คิด', 'โฆษณา') + '</h3>' +
      '<div class="stat-boxes sr-gboxes sr-gb6">' + adBoxes + '</div>' +
    '</section>' +
  '</div>';

  /* --- 5. main: กราฟรายชั่วโมง + ข้อมูลธุรกิจวันนี้ --- */
  html += '<div class="sr-main">' +
    '<div class="card">' +
      '<h3>ยอดขายรายชั่วโมง</h3>' +
      '<div class="card-sub">' + esc(rangeLabel) + '</div>' +
      // ชื่อเส้นประในทูลทิป = ชื่อหน้าต่างเทียบจริง (เดิมต้องตัดสตริงแทรก data-prevlabel เอง — ตอนนี้ตัวกราฟรับ prevLabel แล้ว)
      svgHourlyLine(hourly, hourlyPrev, { prevLabel: prevName }) +
      '<div class="sr-legend">' + chartKey('line', 'ช่วงที่เลือก') +
        (hourlyPrev ? chartKey('dash', prevName + prevWinTxt) : '') +
        '<span>ชี้หรือแตะที่จุดบนเส้นเพื่อดูยอดแต่ละชั่วโมง</span>' +
      '</div>' +
    '</div>' +
    // การ์ด "ธุรกิจวันนี้ LIVE" — ตั้งใจให้เป็นยอดสดที่ไม่ขึ้นกับตัวกรอง (ตรวจ UI ข้อ B2: ไม่แตะ)
    // ย้ายแค่ style="" ไปเป็นคลาสใน app/styles/pw-sales.css หน้าตาเท่าเดิม
    '<div class="card sr-live">' +
      '<div class="sr-live-head">' +
        '<h3>ธุรกิจวันนี้</h3>' +
        '<span class="badge live-now">LIVE วันนี้</span>' +
      '</div>' +
      '<div class="card-sub">ตัวเลขจริงของ<b>วันนี้</b>แบบเรียลไทม์ — <b>ไม่ขึ้นกับตัวกรองวันที่ด้านบน</b></div>' +
      '<div class="sr-live-big"><span class="sr-green">' + THB(today.revenue || 0) + '</span></div>' +
      '<div class="sr-live-sub">' + fmtNum(today.orders || 0) + ' ออเดอร์วันนี้</div>' +
      miniBars(todayHourly) +
      '<div class="sr-today-row"><span>' + chLabelHtml_('facebook') + '</span><b>' + THB(today.fb || 0) + '</b></div>' +
      '<div class="sr-today-row"><span>' + chLabelHtml_('line') + '</span><b>' + THB(today.line || 0) + '</b></div>' +
      '<div class="sr-today-row"><span>ลูกค้าใหม่</span><b>' + fmtNum(today.newCust || 0) + ' คน</b></div>' +
      '<div class="sr-today-row"><span>ออเดอร์ที่ต้องตรวจ</span>' +
        (Number(today.needCheck) > 0
          ? '<button type="button" class="sr-needcheck" data-needcheck="today"' +
            ' title="คลิกดูรายออเดอร์ที่ยังไม่ยืนยัน / รอสินค้า (ยังไม่นับเป็นยอดขาย)">' + fmtNum(today.needCheck) + '</button>'
          : '<b>0</b>') +
      '</div>' +
      waitingRowHtml(d) +
    '</div>' +
  '</div>';

  /* --- 5.5 สินค้าขายดี / ยอดขายตามยูนิต (ตามช่องทางที่กรองอยู่) --- */
  const topCh = d.top ? (state.channel ? d.top[state.channel] : d.top.all) : null;
  if (topCh) {
    const prodRows = (topCh.products || []).map(function (p: any) {
      return {
        label: p.name,
        value: p.value || p.qty,
        display: p.value ? THB(p.value) : fmtNum(p.qty) + ' ชิ้น',
        attr: 'data-drill-prod="' + esc(p.name) + '" title="คลิกดูว่าขายได้เพจไหนบ้าง"',
      };
    });
    // การ์ดขวา = ยอดขายจัดกลุ่มตามยูนิต (U/สินค้า) — เหมือนที่ทีมแอดจัด (แผนที่ในหน้าจับคู่ยูนิต)
    // เป็นตารางไม่ใช่กราฟแท่ง เพราะทีมต้องเทียบ ยอด/ค่าแอด/ROAS/ค่าทัก/%ปิด พร้อมกันในบรรทัดเดียว
    const units = (topCh.units || []);
    const anyTarget = units.some(function (u: any) { return u.target > 0; });
    const showAttain = !state.channel && anyTarget;
    const sheetId = d.unitGoal && d.unitGoal.sheetId ? String(d.unitGoal.sheetId) : '';
    const pageCount = (topCh.pagesFull || []).length;
    // ป้ายหัวการ์ดต้องตรงกับของที่โชว์จริง — API ตัดมาให้สูงสุด 10 อยู่แล้ว จำนวนที่เห็นคือทั้งหมดที่ขายได้จริง
    const prodN = prodRows.length;
    const prodTotal = (topCh.products || []).reduce(function (a: number, p: any) { return a + (p.value || 0); }, 0);
    html += '<div class="sr-split">' +
      '<div class="card">' +
        '<div class="card-head">' +
          '<h3>สินค้าขายดี' + (prodN ? ' ' + fmtNum(prodN) + ' อันดับแรก' : '') + infoTip(
            'มูลค่า = ราคาขาย × จำนวน • ยังไม่หักส่วนลดท้ายบิล (ยอดขายจริงดูที่ระดับออเดอร์)' +
            ' • คลิกสินค้าเพื่อดูว่าขายได้จากเพจไหน', 'สินค้าขายดี') + '</h3>' +
          '<div class="card-actions"><button type="button" class="btn-mini" id="sr-drill">' +
            icon(ICON_FOR.search) + 'ดูรายละเอียด</button></div>' +
        '</div>' +
        '<div class="card-sub">' + esc(rangeLabel) + ' • ' + chLabelHtml_(state.channel) + ' • คลิกสินค้าเพื่อดูรายเพจ</div>' +
        (prodN
          // ≥6 รายการค่อยแตกเป็น 2 คอลัมน์ — น้อยกว่านั้นเรียงเดี่ยวอ่านเทียบกันง่ายกว่า
          ? '<div class="hbar-wide' + (prodN >= 6 ? ' hbar-cols' : '') + '">' + hbarRows(prodRows) + '</div>'
          : stateHtml('nodata', { title: 'ยังไม่มีข้อมูลสินค้าในช่วงนี้' })) +
        (prodTotal > 0
          ? '<div class="hbar-foot"><span>รวม ' + fmtNum(prodN) + ' รายการ</span><b>' + THB(prodTotal) + '</b></div>'
          : '') +
      '</div>' +
      '<div class="card">' +
        '<div class="card-head">' +
          '<h3>ยอดขายตามยูนิต (สินค้า)' + infoTip(unitCardTip_(d, anyTarget), 'ยอดขายตามยูนิต') + '</h3>' +
          '<div class="card-actions">' +
            // เป้าย้ายไปอยู่ชีท KPI ที่เดียว (พีสั่ง 2026-09-14) — เดิมเป็นปุ่มกรอกเป้าบนเว็บ ซึ่งไม่มีใครกรอก
            // และทำให้มีเป้า 2 ที่ไม่ตรงกัน
            (sheetId
              ? '<a class="btn-mini" href="https://docs.google.com/spreadsheets/d/' + esc(sheetId) + '"' +
                ' target="_blank" rel="noopener noreferrer"' +
                ' title="เป้ายอดขายแก้ที่แท็บ เป้ายอดขาย • เป้าเปอร์บิลแก้ที่แท็บ data — หน้าเว็บตามภายใน 1 ชั่วโมง">' +
                icon(ICON_FOR.open) + 'แก้เป้าในชีท KPI</a>'
              : '') +
            // ทางเข้าที่ 2 ของโมดัลตั้งค่ายูนิต — อีกปุ่มอยู่บนการ์ดยูนิตขาดทุน ซึ่งหายไปตอนไม่มียูนิตขาดทุน
            // (พอทีมทำกำไรครบทุกยูนิตจะแก้หมายเหตุไม่ได้เลย ซึ่งกลับหัวกลับหาง)
            '<button type="button" class="btn-mini" id="sr-unitcfg" title="จุดคุ้มทุน + หมายเหตุยูนิต เช่น รอรีแบรนด์">' +
              icon(ICON_FOR.settings) + 'ตั้งค่ายูนิต</button>' +
            (pageCount > 0 ? '<button type="button" class="btn-mini" id="sr-allpages">' + icon('list') + 'ดูทุกเพจ (' + fmtNum(pageCount) + ')</button>' : '') +
          '</div>' +
        '</div>' +
        // หัวการ์ดเหลือบรรทัดเดียว (ตรวจ UI ข้อ D3) — สูตรทุกคอลัมน์ย้ายไปอยู่ในปุ่ม ⓘ ข้างหัวข้อ
        // ข้อเท็จจริงที่ทำให้ตัวเลขทั้งตารางเปลี่ยนความหมาย (คนทักถอยไปใช้ Pancake / เป้าอยู่แท็บอื่น) ยังอยู่บนบรรทัดนี้
        '<div class="card-sub">' + esc(rangeLabel) + ' • ' + chLabelHtml_(state.channel) +
          (closeSrc_ !== 'meta' && state.channel !== 'line'
            ? ' • <span class="tx-warn">' + icon(ICON_FOR.alert, { size: 14 }) + '</span> ช่วงนี้คนทักใช้ตัวเลข Pancake (Meta ยังไม่ครบ)'
            : '') +
          (d.metaLag && state.channel !== 'line'
            ? ' • <span class="tx-warn">' + icon(ICON_FOR.alert, { size: 14 }) + '</span> Meta ส่งค่าแอด' + esc(lagDays_(d.metaLag)) + 'ช้า ROAS อาจสูงกว่าจริง'
            : '') +
          (state.channel && d.unitGoal ? ' • เป้าดูได้ที่แท็บ “ทั้งหมด”' : '') +
          ' • คลิกยูนิตเพื่อดูรายเพจ</div>' +
        noUnitAdsBanner_(d) +
        (units.length
          ? unitLegend_(d, showAttain) + unitTableHtml_(units, showAttain)
          : stateHtml('nodata', { title: 'ยังไม่มีออเดอร์ในช่วงนี้' })) +
      '</div>' +
    '</div>';
  }

  /* --- 5.6 ยอดขายรายวัน (แถว = วัน, คอลัมน์ = ยูนิต) --- */
  html += dailySalesCard_(d, rangeLabel);

  /* --- 6. bottom: แหล่งที่มา + แจ้งเตือน --- */
  const srcRows = sources.map(function (s: any) {
    const st = s.status || {};
    return '<tr>' +
      // ชื่อช่องทางจาก server มีอีโมจินำหน้า — Facebook/LINE ใช้โลโก้จริงแทน ช่องทางอื่นตัดอีโมจิทิ้ง
      '<td>' + (s.key === 'facebook' || s.key === 'line' ? chLabelHtml_(s.key) : esc(stripEmoji_(s.label))) + '</td>' +
      '<td class="num">' + THB(s.revenue || 0) + '</td>' +
      '<td class="num">' + fmtNum(s.orders || 0) + '</td>' +
      '<td class="num">' + fmtNum(s.customers || 0) + '</td>' +
      '<td class="num">' + (s.closeRate === null || s.closeRate === undefined ? dash() : pct2(s.closeRate)) + '</td>' +
      '<td>' + statusPill(SRC_PILL[String(st.cls || 'neutral')] || 'muted', esc(stripEmoji_(st.label) || '—')) + '</td>' +
    '</tr>';
  }).join('');

  // สถานะออเดอร์ = ข้อมูลเฉยๆ (เทา) · ยกเลิก/ตีกลับ = เฝ้าดู (ส้ม) — ไม่ใช่เรื่องที่ต้องแก้วันนี้ จึงไม่ใช้แดง (ตรวจ UI ข้อ B3)
  const statusPills = (d.statusBreakdown || []).map(function (b: any) {
    const nm = String(b.name || '');
    const warn = nm.indexOf('ยกเลิก') >= 0 || nm.indexOf('ตีกลับ') >= 0;
    return statusPill(warn ? 'warn' : 'muted', esc(nm) + ' ' + fmtNum(b.count || 0));
  }).join('');

  let alertsHtml;
  if (!alerts.length) {
    alertsHtml = '<div class="empty-note">วันนี้ไม่มีอะไรต้องตรวจเป็นพิเศษ</div>';
  } else {
    alertsHtml = '<div class="alert-list">' + alerts.map(function (a: any) {
      const lv = (a.level === 'red' || a.level === 'orange' || a.level === 'yellow' || a.level === 'green')
        ? a.level : 'yellow';
      return '<div class="alert-row lv-' + lv + '">' +
        '<div class="alert-icon">' + alertIconHtml_(a.icon) + '</div>' +
        '<div class="alert-body">' +
          '<div class="alert-title">' + esc(stripEmoji_(a.title)) + '</div>' +
          '<div class="alert-reason">' + esc(a.reason) + '</div>' +
          // drill = เปิด modal ในหน้าเดิม (แจ้งเตือนออเดอร์รอตรวจเคยชี้ view:'sales' = หน้าเดียวกัน กดแล้วไม่เกิดอะไร)
          // ปุ่มที่ซ้ำทุกแถว = ปุ่มแบบข้อความ (ตรวจ UI ข้อ C2)
          (a.drill === 'needcheck'
            ? '<div class="sr-alert-act"><button type="button" class="btn-mini btn-text" data-needcheck="today">ดูรายละเอียด →</button></div>'
            : a.view && VIEW_META[a.view]
              ? '<div class="sr-alert-act"><button type="button" class="btn-mini btn-text" data-goview="' + esc(a.view) + '">ดูรายละเอียด →</button></div>'
              : '') +
        '</div>' +
      '</div>';
    }).join('') + '</div>';
  }

  html += '<div class="sr-bottom">' +
    '<div class="card">' +
      '<h3>แหล่งที่มาของคำสั่งซื้อ</h3>' +
      '<div class="card-sub">ยอดขาย ออเดอร์ และสถานะของแต่ละช่องทาง</div>' +
      (sources.length
        ? '<div class="table-scroll"><table class="tbl"><thead><tr>' +
            '<th>แหล่งที่มา</th><th class="num">ยอดขาย</th><th class="num">ออเดอร์</th><th class="num">ลูกค้า</th>' +
            '<th class="num">%ปิด</th><th>สถานะ</th>' +
          '</tr></thead><tbody>' + srcRows + '</tbody></table></div>'
        : stateHtml('nodata', { title: 'ยังไม่มีคำสั่งซื้อในช่วงนี้' })) +
      (statusPills ? '<div class="pill-grid sr-pills">' + statusPills + '</div>' : '') +
      cancelSummary_(d.cancels) +
      returnSummary_(d.returns) +
    '</div>' +
    '<div class="card">' +
      '<h3>สิ่งที่ควรตรวจวันนี้</h3>' +
      '<div class="card-sub">แจ้งเตือนจากตัวเลขจริง (สูงสุด 3 รายการ)</div>' +
      alertsHtml +
    '</div>' +
  '</div>';

  lastContainer = container;
  container.innerHTML = html;
  bindEvents(container);
}

/* ---------------- ตารางยอดขายตามยูนิต ---------------- */

/** คำอธิบายสูตรทุกคอลัมน์ของตารางยูนิต (ปุ่ม ⓘ ข้างหัวการ์ด) — เดิมเป็นย่อหน้า 5 บรรทัดใต้หัวการ์ด (ตรวจ UI ข้อ D3)
 *  " • " = ขึ้นบรรทัดใหม่ · บรรทัดที่มี "=" แสดงเป็นสูตร */
function unitCardTip_(d: SalesData, anyTarget: boolean): string {
  const parts: string[] = [];
  if (state.channel === 'line') parts.push('เพจ LINE ไม่มีค่าแอด จึงไม่มีค่าทัก');
  else parts.push('ค่าแอดจริงจาก Meta', 'ค่าทัก = ค่าแอด ÷ คนทัก');
  parts.push('%ปิด = ออเดอร์ ÷ คนทัก');
  parts.push('คนทัก = ' + srcParts_() + ' ' + baseScope_() + ' จาก ' + srcName_());
  const note = adsCardNote_().replace(/^\s*—\s*/, '');
  if (note) parts.push(note);
  parts.push('เปอร์บิล = ยอดขาย ÷ จำนวนออเดอร์');
  if (d.unitGoal) {
    if (state.channel) {
      parts.push('เป้าและ %บรรลุ ดูได้ที่แท็บ “ทั้งหมด” (เป้าในชีทเป็นยอดรวมทุกช่องทาง)');
    } else if (anyTarget) {
      parts.push('เป้า = เป้ารายเดือนในชีท KPI ÷ จำนวนวันในเดือน × จำนวนวันที่เลือก');
      parts.push('%บรรลุ = ยอดขาย ÷ เป้า');
      if (d.unitGoal.rangeEndsToday) {
        parts.push('ช่วงนี้รวมวันนี้ซึ่งยังไม่จบวัน แต่นับเป้าวันนี้เต็มวัน %บรรลุ จึงต่ำกว่าตอนจบวัน');
      }
    }
  }
  parts.push('แถวล่างสุด = รวมทั้งตาราง (ROAS = ยอดขายรวม ÷ ค่าแอดรวม)');
  parts.push('กดหัวคอลัมน์เพื่อเรียง • คลิกยูนิตเพื่อดูรายเพจ + ยอดรายสัปดาห์');
  return parts.join(' • ');
}

/** บรรทัดอธิบายสีใต้หัวการ์ดยูนิต (ตรวจ UI ข้อ E3) — ทุกคอลัมน์ที่ระบายสีใช้เกณฑ์จาก lib/ui/color-rules.ts */
function unitLegend_(d: SalesData, showAttain: boolean): string {
  const closeT = (d.unitGoal && d.unitGoal.closeTarget) || 40;
  // เส้น "ใกล้เกณฑ์" ของ %ปิด = สัดส่วน 33/40 ของเป้า — ตัวเลขเดียวกับ closeRateKind ใน color-rules.ts
  const closeWarn = Math.round(closeT * 33 / 40 * 100) / 100;
  return '<div class="color-legend">' +
    '<span class="lg lg-good">ถึงเกณฑ์</span><span class="lg lg-warn">ใกล้เกณฑ์</span><span class="lg lg-bad">ต่ำกว่าเกณฑ์</span>' +
    '<span>%ปิด: เกณฑ์ ' + closeT + '% (ใกล้ = ' + closeWarn + '% ขึ้นไป) · เปอร์บิล' + (showAttain ? ' และ %บรรลุ' : '') +
      ': เทียบเป้า (ใกล้ = 80–99%) · ROAS: เขียว มากกว่า ' + SALES_ROAS_GOOD + ' · ส้ม ' + SALES_ROAS_WARN + '–' + SALES_ROAS_GOOD +
      ' · แดง ต่ำกว่า ' + SALES_ROAS_WARN +
      (state.channel === 'line' ? '' : ' · ค่าทัก: เขียว ไม่เกิน ฿' + COST_PER_CHAT_GOOD + ' · ส้ม เกิน ฿' + COST_PER_CHAT_GOOD + ' ถึง ฿' + COST_PER_CHAT_WARN +
        ' · แดง เกิน ฿' + COST_PER_CHAT_WARN) +
      (showAttain && d.unitGoal && d.unitGoal.rangeEndsToday ? ' · %บรรลุ รวมวันนี้ที่ยังไม่จบวัน' : '') + '</span>' +
  '</div>';
}

/**
 * ตารางยอดขายตามยูนิต — กดหัวคอลัมน์เพื่อเรียง (makeSortable ใน bindEvents) + แถวรวมตัวหนาท้ายตาราง (ตรวจ UI ข้อ G2)
 * แถว "ยังไม่จัดกลุ่ม" ค้างไว้ล่างสุด (data-sort-fixed) — เป็นถังรวมเพจที่ยังไม่จับคู่ ไม่ใช่ยูนิตจริงที่ควรติดอันดับ
 * หัวตารางค้างใต้แถบบนตอนเลื่อน (.tbl-sticky) เมื่อยาวเกิน 15 แถว — ช่วงจอที่ใช้ได้ดูใน app/styles/pw-sales.css
 */
function unitTableHtml_(units: any[], showAttain: boolean): string {
  const rows = units.map(function (u: any) {
    const label = (u.mapped
      ? esc(u.product || u.u) + (u.u ? ' <span class="chip">' + esc(u.u) + '</span>' : '')
      : UNMAPPED_HTML) + noteChip_(u.note);
    // ยูนิตลาว: orders รวมใบกีบแล้ว → เปอร์บิลบาทต้องหารเฉพาะใบบาท · ขายกีบล้วน = เปอร์บิลเป็นกีบ (ไม่ระบายสี เกณฑ์เป็นบาท)
    const lak = u.lak || null;
    const lakOnly = !!lak && !(Number(u.revenue) > 0);
    const pb = lakOnly ? null : perBill_(u.revenue, lak ? u.orders - lak.orders : u.orders);
    const pbLak = lakOnly ? perBill_(lak.revenue, lak.orders) : null;
    const closeK: ColorKind = u.closeTarget ? closeRateKind(u.closeRate, u.closeTarget) : 'none';
    const pbK: ColorKind = u.perBillTarget && pb !== null ? attainKind(pb, u.perBillTarget) : 'none';
    return '<tr class="clickable' + (u.mapped ? '' : ' sr-unmapped') + '" data-drill-unit="' + esc(u.key) + '"' +
      (u.mapped ? '' : ' data-sort-fixed') +
      ' title="คลิกดูรายเพจ + ยอดรายสัปดาห์ของยูนิตนี้">' +
      '<td data-sort="' + esc(u.mapped ? String(u.product || u.u || '') : '') + '">' + label + '</td>' +
      (lak
        // เรียงตามยอดที่แปลงเป็นบาท ให้อยู่ถูกที่เมื่อเทียบกับยูนิตอื่น
        ? '<td class="num" data-sort="' + sv_((Number(u.revenue) || 0) + (Number(lak.thb) || 0)) + '" title="' + esc(laosFxNote_()) + '">' +
            (lakOnly ? '' : THB(u.revenue) + '<br>') + LAK_(lak.revenue) +
            (lak.thb === null ? '' : '<span class="sr-fx-sub">≈ ' + THB(lak.thb) + '</span>') + '</td>'
        : '<td class="num" data-sort="' + sv_(u.revenue) + '">' + THB(u.revenue) + '</td>') +
      '<td class="num" data-sort="' + sv_(u.share) + '">' + (u.share === null || u.share === undefined ? dash() : pct1(u.share)) + '</td>' +
      '<td class="num" data-sort="' + (u.spend ? sv_(u.spend) : '') + '">' + (u.spend ? THB(u.spend) : dash()) + '</td>' +
      '<td class="num" data-sort="' + sv_(u.roas) + '">' + (u.roas === null || u.roas === undefined ? dash() : tintVal(roasFmt(u.roas), salesRoasKind(u.roas))) + '</td>' +
      '<td class="num" data-sort="' + sv_(u.costPerMsg) + '" title="' + esc(costTip_(u)) + '">' +
        (u.costPerMsg === null || u.costPerMsg === undefined ? dash() : tintVal(thb2_(u.costPerMsg), costPerChatKind(u.costPerMsg))) + '</td>' +
      // คนทัก | ออเดอร์ = ตัวหาร | ตัวตั้งของ %ปิด แยกคนละคอลัมน์ (ทีมขายขอ 20 ธ.ค. 69 — เดิมรวมช่องเดียว "คนทัก/ปิดได้" อ่านยาก)
      '<td class="num" data-sort="' + sv_(u.closeBase) + '" title="' + esc(baseTip_(u)) + '">' +
        (u.closeBase === null || u.closeBase === undefined ? dash() : fmtNum(u.closeBase)) + '</td>' +
      '<td class="num" data-sort="' + sv_(u.orders) + '" title="' + esc(ordersTip_(u)) + '">' + fmtNum(u.orders || 0) + '</td>' +
      '<td class="num" data-sort="' + sv_(u.closeRate) + '" title="' + esc(closeTip_(u)) + '">' +
        (u.closeRate === null || u.closeRate === undefined ? dash() : tintVal(pct2(u.closeRate), closeK)) + '</td>' +
      (pbLak !== null
        ? '<td class="num" data-sort="' + sv_(lak.thb && lak.orders ? lak.thb / lak.orders : null) + '" title="เปอร์บิลเงินกีบ = ยอดกีบ ÷ ออเดอร์ร้านลาว (ไม่ระบายสี — เกณฑ์ราคาเซ็ตเป็นบาท)">' +
            LAK_(pbLak) + '</td>'
        : '<td class="num" data-sort="' + sv_(pb) + '" title="' + esc(perBillTip_(u)) + '">' +
            (pb === null ? dash() : tintVal(THB(pb), pbK)) + '</td>') +
      '<td class="num" data-sort="' + sv_(u.target) + '" title="' + esc(targetTip_(u)) + '">' + (u.target ? THB(u.target) : dash()) + '</td>' +
      '<td class="num" data-sort="' + sv_(u.attain) + '" title="' + esc(targetTip_(u)) + '">' + attainBarHtml_(u) + '</td>' +
      '</tr>';
  }).join('');

  // แถวรวม: ยอดขาย / ค่าแอด / ROAS รวม · เป้ารวม / %บรรลุรวม — คิดจากแถวในตารางนี้เท่านั้น (สูตรเดียวกับรายยูนิต)
  //  ROAS รวม = ยอดขายรวม ÷ ค่าแอดรวม (ค่าแอดแบบไม่ปัด เหมือนที่ API ใช้คิด ROAS รายยูนิต)
  //  %บรรลุรวม = ยอดของ "วันที่มีเป้า" รวม ÷ เป้ารวม — ยอดวันที่มีเป้าของแต่ละยูนิตถอดจาก attain × target
  //  (ยูนิตที่เป้ามีไม่ครบทุกวัน API นับ %บรรลุ เฉพาะยอดวันที่มีเป้า — รวมด้วยวิธีเดียวกัน ตัวเลขจึงไม่ขัดกับรายแถว)
  let totRev = 0, totSpendExact = 0, totTarget = 0, totGoalRev = 0;
  units.forEach(function (u: any) {
    totRev += Number(u.revenue) || 0;
    totSpendExact += Number(u.spendExact === null || u.spendExact === undefined ? u.spend : u.spendExact) || 0;
    if (Number(u.target) > 0 && u.attain !== null && u.attain !== undefined) {
      totTarget += Number(u.target);
      totGoalRev += Number(u.attain) * Number(u.target) / 100;
    }
  });
  const totRoas = totSpendExact > 0 ? Math.round((totRev / totSpendExact) * 100) / 100 : null;
  // แท็บ "ทั้งหมด" ยอดขายในตารางรวม LINE ด้วย → คนละนิยามกับกล่อง "ROAS รวม" ด้านบน (คิดเฉพาะยอด Facebook)
  const hasLak = units.some(function (u: any) { return !!u.lak; });
  const roasTotTip = 'ROAS รวมทั้งตาราง = ยอดขายรวมในตาราง ÷ ค่าแอดรวม' +
    (!state.channel ? ' • แท็บทั้งหมดนับยอด LINE ด้วย จึงต่างจากกล่อง "ROAS รวม" ด้านบนที่คิดเฉพาะยอด Facebook' : '') +
    (hasLak ? ' • ยอดขายรวมเป็นบาทล้วน ไม่รวมยอดเงินกีบของยูนิตลาว แต่ค่าแอดของยูนิตนั้นรวมอยู่' : '');
  const totAttain = showAttain && totTarget > 0 ? Math.round((totGoalRev / totTarget) * 1000) / 10 : null;
  const totalRow = '<tr class="tbl-total">' +
    '<td>รวม</td>' +  // คำเดียวพอ: แถวนี้มีพื้นและตัวหนาของตัวเองแล้ว ("รวมทั้งตาราง" ขึ้น 2 บรรทัดในคอลัมน์ที่ตรึงบนมือถือ)
    '<td class="num">' + THB(totRev) + '</td>' +
    '<td></td>' +
    // ค่าแอดรวมจากค่าไม่ปัด แล้วปัดครั้งเดียว — รวมค่าที่ปัดรายยูนิตแล้วคลาดจากกล่อง "ค่าแอด" ด้านบนหลักบาท
    '<td class="num">' + (totSpendExact ? THB(totSpendExact) : dash()) + '</td>' +
    '<td class="num" title="' + esc(roasTotTip) + '">' +
      (totRoas === null ? dash() : tintVal(roasFmt(totRoas), salesRoasKind(totRoas))) + '</td>' +
    '<td></td><td></td><td></td><td></td><td></td>' +
    '<td class="num">' + (showAttain && totTarget > 0 ? THB(totTarget) : '') + '</td>' +
    '<td class="num" title="%บรรลุรวม = ยอดขายรวม (เฉพาะวันที่มีเป้า) ÷ เป้ารวม">' +
      (totAttain === null ? '' : attainBarHtml_({ attain: totAttain })) + '</td>' +
    '</tr>';

  return '<div class="table-scroll"><table class="tbl sr-unit-tbl' + (units.length > 15 ? ' tbl-sticky' : '') + '">' +
    '<thead><tr>' +
      sortTh('ยูนิต', 'unit') +
      sortTh('ยอดขาย', 'rev', { num: true }) +
      sortTh('สัดส่วน', 'share', { num: true }) +
      sortTh('ค่าแอด', 'spend', { num: true }) +
      sortTh('ROAS', 'roas', { num: true }) +
      sortTh('ค่าทัก', 'cost', { num: true }) +
      sortTh('คนทัก', 'base', { num: true, tip: baseHeadTip_() }) +
      sortTh('ออเดอร์', 'orders', { num: true, tip: ORDERS_HEAD_TIP }) +
      sortTh('%ปิด', 'close', { num: true, tip: closeHeadTip_() }) +
      sortTh('เปอร์บิล', 'pb', { num: true, tip: PERBILL_TIP }) +
      sortTh('เป้า', 'target', { num: true, tip: TARGET_TIP }) +
      sortTh('%บรรลุ', 'attain', { num: true, tip: TARGET_TIP }) +
    '</tr></thead>' +
    '<tbody>' + rows + totalRow + '</tbody></table></div>';
}

/* ---------------- events ---------------- */

function bindEvents(container: HTMLElement): void {
  bindRangeControls(container, state, 'sr', function () {
    refetch(container);
  });
  // ชุดที่สองบนการ์ด "ยอดขายรายวัน" — state ก้อนเดียวกัน กดที่ไหนก็เปลี่ยนทั้งหน้า
  bindRangeControls(container, state, 'srday', function () {
    refetch(container);
  });

  const cmp = container.querySelector('#sr-compare') as HTMLSelectElement | null;
  if (cmp) cmp.addEventListener('change', function () {
    state.compare = cmp.value;
    refetch(container);
  });

  const cancelBtn = container.querySelector('#sr-cancels');
  if (cancelBtn) cancelBtn.addEventListener('click', openCancelDrill);

  const retBtn = container.querySelector('#sr-returns');
  if (retBtn) retBtn.addEventListener('click', openReturnDrill);

  const beBtn = container.querySelector('#sr-breakeven');
  if (beBtn) beBtn.addEventListener('click', openBreakEvenEditor);

  // "ดูอีก N ยูนิต" / "ย่อ" บนการ์ดยูนิตขาดทุน
  const lossMoreBtn = container.querySelector('#sr-loss-more');
  if (lossMoreBtn) lossMoreBtn.addEventListener('click', function () { toggleLossList_(container); });

  const cfgBtn = container.querySelector('#sr-unitcfg');
  if (cfgBtn) cfgBtn.addEventListener('click', openBreakEvenEditor);

  // ปุ่มดาวน์โหลดปุ่มเดียว (CSV / Excel) — แถวรายงานชุดเดิม ชื่อไฟล์เดิม (ตรวจ UI ข้อ C4/F1)
  bindDownloadMenu(container, 'sr-dl', { csv: exportCsv, xls: exportXls });

  // ปุ่ม "ลองใหม่" ในกล่องผิดพลาดของการ์ดยอดขายรายวัน
  container.querySelectorAll('[data-sr-retry]').forEach(function (btn) {
    btn.addEventListener('click', function () { refetch(container); });
  });

  container.querySelectorAll('[data-ch]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const key = btn.getAttribute('data-ch') || '';
      if (state.channel === key) return;
      state.channel = key;
      toast('กรองช่องทาง: ' + CH_LABELS[key], 'info');
      refetch(container);
    });
  });

  // ตารางยอดขายตามยูนิต: กดหัวคอลัมน์เพื่อเรียง — จำการเรียงไว้ข้ามรอบรีเฟรชเอง 75 วิ (ตรวจ UI ข้อ G2)
  makeSortable(container, 'table.sr-unit-tbl', { id: 'sales-units' });

  // จำว่าแถบเตือนถูกพับหรือกางไว้ — ไม่งั้นรอบรีเฟรชอัตโนมัติ (75 วิ) จะรีเซ็ตกลับทุกครั้ง
  container.querySelectorAll('.nounit-more').forEach(function (el) {
    el.addEventListener('toggle', function () { noUnitSetOpen_((el as HTMLDetailsElement).open); });
  });
  container.querySelectorAll('[data-goview]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      App.switchView(btn.getAttribute('data-goview')!);
    });
  });

  const drillBtn = container.querySelector('#sr-drill');
  if (drillBtn) drillBtn.addEventListener('click', openDrill);

  // คลิกเจาะรายเพจ/รายสินค้าจากวิดเจ็ต Top 10 (ตามช่องทางที่กรองอยู่)
  bindDrillRows(container, state.channel);
  const allPagesBtn = container.querySelector('#sr-allpages');
  if (allPagesBtn) allPagesBtn.addEventListener('click', function () { openAllPages(state.channel); });

  // "ออเดอร์ที่ต้องตรวจ" กดได้ทุกจุด (การ์ดคำสั่งซื้อ / การ์ดธุรกิจวันนี้ / ปุ่มในแจ้งเตือน)
  container.querySelectorAll('[data-needcheck]').forEach(function (el) {
    el.addEventListener('click', function () {
      openNeedCheckDrill(el.getAttribute('data-needcheck') === 'today' ? 'today' : 'range');
    });
  });

  bindChartTips(container); // ทูลทิป hover ของกราฟยอดขายรายชั่วโมง
}

/* ---------------- drilldown modal (Top 5 เพจ / สินค้า ต่อช่องทาง) ---------------- */

function drillBodyHtml(chKey: string): string {
  const d = lastData || {};
  const top = d.top || {};
  const t = (chKey ? top[chKey] : top.all) || { pages: [], products: [] };
  const chs = d.channels || {};
  const c = (chKey ? chs[chKey] : chs.all) || {};
  const sum = '<div class="pill-grid">' +
    '<span class="chip">' + statIcon('revenue') + '<span class="mini-lbl">ยอดขาย</span>' + THB(c.revenue || 0) + '</span>' +
    '<span class="chip">' + statIcon('orders') + fmtNum(c.orders || 0) + ' ออเดอร์</span>' +
    '<span class="chip">' + statIcon('customers') + fmtNum(c.customers || 0) + ' ลูกค้า</span>' +
  '</div>';
  const pages = t.pages || [];
  const products = t.products || [];
  const pageTbl = pages.length
    ? '<div class="table-scroll"><table class="tbl"><thead><tr>' +
        '<th>#</th><th>เพจ</th><th class="num">ยอดขาย</th><th class="num">ออเดอร์</th></tr></thead><tbody>' +
      pages.slice(0, 5).map(function (p: any, i: number) {
        return '<tr><td>' + (i + 1) + '</td><td>' + esc(p.name) + '</td><td class="num">' + THB(p.revenue) +
          '</td><td class="num">' + fmtNum(p.orders) + '</td></tr>';
      }).join('') + '</tbody></table></div>'
    : stateHtml('nodata', { title: 'ยังไม่มีออเดอร์ในช่วงนี้', body: '' });
  const prodTbl = products.length
    ? '<div class="table-scroll"><table class="tbl"><thead><tr>' +
        '<th>#</th><th>สินค้า</th><th class="num">จำนวน</th><th class="num">มูลค่า*</th><th class="num">ในกี่ออเดอร์</th></tr></thead><tbody>' +
      products.slice(0, 5).map(function (p: any, i: number) {
        return '<tr><td>' + (i + 1) + '</td><td>' + esc(p.name) + '</td><td class="num">' + fmtNum(p.qty) +
          '</td><td class="num">' + (p.value ? THB(p.value) : dash()) + '</td><td class="num">' + fmtNum(p.orders) + '</td></tr>';
      }).join('') + '</tbody></table></div>'
    : stateHtml('nodata', { title: 'ยังไม่มีข้อมูลสินค้าในช่วงนี้', body: '' });
  return sum +
    '<h4 class="sr-h4">5 เพจยอดขายสูงสุด</h4>' + pageTbl +
    '<h4 class="sr-h4">5 สินค้าขายดีสุด</h4>' + prodTbl +
    drillNote();
}

function openDrill(): void {
  if (!lastData || !lastData.top) { toast('ยังไม่มีข้อมูลสำหรับดูรายละเอียด', 'info'); return; }
  let ch = state.channel;
  const chips = ['', 'facebook', 'line'].map(function (k) {
    return '<button type="button" class="filter-btn' + (ch === k ? ' active' : '') + '" data-drill-ch="' + k + '">' +
      chLabelHtml_(k) + '</button>';
  }).join('');
  openModal(
    '<div class="modal-head"><h3>รายละเอียดยอดขาย — ' + esc(lastData.rangeLabel || '') + '</h3>' +
      modalCloseBtn() + '</div>' +
    '<div class="conv-filters sr-mchips" role="group" aria-label="ช่องทาง">' + chips + '</div>' +
    '<div id="drill-body">' + drillBodyHtml(ch) + '</div>'
  );
  const root = document.getElementById('modal-root')!;
  root.querySelectorAll('[data-drill-ch]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      ch = btn.getAttribute('data-drill-ch') || '';
      root.querySelectorAll('[data-drill-ch]').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-drill-ch') === ch);
      });
      const body = root.querySelector('#drill-body');
      if (body) body.innerHTML = drillBodyHtml(ch);
    });
  });
}

/* ---------------- drilldown ไขว้: เพจ↔สินค้า (คลิกจากวิดเจ็ต Top 10) ---------------- */

function topOf(chKey: string): any {
  const t = (lastData && lastData.top) || {};
  return (chKey ? t[chKey] : t.all) || { pagesFull: [], pageProducts: {}, productPages: {}, units: [] };
}

function drillNote(): string {
  return '<div class="sr-note">' +
    '*มูลค่าสินค้า = ราคาขาย × จำนวน (ยังไม่หักส่วนลดท้ายบิล — ยอดขายจริงดูที่ระดับออเดอร์)</div>';
}

/** ผูกคลิกให้แถว/แถวตารางที่มี data-drill-page / data-drill-prod (ใช้ทั้งวิดเจ็ตหลักและใน modal) */
function bindDrillRows(root: ParentNode | null, chKey: string): void {
  if (!root) return;
  root.querySelectorAll('[data-drill-prod]').forEach(function (el) {
    el.addEventListener('click', function () {
      openProductDrill(el.getAttribute('data-drill-prod') || '', chKey);
    });
  });
  root.querySelectorAll('[data-drill-page]').forEach(function (el) {
    el.addEventListener('click', function () {
      openPageDrill(el.getAttribute('data-drill-page') || '', chKey);
    });
  });
  root.querySelectorAll('[data-drill-unit]').forEach(function (el) {
    el.addEventListener('click', function () {
      openUnitDrill(el.getAttribute('data-drill-unit') || '', chKey);
    });
  });
}

/**
 * โมดัลตั้ง "ROAS จุดคุ้มทุน" ต่อยูนิต — ตัวคูณที่ใช้ตัดสินว่าวันไหนขาดทุน
 *
 * ทำไมต้องให้ตั้งเอง: ระบบไม่รู้ต้นทุนสินค้า (ใน POS เป็น 0 ทุกตัว) เลยตั้งค่าเริ่มต้นไว้ที่ 1.0
 * ซึ่งแปลว่า "ขายได้น้อยกว่าค่าแอด" — เตือนน้อยกว่าความจริงเสมอ
 * ทีมที่รู้ว่าสินค้าตัวนี้ต้องได้ ROAS 1.8 ถึงเสมอตัว ก็ใส่ 1.8 แล้วระบบจะเตือนตรงขึ้น
 */
function openBreakEvenEditor(): void {
  const units = (topOf('all').units || []).filter(function (u: any) { return u.mapped; });
  if (!units.length) { toast('ยังไม่มียูนิตให้ตั้งค่า', 'info'); return; }
  const alerts = ((lastData && lastData.unitAlerts && lastData.unitAlerts.alerts) || []) as any[];
  const beOf: Record<string, number> = {};
  alerts.forEach(function (a: any) { beOf[a.u] = Number(a.breakEven || 1); });
  const rows = units.map(function (u: any) {
    const cur = beOf[u.u];
    const nm = String(u.product || u.u);
    return '<tr><td>' + esc(nm) + ' <span class="chip">' + esc(u.u) + '</span></td>' +
      '<td class="num">' + (u.roas === null || u.roas === undefined ? dash() : roasFmt(u.roas)) + '</td>' +
      '<td><input class="input be-inp sr-be-inp" data-u="' + esc(u.u) + '" type="number" min="0" max="20" step="0.1" ' +
      'value="' + (cur && cur !== 1 ? cur : '') + '" placeholder="1.0" aria-label="' + esc('จุดคุ้มทุน ' + nm) + '"></td>' +
      // หมายเหตุยูนิต เช่น "รอรีแบรนด์" — ล้างช่อง = ลบป้าย
      '<td><input class="input note-inp sr-note-inp" data-u="' + esc(u.u) + '" type="text" maxlength="60" ' +
      'value="' + esc(String(u.note || '')) + '" placeholder="เช่น รอรีแบรนด์" aria-label="' + esc('หมายเหตุ ' + nm) + '"></td></tr>';
  }).join('');
  openModal(
    '<div class="modal-head"><h3>ตั้งค่ายูนิต — จุดคุ้มทุน + หมายเหตุ</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub"><b>จุดคุ้มทุน:</b> ถ้า ROAS ของวันไหน<b>ต่ำกว่า</b>ค่านี้ ระบบถือว่าวันนั้นขาดทุน • ' +
      'เว้นว่าง = ใช้ 1.0 (เกณฑ์หลวมสุด) • <b>หมายเหตุ:</b> ป้ายสถานะติดหน้ายูนิต เช่น "รอรีแบรนด์" ' +
      '— โชว์บนการ์ดแจ้งเตือน + ตารางยูนิต ลบได้โดยล้างช่องแล้วบันทึก</div>' +
    '<div class="table-scroll"><table class="tbl"><thead><tr><th>ยูนิต</th>' +
      '<th class="num">ROAS ช่วงที่เลือก</th><th>จุดคุ้มทุน</th><th>หมายเหตุ</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    // ปุ่มหลัก 1 ปุ่มต่อส่วน = บันทึก (ตรวจ UI ข้อ C2) · มือถือเรียงเต็มความกว้าง ปุ่มหลักอยู่บน (.modal-actions)
    '<div class="modal-actions">' +
      '<button type="button" class="btn-mini modal-close">ยกเลิก</button>' +
      '<button type="button" class="btn-mini primary" id="be-save">' + icon(ICON_FOR.save) + 'บันทึก</button></div>'
  );
  const root = document.getElementById('modal-root');
  const saveBtn = root && root.querySelector('#be-save') as HTMLButtonElement | null;
  const onSave = function (): void {
    const breakEvens: Record<string, number> = {};
    (root as HTMLElement).querySelectorAll('.be-inp').forEach(function (el) {
      const inp = el as HTMLInputElement;
      const u = inp.getAttribute('data-u') || '';
      const v = Number(inp.value || 0);
      if (u && isFinite(v) && v >= 0 && v <= 20) breakEvens[u] = v;
    });
    // หมายเหตุส่งทุกยูนิตเสมอ (รวมช่องว่าง) — ช่องว่างคือคำสั่ง "ลบหมายเหตุ"
    const notes: Record<string, string> = {};
    (root as HTMLElement).querySelectorAll('.note-inp').forEach(function (el) {
      const inp = el as HTMLInputElement;
      const u = inp.getAttribute('data-u') || '';
      if (u) notes[u] = inp.value || '';
    });
    // withBusy = ปุ่มเป็น "กำลังบันทึก…" + วงหมุน กดซ้ำไม่ได้ แล้วคืนหน้าตาเดิมเองทั้งตอนสำเร็จและพลาด (ตรวจ UI ข้อ F4)
    withBusy(saveBtn, 'กำลังบันทึก…', function () {
      return serverCall('apiUMap', { action: 'setBreakEvens', breakEvens: breakEvens })
        .then(function (res: any) {
          if (res && res.ok === false) throw new Error(res.error || 'บันทึกไม่สำเร็จ');
          return serverCall('apiUMap', { action: 'setNotes', notes: notes });
        })
        .then(function (res: any) {
          if (res && res.ok === false) throw new Error(res.error || 'บันทึกหมายเหตุไม่สำเร็จ');
        });
    }).then(function () {
      closeModal();
      toast('บันทึกแล้ว — ป้ายหมายเหตุขึ้นทันที ส่วนเกณฑ์ขาดทุนมีผลรอบคำนวณถัดไป (ภายใน 1 ชม.)', 'ok');
      // โหลดใหม่เบื้องหลังให้ป้ายหมายเหตุโผล่เลย ไม่ต้องกดรีเฟรชเอง
      const c = document.getElementById('view-sales');
      if (c) fetchAndRender(c as HTMLElement, false);
    }).catch(function (e: any) {
      // ข้อความจาก server อาจไม่มีคำว่า "ไม่สำเร็จ" — เติมให้เอง · มีปุ่มลองใหม่ (หน้าต่างยังเปิดอยู่ ค่าที่กรอกไม่หาย)
      const why = e && e.message ? String(e.message) : '';
      toast(!why ? 'บันทึกไม่สำเร็จ' : why.indexOf('ไม่สำเร็จ') >= 0 ? why : 'บันทึกไม่สำเร็จ: ' + why, 'error', {
        action: { label: 'ลองใหม่', fn: function () { if (saveBtn && saveBtn.isConnected) onSave(); } },
      });
    });
  };
  if (saveBtn) saveBtn.addEventListener('click', function () { onSave(); });
}

/** ป้ายหมายเหตุยูนิต เช่น "รอรีแบรนด์" — ตั้ง/ลบได้ในโมดัล "ตั้งค่ายูนิต" */
function noteChip_(note: unknown): string {
  const t = String(note || '').trim();
  return t ? ' <span class="chip chip-note" title="หมายเหตุยูนิต — แก้/ลบได้ที่ปุ่ม “ตั้งค่ายูนิต”">' +
    icon('pin', { size: 14 }) + esc(t) + '</span>' : '';
}

/**
 * เปอร์บิล = ยอดขาย ÷ จำนวนออเดอร์ ในช่วงที่เลือก (ทีมแอดขอ 2026-08-27)
 * ออเดอร์ = 0 คืน null ให้จอขึ้น "—" ไม่ใช่ ฿0 (หารศูนย์ไม่ได้ ไม่ใช่ "ขายได้บิลละ 0 บาท")
 */
function perBill_(revenue: unknown, orders: unknown): number | null {
  const rev = Number(revenue) || 0;
  const n = Number(orders) || 0;
  return n > 0 ? Math.round(rev / n) : null;
}

/* ---------------- 📅 ยอดขายรายวัน (แถว = วัน · คอลัมน์ = ยูนิต) ----------------
 * หน้าตาแบบตารางรายวันของทีม: ยอดตัวใหญ่ + % เล็กใต้ยอด (เทียบวันก่อนหน้าของช่องเดียวกัน)
 * ตัวเลขทั้งหมดมาจาก dailySales (lib/api/sales.ts) ซึ่งรวมยอดฝั่ง Postgres แล้วจับเข้ายูนิตด้วย u_map
 */

/** % เทียบวันก่อนหน้า — ขึ้นเขียว ลงแดง ไม่มีวันก่อนหน้า/วันก่อนเป็น 0 = ไม่โชว์ */
/**
 * ระดับสีพื้นหลังของช่อง = ขนาดของ %เทียบวันก่อนหน้า (พีสั่ง 23 ก.ย. 69)
 * ต้องอ่อนพอให้ตัว % ข้างในยังอ่านออก จึงไล่แค่ 3 ระดับ และความเข้มสูงสุดอยู่ที่ 15%
 *   <10% = แทบไม่เห็น · 10-30% = เห็นชัดขึ้น · >30% = เข้มสุด (ยังอ่อนกว่าป้ายสถานะ)
 */
function dsTint_(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || isNaN(Number(pct))) return '';
  const v = Number(pct);
  if (v === 0) return '';
  const a = Math.abs(v);
  const lv = a >= 30 ? 3 : a >= 10 ? 2 : 1;
  return ' ds-t' + (v > 0 ? 'u' : 'd') + lv;
}

function dsDelta_(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || isNaN(Number(pct))) return '<div class="ds-d ds-none">—</div>';
  const v = Number(pct);
  const cls = v > 0 ? 'up' : (v < 0 ? 'down' : 'flat');
  const arrow = v > 0 ? '▲' : (v < 0 ? '▼' : '•');
  return '<div class="ds-d ' + cls + '">' + arrow + ' ' + (v > 0 ? '+' : '') + v.toFixed(1) + '%</div>';
}

/** ช่องยอดขาย 1 ช่อง: ยอด + % ใต้ยอด + สีเทียบเป้ารายวัน (เป้ามีเฉพาะแท็บ "ทั้งหมด") */
function dsCell_(c: any, unitName: string, ymd: string, uCode?: string): string {
  const v = Number(c && c.v) || 0;
  const target = c && c.target ? Number(c.target) : 0;
  // สีตัวเลข = เทียบเป้ารายวันของยูนิตนั้น ผ่านกติกาสีกลาง (ถึง = เขียว · 80–99% = ส้ม · ต่ำกว่า = แดง)
  const cls = target > 0 ? kindClass(attainKind(v, target)) : '';
  const tip = unitName + ' • ' + dateTh(ymd) + ' • ยอดขาย ' + THB(v) +
    ' • ออเดอร์ ' + fmtNum((c && c.orders) || 0) +
    (target > 0 ? ' • เป้าวันนี้ ' + THB(target) : '') +
    (c && c.pct !== null && c.pct !== undefined ? ' • เทียบวันก่อนหน้า ' + (c.pct > 0 ? '+' : '') + Number(c.pct).toFixed(1) + '%' : '');
  return '<td class="num ds-cell' + dsTint_(c && c.pct) + '"' + (uCode ? ' data-u="' + esc(uCode) + '"' : '') + ' title="' + esc(tip) + '">' +
    '<div class="ds-v ' + cls + '">' + (v > 0 ? THB(v) : '<span class="ds-zero">—</span>') + '</div>' +
    dsDelta_(c && c.pct) + '</td>';
}

function dailySalesCard_(d: any, rangeLabel: string): string {
  const ds = d && d.dailySales;
  if (!ds) return '';
  // ปุ่มช่วงวันชุดเดียวกับแถวเครื่องมือบนสุด (state เดียวกัน) — การ์ดนี้อยู่ล่างสุด ปุ่มบนสุดไกลเกินไป
  // id = จุดหมายของปุ่ม "ดูรายวันของ Uxx" บนหน้าผลงานรายยูนิต (เลื่อนมาที่นี่ + ไฮไลต์คอลัมน์)
  const tipTxt = 'แถวละ 1 วัน (เก่าสุดอยู่บน) • ตัวเลขเล็กใต้ยอด = เทียบกับวันก่อนหน้า' +
    ' • คอลัมน์เรียงตามรหัสยูนิต U1→U99 แล้ว UN1→UN99 • เลื่อนตารางไปทางขวาเพื่อดูยูนิตที่เหลือ (วันที่ตรึงไว้ให้)' +
    (ds.minDays ? ' • ช่วงที่เลือกสั้นกว่า ' + ds.minDays + ' วัน ตารางจะย้อนให้ครบ ' + ds.minDays + ' วันเพื่อให้เทียบวันต่อวันได้' : '') +
    (ds.withTargets
      ? ' • เป้ารายวัน = เป้าเดือนในชีท KPI ÷ จำนวนวันในเดือน'
      : ' • เป้าและสถานะดูได้ที่แท็บ “ทั้งหมด” (เป้าในชีทเป็นยอดรวมทุกช่องทาง)');
  const head = '<div class="card" id="sr-daily"><div class="card-head">' +
    '<h3>ยอดขายรายวัน (แยกตามยูนิต)' + infoTip(tipTxt, 'ยอดขายรายวัน') + '</h3>' +
    '<div class="card-actions">' + rangeControlsHtml(state, 'srday') + '</div></div>';
  if (ds.loadFailed) {
    return head + stateHtml('error', {
      title: 'โหลดยอดขายรายวันไม่สำเร็จ',
      body: 'ตัวเลขส่วนอื่นบนหน้านี้ยังใช้ได้ตามปกติ ลองใหม่อีกครั้ง',
      actionsHtml: '<button type="button" class="btn" data-sr-retry>' + icon(ICON_FOR.refresh, { size: 16 }) + 'ลองใหม่</button>',
      adminDetail: 'dailySales.loadFailed — RPC sales_daily_by_page ตอบช้าหรือพลาด',
    }) + '</div>';
  }
  if (ds.needMigration) {
    return head + stateHtml('notready', {
      body: 'ตารางยอดขายรายวันยังเปิดใช้ไม่ได้ กรุณาแจ้งผู้ดูแลระบบ',
      adminDetail: 'รันไฟล์ db/migrations/2026-09-21-sales-daily-by-page.sql ใน Supabase (SQL Editor → วาง → Run) หนึ่งครั้ง แล้วตารางนี้จะขึ้นเอง',
    }) + '</div>';
  }
  const units = ds.units || [];
  const rows = ds.rows || [];
  if (!units.length || !rows.length) {
    return head + '<div class="card-sub">' + esc(rangeLabel) + ' • ' + chLabelHtml_(state.channel) + '</div>' +
      stateHtml('nodata', { title: 'ยังไม่มีออเดอร์ในช่วงนี้' }) + '</div>';
  }
  const todayYmd = ymdBkk_();

  const unitTh = units.map(function (u: any) {
    const name = u.mapped ? (u.product || u.u) : 'ยังไม่จัดกลุ่ม';
    return '<th class="num ds-uth"' + (u.u ? ' data-u="' + esc(u.u) + '"' : '') + ' title="' + esc(name + (u.u ? ' (' + u.u + ')' : '') +
      ' • ยอดรวมช่วงนี้ ' + THB(u.revenue) + ' • ออเดอร์ ' + fmtNum(u.orders)) + '">' +
      // คอลัมน์เพจที่ยังไม่จัดกลุ่มไม่มีรหัสยูนิต — ใช้ไอคอนเตือนแทน (ชื่อใต้รหัสบอกอยู่แล้วว่า "ยังไม่จัดกลุ่ม")
      '<div class="ds-u">' + (u.u ? esc(u.u) : '<span class="tx-warn">' + icon(ICON_FOR.alert, { size: 14 }) + '</span>') + '</div>' +
      '<div class="ds-uname">' + esc(name) + '</div></th>';
  }).join('');

  const body = rows.map(function (row: any) {
    const isToday = row.date === todayYmd;
    // คอลัมน์ "สถานะ" (ถึงเป้า/ต่ำกว่าเป้า รายวัน) เอาออกแล้ว — พีสั่ง 27 ก.ย. 69 (แดงทุกแถว ไม่ช่วยอะไร กินที่ตาราง)
    // เป้ารวมของวันยังดูได้ใน tooltip ช่องรวมทุกยูนิต · server ยังส่ง row.status มา ถ้าจะเอากลับใช้ได้ทันที
    return '<tr>' +
      '<td class="ds-date"' + (isToday ? ' title="วันนี้ยังไม่จบวัน ตัวเลขยังขยับได้"' : '') + '>' +
        esc(dateTh(row.date)) + (isToday ? ' <span class="chip">วันนี้</span>' : '') + '</td>' +
      '<td class="num ds-cell ds-total' + dsTint_(row.pct) + '" title="' + esc('ยอดรวมทุกยูนิต ' + THB(row.total) +
        (row.target ? ' • เป้ารวมของวันนี้ ' + THB(row.target) : '')) + '">' +
        '<div class="ds-v">' + THB(row.total) + '</div>' + dsDelta_(row.pct) + '</td>' +
      units.map(function (u: any, i: number) {
        return dsCell_(row.cells[i], u.mapped ? (u.product || u.u) : 'ยังไม่จัดกลุ่ม', row.date, u.u || '');
      }).join('') +
      '</tr>';
  }).join('');

  const foot = '<tr class="ds-foot"><td class="ds-date">รวมช่วงนี้</td>' +
    '<td class="num"><div class="ds-v">' + THB(ds.totals.total) + '</div></td>' +
    units.map(function (u: any, i: number) {
      const c = ds.totals.cells[i] || { v: 0, orders: 0 };
      return '<td class="num" title="' + esc('ออเดอร์ ' + fmtNum(c.orders)) + '">' +
        '<div class="ds-v">' + THB(c.v) + '</div></td>';
    }).join('') + '</tr>';

  // หัวการ์ดเหลือบรรทัดเดียว (ตรวจ UI ข้อ D3) — วิธีอ่านตารางย้ายไปอยู่ในปุ่ม ⓘ ข้างหัวข้อ
  // เหลือไว้เฉพาะ "ย้อนให้ครบ N วัน" เพราะตารางโชว์คนละช่วงกับที่เลือกไว้ ถ้าไม่บอกคนจะงงว่าทำไมมีหลายวัน
  const widened = !!ds.widened;
  const sub = esc(dateTh(ds.from)) + ' – ' + esc(dateTh(ds.to)) + ' • ' + chLabelHtml_(state.channel) +
    (widened ? ' • ช่วงที่เลือกสั้นกว่า ' + ds.minDays + ' วัน จึงย้อนให้ครบ ' + ds.minDays + ' วัน' : '');
  // บรรทัดอธิบายสี (ตรวจ UI ข้อ E3): พื้นช่อง = ยอดเทียบวันก่อนหน้า · ตัวเลข = เทียบเป้ารายวัน (มีเฉพาะแท็บทั้งหมด)
  const legend = '<div class="color-legend">' +
    '<span>สีพื้น:</span><span class="lg lg-good">ยอดเพิ่มจากวันก่อน</span><span class="lg lg-bad">ยอดลดลง</span>' +
    '<span>(ยิ่งเข้มยิ่งเปลี่ยนมาก)</span>' +
    (ds.withTargets ? '<span>· ตัวเลข: เขียว = ถึงเป้ารายวัน • ส้ม = 80–99% • แดง = ต่ำกว่า 80%</span>' : '') +
  '</div>';

  return head + '<div class="card-sub">' + sub + '</div>' + legend +
    '<div class="table-scroll"><table class="tbl ds-tbl tbl-scroll-x" data-cards="off"><thead><tr>' +
      '<th class="ds-date">วันที่</th><th class="num">รวมทุกยูนิต</th>' +
      unitTh +
    '</tr></thead><tbody>' + body + '</tbody><tfoot>' + foot + '</tfoot></table></div></div>';
}

/** 'YYYY-MM-DD' ของวันนี้ตามเวลาไทย — ใช้ติดป้าย "วันนี้" ในตารางรายวัน */
function ymdBkk_(): string {
  return new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
}

/**
 * แถบเตือน "เพจยิงแอดอยู่ แต่ยังไม่ได้จับเข้ายูนิต" — วางเหนือตารางยูนิต (พีสั่ง 26 ก.ย. 69)
 *
 * ทำไมต้องมี: ทีมเปิดเพจใหม่เรื่อยๆ แล้วไม่มีใครรู้ว่าต้องมาจับคู่ในหน้าจับคู่ยูนิต (U Map)
 * (18/23/26 ก.ย. เจอ 2/3/4 เพจ) ค่าแอดกับออเดอร์จะไหลไปกองที่แถว "ยังไม่จัดกลุ่ม" เงียบๆ
 * แล้ว ROAS/%ปิด ของยูนิตที่ควรได้เครดิตดูแย่กว่าความจริง — ตารางเดิมบอกแค่ยอดรวม ไม่บอกว่าเพจไหน
 *
 * แยก 2 กลุ่มเสมอ: จับได้เองในหน้า U Map / ยังไม่ได้ต่อเข้า Pancake (จับไม่ได้ ต้องให้ทีมต่อเพจก่อน)
 * — ไม่งั้นคนไปหาในหน้า U Map แล้วไม่เจอ นึกว่าเว็บพัง
 *
 * พับเก็บได้ ปิดไว้เป็นค่าเริ่มต้น (พีสั่ง 26 ก.ย. 69 — เต็มจอมันเบียดตารางลงไปมาก)
 * สีส้ม (เฝ้าดู/ต้องจัดการ) ไม่ใช่แดง — เป็นงานจัดข้อมูล ไม่ใช่เงินที่เสียไป · แดงเก็บไว้ให้ยูนิตขาดทุนบนสุด (ตรวจ UI ข้อ B3)
 * ⚠️ ตอนพับต้องยังเห็น "กี่เพจ + เงินเท่าไหร่" ในบรรทัดเดียว ไม่งั้นพับแล้วเท่ากับไม่มีเตือน
 * ⚠️ ต้องจำสถานะไว้ใน localStorage — หน้า Sales รีเฟรชเองทุก 75 วิ ถ้าไม่จำ แถบจะหุบกลางที่กำลังอ่าน
 */
const NOUNIT_OPEN_KEY = 'pn-nounit-open';
function noUnitOpen_(): boolean {
  try { return localStorage.getItem(NOUNIT_OPEN_KEY) === '1'; } catch (e) { return false; }
}
function noUnitSetOpen_(v: boolean): void {
  try { localStorage.setItem(NOUNIT_OPEN_KEY, v ? '1' : '0'); } catch (e) { /* โหมดส่วนตัว/ปิดคุกกี้ — ปล่อยผ่าน */ }
}

function noUnitAdsBanner_(d: SalesData): string {
  const g = d.noUnitAds;
  if (!g || !g.pages || !g.pages.length) return '';
  // แท็บ LINE: ค่าแอดก้อนนี้เป็นของเพจ Facebook ไม่ได้อยู่ในแถว "ยังไม่จัดกลุ่ม" ของแท็บนี้
  // ถ้าโชว์ แถบจะบอกว่าเงินไปกองท้ายตาราง แต่แถวท้ายตารางไม่มีเลขนั้น = ขัดกันเองบนจอเดียว
  if (state.channel === 'line') return '';
  const linkable = g.pages.filter(function (x) { return x.inPancake; });
  const orphan = g.pages.filter(function (x) { return !x.inPancake; });
  const row = function (x: any) {
    return '<li>' + esc(x.name || ('รหัสเพจ ' + x.pageId)) + ' — <b>' + THB(x.spend) + '</b>' +
      (x.base ? ' · คนทัก ' + fmtNum(x.base) : '') + '</li>';
  };
  return '<div class="alert-list sr-nounit">' +
    '<div class="alert-row lv-orange">' +
      '<div class="alert-icon">' + icon('unlink', { size: 18 }) + '</div>' +
      '<div class="alert-body">' +
        '<details class="nounit-more"' + (noUnitOpen_() ? ' open' : '') + '>' +
          '<summary title="กดเพื่อดู/ซ่อนรายชื่อเพจ">' +
            '<span class="alert-title">มีเพจยิงแอดอยู่ ' + fmtNum(g.pages.length) + ' เพจ ที่ยังไม่ได้จับเข้ายูนิต</span>' +
            '<span class="nounit-sum">ค่าแอด <b>' + THB(g.spend) + '</b>' +
              (g.base ? ' · คนทัก ' + fmtNum(g.base) : '') + '</span>' +
          '</summary>' +
          '<div>' +
            '<div class="alert-reason">ค่าแอดก้อนนี้ไปกองที่แถว “ยังไม่จัดกลุ่ม” ท้ายตาราง' +
              ' — ยูนิตที่ควรได้เครดิตจึงมี ROAS/%ปิด ต่ำกว่าความจริง</div>' +
            (linkable.length
              ? '<div class="alert-reason sr-nounit-grp">จับคู่ได้เลยในหน้าจับคู่ยูนิต:' +
                '<ul>' + linkable.map(row).join('') + '</ul></div>'
              : '') +
            (orphan.length
              ? '<div class="alert-reason sr-nounit-grp">ยังต่อเข้า Pancake ไม่ได้ จับคู่ไม่ได้จนกว่าทีมจะต่อเพจ:' +
                '<ul>' + orphan.map(row).join('') + '</ul></div>'
              : '') +
            (linkable.length
              ? '<div class="sr-alert-act"><button type="button" class="btn-mini btn-text" data-goview="umap">ไปหน้าจับคู่ยูนิต →</button></div>'
              : '') +
          '</div>' +
        '</details>' +
      '</div>' +
    '</div>' +
  '</div>';
}

/** "ของวันนี้" / "ของเมื่อวาน" / "ของวันที่ 21 ต.ค. 69 " ตามวันที่ Meta ช้า
 *  ภาษาไทยไม่เว้นวรรคระหว่างคำ — เว้นท้ายเฉพาะเมื่อลงท้ายด้วยวันที่ (ตัวเลข/จุด ติดคำถัดไปอ่านยาก) */
function lagDays_(g: NonNullable<SalesData['metaLag']>): string {
  const t = Date.parse(g.today + 'T00:00:00Z');
  const yest = isNaN(t) ? '' : new Date(t - 86400000).toISOString().slice(0, 10);
  const named = (x: string) => x === g.today || x === yest;
  const last = g.dates[g.dates.length - 1] || '';
  return 'ของ' + g.dates.map(function (x) { return x === g.today ? 'วันนี้' : x === yest ? 'เมื่อวาน' : 'วันที่ ' + dateTh(x); }).join(' และ') +
    (named(last) ? '' : ' ');
}

/**
 * แถบเตือน "Meta ส่งค่าแอดช้า" — วางเหนือกล่องตัวเลข (พีขอ 22 ต.ค. 69 คู่กับตัวกันอัตโนมัติในงาน sync)
 *
 * ทำไมต้องมี: คืน 21 ต.ค. Meta ส่งค่าแอดของวันนั้นมาแค่ ~59% ถึง 23:37 → ROAS พองทั้งเว็บ (UN7 15.97x)
 * ทีมเห็นตัวเลขแปลกแต่ไม่รู้ว่าเพราะอะไร · ตัวกันเติมค่าแอดจาก Pancake ให้แล้ว แต่บัญชีที่ Pancake
 * มองไม่เห็นยังรอ Meta อยู่ ตัวเลขจึงยังไม่ใช่ตัวสุดท้าย — ต้องบอกคนดู
 * ส้ม (เฝ้าดู) ไม่ใช่แดง: ไม่มีอะไรให้ทีมแก้ รอแล้วหายเอง · ป้ายหายเองเมื่อ Meta ส่งครบ (API คัดให้แล้ว)
 * แสดงทุกแท็บ (กล่องค่าแอด/ROAS ด้านบนเป็นของเพจ Facebook เสมอ) แต่หมายเหตุในตารางยูนิตซ่อนในแท็บ LINE
 */
function metaLagBanner_(d: SalesData): string {
  const g = d.metaLag;
  if (!g) return '';
  const t = new Date(g.ts);
  const hhmm = isNaN(t.getTime()) ? '' : t.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' });
  const more = g.accounts - g.top.length;
  return '<div class="alert-list sr-metalag">' +
    '<div class="alert-row lv-orange">' +
      '<div class="alert-icon">' + icon(ICON_FOR.wait, { size: 18 }) + '</div>' +
      '<div class="alert-body">' +
        '<div class="alert-title">Meta ส่งค่าแอด' + esc(lagDays_(g)) + 'มาช้า — ROAS อาจสูงกว่าจริง</div>' +
        '<div class="alert-reason">ระบบใช้ตัวเลขของ Pancake เติมค่าแอดที่ Meta ยังส่งไม่ครบให้แล้ว <b>' + THB(g.amount) + '</b>' +
          ' (' + fmtNum(g.accounts) + ' บัญชี' +
          (g.top.length
            ? ': ' + g.top.map(function (x) { return esc(x.name) + ' ' + THB(x.amount); }).join(', ') +
              (more > 0 ? ' และอีก ' + fmtNum(more) + ' บัญชี' : '')
            : '') +
          ') แต่บัญชีที่ Pancake มองไม่เห็นยังต้องรอ Meta' +
          ' • ป้ายนี้หายเองเมื่อ Meta ส่งครบ' + (hhmm ? ' • ตรวจล่าสุด ' + esc(hhmm) + ' น.' : '') + '</div>' +
      '</div>' +
    '</div>' +
  '</div>';
}

const PERBILL_TIP = 'เปอร์บิล = ยอดขาย ÷ จำนวนออเดอร์ ในช่วงเวลาที่เลือก';
/** ตัวหารของ %ปิด/ค่าทัก มาจากเพจช่องทางไหน — แท็บ LINE ใช้คนทักของเพจ LINE ที่เหลือใช้เพจ Facebook (lib/api/sales.ts baseCost) */
function baseScope_(): string {
  return state.channel === 'line' ? 'ของเพจ LINE' : 'ของเพจ Facebook';
}

/**
 * การ์ด ADS SUMMARY ของทีมแอด = ออเดอร์ทุกช่องทาง (FB + LINE) ÷ รวมคนทักเพจ FB
 * จึงเท่ากับแท็บ 🌐 ทั้งหมด เท่านั้น — แท็บ Facebook ตัวหารเดียวกันแต่ตัวตั้งไม่รวม LINE (U4 17 ก.ย. 41.59% vs 41.90%)
 */
function adsCardNote_(): string {
  if (state.channel === 'line') return '';
  // ฐาน Pancake ไม่ตรงกับจอเขาอีกแล้ว (เขาย้ายไป Meta) — ห้ามอ้างว่าเท่ากันตอนถอยไปใช้ Pancake
  if (closeSrc_ !== 'meta') {
    return ' — ข้อมูลคนทักจาก Meta ในช่วงนี้ยังไม่ครบบางวัน ระบบจึงถอยไปใช้ตัวเลข Pancake ทั้งช่วง' +
      ' (ไม่ผสมสองแหล่งในเลขเดียว) ซึ่งจะไม่ตรงกับจอ ADS SUMMARY ของทีมแอด';
  }
  if (state.channel === 'facebook') {
    return ' — ตัวหารเดียวกับจอ ADS SUMMARY ของทีมแอด แต่จอเขานับออเดอร์ทุกช่องทาง (รวม LINE)' +
      ' จะเทียบกับเขาให้ดูแท็บ “ทั้งหมด”';
  }
  return ' — ฐานเดียวกับจอ ADS SUMMARY ของทีมแอด';
}

/** บรรทัด "ที่มา" ใต้ tooltip — ต้องบอกแหล่งจริงของตัวหารรอบนั้น ไม่ใช่ชื่อที่ hardcode ไว้ */
function closeBaseSrcLine_(): string {
  // ภาษาคน ไม่ใช้ชื่อ API/ชื่อคอลัมน์ (ตรวจ UI ข้อ D2) — เดิม: Meta messaging_first_reply + comment / Pancake customer_engagements
  return closeSrc_ === 'meta'
    ? 'Meta (ทัก + คอมเมนต์ ' + baseScope_().replace('ของ', '') + ')'
    : 'สถิติลูกค้าของ Pancake (' + baseScope_().replace('ของ', '') + ')';
}

function closeHeadTip_(): string {
  return '%ปิด = ออเดอร์ ÷ คนทัก (' + srcParts_() + ' ' + baseScope_() + ' จาก ' + srcName_() + ')' +
    adsCardNote_() + ' • สี: เขียว = ถึงเกณฑ์ 40% • ส้ม = 33% ขึ้นไป • แดง = ต่ำกว่า 33%';
}

/** หัวคอลัมน์ "คนทัก" — ตัวหารของทั้ง ค่าทัก และ %ปิด (พีสั่งให้ขึ้นตาราง 26 ก.ย. 69) */
function baseHeadTip_(): string {
  return 'คนทัก = ' + srcParts_() + ' ' + baseScope_() + ' จาก ' + srcName_() +
    ' — เป็นตัวหารของทั้งค่าทัก (ค่าแอด ÷ คนทัก) และ %ปิด (ออเดอร์ ÷ คนทัก)' + adsCardNote_();
}

/** หัวคอลัมน์ "ออเดอร์" — ตัวตั้งของ %ปิด (เดิมเป็นเลขหลัง / ในช่อง "คนทัก/ปิดได้") */
const ORDERS_HEAD_TIP = 'ออเดอร์ = จำนวนออเดอร์ POS ของยูนิตในช่วงที่เลือก (นับลูกค้าเก่าด้วย) — เป็นตัวตั้งของ %ปิด (ออเดอร์ ÷ คนทัก)';

function ordersTip_(u: any): string {
  return 'ออเดอร์ ' + fmtNum(u.orders || 0) + ' ใบ ในช่วงที่เลือก' +
    (u.lak && u.lak.orders ? ' (รวมใบร้านลาว ' + fmtNum(u.lak.orders) + ' ใบ)' : '') +
    (u.closeBase ? ' • %ปิด = ออเดอร์ ÷ คนทัก ' + fmtNum(u.closeBase) : '');
}

/** tooltip ช่องคนทัก — แยกให้เห็นว่ามาจากทักกี่ คอมเมนต์กี่ และอีกแหล่งได้เท่าไหร่ */
function baseTip_(u: any): string {
  if (u.closeBase === null || u.closeBase === undefined) {
    return 'คนทัก ' + baseScope_() + ' จาก ' + srcName_() +
      ' • ยูนิตนี้ไม่มีคนทักและไม่มีค่าแอดในช่วงที่เลือก จึงไม่มีตัวหาร';
  }
  const parts = [inqLabel_() + ' ' + fmtNum(u.closeInq || 0) + ' + คอมเมนต์ ' + fmtNum(u.closeComment || 0) +
    ' = ' + fmtNum(u.closeBase) + ' (' + srcName_() + ' ' + baseScope_() + ')'];
  const alt = closeSrc_ === 'meta' ? u.closePancakeBase : (u.closeMetaInq || 0) + (u.closeMetaComment || 0);
  if (alt !== null && alt !== undefined) parts.push('ฝั่ง ' + srcOtherName_() + ' ได้ ' + fmtNum(alt));
  return parts.join(' • ');
}
const TARGET_TIP = 'เป้าของช่วงวันที่ที่เลือก = เป้ารายเดือนในชีท KPI แท็บ เป้ายอดขาย ÷ จำนวนวันในเดือน × จำนวนวันที่เลือก' +
  ' • %บรรลุ = ยอดขาย ÷ เป้า • แถบเขียว = ถึงเป้า • ส้ม = 80–99% • แดง = ต่ำกว่า 80%';

function closeTip_(u: any): string {
  if (u.closeBase === null || u.closeBase === undefined) {
    return '%ปิด = ออเดอร์ ÷ คนทัก • ยูนิตนี้ไม่มีคนทัก ' + baseScope_() + (state.channel === 'line' ? '' : ' และไม่มีค่าแอด') +
      ' ในช่วงที่เลือก จึงคิดไม่ได้' + (u.orders ? ' (ออเดอร์ ' + fmtNum(u.orders) + ' ใบยังนับในยอดรวมบนการ์ด)' : '');
  }
  const parts = ['ออเดอร์ ' + fmtNum(u.closeOrders || 0) + ' ÷ คนทัก ' + fmtNum(u.closeBase || 0) +
    ' (' + inqLabel_() + ' ' + fmtNum(u.closeInq || 0) + ' + คอมเมนต์ ' + fmtNum(u.closeComment || 0) +
    ' ' + baseScope_() + ' จาก ' + srcName_() + ')'];
  if (u.closeTarget) parts.push('เป้า ' + u.closeTarget + '% ขึ้นไป');
  const altRate = closeSrc_ === 'meta' ? u.closeRatePancake : u.closeRateMeta;
  const altInq = closeSrc_ === 'meta' ? u.closePancakeInq : u.closeMetaInq;
  const altCm = closeSrc_ === 'meta' ? u.closePancakeComment : u.closeMetaComment;
  if (altRate !== null && altRate !== undefined) {
    parts.push('ถ้าใช้ตัวเลขของ ' + srcOtherName_() + ' (' + otherInqLabel_() + ' ' + fmtNum(altInq || 0) + ' + คอมเมนต์ ' +
      fmtNum(altCm || 0) + ') = ' + pct2(altRate));
  }
  return parts.join(' • ');
}

/** บาททศนิยม 2 ตำแหน่ง — ช่องค่าทักต้องอ่านเทียบกับเว็บทีมแอด (โชว์ 71.50 ไม่ใช่ 72) */
function thb2_(n: unknown): string {
  const v = Number(n);
  if (n === null || n === undefined || isNaN(v)) return '—';
  return '฿' + v.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** tooltip ค่าทัก — บอกตัวตั้ง/ตัวหาร + ค่าตามสูตรเดิมไว้เทียบ */
function costTip_(u: any): string {
  if (u.costPerMsg === null || u.costPerMsg === undefined) {
    return state.channel === 'line' ? 'ค่าทัก = ค่าแอด ÷ คนทัก • เพจ LINE ไม่มีค่าแอด จึงไม่มีค่าทัก'
      : 'ค่าทัก = ค่าแอด ÷ คนทัก • ยูนิตนี้ยังไม่มีคนทักในช่วงที่เลือก';
  }
  const sp = u.spendExact === null || u.spendExact === undefined ? u.spend : u.spendExact;
  let s = 'ค่าแอด ' + thb2_(sp || 0) + ' ÷ คนทัก ' + fmtNum(u.closeBase || 0) + ' (' + srcName_() + ')' +
    ' = ' + thb2_(u.costPerMsg);
  const altCost = closeSrc_ === 'meta' ? u.costPerMsgPancake : u.costPerMsgMeta;
  if (altCost !== null && altCost !== undefined) {
    s += ' • ถ้าหารด้วยตัวเลขของ ' + srcOtherName_() + ' = ' + thb2_(altCost);
  }
  return s;
}

function perBillTip_(u: any): string {
  if (!u.mapped) return PERBILL_TIP;
  if (!u.perBillTarget) return PERBILL_TIP + ' • ยูนิตนี้ยังไม่มีราคาเซ็ตในชีท KPI แท็บ data จึงไม่ระบายสี';
  return 'เปอร์บิล เป้า ' + THB(u.perBillTarget) + ' ขึ้นไป' +
    (u.setPrice ? ' (ราคาเซ็ต ' + fmtNum(u.setPrice) + ' ตามชีท KPI แท็บ data)' : '');
}

function targetTip_(u: any): string {
  if (!u.mapped) return '';
  if (!u.target) return state.channel ? 'เป้ายอดดูได้ที่แท็บ “ทั้งหมด” — เป้าในชีทเป็นยอดรวมทุกช่องทาง' : TARGET_TIP;
  if (u.targetDays && u.rangeDays && u.targetDays < u.rangeDays) {
    return 'ช่วงนี้มีเป้าแค่ ' + u.targetDays + ' จาก ' + u.rangeDays + ' วัน (เดือนที่เหลือชีทไม่ได้ตั้งเป้า)' +
      ' — %บรรลุ นับเฉพาะยอดของวันที่มีเป้า';
  }
  return TARGET_TIP;
}

/* ---------------- แจ้งเตือนยูนิตขาดทุน (บนสุดหน้า Sales) ----------------
 * ขาดทุน ≥2 วันติด = ต้องแก้ด่วนที่สุด (ป้ายแดง) / 1 วัน = เฝ้าระวัง (ป้ายส้ม)
 * ตัวเลขตัดสินจากวันที่จบแล้ว (ถึงเมื่อวาน) — วันนี้ค่าแอดยังเดินอยู่ ยอดขายตามมาทีหลัง
 *
 * หน้าตาใหม่ (ตรวจ UI รอบ 2, 26 ก.ย. 69): เดิมเป็นการ์ดชมพูสูง 3 บรรทัดต่อยูนิต 14 ใบ
 * กินจอ ~1,860px บนคอม / ~4 จอบนมือถือ ก่อนจะเห็นยอดขายตัวแรก
 * → ตาราง 1 แถวต่อยูนิต โชว์ 5 ยูนิตที่หนักสุดก่อน ที่เหลือกด "ดูอีก N ยูนิต"
 *   ข้อมูลครบเท่าเดิมทุกตัว + ปุ่ม/ data-* เดิมทุกตัว (data-drill-unit, #sr-breakeven)
 *   บนมือถือ app-core (classifyTable) แปลงตาราง 7 คอลัมน์เป็นการ์ดต่อแถวให้เอง โดยใช้หัวคอลัมน์เป็นป้าย
 */

/** ทูลทิปของป้าย "กำไรจริงจากชีท" บนหัวการ์ด — บอกว่าเลขมาจากช่องไหนของชีท ให้เปิดเทียบได้เอง */
const LOSS_SHEET_TIP = 'ตัวเลขจากแถว รวม คอลัมน์ กำไรสุทธิ (BI) แท็บสรุปยอดขาย ชีท สร. ของเดือนนี้' +
  ' — เลขเดียวกับในชีทเป๊ะ (อัปเดตวันละครั้ง)';

/** จำนวนยูนิตที่โชว์ก่อนกด "ดูอีก" — รายการเรียงหนักสุดก่อนอยู่แล้ว (งาน sync เรียงตามวันติด แล้วตามยอดขาดทุน) */
const LOSS_SHOW_N = 5;
/**
 * กางครบทุกยูนิตอยู่หรือไม่ — เก็บในหน่วยความจำอย่างเดียว ไม่ลง localStorage (เปิดหน้าใหม่ = หุบเสมอ)
 * แต่ต้องรอดรอบรีเฟรชอัตโนมัติ 75 วิ ไม่งั้นตารางหุบกลับเองตอนกำลังไล่อ่าน
 */
let lossShowAll = false;

/** ช่องตัวเลข: เลขหลัก + บรรทัดเล็กสีจางใต้เลข — ห่อเป็นก้อนเดียว การ์ดบนมือถือจะได้วางป้ายซ้าย/ตัวเลขขวาได้ */
function lossNum_(mainHtml: string, subHtml?: string): string {
  return '<div class="loss-v">' + mainHtml + (subHtml ? '<div class="loss-sub">' + subHtml + '</div>' : '') + '</div>';
}

/** ±฿ พร้อมสีตามเครื่องหมาย (ค่าเริ่มต้น: เขียว = กำไร, แดง = ขาดทุน — คลาสสีจากกติกาสีกลาง .v-*) */
function signedThb_(v: number, posCls = 'v-good'): string {
  const pos = v >= 0;
  return '<b class="' + (pos ? posCls : 'v-bad') + '">' + (pos ? '+' : '-') + THB(Math.abs(v)) + '</b>';
}

/**
 * ตัวเลข 3 ช่องของยูนิตหนึ่ง (ขาย / ค่าแอด / กำไรสุทธิ) — เลือกตัวเลขตามเกณฑ์เดิมทุกกรณี เปลี่ยนแค่หน้าตา
 * ก. มีกำไรจริงจากชีท + มียอดทั้งเดือน → ตัวเลขทั้งเดือนนี้ เช็คกับชีทตรงๆ ได้ (บอสสั่ง 2026-07-31)
 * ข. มีชีทแต่ยังไม่มียอดทั้งเดือน → ตัวเลขเฉพาะช่วงที่ขาดทุนติดกัน (ขาดทุนจริงจากชีท)
 * ค. ยูนิตไม่มีในชีทกำไร → ตัวเลขช่วงที่ขาดทุนติดกัน + "ประมาณจาก ROAS" (ROAS/จุดคุ้มทุนอยู่ในทูลทิปของแถว)
 * ข./ค. ไม่ใช่ตัวเลขทั้งเดือน จึงต้องกำกับ "เฉพาะ N วันที่ขาดทุน" ไว้ใต้เลข ไม่งั้นอ่านตามหัวคอลัมน์ "เดือนนี้" ผิด
 */
function lossCells_(x: any): { sales: string; ads: string; profit: string; rowTip: string } {
  const isSheet = x.basis === 'profit' || x.basis === 'mixed';
  if (isSheet && typeof x.monthProfit === 'number') {
    const pos = x.monthProfit >= 0;
    // ทั้งเดือนกำไรแต่เพิ่งขาดทุนติดกันช่วงท้าย → บอกยอดขาดทุนช่วงนั้นด้วย ไม่งั้นช่อง "ขาดทุนติดกัน"
    // กับตัวเลขสีเขียวอ่านแล้วขัดกันเอง (ทีมทักมาจริง 2026-08-07 เคส U3)
    const streakNote = pos && x.loss > 0
      ? '<div>' + fmtNum(x.days) + ' วันล่าสุดขาดทุนรวม <span class="v-bad">' + THB(x.loss) + '</span></div>'
      : '';
    return {
      sales: lossNum_(THB(x.monthSales || 0)),
      ads: lossNum_(THB(x.monthAds || 0)),
      profit: lossNum_(signedThb_(x.monthProfit),
        '<div>(ขาดทุน ' + fmtNum(x.monthLossDays || 0) + ' วันตั้งแต่ต้นเดือน)</div>' + streakNote),
      rowTip: '',
    };
  }
  // คำกำกับอยู่ใต้ "ขาย" (คอลัมน์ตัวเลขแรก) พอ — ค่าแอดช่องถัดไปเป็นช่วงเดียวกัน ใส่ซ้ำทุกช่องแล้วรก
  const span = 'เฉพาะ ' + fmtNum(x.days) + ' วันที่ขาดทุน';
  if (isSheet) {
    return {
      sales: lossNum_(THB(x.revenue), span),
      ads: lossNum_(THB(x.spend)),
      profit: lossNum_('<b class="v-bad">-' + THB(x.loss) + '</b>', span),
      rowTip: '',
    };
  }
  // loss = ค่าแอด − ยอดขาย ของช่วงนั้น (ยังไม่หักต้นทุนสินค้า) — ติดลบได้ถ้าจุดคุ้มทุนที่ตั้งไว้สูงกว่า 1
  // กรณีนั้นโชว์เป็น + สีส้ม: ขายได้มากกว่าค่าแอด แต่ยังไม่ถึงจุดคุ้มทุน (ไม่ใช่สีเขียว "กำไร")
  return {
    sales: lossNum_(THB(x.revenue), span),
    ads: lossNum_(THB(x.spend)),
    profit: lossNum_(signedThb_(-(Number(x.loss) || 0), 'v-warn'),
      'ROAS ' + roasFmt(x.roas) + ' / คุ้มทุน ' + roasFmt(Number(x.breakEven || 1)) + ' (ประมาณ)'),
    rowTip: 'ROAS ' + roasFmt(x.roas) +
      ' (จุดคุ้มทุนที่ตั้งไว้ ' + roasFmt(Number(x.breakEven || 1)) +
      ' — ยูนิตนี้ยังไม่มีในชีทกำไร จึงใช้ ROAS โดยประมาณ) • ตัวเลขในแถวนี้ = ' + span,
  };
}

/** 1 แถวของตารางยูนิตขาดทุน */
function lossRowHtml_(x: any): string {
  const urgent = x.level === 'urgent';
  const c = lossCells_(x);
  const owners = (x.owners || []).length
    ? (x.owners as string[]).map(function (o) { return '<span class="chip">' + esc(o) + '</span>'; }).join('')
    : '<span title="ไปจับคู่แอดมินกับยูนิตที่หน้าจับคู่ยูนิต">' + statusPill('warn', 'ยังไม่ระบุผู้รับผิดชอบ') + '</span>';
  return '<tr class="' + (urgent ? 'loss-urgent' : 'loss-watch') + '"' + (c.rowTip ? ' title="' + esc(c.rowTip) + '"' : '') + '>' +
    // ช่องแรก = หัวการ์ดบนมือถือ (app-core ติด class tc-title ให้เอง) + แถบสีบางๆ ทางซ้ายแทนการระบายพื้นทั้งแถว
    '<td class="loss-u">' + esc(x.product || x.u) + ' <span class="chip">' + esc(x.u) + '</span>' + noteChip_(x.note) + '</td>' +
    '<td title="' + (urgent ? 'แก้ด่วนที่สุด' : 'เฝ้าระวัง') + ' — ขาดทุน ' + fmtNum(x.days) + ' วันติด">' +
      statusPill(urgent ? 'bad' : 'warn', (urgent ? 'ด่วน · ' : 'เฝ้าระวัง · ') + fmtNum(x.days) + ' วัน') + '</td>' +
    '<td class="num">' + c.sales + '</td>' +
    '<td class="num">' + c.ads + '</td>' +
    '<td class="num">' + c.profit + '</td>' +
    '<td><div class="loss-who">' + owners + '</div></td>' +
    // ปุ่มที่ซ้ำทุกแถว = ปุ่มแบบข้อความ (ตรวจ UI ข้อ C2) — ปุ่มกรอบ 5-14 อันซ้อนกันแย่งสายตาจากตัวเลข
    '<td class="loss-act"><button type="button" class="btn-mini btn-text" data-drill-unit="' + esc(x.u) + '">ดูรายละเอียด →</button></td>' +
    '</tr>';
}

function lossAlertHtml_(a: any): string {
  if (!a) return '';
  const list = (a.alerts || []) as any[];
  if (!list.length) return '';
  const urgentN = list.filter(function (x: any) { return x.level === 'urgent'; }).length;
  const watchN = list.length - urgentN;
  const anySheet = list.some(function (x: any) { return x.basis === 'profit' || x.basis === 'mixed'; });
  // หัวการ์ดบรรทัดเดียวบอกทั้งจำนวนและระดับ — ไม่ต้องไล่นับจากรายการ
  // งบสีแดง (ตรวจ UI ข้อ B3): ถ้าเกินครึ่งอยู่ระดับเดียวกัน หัวข้อเป็นสีปกติ — แดงทั้งหัวข้อตอน 13 จาก 14 ยูนิต
  // "ด่วน" ทำให้ตาชินกับสีแดงจนไม่เห็นอะไรเลย · ยังเป็นแดงเมื่อยูนิตด่วนมีไม่ถึงครึ่ง (= เรื่องที่ต้องรีบแยกออกมาให้เห็น)
  // รายการเรียงหนักสุดก่อนอยู่แล้ว (งานคำนวณเรียงตามวันขาดทุนติดกัน แล้วตามยอดขาดทุน)
  let headline: string;
  if (!urgentN) {
    headline = fmtNum(watchN) + ' ยูนิตเฝ้าระวัง (ขาดทุน 1 วัน)';
  } else if (urgentN * 2 > list.length) {
    headline = fmtNum(list.length) + ' ยูนิตมีสัญญาณขาดทุน · ขาดทุน 2 วันขึ้นไป ' + fmtNum(urgentN) + ' ยูนิต' +
      (watchN ? ' · 1 วัน ' + fmtNum(watchN) + ' ยูนิต' : '');
  } else {
    headline = '<span class="tx-bad">' + fmtNum(urgentN) + ' ยูนิตขาดทุน 2 วันขึ้นไป</span>' +
      (watchN ? ' · ' + fmtNum(watchN) + ' เฝ้าระวัง' : '');
  }
  const shown = lossShowAll ? list : list.slice(0, LOSS_SHOW_N);
  const hiddenN = list.length - LOSS_SHOW_N;
  return '<div class="card loss-card">' +
    '<div class="card-head">' +
      '<h3>' + headline + '</h3>' +
      '<div class="card-actions"><button type="button" class="btn-mini" id="sr-breakeven">' + icon(ICON_FOR.settings) + 'ตั้งค่ายูนิต</button></div>' +
    '</div>' +
    // ที่มาของตัวเลขบอกครั้งเดียวบนหัว (เดิมแปะป้าย "กำไรจริงจากชีท" ซ้ำทุกยูนิต)
    // แถวที่ไม่มีในชีทจะมีคำ "ประมาณจาก ROAS" กำกับเฉพาะแถวนั้นแทน
    '<div class="card-sub">' +
      (anySheet
        ? '<span class="chip" title="' + esc(LOSS_SHEET_TIP) + '">' + icon(ICON_FOR.excel, { size: 14 }) + 'กำไรจริงจากชีท</span> '
        : '') +
      'นับถึง ' + esc(a.throughDate ? dateTh(a.throughDate) : '') + ' (วันที่จบแล้ว)' +
    '</div>' +
    // นิยาม/วิธีคิดพับไว้ให้กดเปิดเมื่ออยากตรวจกับชีท (เดิมยัดคำอธิบาย ~340 ตัวอักษรไว้ข้างนอก กิน 9 บรรทัดบนมือถือ)
    '<details class="sub-more"><summary>ตัวเลขนี้คิดยังไง / เทียบกับชีทยังไง</summary>' +
      '<div>' +
        'วันนี้ยังไม่นับเพราะค่าแอดยังเดินอยู่ • ' +
        '<b>กำไรสุทธิ = ตัวเลขแถว "รวม" คอลัมน์กำไรสุทธิ แท็บสรุปยอดขาย ชีท สร. ของเดือนนี้</b> ' +
        '(<b class="v-good">เขียว = กำไร</b> • <b class="v-bad">แดง = ขาดทุน</b> — เปิดชีทเทียบได้เลขเดียวกัน) • ' +
        '"ขาดทุนติดกัน" = จำนวนวันขาดทุนติดต่อกันล่าสุด (ป้ายแดง = 2 วันขึ้นไป แก้ด่วน, ป้ายส้ม = 1 วัน เฝ้าระวัง) • ' +
        'ยูนิตที่ไม่มีในชีทใช้ ROAS &lt; จุดคุ้มทุนแทนโดยประมาณ' +
      '</div>' +
    '</details>' +
    '<div class="table-scroll"><table class="tbl loss-tbl"><thead><tr>' +
      '<th>ยูนิต</th><th>ขาดทุนติดกัน</th>' +
      '<th class="num">ขายเดือนนี้</th><th class="num">ค่าแอด</th><th class="num">กำไรสุทธิเดือนนี้</th>' +
      // หัวคอลัมน์ปุ่มเว้นว่าง — การ์ดบนมือถือจะไม่มีป้ายหน้าปุ่ม (ปุ่มบอกตัวเองอยู่แล้ว)
      '<th>ผู้รับผิดชอบ</th><th aria-label="รายละเอียด"></th>' +
    '</tr></thead><tbody>' + shown.map(lossRowHtml_).join('') + '</tbody></table></div>' +
    (hiddenN > 0
      ? '<div class="loss-more"><button type="button" class="btn-mini" id="sr-loss-more" aria-expanded="' + (lossShowAll ? 'true' : 'false') + '">' +
          (lossShowAll ? icon(ICON_FOR.collapse) + 'ย่อ' : icon(ICON_FOR.expand) + 'ดูอีก ' + fmtNum(hiddenN) + ' ยูนิต') +
        '</button></div>'
      : '') +
  '</div>';
}

/**
 * กด "ดูอีก N ยูนิต" / "ย่อ" — วาดใหม่เฉพาะการ์ดนี้ ไม่ render ทั้งหน้า
 * (ทั้งหน้ามีกราฟ/ตารางรายวันหนักๆ และจะรีเซ็ตสิ่งที่คนกางค้างไว้ในการ์ดอื่น)
 * ตารางที่เพิ่งใส่เข้าไปยังไม่มี data-cards → app-core จับได้เองแล้วแปลงเป็นการ์ดบนมือถือ
 */
function toggleLossList_(container: HTMLElement): void {
  const card = container.querySelector('.loss-card');
  if (!card || !lastData) return;
  lossShowAll = !lossShowAll;
  const wasOpen = !!(card.querySelector('details.sub-more') as HTMLDetailsElement | null)?.open;
  const tmp = document.createElement('div');
  tmp.innerHTML = lossAlertHtml_(lastData.unitAlerts);
  const fresh = tmp.firstElementChild as HTMLElement | null;
  if (!fresh) return;
  card.replaceWith(fresh);
  const det = fresh.querySelector('details.sub-more') as HTMLDetailsElement | null;
  if (det && wasOpen) det.open = true;
  const be = fresh.querySelector('#sr-breakeven');
  if (be) be.addEventListener('click', openBreakEvenEditor);
  bindDrillRows(fresh, state.channel);
  const more = fresh.querySelector('#sr-loss-more') as HTMLElement | null;
  if (more) {
    more.addEventListener('click', function () { toggleLossList_(container); });
    more.focus({ preventScroll: true });
    // ตอน "ย่อ" ปุ่มจะกระโดดขึ้นไปหลายร้อย px — เลื่อนตามไปให้ปุ่มอยู่กลางจอ คนจะได้ไม่หลงว่าอยู่ตรงไหน
    if (!lossShowAll) {
      // รอ 2 เฟรม: เฟรมแรก app-core จัดตารางเป็นการ์ด (มือถือ) เฟรมถัดไปถึงจะวัดตำแหน่งจริงได้
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          const r = more.getBoundingClientRect();
          if (r.top < 0 || r.bottom > window.innerHeight) more.scrollIntoView({ block: 'center' });
        });
      });
    }
  }
}

/** ระดับความคืบหน้าเทียบเป้า — ใช้เกณฑ์กลาง (color-rules.ts pctKind): ถึงเป้า = good (เขียว) · 80–99% = mid (ส้ม) · ต่ำกว่า = low (แดง)
 *  (เดิมหน้านี้ใช้ 50% เป็นเส้นแดง ต่างจากหน้าอื่น — ตรวจ UI ข้อ E3 ให้ทุกหน้าใช้เกณฑ์เดียวกัน) */
function attainLevel_(v: number): string {
  const k = pctKind(v);
  return k === 'good' ? 'good' : k === 'warn' ? 'mid' : 'low';
}

/**
 * แถบความคืบหน้า "ยอดขายตอนนี้ เทียบเป้าของช่วงที่เลือก" — ทีมขอ 2026-09-15 ตามตัวอย่างหน้าวิเคราะห์สื่อของทีม
 * แถบเต็มสุดที่ 100% แต่ตัวเลขโชว์ค่าจริง (เช่น 147%) · ไม่มีเป้า / แท็บ Facebook, LINE = "—"
 */
function attainBarHtml_(u: any): string {
  if (u.attain === null || u.attain === undefined) return dash();
  const w = Math.max(0, Math.min(100, Number(u.attain) || 0));
  return '<div class="sr-prog ' + attainLevel_(u.attain) + '" role="progressbar" aria-valuemin="0" aria-valuemax="100"' +
    // valuenow ตันที่ 100 ตามความกว้างแถบ — valuetext บอกค่าจริงให้โปรแกรมอ่านจอ (147% ไม่ใช่ถูกอ่านเป็น 100)
    ' aria-valuenow="' + Math.round(w) + '" aria-valuetext="' + esc(pct1(u.attain)) + '" aria-label="ถึงเป้า">' +
    // ความกว้างแถบเป็นค่าจากข้อมูล (ไม่ใช่การจัดหน้า) จึงยังต้องอยู่ใน style=""
    '<span class="sr-prog-track"><i style="width:' + w + '%"></i></span>' +
    // พื้นจางของตัวเลขสีอยู่ที่ span — <b> กว้างขั้นต่ำ 3.6em ให้แถบทุกแถวยาวเท่ากัน ถ้าทาที่ <b> พื้นจะกว้างเกินตัวเลข
    '<b><span>' + pct1(u.attain) + '</span></b></div>';
}

/**
 * แถบสรุป "ยกเลิก/ตีกลับ" ใต้การ์ดแหล่งที่มา + ปุ่มเปิดตารางรายคน/รายเดือน
 * นับจากสถานะบนใบออเดอร์ ไม่ใช่ใบคืนสินค้า — Pancake /orders_returned ของร้านนี้ว่างเปล่า
 */
function cancelSummary_(c: any): string {
  if (!c || !c.orders) return '';
  // ป้ายส้ม (เฝ้าดู) ไม่ใช่แดง — ยอดยกเลิกเป็นข้อมูลให้ติดตาม ไม่ใช่เรื่องที่ต้องแก้วันนี้ (ตรวจ UI ข้อ B3)
  return '<div class="pill-grid sr-sum-row">' +
    statusPill('warn', 'ยกเลิก/ตีกลับ ' + fmtNum(c.orders) + ' ใบ') +
    '<span class="chip">' + statIcon('revenue') + THB(c.value) + '</span>' +
    (c.rate === null ? '' : '<span class="chip">' + statIcon('cancelRate') + pct2(c.rate) + ' ของใบทั้งหมด</span>') +
    '<button type="button" class="btn-mini" id="sr-cancels">' + icon('list') + 'ดูรายคน / รายเดือน</button>' +
    '</div>';
}

/**
 * แถบสรุป "สินค้าตีกลับ" — คนละก้อนกับยกเลิก
 * ยกเลิก = ปิดใบก่อนส่ง (อยู่ในสถานะออเดอร์ของ Pancake)
 * ตีกลับ = ส่งไปแล้วของเดินทางกลับ (Pancake ไม่มีข้อมูลนี้เลย ทีมกรอกมือในชีทรายเดือน)
 */
function returnSummary_(t: any): string {
  if (!t || !t.orders) return '';
  return '<div class="pill-grid sr-sum-row">' +
    statusPill('warn', 'ตีกลับ ' + fmtNum(t.orders) + ' ใบ') +
    '<span class="chip">' + statIcon('revenue') + THB(t.value) + '</span>' +
    '<span class="chip">' + statIcon('admin') + 'แอดมิน ' + fmtNum(t.adminOrders) + ' / CRM ' + fmtNum(t.crmOrders) + '</span>' +
    '<button type="button" class="btn-mini" id="sr-returns">' + icon('list') + 'ดูรายคน / รายสินค้า</button>' +
    '</div>';
}

/** ชื่อเดือนรูปแบบ 'YYYY-MM' → "ก.ย. 69" (ตัวจัดรูปแบบกลาง) · ชื่อแบบอื่น (เช่น ชื่อแท็บในชีท) คงตามเดิม */
function monthName_(name: unknown): string {
  const s = String(name || '');
  return /^\d{4}-\d{2}/.test(s) ? monthTh(s) : s;
}

/** ตารางนับใบ + มูลค่า ในหน้าต่างยกเลิก/ตีกลับ (ใช้ร่วม 2 หน้าต่าง) — firstCol 'เดือน' แปลงชื่อเดือนเป็นแบบไทยสั้น */
function countTableHtml_(title: string, rows: any[], firstCol: string): string {
  if (!rows.length) return '';
  const body = rows.map(function (x: any, i: number) {
    return '<tr><td>' + (i + 1) + '</td><td>' + esc(firstCol === 'เดือน' ? monthName_(x.name) : x.name) + '</td>' +
      '<td class="num">' + fmtNum(x.orders) + '</td><td class="num">' + THB(x.value) + '</td></tr>';
  }).join('');
  return '<h4 class="sr-h4">' + title + '</h4>' +
    '<div class="table-scroll"><table class="tbl"><thead><tr><th>#</th><th>' + firstCol +
    '</th><th class="num">ใบ</th><th class="num">มูลค่า</th></tr></thead><tbody>' + body + '</tbody></table></div>';
}

function openReturnDrill(): void {
  const t = (lastData && lastData.returns) || null;
  if (!t || !t.orders) { toast('ไม่มีสินค้าตีกลับในช่วงนี้', 'info'); return; }
  const tbl = countTableHtml_;
  openModal(
    '<div class="modal-head"><h3>สินค้าตีกลับ</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub">' + esc((lastData && lastData.rangeLabel) || '') +
      ' — นับตาม<b>วันที่รับตีกลับ</b> (ของที่สั่งเดือนก่อนแล้วกลับมาเดือนนี้ จะอยู่ในเดือนนี้) • ' +
      'ที่มา: ชีท "สรุปตีกลับ" ที่ทีมกรอก ไม่ใช่ข้อมูลจาก Pancake</div>' +
    '<div class="pill-grid">' +
      '<span class="chip">' + statIcon('bills') + fmtNum(t.orders) + ' ใบ</span>' +
      '<span class="chip">' + statIcon('revenue') + '<span class="mini-lbl">มูลค่า</span>' + THB(t.value) + '</span>' +
      '<span class="chip">' + statIcon('admin') + '<span class="mini-lbl">แอดมิน</span>' + fmtNum(t.adminOrders) + ' ใบ / ' + THB(t.adminValue) + '</span>' +
      '<span class="chip">' + statIcon('crm') + '<span class="mini-lbl">CRM</span>' + fmtNum(t.crmOrders) + ' ใบ / ' + THB(t.crmValue) + '</span>' +
      '</div>' +
    tbl('แยกตามเดือน', t.byMonth || [], 'เดือน') +
    tbl('แยกตามคน (แอดมิน + CRM)', t.byStaff || [], 'ชื่อเล่น') +
    tbl('แยกตามสินค้า', t.byProduct || [], 'สินค้า')
  );
}

function openCancelDrill(): void {
  const c = (lastData && lastData.cancels) || null;
  if (!c || !c.orders) { toast('ไม่มีใบยกเลิก/ตีกลับในช่วงนี้', 'info'); return; }
  const tbl = countTableHtml_;
  openModal(
    '<div class="modal-head"><h3>ออเดอร์ยกเลิก / ตีกลับ</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub">' + esc((lastData && lastData.rangeLabel) || '') +
      ' — นับจาก<b>สถานะบนใบออเดอร์</b> (ยกเลิก / ตีกลับ / ตีกลับบางส่วน / ลบ) ' +
      'ไม่ใช่ใบคืนสินค้า เพราะระบบคืนสินค้าของ Pancake ยังไม่มีใบไหนถูกเปิดเลย</div>' +
    '<div class="pill-grid">' +
      '<span class="chip">' + statIcon('bills') + fmtNum(c.orders) + ' ใบ</span>' +
      '<span class="chip">' + statIcon('revenue') + '<span class="mini-lbl">มูลค่า</span>' + THB(c.value) + '</span>' +
      (c.rate === null ? '' : '<span class="chip">' + statIcon('cancelRate') + pct2(c.rate) + ' ของใบทั้งหมด</span>') +
      '</div>' +
    tbl('แยกตามสถานะ', c.byStatus || [], 'สถานะ') +
    tbl('แยกตามเดือน', c.byMonth || [], 'เดือน') +
    tbl('แยกตามคนขาย (สูงสุด 50 คน)', c.byPerson || [], 'คนขาย')
  );
}

/** ยอดขายรายสัปดาห์ของยูนิต — แท่งเทียบกันในช่วงที่เลือก (บรีฟ: "ยอดขายรายสัปดาห์ของเดือน") */
function weeklyBlock_(weekly: any[]): string {
  if (!weekly || weekly.length < 2) return '';   // สัปดาห์เดียวไม่มีอะไรให้เทียบ
  const items = weekly.map(function (w: any) {
    // วันที่รูปแบบกลาง "22 ก.ย. 69" (ตรวจ UI ข้อ E2) — เดิมเป็น "22/09"
    const wk = String(w.week || '');
    return {
      label: 'สัปดาห์ ' + (/^\d{4}-\d{2}-\d{2}$/.test(wk) ? dateTh(wk) : wk),
      value: w.revenue || 0,
      display: THB(w.revenue),
    };
  });
  return '<h4 class="sr-h4">ยอดขายรายสัปดาห์ (วันที่กำกับ = วันจันทร์ต้นสัปดาห์)</h4>' +
    '<div class="hbar-wide sr-mb">' + hbarRows(items) + '</div>';
}

/* ---------------- การ์ด PN ROAS ในหน้าต่างยูนิต (พีสั่ง 22 ต.ค. 69) ----------------
 * 11 ค่าชุดเดียวกับการ์ด PN ROAS ที่บอทส่งในไลน์ — ระบบ pn-infinity คิดให้ (apiRoasCard → lib/pnroas.ts)
 * ฝั่งนี้ไม่คิดสูตรเอง โชว์ตามที่ได้มา: null = "—" (ไม่ใช่ 0) · ผ่านเกณฑ์ ROAS อีกฝั่งตัดสิน (≥ 2.5 ก่อนปัด)
 * กติกาต่างจากตัวเลขอื่นในหน้านี้ (ทุกช่องทาง · บิลยืนยันแล้ว) จึงบอกไว้ใต้หัวข้อ กันคนเทียบแล้วงง
 * ตาราง: แถว = 11 ค่า เรียงตามการ์ดในไลน์ · คอลัมน์ = รวมยูนิต / แอดมิน (ยอดมากก่อน) / บอท (เฉพาะช่วงที่มีบิลบอท) / ไม่ระบุคน
 * ถามครั้งเดียวต่อช่วงวันที่ แล้วใช้ซ้ำ 5 นาที (เปิดยูนิตอื่นในช่วงเดียวกันไม่ถามใหม่) */
const RC_TTL_MS = 5 * 60 * 1000;
const rcCache_: Record<string, { at: number; p: Promise<any> }> = {};

const RC_ROWS: Array<{ key: string; label: string; fmt: (v: number) => string }> = [
  { key: 'roas', label: 'ROAS (เกณฑ์ 2.5)', fmt: function (v) { return v.toFixed(1) + 'x'; } },
  { key: 'sales', label: 'ยอดขายรวม', fmt: THB },
  { key: 'spend', label: 'งบที่ใช้ไป', fmt: THB },
  { key: 'adPct', label: '%ค่า ADS', fmt: function (v) { return fmtNum(v) + '%'; } },
  { key: 'orders', label: 'ออเดอร์ใหม่', fmt: fmtNum },
  { key: 'perBill', label: 'เปอร์บิลรวม', fmt: THB },
  { key: 'newChats', label: 'คนทักใหม่', fmt: fmtNum },
  { key: 'contacts', label: 'รวมคนเข้า', fmt: fmtNum },
  { key: 'tags', label: 'คนเข้า (แท็ก)', fmt: fmtNum },
  { key: 'costPerChat', label: 'ต้นทุนทัก', fmt: thb2_ },
  { key: 'closePct', label: '%ปิด', fmt: function (v) { return fmtNum(v) + '%'; } },
];

function rcCell_(key: string, fmt: (v: number) => string, f: any, none: string): string {
  const v = f ? f[key] : null;
  if (v === null || v === undefined || !isFinite(Number(v))) return '<span class="tx-muted" title="' + none + '">—</span>';
  const txt = fmt(Number(v));
  // ผ่าน/ไม่ผ่าน เขียนเป็นคำใต้ตัวเลขด้วย ไม่พึ่งสีอย่างเดียว (เหมือนหน้าเว็บของการ์ด)
  if (key !== 'roas' || f.roasPass === null || f.roasPass === undefined) return txt;
  return tintVal(txt, f.roasPass ? 'good' : 'bad') + '<span class="rc-pass">' + (f.roasPass ? 'ผ่าน' : 'ไม่ผ่าน') + '</span>';
}

function rcTableHtml_(u: any, code: string): string {
  const unknown = 'ไม่ทราบค่า';
  const cols = [{ name: 'รวม ' + code, f: u.total, cls: 'rc-total', none: unknown }]
    .concat((u.admins || []).map(function (a: any) { return { name: a.name || 'ไม่ทราบชื่อ', f: a, cls: '', none: unknown }; }))
    .concat(u.bot ? [{ name: 'บอท', f: u.bot, cls: 'rc-bot', none: 'บอทมีแค่ยอดขายกับออเดอร์' }] : [])
    .concat([{ name: 'ไม่ระบุคน', f: u.others, cls: 'rc-others', none: unknown }]);
  const head = '<tr><th>ตัวเลข</th>' + cols.map(function (c) {
    return '<th class="num ' + c.cls + '">' + esc(c.name) + '</th>';
  }).join('') + '</tr>';
  const body = RC_ROWS.map(function (r) {
    return '<tr><td>' + r.label + '</td>' + cols.map(function (c) {
      return '<td class="num ' + c.cls + '">' + rcCell_(r.key, r.fmt, c.f, c.none) + '</td>';
    }).join('') + '</tr>';
  }).join('');
  return '<div class="table-scroll"><table class="tbl rc-tbl" data-cards="off"><thead>' + head +
    '</thead><tbody>' + body + '</tbody></table></div>';
}

/** "09:00 น." (วันนี้) / "21 ต.ค. 69 23:40 น." (วันอื่น) — เวลาไทย */
function rcAsOf_(iso: unknown): string {
  const t = Date.parse(String(iso || ''));
  if (!isFinite(t)) return '';
  const b = new Date(t + 7 * 3600 * 1000).toISOString();
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  return (b.slice(0, 10) === today ? '' : dateTh(b.slice(0, 10)) + ' ') + b.slice(11, 16) + ' น.';
}

function rcBodyHtml_(d: any, code: string): string {
  if (d.notYet) return '<div class="rc-state">ช่วงวันที่ที่เลือกยังไม่ถึง — ยังไม่มีตัวเลขการ์ด ROAS</div>';
  if (d.tooLong) {
    return '<div class="rc-state">การ์ด ROAS ดูได้ทีละไม่เกิน ' + fmtNum(d.maxDays) + ' วัน — เลือกช่วงวันที่ให้สั้นลง</div>';
  }
  if (d.error) {
    return '<div class="rc-state"><span>อ่านตัวเลขการ์ด ROAS ไม่สำเร็จ — ' + esc(d.error) + '</span>' +
      '<button type="button" class="btn-mini" data-rc-retry>ลองใหม่</button></div>';
  }
  const u = d.units && d.units[code];
  if (!u) return '<div class="rc-state">ยูนิตนี้ยังไม่มีในระบบการ์ด ROAS</div>';
  // วันที่จริงที่การ์ดครอบ — เปิดหน้าไว้ข้ามเที่ยงคืน หัวหน้าต่างยังเขียน "วันนี้" ของเมื่อวาน แต่การ์ดเป็นวันใหม่แล้ว
  const span = d.from ? dateTh(d.from) + (d.to && d.to !== d.from ? ' – ' + dateTh(d.to) : '') : '';
  const meta = [
    span,
    rcAsOf_(d.spendAsOf) ? 'งบ ณ ' + rcAsOf_(d.spendAsOf) : '',
    rcAsOf_(d.chatsAsOf) ? 'คนทัก ณ ' + rcAsOf_(d.chatsAsOf) : '',
  ].filter(Boolean).map(function (s) { return '<span class="sr-nowrap">' + esc(s) + '</span>'; }).join(' • ');
  return '<div class="sr-note rc-note">ตัวเลขชุดเดียวกับการ์ดในไลน์ — นับทุกช่องทาง เฉพาะบิลยืนยันแล้ว ' +
      'จึงอาจไม่เท่ากับตัวเลขด้านบน' +
      (u.bot ? '<br>บอท = บิลที่บอทเปิด รวมใบที่แอดมินรับต่อ • คนทักกับงบของบิลบอทยังนับที่แอดมินและไม่ระบุคน ROAS กับ %ปิดของแอดมินจึงดูต่ำได้' : '') +
      (meta ? '<br>' + meta : '') + '</div>' +
    rcTableHtml_(u, code);
}

/** ช่องว่างในหน้าต่างยูนิต — ยูนิตที่ยังไม่จัดกลุ่มไม่มีรหัส จึงไม่มีการ์ด */
function roasCardSlot_(unit: any): string {
  if (!unit.mapped || !unit.u) return '';
  return '<div class="rc-wrap" data-rc-slot=""><h4 class="sr-h4">การ์ด PN ROAS</h4>' +
    '<div class="rc-body"><div class="rc-state">กำลังโหลดตัวเลขการ์ด ROAS…</div></div></div>';
}

function loadRoasCard_(unit: any, force?: boolean): void {
  const code = String(unit.u || '').trim().toUpperCase();
  const slot = document.querySelector('#modal-root [data-rc-slot]') as HTMLElement | null;
  if (!slot || !code) return;
  const params = { preset: state.preset, from: state.from, to: state.to };
  // วันที่ไทยของวันนี้อยู่ในกุญแจด้วย — "วันนี้" ที่จำไว้ก่อนเที่ยงคืนห้ามเอามาใช้หลังเที่ยงคืน
  const key = JSON.stringify(params) + '|' + new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const tag = code + '|' + key;
  slot.setAttribute('data-rc-slot', tag);
  let c = rcCache_[key];
  if (force || !c || Date.now() - c.at > RC_TTL_MS) {
    const p = serverCall<any>('apiRoasCard', params);
    c = rcCache_[key] = { at: Date.now(), p: p };
  }
  const entry = c;
  const forget = function () { if (rcCache_[key] === entry) delete rcCache_[key]; };   // พลาดแล้วไม่จำ — ลองใหม่ต้องถามจริง
  const paint = function (d: any) {
    if (d && d.error) forget();   // ก่อนเช็คหน้าต่าง — ปิดหน้าต่างไปแล้ว ความพลาดก็ต้องไม่ค้างในที่จำ
    // ผู้ใช้ปิดหน้าต่าง/เปิดยูนิตอื่นไปแล้ว = ไม่วาดทับ
    const cur = document.querySelector('#modal-root [data-rc-slot]') as HTMLElement | null;
    if (!cur || cur.getAttribute('data-rc-slot') !== tag) return;
    if (!d || d.configured === false) { cur.remove(); return; }
    const body = cur.querySelector('.rc-body') as HTMLElement;
    body.innerHTML = rcBodyHtml_(d, code);
    const retry = body.querySelector('[data-rc-retry]');
    if (retry) retry.addEventListener('click', function () {
      body.innerHTML = '<div class="rc-state">กำลังโหลดตัวเลขการ์ด ROAS…</div>';
      loadRoasCard_(unit, true);
    });
  };
  // คำขอพัง (เครือข่าย/เซิร์ฟเวอร์เราหมดเวลา) — ข้อความดิบเป็นภาษาเทคนิค ใช้ข้อความคงที่แทน
  entry.p.then(paint, function () { paint({ error: 'เชื่อมต่อไม่ได้ ลองใหม่อีกครั้ง' }); });
}

/** ยูนิต (สินค้า) → เพจในยูนิตนั้นขายได้เท่าไร (คลิกเพจเจาะดูสินค้าต่อได้) */
function openUnitDrill(unitKey: string, chKey: string): void {
  const top = topOf(chKey);
  const unit = (top.units || []).filter(function (u: any) { return String(u.key) === String(unitKey); })[0];
  if (!unit) { toast('ไม่พบยูนิตนี้ — ลองรีเฟรชหน้าอีกครั้ง', 'warn'); return; }
  const pages = unit.pages || [];
  const title = (unit.mapped ? (esc(unit.product || unit.u) + (unit.u ? ' <span class="chip">' + esc(unit.u) + '</span>' : '')) : 'ยังไม่จัดกลุ่ม') + noteChip_(unit.note);
  const rows = pages.map(function (p: any, i: number) {
    // เพจร้านลาว (เงินกีบ) ไม่มีรายการสินค้าในระบบ — แถวกดไม่ได้
    if (p.cur === 'LAK') {
      return '<tr title="ยอดเงินกีบจากร้าน POS ลาว">' +
        '<td>' + (i + 1) + '</td><td>' + esc(p.name) + '</td><td class="num">' + LAK_(p.revenue) +
        '</td><td class="num">' + fmtNum(p.orders) + '</td></tr>';
    }
    return '<tr class="clickable" data-drill-page="' + esc(p.name) + '" title="คลิกดูสินค้าของเพจนี้">' +
      '<td>' + (i + 1) + '</td><td>' + esc(p.name) + '</td><td class="num">' + THB(p.revenue) +
      '</td><td class="num">' + fmtNum(p.orders) + '</td></tr>';
  }).join('');
  // ยูนิตลาว: ยอดเป็นกีบ (+ ≈ บาท) · เปอร์บิลบาทหารเฉพาะใบบาท · หลังหักค่าแอดเป็นบาทที่แปลงแล้ว (ใส่ ≈ กำกับ)
  const lak = unit.lak || null;
  const lakOnly = !!lak && !(Number(unit.revenue) > 0);
  const thbOrders = lak ? unit.orders - lak.orders : unit.orders;
  const revChip = lak
    ? '<span class="chip" title="' + esc(laosFxNote_()) + '">' + statIcon('revenue') + '<span class="mini-lbl">ยอดขาย</span>' +
        (lakOnly ? '' : THB(unit.revenue) + ' + ') + LAK_(lak.revenue) +
        (lak.thb === null ? '' : ' (≈ ' + THB(lak.thb) + ')') + '</span>'
    : '<span class="chip">' + statIcon('revenue') + '<span class="mini-lbl">ยอดขาย</span>' + THB(unit.revenue) + '</span>';
  const pbVal = lakOnly ? perBill_(lak.revenue, lak.orders) : perBill_(unit.revenue, thbOrders);
  const pbChip = pbVal === null ? ''
    : '<span class="chip" title="' + PERBILL_TIP + '">' + statIcon('perBill') + '<span class="mini-lbl">เปอร์บิล</span>' +
      (lakOnly ? LAK_(pbVal) : THB(pbVal)) + '</span>';
  openModal(
    '<div class="modal-head"><h3>' + title + '</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub">' + esc((lastData && lastData.rangeLabel) || '') +
      ' • ' + chLabelHtml_(chKey) + '</div>' +
    '<div class="pill-grid">' +
      revChip +
      '<span class="chip">' + statIcon('orders') + fmtNum(unit.orders) + ' ออเดอร์</span>' +
      pbChip +
      '<span class="chip">' + statIcon('pages') + fmtNum(pages.length) + ' เพจ</span>' +
      (unit.share === null ? '' : '<span class="chip">' + statIcon('share') + '<span class="mini-lbl">สัดส่วน</span>' + pct1(unit.share) + '</span>') +
      (unit.spend ? '<span class="chip">' + statIcon('adSpend') + '<span class="mini-lbl">ค่าแอด</span>' + THB(unit.spend) + '</span>' : '') +
      (unit.roas === null ? '' : '<span class="chip"' + (lak ? ' title="' + esc(laosFxNote_()) + '"' : '') + '>' +
        statIcon('roas') + '<span class="mini-lbl">ROAS</span>' + roasFmt(unit.roas) + '</span>') +
      (unit.afterAds === null ? '' : '<span class="chip"' + (lak ? ' title="' + esc(laosFxNote_()) + '"' : '') + '>' +
        statIcon('afterAds') + '<span class="mini-lbl">หลังหักค่าแอด</span>' + (lak ? '≈ ' : '') + THB(unit.afterAds) + '</span>') +
      (unit.costPerMsg === null ? '' : '<span class="chip">' + statIcon('costPerMsg') + '<span class="mini-lbl">ค่าทัก</span>' + thb2_(unit.costPerMsg) + '</span>') +
      // ตัวเดียวกับตัวหารของ %ปิด/ค่าทัก ข้างๆ (เดิมโชว์ reached = รวมเพจ LINE → U4 327 แต่ตัวหาร 315)
      (unit.closeBase ? '<span class="chip" title="' + esc(baseTip_(unit)) + '">' + statIcon('inquiries') + '<span class="mini-lbl">รวมคนทัก</span>' +
        fmtNum(unit.closeBase) + '</span>' : '') +
      (unit.closeRate === null || unit.closeRate === undefined ? ''
        : '<span class="chip" title="' + esc(closeTip_(unit)) + '">' + statIcon('closeRate') + '<span class="mini-lbl">%ปิด</span>' + pct2(unit.closeRate) + '</span>') +
      (unit.customers ? '<span class="chip">' + statIcon('customers') + fmtNum(unit.customers) + ' ลูกค้า</span>' : '') +
      (unit.repeatRate === null ? '' : '<span class="chip" title="ลูกค้าที่ซื้อ 2 ครั้งขึ้นไปภายในช่วงที่เลือก">' +
        statIcon('repeat') + '<span class="mini-lbl">ซื้อซ้ำ</span>' + pct1(unit.repeatRate) + ' (' + fmtNum(unit.repeatCustomers) + ' คน)</span>') +
      (unit.repeatCycleDays === null ? '' : '<span class="chip" title="ค่ามัธยฐานของระยะห่างระหว่างออเดอร์ของลูกค้าคนเดียวกัน">' +
        statIcon('cycle') + '<span class="mini-lbl">รอบซื้อ</span>' + unit.repeatCycleDays + ' วัน</span>') +
      '</div>' +
    (unit.repeatRate === null ? '' : '<div class="card-sub sr-msub sr-msub-tight">' +
      'ซื้อซ้ำนับเฉพาะภายในช่วงที่เลือก — คนที่ซื้อครั้งแรกก่อนช่วงนี้จะยังไม่ถูกนับว่าซื้อซ้ำ ' +
      'เลือกช่วงยาวขึ้นตัวเลขจะสูงขึ้นตามจริง</div>') +
    (unit.mapped ? '' : '<div class="hint-box sr-mb">เพจกลุ่มนี้ยังไม่ถูกจับคู่กับยูนิต — ' +
      'ไปจับคู่ได้ที่หน้า <b>จับคู่ยูนิต</b> เพื่อให้รวมยอดถูกกลุ่ม</div>') +
    roasCardSlot_(unit) +
    weeklyBlock_(unit.weekly || []) +
    '<h4 class="sr-h4">เพจในยูนิตนี้ (คลิกเพจเพื่อดูสินค้าที่ขายได้)</h4>' +
    (pages.length
      ? '<div class="table-scroll"><table class="tbl"><thead><tr><th>#</th><th>เพจ</th><th class="num">ยอดขาย</th>' +
        '<th class="num">ออเดอร์</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : stateHtml('nodata', { title: 'ไม่มีเพจในยูนิตนี้', body: '' }))
  );
  bindDrillRows(document.getElementById('modal-root'), chKey);
  loadRoasCard_(unit);
}

/** สินค้า → ขายได้จากเพจไหนบ้าง (คลิกเพจเจาะต่อได้) */
function openProductDrill(prodName: string, chKey: string): void {
  const top = topOf(chKey);
  const pages = (top.productPages && top.productPages[prodName]) || [];
  const totVal = pages.reduce(function (s: number, p: any) { return s + (p.value || 0); }, 0);
  const totQty = pages.reduce(function (s: number, p: any) { return s + (p.qty || 0); }, 0);
  const totOrd = pages.reduce(function (s: number, p: any) { return s + (p.orders || 0); }, 0);
  const rows = pages.map(function (p: any, i: number) {
    return '<tr class="clickable" data-drill-page="' + esc(p.page) + '" title="คลิกดูสินค้าของเพจนี้">' +
      '<td>' + (i + 1) + '</td><td>' + esc(p.page) + '</td><td class="num">' + THB(p.value) +
      '</td><td class="num">' + fmtNum(p.qty) + '</td><td class="num">' + fmtNum(p.orders) + '</td></tr>';
  }).join('');
  openModal(
    '<div class="modal-head"><h3>' + esc(prodName) + '</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub">' + esc((lastData && lastData.rangeLabel) || '') +
      ' • ' + chLabelHtml_(chKey) + '</div>' +
    '<div class="pill-grid">' +
      '<span class="chip">' + statIcon('revenue') + '<span class="mini-lbl">มูลค่า</span>' + THB(totVal) + '</span>' +
      '<span class="chip">' + statIcon('qty') + fmtNum(totQty) + ' ชิ้น</span>' +
      '<span class="chip">' + statIcon('orders') + fmtNum(totOrd) + ' ออเดอร์</span></div>' +
    '<h4 class="sr-h4">ขายได้จากเพจ (คลิกเพจเพื่อดูสินค้าอื่นของเพจนั้น)</h4>' +
    (pages.length
      ? '<div class="table-scroll"><table class="tbl"><thead><tr><th>#</th><th>เพจ</th><th class="num">มูลค่า*</th>' +
        '<th class="num">จำนวน</th><th class="num">ออเดอร์</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : stateHtml('nodata', { title: 'ไม่มีข้อมูลเพจสำหรับสินค้านี้', body: '' })) +
    drillNote()
  );
  bindDrillRows(document.getElementById('modal-root'), chKey);
}

/** เพจ → สินค้าที่ขายได้ (คลิกสินค้าเจาะต่อได้) */
function openPageDrill(pageName: string, chKey: string): void {
  const top = topOf(chKey);
  const prods = (top.pageProducts && top.pageProducts[pageName]) || [];
  const info = (top.pagesFull || []).filter(function (p: any) { return p.name === pageName; })[0] ||
    { revenue: 0, orders: 0 };
  const rows = prods.map(function (p: any, i: number) {
    return '<tr class="clickable" data-drill-prod="' + esc(p.name) + '" title="คลิกดูว่าขายได้เพจไหนอีก">' +
      '<td>' + (i + 1) + '</td><td>' + esc(p.name) + '</td><td class="num">' + THB(p.value) +
      '</td><td class="num">' + fmtNum(p.qty) + '</td><td class="num">' + fmtNum(p.orders) + '</td></tr>';
  }).join('');
  openModal(
    '<div class="modal-head"><h3>' + esc(pageName) + '</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub">' + esc((lastData && lastData.rangeLabel) || '') +
      ' • ' + chLabelHtml_(chKey) + '</div>' +
    '<div class="pill-grid">' +
      '<span class="chip">' + statIcon('revenue') + '<span class="mini-lbl">ยอดขาย</span>' + THB(info.revenue) + '</span>' +
      '<span class="chip">' + statIcon('orders') + fmtNum(info.orders) + ' ออเดอร์</span></div>' +
    '<h4 class="sr-h4">สินค้าที่ขายได้ (คลิกสินค้าเพื่อดูว่าขายเพจไหนอีก)</h4>' +
    (prods.length
      ? '<div class="table-scroll"><table class="tbl"><thead><tr><th>#</th><th>สินค้า</th><th class="num">มูลค่า*</th>' +
        '<th class="num">จำนวน</th><th class="num">ออเดอร์</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : stateHtml('nodata', { title: 'ไม่มีข้อมูลสินค้าสำหรับเพจนี้', body: '' })) +
    drillNote()
  );
  bindDrillRows(document.getElementById('modal-root'), chKey);
}

/** รายชื่อทุกเพจที่มียอด (คลิกเพจเจาะต่อ) */
function openAllPages(chKey: string): void {
  const top = topOf(chKey);
  const pages = top.pagesFull || [];
  const rows = pages.map(function (p: any, i: number) {
    return '<tr class="clickable" data-drill-page="' + esc(p.name) + '" title="คลิกดูสินค้าของเพจนี้">' +
      '<td>' + (i + 1) + '</td><td>' + esc(p.name) + '</td><td class="num">' + THB(p.revenue) +
      '</td><td class="num">' + fmtNum(p.orders) + '</td></tr>';
  }).join('');
  openModal(
    '<div class="modal-head"><h3>ทุกเพจที่มียอดขาย (' + fmtNum(pages.length) + ')</h3>' +
      modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub">' + esc((lastData && lastData.rangeLabel) || '') +
      ' • ' + chLabelHtml_(chKey) + ' • คลิกเพจเพื่อดูสินค้าที่ขายได้</div>' +
    (pages.length
      ? '<div class="table-scroll"><table class="tbl"><thead><tr><th>#</th><th>เพจ</th><th class="num">ยอดขาย</th>' +
        '<th class="num">ออเดอร์</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : stateHtml('nodata', { title: 'ยังไม่มีออเดอร์ในช่วงนี้', body: '' }))
  );
  bindDrillRows(document.getElementById('modal-root'), chKey);
}

/* ---------------- ออเดอร์ที่ต้องตรวจ (สถานะ ใหม่/รอยืนยัน/รอสินค้า — ยังไม่นับเป็นยอดขาย) ---------------- */

/**
 * ตารางรายออเดอร์ที่ยังไม่ยืนยัน
 * scope 'range' = ตามตัวกรองวันที่ + ช่องทางด้านบน | 'today' = การ์ดธุรกิจวันนี้ (ทุกช่องทาง)
 * server ส่งมาสูงสุด 200 ใบล่าสุด — ถ้ามีมากกว่านั้นบอกไว้ท้ายตาราง
 */
function openNeedCheckDrill(scope: 'range' | 'today'): void {
  const d = lastData || {};
  const today = d.today || {};
  const list: any[] = (scope === 'today' ? today.needCheckOrders : d.needCheckOrders) || [];
  const total = Number(scope === 'today' ? today.needCheck : (d.kpis || {}).needCheck) || 0;
  if (!total) { toast('ไม่มีออเดอร์ค้างตรวจ', 'info'); return; }
  const where = scope === 'today'
    ? 'วันนี้ • ทุกช่องทาง'
    : esc(d.rangeLabel || '') + ' • ' + chLabelHtml_(state.channel);
  const rows = list.map(function (o: any) {
    // 0 = ใหม่ (ยังไม่มีใครแตะ — ฟ้า) | 17 = รอยืนยัน (แอดมินคีย์แล้วรอกดยืนยัน — ส้ม) สีเดิม ใช้ป้ายสถานะกลาง
    const kind: StatusKind = Number(o.status) === 0 ? 'info' : 'warn';
    return '<tr>' +
      '<td class="sr-nowrap">' + esc(o.at) + '</td>' +
      '<td>' + esc(o.code) + '</td>' +
      '<td>' + (o.customer ? esc(o.customer) : dash()) + '</td>' +
      '<td>' + (o.page ? esc(o.page) : dash()) + '</td>' +
      '<td class="num sr-nowrap">' + THB(o.total) + '</td>' +
      '<td class="num">' + fmtNum(o.items) + '</td>' +
      '<td>' + statusPill(kind, esc(o.statusName)) + '</td>' +
      // แสดงชื่อเล่นเป็นหลัก ชื่อจริงอยู่ในทูลทิป (ทีมจำกันด้วยชื่อเล่น แต่ยันยอดใช้ชื่อจริง)
      '<td title="' + esc(o.sellerFull || o.seller || '') + '">' + (o.seller ? esc(o.seller) : dash()) + '</td>' +
    '</tr>';
  }).join('');
  const sumVal = list.reduce(function (s: number, o: any) { return s + (Number(o.total) || 0); }, 0);
  openModal(
    '<div class="modal-head"><h3>ออเดอร์ที่ต้องตรวจ (' + fmtNum(total) + ')</h3>' +
      modalCloseBtn() + '</div>' +
    '<div class="card-sub sr-msub">' + where + '</div>' +
    '<div class="hint-box sr-mb">ออเดอร์สถานะ <b>ใหม่ / รอยืนยัน</b> จาก Pancake — ' +
      '<b>ยังไม่ถูกนับเป็นยอดขาย</b> จนกว่าแอดมินจะกดยืนยัน (ยอดขายทุกตัวเลขบนหน้านี้นับเฉพาะ "ยืนยันแล้ว")</div>' +
    '<div class="pill-grid">' +
      '<span class="chip">' + statIcon('bills') + fmtNum(total) + ' ใบ</span>' +
      '<span class="chip">' + statIcon('revenue') + '<span class="mini-lbl">มูลค่า</span>' + THB(sumVal) + ' (ถ้ายืนยันครบ)</span>' +
    '</div>' +
    (list.length
      ? '<div class="table-scroll"><table class="tbl"><thead><tr>' +
          '<th>เวลา</th><th>เลขออเดอร์</th><th>ลูกค้า</th><th>เพจ</th><th class="num">ยอด</th>' +
          '<th class="num">ชิ้น</th><th>สถานะ</th><th>คนขาย</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>'
      // ปุ่ม ⟳ บนหน้านี้เอาออกแล้ว — ชี้ไปปุ่มรีเฟรชบนหัวเว็บแทน
      : stateHtml('wait', { title: 'ยังไม่มีรายละเอียดออเดอร์', body: 'กดปุ่มรีเฟรชที่มุมขวาบนแล้วเปิดดูอีกครั้ง' })) +
    (total > list.length
      ? '<div class="sr-note">' +
        'แสดง ' + fmtNum(list.length) + ' ใบล่าสุดจากทั้งหมด ' + fmtNum(total) + ' ใบ</div>'
      : '')
  );
}

/* ---------------- fetch ---------------- */

/** filter เปลี่ยน (ทุก param เป็น server-side ตาม contract) → โหลดจาก server ใหม่ */
function refetch(container: HTMLElement): void {
  hideChartTip(); // กราฟกำลังถูกแทนด้วย skeleton — ซ่อนทูลทิปที่อาจค้างอยู่ (pointerleave ไม่ยิงเมื่อ node ถูกลบ)
  container.innerHTML = salesSkel();
  fetchAndRender(container, true);
}

let reqSeq = 0; // กัน response เก่ามาทับ response ใหม่เมื่อกดเปลี่ยน filter รัวๆ

function fetchAndRender(container: HTMLElement, blocking: boolean): void {
  const seq = ++reqSeq;
  serverCall('apiSales', buildParams()).then(function (data: SalesData) {
    if (seq !== reqSeq) return; // มี request ใหม่กว่าออกไปแล้ว — ทิ้งผลลัพธ์นี้
    lastData = data || {};
    render(container, lastData);
  }).catch(function (err: any) {
    if (seq !== reqSeq) return;
    const msg = (err && err.message) || 'เรียกข้อมูลไม่สำเร็จ';
    if (blocking) {
      hideChartTip(); // กราฟถูกแทนด้วยกล่อง error — ซ่อนทูลทิปที่อาจค้าง
      showError(container, msg, function () { refetch(container); });
    } else {
      toast('รีเฟรชข้อมูลไม่สำเร็จ — แสดงข้อมูลเดิมไว้ก่อน', 'warn');
    }
  });
}

/* ---------------- CSV export ---------------- */

function exportCsv(): void {
  const rows = buildReportRows();
  if (rows) downloadCSV(rows, 'sales-report-' + state.preset);
}

function exportXls(): void {
  const rows = buildReportRows();
  if (rows) downloadXLS(rows, 'sales-report-' + state.preset, 'Sales Report');
}

/** แถวรายงานชุดเดียว ใช้ทั้ง CSV และ Excel */
function buildReportRows(): unknown[][] | null {
  if (!lastData) {
    toast('ยังไม่มีข้อมูลให้ดาวน์โหลด', 'info');
    return null;
  }
  const d = lastData;
  const k = d.kpis || {};
  const t = d.trends || {};
  const ch = d.channels || {};
  const rows: unknown[][] = [];

  rows.push(['Sales Report — ภาพรวมยอดขาย']);
  rows.push(['ช่วงเวลา', d.rangeLabel || '']);
  rows.push(['ช่องทางที่กรอง', CH_LABELS[state.channel] || 'ทั้งหมด']);
  rows.push(['สร้างเมื่อ', new Date().toLocaleString('th-TH')]);
  rows.push([]);

  rows.push(['— สรุปยอดขาย —']);
  rows.push(['รายได้รวม', Math.round(Number(k.revenue) || 0)]);
  rows.push(['คำสั่งซื้อ (มีสินค้าจริง)', Number(k.orders) || 0]);
  rows.push(['คำสั่งซื้อ (ยืนยันแล้ว)', (k.confirmedOrders === null || k.confirmedOrders === undefined) ? '-' : Number(k.confirmedOrders)]);
  rows.push(['ลูกค้า', Number(k.customers) || 0]);
  rows.push(['เฉลี่ย/ออเดอร์', Math.round(Number(k.avgOrder) || 0)]);
  rows.push(['%ปิดการขาย (ออเดอร์ ÷ รวมคนทัก)', (k.closeRate === null || k.closeRate === undefined) ? '-' : k.closeRate]);
  rows.push(['รวมคนทัก (' + srcParts_() + ' ' + baseScope_() + ' จาก ' + srcName_() + ')', (k.closeBase === null || k.closeBase === undefined) ? '-' : Number(k.closeBase)]);
  rows.push(['— ' + inqLabel_(), (k.closeBaseInbox === null || k.closeBaseInbox === undefined) ? '-' : Number(k.closeBaseInbox)]);
  rows.push(['— คอมเมนต์', (k.closeBaseComment === null || k.closeBaseComment === undefined) ? '-' : Number(k.closeBaseComment)]);
  rows.push(['ลูกค้าที่คุยทั้งหมด (อ้างอิง)', (k.engTotal === null || k.engTotal === undefined) ? '-' : Number(k.engTotal)]);
  rows.push(['ยอดขายจากแอด', Math.round(Number(k.adRevenue) || 0)]);
  rows.push(['บทสนทนาใหม่ (statistics/pages)', Number(k.newConvs) || 0]);
  rows.push(['ออเดอร์ที่ต้องตรวจ', Number(k.needCheck) || 0]);
  rows.push(['ลูกค้าเก่า (เคยซื้อใน 95 วัน)', d.returning ? Number(d.returning.returning) || 0 : '-']);
  // ระบุหน้าต่างที่เทียบให้ชัด — ไฟล์ที่ export ไปแล้วจะได้ไม่ต้องเดาว่าเทียบกับช่วงไหน
  const cmpName = (d.prevLabel || 'ช่วงก่อนหน้า') + (d.prevWindow ? ' (' + d.prevWindow + ')' : '');
  rows.push(['เทียบ ' + cmpName + ' — รายได้ (%)', (t.revenue === null || t.revenue === undefined) ? '-' : t.revenue]);
  rows.push(['เทียบ ' + cmpName + ' — ออเดอร์ (%)', (t.orders === null || t.orders === undefined) ? '-' : t.orders]);
  rows.push([]);

  rows.push(['— ช่องทาง —']);
  rows.push(['ช่องทาง', 'รายได้', 'ออเดอร์', 'ลูกค้า', 'เปลี่ยนแปลง (%)']);
  [['ทั้งหมด', 'all'], ['Facebook', 'facebook'], ['LINE OA', 'line']].forEach(function (p) {
    const c = ch[p[1]] || {};
    rows.push([
      p[0],
      Math.round(Number(c.revenue) || 0),
      Number(c.orders) || 0,
      Number(c.customers) || 0,
      (c.trend === null || c.trend === undefined) ? '-' : c.trend,
    ]);
  });
  rows.push([]);

  rows.push(['— แหล่งที่มาของคำสั่งซื้อ —']);
  rows.push(['แหล่งที่มา', 'รายได้', 'ออเดอร์', 'ลูกค้า', '% ปิด', 'สถานะ']);
  (d.sources || []).forEach(function (s: any) {
    rows.push([
      stripEmoji_(s.label),
      Math.round(Number(s.revenue) || 0),
      Number(s.orders) || 0,
      Number(s.customers) || 0,
      (s.closeRate === null || s.closeRate === undefined) ? '-' : s.closeRate,
      stripEmoji_(s.status && s.status.label),
    ]);
  });

  // Top 10 สินค้า/เพจ ตามช่องทางที่กรองอยู่
  const topT = d.top ? (state.channel ? d.top[state.channel] : d.top.all) : null;
  if (topT) {
    rows.push([]);
    rows.push(['— Top 10 สินค้า (' + (CH_LABELS[state.channel] || 'ทั้งหมด') + ') —']);
    rows.push(['อันดับ', 'สินค้า', 'จำนวน (ชิ้น)', 'มูลค่าตามราคาขาย', 'อยู่ในกี่ออเดอร์']);
    (topT.products || []).forEach(function (p: any, i: number) {
      rows.push([i + 1, p.name || '', Number(p.qty) || 0, Number(p.value) || 0, Number(p.orders) || 0]);
    });
    rows.push([]);
    rows.push(['— Top 10 เพจ —']);
    rows.push(['อันดับ', 'เพจ', 'รายได้', 'ออเดอร์']);
    (topT.pages || []).forEach(function (p: any, i: number) {
      rows.push([i + 1, p.name || '', Number(p.revenue) || 0, Number(p.orders) || 0]);
    });
  }

  return rows;
}

/* ---------------- register view ---------------- */

export const sales = {
  redraw: (container: HTMLElement): void => { if (lastData) render(container, lastData); },
  load: async (container: HTMLElement, force: boolean): Promise<void> => {
    if (lastData && !force) {
      // มี cache → แสดงทันที แล้วดึงข้อมูลใหม่เบื้องหลัง
      render(container, lastData);
      fetchAndRender(container, false);
    } else {
      container.innerHTML = salesSkel();
      fetchAndRender(container, true);
    }
  },
};

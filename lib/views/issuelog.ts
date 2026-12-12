/* ============================================================
   issuelog — "บันทึกแก้ปัญหา" ของฝ่ายขาย (พีสั่ง 27 พ.ย. 69 · แบบที่อนุมัติอยู่บน Design canvas)
   ฝ่ายขายจดว่าแต่ละวันเจอปัญหาอะไร แก้ยังไง และประสานงานกับฝ่ายไหน
   - เพิ่ม: ผู้ดูแลระบบ / CEO / Head admin / Deputy admin / ระดับแอดมิน
   - แก้/ลบ: 4 ตำแหน่งแรกได้ทุกบันทึก · ระดับแอดมินได้แค่ของตัวเอง (เซิร์ฟเวอร์ตัดสินซ้ำทุกครั้ง)
   - CT-FB / Graphic / ADS: ดูอย่างเดียว และเห็นหน้านี้หน้าเดียว
   ข้อมูลมาจาก apiIssueLog (lib/api/issuelog.ts) · ตัวกรองทั้งหมดทำในเบราว์เซอร์ (ข้อมูลทั้งช่วงมาครั้งเดียว)
   ============================================================ */

import {
  serverCall, esc, fmtNum, dateTh, toast, withBusy, confirmDialog, stateHtml, showError,
  openModal, closeModal, modalCloseBtn, rangeControlsHtml, bindRangeControls, type RangeState,
  dateFieldHtml,
} from '@/lib/ui/helpers';
import { icon, ICON_FOR, statusPill } from '@/lib/ui/icons';
import { issuelogSkel } from '@/lib/ui/skeletons';

interface Entry {
  id: number;
  date: string;
  unit: string;
  problem: string;
  firstFix: string;
  fixDetail: string;
  evidence: string;
  /** ลิงก์ Google Drive หรือ '' (แยกช่องจาก Canva · PE-223) */
  drive: string;
  coord: string[];
  status: 'doing' | 'done';
  byName: string;
  createdAt: string;     // เวลาไทย 'YYYY-MM-DDTHH:mm:ss'
  doneAt: string;
  editedAt: string;
  editedByName: string;
  ver: string;
  mine: boolean;
  canEdit: boolean;
}

interface Me {
  name: string;
  roleLabel: string;
  coordLabel: string;
  canAdd: boolean;
  canEditAll: boolean;
  defaultUnit: string;
}

interface Data {
  setupNeeded?: boolean;
  /** ตอบกลับรีเฟรชอัตโนมัติ: ไม่มีอะไรเปลี่ยนตั้งแต่ลายนิ้วมือที่ส่งไป — ใช้ของเดิมต่อ (ไม่มีช่องอื่นมาด้วย) */
  unchanged?: boolean;
  stamp: string;
  today: string;
  range: { from: string; to: string; label: string; clamped: boolean };
  units: string[];
  /** ตัวเลือกยูนิตพิเศษ "ภาพรวมทุกยูนิต" (เรื่องที่ไม่ได้เป็นของยูนิตใดยูนิตหนึ่ง) — โชว์บนสุดของรายการยูนิต */
  allUnits?: string;
  coordOptions: string[];
  me: Me;
  entries: Entry[];
  /** จำนวนจริงทั้งช่วง — มากกว่า entries.length เมื่อเกินเพดานที่เซิร์ฟเวอร์ส่งให้ */
  total: number;
  stale: Entry[];
  staleTruncated: boolean;
}

type StatusF = 'all' | 'doing' | 'done';
type Status = 'doing' | 'done';

interface FormVals {
  date: string; unit: string; problem: string; firstFix: string; fixDetail: string;
  evidence: string; drive: string; coord: string[]; status: Status;
}

/* ---------------- สถานะของหน้า (อยู่ข้ามการสลับเมนู) ---------------- */

const range: RangeState = { preset: 'today', from: '', to: '' };
const flt = { unit: '', coord: '', by: '', q: '', mine: false, status: 'all' as StatusF };
let showStale = false;
let fOpen = false;                       // แผงตัวกรองบนมือถือ
const expanded: Record<number, 1> = {};
let lastData: Data | null = null;
let reqSeq = 0;
let flashId = 0;                         // บันทึกที่เพิ่งบันทึก — วาดเสร็จแล้วกระพริบกรอบให้เห็นว่าอยู่ตรงไหน
/** ข้อความที่พิมพ์ค้างในฟอร์มตอนหน้าต่างถูกปิดโดยไม่ได้บันทึก (แตะฉากหลัง/ลากแผ่นลงพลาด/มีคนแก้ตัดหน้า)
 *  เปิดฟอร์มเดิมอีกครั้งได้ของเดิมคืน · key = 'new' หรือ 'id:<id>' · ver = รุ่นของบันทึกตอนเริ่มพิมพ์ (ใช้เตือนว่ามีคนแก้ไปแล้ว) */
const drafts: Record<string, { ver: string; v: FormVals }> = {};
let qTimer: ReturnType<typeof setTimeout> | null = null;

/** ตัดข้อความยาวบนการ์ด (กด "อ่านทั้งหมด" ถึงเห็นเต็ม) */
const LIM = 110;
/** ต้องตรงกับ CANVA_RE ใน lib/api/issuelog.ts — เซิร์ฟเวอร์ตรวจซ้ำและเป็นคนตัดสินจริง */
const CANVA_RE = /^https:\/\/(www\.)?canva\.(com|link)\/\S+$/i;
/** ต้องตรงกับ DRIVE_RE ใน lib/api/issuelog.ts */
const DRIVE_RE = /^https:\/\/(drive|docs)\.google\.com\/(?!url(?:[?#/]|$))\S+$/i;
const MAX_LEN = { problem: 2000, firstFix: 2000, fixDetail: 4000, evidence: 500, drive: 500 };
const CANVA_MSG = 'ต้องเป็นลิงก์ Canva ที่ขึ้นต้นด้วย https://www.canva.com หรือ https://canva.link';
const DRIVE_MSG = 'ต้องเป็นลิงก์ Google Drive ที่ขึ้นต้นด้วย https://drive.google.com หรือ https://docs.google.com';
const TH_DOW = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
/** สระบน/ล่าง/วรรณยุกต์ไทย — ห้ามตัดข้อความหน้าตัวพวกนี้ ไม่งั้นพยัญชนะท้ายเสียวรรณยุกต์ */
const TH_MARK = /[ัิ-ฺ็-๎]/;

/* ---------------- ตัวช่วย ---------------- */

/** ข้อความ + รหัสจากเซิร์ฟเวอร์ (serverCall โยน Error ที่ message = เนื้อคำตอบดิบ)
 *  code: conflict = มีคนแก้ตัดหน้า · gone = ถูกลบไปแล้ว (lib/api/issuelog.ts) */
function errInfo(e: any, fallback: string): { msg: string; code: string } {
  let m = String((e && e.message) || '').trim();
  let code = '';
  if (m.charAt(0) === '{') {
    try {
      const j = JSON.parse(m);
      if (j && typeof j.code === 'string') code = j.code;
      if (j && j.error === 'forbidden' && typeof j.detail === 'string') m = j.detail;
      else if (j && typeof j.error === 'string') m = j.error;
    } catch { /* ใช้ข้อความเดิม */ }
  }
  if (m === 'unauthorized') m = 'หมดเวลาเข้าระบบ — กำลังพาไปหน้าเข้าสู่ระบบ';
  return { msg: m || fallback, code };
}
function errText(e: any, fallback: string): string { return errInfo(e, fallback).msg; }

function addDays(ymd: string, n: number): string {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** "วันนี้ · ศุกร์ 27 พ.ย. 69" */
function dayLabel(ymd: string, today: string): string {
  const dow = new Date(ymd + 'T00:00:00Z').getUTCDay();
  const core = (TH_DOW[dow] || '') + ' ' + dateTh(ymd);
  if (ymd === today) return 'วันนี้ · ' + core;
  if (ymd === addDays(today, -1)) return 'เมื่อวาน · ' + core;
  return core;
}

/** เวลาไทย 'YYYY-MM-DDTHH:mm:ss' → "14:32" (วันเดียวกับ ref) หรือ "26 พ.ย. 69 14:32" */
function whenText(dt: string, ref: string): string {
  if (!dt) return '';
  const day = dt.slice(0, 10);
  return (day === ref ? '' : dateTh(day) + ' ') + dt.slice(11, 16);
}

function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  let i = n;
  while (i < s.length && TH_MARK.test(s.charAt(i))) i++;
  const c = s.charCodeAt(i - 1);
  if (c >= 0xd800 && c <= 0xdbff) i++;            // ไม่ตัดกลางอีโมจิ
  if (i >= s.length) return s;
  return s.slice(0, i).replace(/\s+$/, '') + '…';
}

function isMine(e: Entry, me: Me): boolean {
  return me.canAdd ? e.mine : (!!me.coordLabel && e.coord.indexOf(me.coordLabel) >= 0);
}
function hasMineChip(me: Me): boolean { return me.canAdd || !!me.coordLabel; }
function mineLabel(me: Me): string { return me.canAdd ? 'เฉพาะของฉัน' : 'ประสานกับ ' + me.coordLabel; }

function passFilters(e: Entry, me: Me, ignoreMine: boolean): boolean {
  if (flt.unit && e.unit !== flt.unit) return false;
  if (flt.coord === '-') { if (e.coord.length) return false; }
  else if (flt.coord && e.coord.indexOf(flt.coord) < 0) return false;
  if (flt.by && e.byName !== flt.by) return false;
  if (!ignoreMine && flt.mine && !isMine(e, me)) return false;
  const q = flt.q.trim().toLowerCase();
  if (q && (e.problem + '\n' + e.firstFix + '\n' + e.fixDetail).toLowerCase().indexOf(q) < 0) return false;
  return true;
}

/** ตัวกรองที่ซ่อนอยู่ในแผง (นับโชว์บนปุ่ม "ตัวกรอง (n)" ของมือถือ) */
function panelFilterCount(): number {
  return (flt.unit ? 1 : 0) + (flt.coord ? 1 : 0) + (flt.by ? 1 : 0) + (flt.mine ? 1 : 0);
}
function anyFilter(): boolean {
  return panelFilterCount() > 0 || !!flt.q.trim() || flt.status !== 'all';
}

function allEntries(d: Data): Entry[] { return d.entries.concat(d.stale); }
function findEntry(id: number): Entry | null {
  if (!lastData) return null;
  return allEntries(lastData).filter((e) => e.id === id)[0] || null;
}

function uniqSorted(list: string[]): string[] {
  const seen: Record<string, 1> = {};
  const out: string[] = [];
  list.forEach((x) => { if (x && !seen[x]) { seen[x] = 1; out.push(x); } });
  return out.sort((a, b) => a.localeCompare(b, 'th', { numeric: true }));
}

function selectHtml(id: string, label: string, opts: Array<[string, string]>, value: string): string {
  return '<select class="input il-sel" id="' + id + '" aria-label="' + esc(label) + '">' +
    opts.map(([v, t]) => '<option value="' + esc(v) + '"' + (v === value ? ' selected' : '') + '>' + esc(t) + '</option>').join('') +
  '</select>';
}

/* ---------------- ชิ้นส่วน HTML ---------------- */

function toolbarHtml(d: Data): string {
  let act = '';
  if (d.me.canAdd && !d.setupNeeded) {
    act = '<button type="button" class="btn primary il-add" data-il-add>' + icon(ICON_FOR.add, { size: 16 }) + 'เพิ่มบันทึก</button>';
  } else if (!d.me.canAdd) {
    act = '<span class="il-ro">' + icon('eye', { size: 16 }) + 'ดูอย่างเดียว</span>';
  }
  return '<div class="toolbar il-tb">' +
    '<div class="tb-range">' + rangeControlsHtml(range, 'il') + '</div>' +
    (act ? '<div class="tb-actions">' + act + '</div>' : '') +
  '</div>';
}

function filtersHtml(d: Data): string {
  const all = allEntries(d);
  // ค่าที่เลือกค้างไว้ต้องอยู่ในตัวเลือกเสมอ — เปลี่ยนช่วงแล้วคนนั้น/ยูนิตนั้นไม่มีบันทึก ช่องจะได้ไม่โชว์ "ทุกคน"
  // ทั้งที่ยังกรองอยู่ (ผู้ตรวจอิสระจับได้: ขึ้น "ไม่เจอบันทึก" โดยมองไม่เห็นว่าเพราะอะไร)
  const units = uniqSorted(d.units.concat(all.map((e) => e.unit), flt.unit ? [flt.unit] : []))
    .filter((u) => u !== d.allUnits);
  const people = uniqSorted(all.map((e) => e.byName).concat(flt.by ? [flt.by] : []));
  const n = panelFilterCount();
  // จอแคบช่องค้นหาเหลือ ~170px คำเต็มโดนตัดกลางคำ — ใช้คำสั้น (ชื่อช่องสำหรับโปรแกรมอ่านหน้าจอยังเต็มเหมือนเดิม)
  const wide = typeof window !== 'undefined' && window.matchMedia('(min-width: 600px)').matches;
  return '<div class="il-filters">' +
    '<div class="il-frow">' +
      // มือถือ: ตัวกรอง 3 ช่อง + ชิปพับเก็บในแผงนี้ (จอ ≥600 กางเรียงแถวเดียวเสมอ ปุ่มนี้ซ่อน)
      '<button type="button" class="btn il-ftoggle" data-il-ftoggle aria-expanded="' + (fOpen ? 'true' : 'false') + '" aria-controls="il-fpanel">' +
        icon(ICON_FOR.filter, { size: 16 }) + '<span data-il-fcount>ตัวกรอง' + (n ? ' (' + n + ')' : '') + '</span></button>' +
      '<div class="search-box il-search">' + icon(ICON_FOR.search) +
        '<input class="input" id="il-q" type="search" placeholder="' + (wide ? 'ค้นในปัญหา แนวทาง และรายละเอียด' : 'ค้นในบันทึก') + '"' +
        ' aria-label="ค้นหาในปัญหา แนวทาง และรายละเอียด"' +
        ' autocomplete="off" value="' + esc(flt.q) + '"></div>' +
    '</div>' +
    '<div class="il-fpanel" id="il-fpanel"' + (fOpen ? '' : ' hidden') + '>' +
      selectHtml('il-f-unit', 'กรองตามยูนิต', ([['', 'ยูนิต: ทุกยูนิต']] as Array<[string, string]>)
        .concat(d.allUnits ? [[d.allUnits, d.allUnits] as [string, string]] : [])
        .concat(units.map((u) => [u, u] as [string, string])), flt.unit) +
      selectHtml('il-f-coord', 'กรองตามฝ่ายที่ประสานงาน', ([['', 'ประสานงานกับ: ทุกฝ่าย']] as Array<[string, string]>)
        .concat(d.coordOptions.map((c) => [c, c] as [string, string]))
        .concat([['-', 'ไม่ได้ประสานงาน']]), flt.coord) +
      selectHtml('il-f-by', 'กรองตามผู้บันทึก', ([['', 'ผู้บันทึก: ทุกคน']] as Array<[string, string]>)
        .concat(people.map((p) => [p, p] as [string, string])), flt.by) +
      (hasMineChip(d.me)
        ? '<button type="button" class="filter-btn il-mine" data-il-mine aria-pressed="' + (flt.mine ? 'true' : 'false') + '">' +
            esc(mineLabel(d.me)) + ' (<span data-il-mine-n>0</span>)</button>'
        : '') +
      '<button type="button" class="btn-mini btn-text il-clear" data-il-clear' + (anyFilter() ? '' : ' hidden') + '>' +
        icon(ICON_FOR.close, { size: 14 }) + 'ล้างตัวกรอง</button>' +
    '</div>' +
  '</div>';
}

function summaryHtml(base: Entry[]): string {
  const nDoing = base.filter((e) => e.status === 'doing').length;
  const nDone = base.length - nDoing;
  const units: Record<string, 1> = {};
  const people: Record<string, 1> = {};
  // "ภาพรวมทุกยูนิต" ไม่ใช่ยูนิตจริง — ไม่นับในจำนวนยูนิต
  const allU = (lastData && lastData.allUnits) || '';
  base.forEach((e) => { if (e.unit !== allU) units[e.unit] = 1; people[e.byName] = 1; });
  const nWait = base.filter((e) => e.status === 'doing' && e.coord.length > 0).length;
  const bx = (k: StatusF, label: string, dot: string, n: number, sub: string) =>
    '<button type="button" class="il-bx" data-il-st="' + k + '" aria-pressed="' + (flt.status === k ? 'true' : 'false') + '">' +
      '<span class="il-bx-k">' + (dot ? '<span class="st-dot st-' + dot + '" aria-hidden="true"></span>' : icon('list', { size: 14 })) +
        '<span>' + label + '</span></span>' +
      '<span class="il-bx-n">' + fmtNum(n) + '<small> เรื่อง</small></span>' +
      '<span class="il-bx-sub">' + esc(sub) + '</span>' +
    '</button>';
  return '<div class="il-sum" role="group" aria-label="สรุปตามสถานะ กดเพื่อกรอง">' +
    bx('all', 'ทั้งหมด', '', base.length,
      base.length
        ? (Object.keys(units).length ? fmtNum(Object.keys(units).length) + ' ยูนิต · ' : '') +
          fmtNum(Object.keys(people).length) + ' คนบันทึก'
        : 'ยังไม่มีบันทึก') +
    bx('doing', 'ดำเนินการอยู่', 'warn', nDoing, nDoing ? 'รอฝ่ายอื่นอยู่ ' + fmtNum(nWait) + ' เรื่อง' : 'ไม่มีเรื่องค้าง') +
    bx('done', 'เสร็จแล้ว', 'good', nDone, base.length ? Math.round((nDone * 100) / base.length) + '% ของทั้งหมด' : '—') +
  '</div>';
}

function cardHtml(e: Entry): string {
  const open = !!expanded[e.id];
  const long = e.problem.length > LIM || e.firstFix.length > LIM || e.fixDetail.length > LIM;
  // บนมือถือตอนพับ ช่อง "แนวทาง" กับ "รายละเอียด" ถูกซ่อน — มีเนื้อหาในนั้นก็ต้องมีปุ่มให้กางดู
  const moreKind = long ? 'all' : ((e.firstFix || e.fixDetail) ? 'mobile' : '');
  const txt = (s: string) => esc(open ? s : cut(s, LIM));
  const fld = (label: string, v: string, extra: boolean) =>
    '<div class="il-fld' + (extra ? ' il-fld-x' : '') + '"><div class="il-k">' + label + '</div>' +
      (v ? '<div class="il-v">' + txt(v) + '</div>' : '<div class="il-v il-empty">ยังไม่ได้กรอก</div>') +
    '</div>';

  let time = 'บันทึก ' + whenText(e.createdAt, e.date);
  if (e.status === 'done' && e.doneAt) time += ' · เสร็จ ' + whenText(e.doneAt, e.date);
  if (e.editedAt) {
    time += ' · แก้ล่าสุด' + (e.editedByName && e.editedByName !== e.byName ? 'โดย ' + e.editedByName + ' ' : ' ') +
      whenText(e.editedAt, e.date);
  }

  const coord = '<span class="il-k il-co-k">ประสานงานกับ</span>' +
    (e.coord.length
      ? e.coord.map((c) => '<span class="badge brand il-co-chip">' + esc(c) + '</span>').join('')
      : '<span class="il-none">ไม่ได้ประสานงาน</span>');
  // ลิงก์ที่ไม่ตรงชนิดของช่องไม่วาดเป็นลิงก์ (เซิร์ฟเวอร์กันไว้แล้ว — กันซ้ำอีกชั้น)
  // มีทั้งสองปุ่ม + จอมือถือ = ป้ายสั้น (Canva / Google Drive) ให้สองปุ่มอยู่แถวเดียว — ป้ายเต็มแล้วตกเป็น 3 แถว
  const hasCanva = CANVA_RE.test(e.evidence), hasDrive = !!e.drive && DRIVE_RE.test(e.drive);
  // aria-label = ป้ายเต็มเสมอ — ป้ายสั้นบนมือถือยังอ่านออกเสียงครบ ("ดูหลักฐาน (Canva) เปิดในแท็บใหม่")
  const linkBtn = (url: string, ic: string, label: string, short: string) =>
    '<a class="il-ev' + (hasCanva && hasDrive ? ' il-ev2' : '') + '" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer"' +
      ' aria-label="' + esc(label + ' เปิดในแท็บใหม่') + '">' +
      icon(ic, { size: 16 }) + '<span class="il-ev-long">' + label + '</span><span class="il-ev-short">' + short + '</span>' +
      icon(ICON_FOR.open, { size: 14 }) + '</a>';
  const ev = (hasCanva ? linkBtn(e.evidence, ICON_FOR.link, 'ดูหลักฐาน (Canva)', 'Canva') : '') +
    (hasDrive ? linkBtn(e.drive, 'files', 'ดูไฟล์ (Google Drive)', 'Google Drive') : '');
  const edit = e.canEdit
    ? '<button type="button" class="btn-mini btn-text il-edit" data-il-edit="' + e.id + '"' +
        ' aria-label="' + esc('แก้ไขบันทึก' + (lastData && e.unit === lastData.allUnits ? e.unit : 'ยูนิต ' + e.unit) +
          ' ของ ' + e.byName) + '">' + icon(ICON_FOR.edit) + 'แก้ไข</button>'
    : '';
  const more = moreKind
    ? '<button type="button" class="btn-mini btn-text il-more' + (moreKind === 'mobile' ? ' il-more-m' : '') + '"' +
        ' data-il-more="' + e.id + '" aria-expanded="' + (open ? 'true' : 'false') + '">' +
        (open ? 'ย่อ' : 'อ่านทั้งหมด') + icon(open ? ICON_FOR.collapse : ICON_FOR.expand, { size: 14 }) + '</button>'
    : '';
  const prev = !open && e.firstFix
    ? '<div class="il-prev"><span>แนวทางเบื้องต้น · </span>' + esc(cut(e.firstFix, 90)) + '</div>'
    : '';

  return '<article class="card il-card' + (open ? ' is-open' : '') + '" data-id="' + e.id + '">' +
    '<div class="il-head">' +
      '<div class="il-hl">' +
        '<h3 class="il-unit">' + esc(e.unit) + '</h3><span class="il-sep" aria-hidden="true"></span>' +
        '<span class="il-by">' + esc(e.byName) + '</span>' +
        '<span class="il-time">' + esc(time) + '</span>' +
      '</div>' +
      statusPill(e.status === 'done' ? 'good' : 'warn', e.status === 'done' ? 'เสร็จแล้ว' : 'ดำเนินการอยู่', 'il-stp') +
    '</div>' +
    '<div class="il-body">' +
      fld('ปัญหาที่เจอ', e.problem, false) +
      fld('แนวทางแก้ไขเบื้องต้น', e.firstFix, true) +
      fld('รายละเอียดการแก้ไข', e.fixDetail, true) +
      prev +
    '</div>' +
    '<div class="il-foot">' + coord + '<span class="il-spacer"></span>' + ev + edit + more + '</div>' +
  '</article>';
}

function groupHtml(key: string, label: string, items: Entry[], countText: string): string {
  return '<section class="il-group"' + (key === 'stale' ? ' id="il-stale-grp"' : '') + ' aria-label="' + esc(label) + '">' +
    '<div class="il-ghead"><h2 class="il-gtitle">' + esc(label) + '</h2><span class="il-gcount">' + esc(countText) + '</span></div>' +
    items.map(cardHtml).join('') +
  '</section>';
}

/** ส่วนที่เปลี่ยนตามตัวกรอง (สรุป / เรื่องค้าง / รายการ) — วาดใหม่ได้โดยไม่แตะช่องค้นหาที่กำลังพิมพ์ */
function dynHtml(d: Data): string {
  const me = d.me;
  const base = d.entries.filter((e) => passFilters(e, me, false));
  const list = base.filter((e) => flt.status === 'all' || e.status === flt.status);
  const staleList = flt.status === 'done' ? [] : d.stale.filter((e) => passFilters(e, me, false));
  const fromToday = d.range.from === d.today;
  const staleWhere = fromToday ? 'วันก่อน' : 'ก่อนช่วงนี้';

  let html = summaryHtml(base);

  if (d.range.clamped) {
    html += '<div class="hint-box il-hint">เลือกช่วงได้ไม่เกิน 92 วัน — แสดง ' + esc(dateTh(d.range.from)) + ' ถึง ' + esc(dateTh(d.range.to)) + '</div>';
  }
  if (d.total > d.entries.length) {
    html += '<div class="hint-box il-hint">ช่วงนี้มีบันทึก ' + fmtNum(d.total) + ' เรื่อง แสดงเฉพาะ ' + fmtNum(d.entries.length) +
      ' เรื่องล่าสุด (ตัวกรองและตัวเลขสรุปคิดจากเท่าที่แสดง) — เลือกช่วงวันที่ให้แคบลงเพื่อดูครบ</div>';
  }

  if (staleList.length) {
    html += '<div class="il-stale">' + icon(ICON_FOR.wait, { size: 18 }) +
      '<span class="il-stale-t">มี ' + fmtNum(staleList.length) + ' เรื่องจาก' + staleWhere + 'ที่ยังดำเนินการอยู่' +
        (d.staleTruncated ? ' (แสดง 100 เรื่องล่าสุด)' : '') + '</span>' +
      '<button type="button" class="btn-mini il-stale-btn" data-il-stale aria-expanded="' + (showStale ? 'true' : 'false') + '"' +
        (showStale ? ' aria-controls="il-stale-grp"' : '') + '>' +
        (showStale ? 'ซ่อน' : 'ดู ' + fmtNum(staleList.length) + ' เรื่อง') + '</button>' +
    '</div>';
  }

  const groups: string[] = [];
  if (showStale && staleList.length) {
    groups.push(groupHtml('stale', 'ยังไม่เสร็จจาก' + staleWhere, staleList, fmtNum(staleList.length) + ' เรื่อง'));
  }
  // รายการมาจากเซิร์ฟเวอร์เรียงวันใหม่ → เก่า และในวันเดียวกันบันทึกล่าสุดขึ้นก่อน
  let cur = '';
  let bucket: Entry[] = [];
  const flush = () => {
    if (bucket.length) groups.push(groupHtml(cur, dayLabel(cur, d.today), bucket, fmtNum(bucket.length) + ' เรื่อง'));
    bucket = [];
  };
  list.forEach((e) => {
    if (e.date !== cur) { flush(); cur = e.date; }
    bucket.push(e);
  });
  flush();

  if (groups.length) {
    html += '<div class="il-groups">' + groups.join('') + '</div>';
  } else {
    const f = anyFilter();
    html += '<div class="card il-emptycard">' + stateHtml('nodata', {
      title: f ? 'ไม่เจอบันทึกที่ตรงกับตัวกรอง' : (range.preset === 'today' ? 'วันนี้ยังไม่มีบันทึก' : 'ช่วงนี้ยังไม่มีบันทึก'),
      body: f
        ? 'ลองล้างตัวกรอง หรือเปลี่ยนช่วงวันที่'
        : (me.canAdd ? 'เจอปัญหาอะไร แก้ไปแล้วหรือยังแก้อยู่ จดไว้ตรงนี้ ฝ่ายอื่นจะได้เห็นด้วย' : 'ฝ่ายขายบันทึกเมื่อไหร่ จะขึ้นที่นี่'),
      actionsHtml: f
        ? '<button type="button" class="btn" data-il-clear>' + icon(ICON_FOR.close, { size: 16 }) + 'ล้างตัวกรอง</button>'
        : (me.canAdd ? '<button type="button" class="btn" data-il-add>' + icon(ICON_FOR.add, { size: 16 }) + 'เพิ่มบันทึก</button>' : ''),
    }) + '</div>';
  }
  return html;
}

/** ตัวเลขบนชิป "เฉพาะของฉัน" / ปุ่มตัวกรองของมือถือ / ปุ่มล้าง — อยู่นอกส่วนที่วาดใหม่ จึงอัปเดตตรงๆ */
function syncChrome(container: HTMLElement, d: Data): void {
  const nMine = d.entries.filter((e) => passFilters(e, d.me, true) && isMine(e, d.me)).length;
  const mn = container.querySelector('[data-il-mine-n]');
  if (mn) mn.textContent = fmtNum(nMine);
  const mb = container.querySelector('[data-il-mine]');
  if (mb) mb.setAttribute('aria-pressed', flt.mine ? 'true' : 'false');
  const fc = container.querySelector('[data-il-fcount]');
  const n = panelFilterCount();
  if (fc) fc.textContent = 'ตัวกรอง' + (n ? ' (' + n + ')' : '');
  const clr = container.querySelector('.il-fpanel [data-il-clear]') as HTMLElement | null;
  if (clr) clr.hidden = !anyFilter();
}

function flashNew(container: HTMLElement): void {
  if (!flashId) return;
  const el = container.querySelector('.il-card[data-id="' + flashId + '"]') as HTMLElement | null;
  flashId = 0;
  if (!el) return;
  el.classList.add('il-flash');
  setTimeout(() => el.classList.remove('il-flash'), 1800);
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  try { el.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' }); } catch { el.scrollIntoView(); }
}

/* ---------------- render ---------------- */

function render(container: HTMLElement): void {
  const d = lastData;
  if (!d) return;
  if (d.setupNeeded) {
    container.innerHTML = toolbarHtml(d) + '<div class="card">' + stateHtml('notready', {
      title: 'หน้านี้ยังไม่พร้อมใช้',
      body: 'ผู้ดูแลระบบต้องเปิดใช้ที่เก็บบันทึกก่อน แล้วหน้านี้จะใช้ได้ทันที',
      adminDetail: 'รัน db/migrations/2026-11-27-issue-logs.sql ใน Supabase → SQL Editor',
    }) + '</div>';
  } else {
    const note = d.me.canAdd ? '' :
      '<p class="il-note">' + icon('eye', { size: 16 }) +
        '<span>หน้านี้ดูได้อย่างเดียว ฝ่ายขายเป็นคนบันทึก ถ้าเรื่องไหนเกี่ยวกับฝ่ายคุณ ทักแอดมินที่ชื่ออยู่บนบันทึกนั้นได้เลย</span></p>';
    container.innerHTML = toolbarHtml(d) + filtersHtml(d) + note + '<div id="il-dyn">' + dynHtml(d) + '</div>';
    syncChrome(container, d);
  }
  bindRangeControls(container, range, 'il', () => {
    showStale = false;
    fetchAndRender(container);
  });
  flashNew(container);
}

/** วาดใหม่เฉพาะส่วนที่เปลี่ยนตามตัวกรอง · focusSel = ปุ่มที่ต้องคืนโฟกัส (ปุ่มเดิมถูกวาดทับ) */
function renderDyn(container: HTMLElement, focusSel?: string): void {
  const d = lastData;
  const host = container.querySelector('#il-dyn');
  if (!d || !host) return;
  host.innerHTML = dynHtml(d);
  syncChrome(container, d);
  if (focusSel) {
    const el = container.querySelector(focusSel) as HTMLElement | null;
    if (el) { try { el.focus({ preventScroll: true }); } catch { el.focus(); } }
  }
}

/** quiet = รีเฟรชเบื้องหลัง (กลับมาหน้านี้ / ทุก 5 นาที): ส่งลายนิ้วมือของที่วาดอยู่ไปด้วย
 *  ไม่มีอะไรเปลี่ยน = เซิร์ฟเวอร์ตอบสั้นๆ ไม่ส่งรายการทั้งช่วงซ้ำ (ฝ่ายอื่นเปิดค้างทั้งวัน — ประหยัดโควตา egress)
 *  ⚠️ คำขอแรกของหน้าต้องไม่มี since — ต้องตรงกับ FIRST_CALLS.issuelog ทุกตัวอักษร */
function fetchAndRender(container: HTMLElement, quiet = false): void {
  const seq = ++reqSeq;
  const params: Record<string, string> = { action: 'list', preset: range.preset, from: range.from || '', to: range.to || '' };
  if (quiet && lastData && lastData.stamp) params.since = lastData.stamp;
  serverCall<Data>('apiIssueLog', params)
    .then((data) => {
      if (seq !== reqSeq) return;
      if (data && data.unchanged) return;
      lastData = data;
      // กำลังพิมพ์ค้นหา/เลือกตัวกรองอยู่ = วาดเฉพาะรายการ ไม่ทับช่องที่โฟกัสอยู่
      const ae = document.activeElement;
      if (ae && container.contains(ae) && (ae.id === 'il-q' || ae.tagName === 'SELECT') && container.querySelector('#il-dyn')) {
        renderDyn(container);
        flashNew(container);
        return;
      }
      render(container);
    })
    .catch((err) => {
      if (seq !== reqSeq) return;
      if (lastData) {
        toast('โหลดบันทึกใหม่ไม่สำเร็จ', 'error', { action: { label: 'ลองใหม่', fn: () => fetchAndRender(container) } });
      } else {
        showError(container, errText(err, 'เรียกข้อมูลไม่สำเร็จ'), () => issuelog.load(container, true));
      }
    });
}

/* ---------------- ฟอร์มเพิ่ม/แก้ ---------------- */

function fieldErrSlot(id: string): string {
  return '<span class="us-field-err" id="' + id + '-err" role="alert" hidden></span>';
}
function setFieldErr(fieldId: string, msg: string): void {
  const inp = document.getElementById(fieldId);
  const slot = document.getElementById(fieldId + '-err');
  if (!slot) return;
  slot.innerHTML = msg ? icon('circle-alert', { size: 14 }) + '<span>' + esc(msg) + '</span>' : '';
  slot.hidden = !msg;
  if (inp && inp.tagName !== 'DIV') {
    const help = inp.getAttribute('data-help');
    if (msg) { inp.setAttribute('aria-invalid', 'true'); inp.setAttribute('aria-describedby', fieldId + '-err' + (help ? ' ' + help : '')); }
    else { inp.removeAttribute('aria-invalid'); if (help) inp.setAttribute('aria-describedby', help); else inp.removeAttribute('aria-describedby'); }
  }
  // เลื่อนให้เห็นข้อความเสมอ — ข้อความรวมท้ายฟอร์ม (เช่น "มีคนแก้ตัดหน้า") เคยจมใต้แถบปุ่มที่ติดขอบล่าง
  // กดบันทึกแล้วดูเหมือนเงียบ (เทสเขียนจริง 28 พ.ย. 69) · ระยะกันแถบปุ่ม = scroll-padding ที่ openEditor ตั้งให้
  if (msg) slot.scrollIntoView({ block: 'nearest' });
}

/** ข้อความจากเซิร์ฟเวอร์ → ช่องที่เกี่ยว (ไม่รู้ว่าเป็นช่องไหน = บรรทัดรวมท้ายฟอร์ม) */
function serverErrField(msg: string): string {
  if (/วันที่|ล่วงหน้า|ย้อนหลัง/.test(msg)) return 'il-e-date';
  if (/ยูนิต/.test(msg)) return 'il-e-unit';
  if (/ปัญหาที่เจอ/.test(msg)) return 'il-e-problem';
  if (/แนวทาง/.test(msg)) return 'il-e-first';
  if (/รายละเอียด/.test(msg)) return 'il-e-detail';
  if (/Google Drive/.test(msg)) return 'il-e-drv';
  if (/หลักฐาน|ลิงก์/.test(msg)) return 'il-e-ev';
  return 'il-e-form';
}

function sameVals(a: FormVals, b: FormVals): boolean {
  return a.date === b.date && a.unit === b.unit && a.problem === b.problem && a.firstFix === b.firstFix &&
    a.fixDetail === b.fixDetail && a.evidence === b.evidence && a.drive === b.drive && a.status === b.status &&
    a.coord.slice().sort().join('|') === b.coord.slice().sort().join('|');
}

function stHelp(st: Status): string {
  return st === 'done'
    ? 'ระบบจดเวลาที่เปลี่ยนเป็นเสร็จให้เอง ฝ่ายอื่นจะเห็นว่าเรื่องนี้ปิดแล้ว'
    : 'ยังแก้ไม่จบหรือรอฝ่ายอื่นอยู่ กลับมาเปลี่ยนเป็นเสร็จแล้วทีหลังได้';
}

function dateHelp(v: string, today: string): string {
  return !v || v === today ? 'ค่าเริ่มต้นคือวันนี้ · ย้อนหลังได้ ล่วงหน้าไม่ได้' : dayLabel(v, today);
}

/** เรื่องที่เพิ่งเพิ่มต้องเห็นทันที — ช่วงที่เลือกไม่ครอบวันนั้น = ขยับช่วงให้ครอบ */
function rangeToInclude(date: string, d: Data): void {
  if (date >= d.range.from && date <= d.range.to) return;
  const t = d.today;
  if (date === t) range.preset = 'today';
  else if (date >= addDays(t, -6)) range.preset = '7d';
  else if (date >= addDays(t, -29)) range.preset = '30d';
  else { range.preset = 'custom'; range.from = date; range.to = t; }
}

function openEditor(container: HTMLElement, e: Entry | null): void {
  const d = lastData;
  if (!d) return;
  const me = d.me;
  const isNew = !e;
  const key = isNew ? 'new' : 'id:' + e!.id;
  const initial: FormVals = e
    ? { date: e.date, unit: e.unit, problem: e.problem, firstFix: e.firstFix, fixDetail: e.fixDetail,
        evidence: e.evidence, drive: e.drive || '', coord: e.coord.slice(), status: e.status }
    : { date: d.today, unit: me.defaultUnit && d.units.indexOf(me.defaultUnit) >= 0 ? me.defaultUnit : '',
        problem: '', firstFix: '', fixDetail: '', evidence: '', drive: '', coord: [], status: 'doing' };
  const own = Object.prototype.hasOwnProperty.call(drafts, key) ? drafts[key] : null;
  const fromDraft = own ? own.v : null;
  // ข้อความค้างของการแก้ แต่บันทึกถูกคนอื่นแก้ไปแล้วหลังจากนั้น — คืนข้อความให้ แต่เตือนให้ตรวจก่อนบันทึกทับ
  const draftOutdated = !!(own && e && own.ver !== e.ver);
  const v: FormVals = fromDraft
    ? { ...fromDraft, coord: fromDraft.coord.slice() }
    : { ...initial, coord: initial.coord.slice() };

  const unitList = d.units.slice();
  if (v.unit && unitList.indexOf(v.unit) < 0) unitList.unshift(v.unit);
  if (e && e.unit && unitList.indexOf(e.unit) < 0) unitList.unshift(e.unit);
  // "ภาพรวมทุกยูนิต" อยู่บนสุดเสมอ — ยกเว้นตอนโหลดรายชื่อยูนิตไม่ได้ (ช่องเป็นแบบพิมพ์เอง พิมพ์คำนี้ได้)
  if (d.allUnits && unitList.length) {
    const at = unitList.indexOf(d.allUnits);
    if (at >= 0) unitList.splice(at, 1);
    unitList.unshift(d.allUnits);
  }
  const minDate = e && e.date < addDays(d.today, -366) ? e.date : addDays(d.today, -366);

  const unitField = unitList.length
    ? '<select class="input" id="il-e-unit" data-help="il-e-unit-help" aria-describedby="il-e-unit-help">' +
        (v.unit ? '' : '<option value="" selected>เลือกยูนิต</option>') +
        unitList.map((u) => '<option value="' + esc(u) + '"' + (u === v.unit ? ' selected' : '') + '>' + esc(u) + '</option>').join('') +
      '</select>'
    // หน้าจับคู่ยูนิตโหลดไม่ได้ — พิมพ์รหัสเองได้ (เซิร์ฟเวอร์ตรวจรูปแบบให้)
    : '<input class="input" id="il-e-unit" data-help="il-e-unit-help" aria-describedby="il-e-unit-help" placeholder="เช่น UN4" value="' + esc(v.unit) + '" autocapitalize="characters" spellcheck="false">';

  const coordBtns = d.coordOptions.map((c) => {
    const on = v.coord.indexOf(c) >= 0;
    return '<button type="button" class="filter-btn il-co" data-il-co="' + esc(c) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
      (on ? icon('check', { size: 14 }) : '') + '<span>' + esc(c) + '</span></button>';
  }).join('');

  const who = isNew
    ? 'บันทึกในชื่อ <b>' + esc(me.name) + '</b> · ' + esc(me.roleLabel) + ' · ชื่อมาจากบัญชีที่เข้าระบบ'
    : 'บันทึกโดย <b>' + esc(e!.byName) + '</b>' + (e!.mine ? '' : ' · แก้ครั้งนี้ในชื่อ <b>' + esc(me.name) + '</b>');

  openModal(
    '<div class="modal-head"><div class="il-mh"><h3>' + (isNew ? 'เพิ่มบันทึกแก้ปัญหา' : 'แก้ไขบันทึก') + '</h3>' +
      '<div class="il-mh-sub">' + who + '</div></div>' + modalCloseBtn() + '</div>' +
    (fromDraft
      ? (draftOutdated
        // ข้อความกับปุ่มแยกเป็น 2 ชิ้นของ flex — จอกว้างปุ่มอยู่ขวา จอแคบปุ่มลงบรรทัดใหม่ทั้งปุ่ม
        // (เดิมต่อท้ายด้วย "หรือ" แล้วคำนี้หักลงบรรทัดใหม่อยู่คำเดียว)
        ? '<div class="hint-box il-draft il-draft-warn" id="il-e-draft" role="status"><span class="il-draft-msg">มีคนแก้บันทึกนี้หลังจากที่คุณพิมพ์ค้างไว้' +
            (e!.editedByName ? ' (' + esc(e!.editedByName) + ' ' + esc(whenText(e!.editedAt, d.today)) + ')' : '') +
            ' — ในฟอร์มเป็นข้อความของคุณ ตรวจให้ถูกก่อนบันทึกทับ</span>' +
            '<button type="button" class="btn-mini btn-text" id="il-e-reset">ใช้ของล่าสุดแทน</button></div>'
        : '<div class="hint-box il-draft" id="il-e-draft"><span class="il-draft-msg">ข้อความที่พิมพ์ค้างไว้ยังอยู่ กดบันทึกได้เลย</span>' +
            '<button type="button" class="btn-mini btn-text" id="il-e-reset">ล้างแล้วเริ่มใหม่</button></div>')
      : '') +
    '<div class="il-form">' +
      '<div class="il-row2">' +
        // ปฏิทินของเว็บ (ไม่ใช่ <input type="date"> ของเบราว์เซอร์ — อังกฤษ ปุ่มฟ้า คนละธีม · DAT-97)
        // กล่องเป็น div ไม่ใช่ label: label ครอบปุ่มแล้วคลิกพื้นว่างในปฏิทินจะกลายเป็นกดปุ่มเปิด-ปิดซ้ำ
        '<div class="adm-field"><span id="il-e-date-lbl">วันที่</span>' +
          dateFieldHtml({ id: 'il-e-date', value: v.date, min: minDate, max: d.today, today: d.today,
            labelledBy: 'il-e-date-lbl', help: 'il-e-date-help' }) +
          '<small class="il-help" id="il-e-date-help">' + esc(dateHelp(v.date, d.today)) + '</small>' +
          fieldErrSlot('il-e-date') + '</div>' +
        '<label class="adm-field"><span>ยูนิต</span>' + unitField +
          '<small class="il-help" id="il-e-unit-help">' +
            (me.defaultUnit ? 'ตั้งให้ตามหน้าจับคู่ยูนิต เปลี่ยนได้' : 'เลือกยูนิตของเรื่องนี้') + '</small>' +
          fieldErrSlot('il-e-unit') + '</label>' +
      '</div>' +
      '<label class="adm-field"><span>ปัญหาที่เจอ <b class="il-req" aria-hidden="true">*</b> <span class="il-opt">(ต้องกรอก)</span></span>' +
        '<textarea class="input il-ta" id="il-e-problem" rows="3" maxlength="' + MAX_LEN.problem + '" aria-required="true"' +
          ' placeholder="เช่น ลูกค้าทักถามโปรที่ราคาในรูปไม่ตรงกับในระบบ">' + esc(v.problem) + '</textarea>' +
        fieldErrSlot('il-e-problem') + '</label>' +
      '<label class="adm-field"><span>แนวทางแก้ไขเบื้องต้น</span>' +
        '<textarea class="input il-ta" id="il-e-first" rows="2" maxlength="' + MAX_LEN.firstFix + '"' +
          ' placeholder="ตอนนั้นแก้เฉพาะหน้ายังไง">' + esc(v.firstFix) + '</textarea>' +
        fieldErrSlot('il-e-first') + '</label>' +
      '<label class="adm-field"><span>รายละเอียดการแก้ไข</span>' +
        '<textarea class="input il-ta" id="il-e-detail" rows="3" maxlength="' + MAX_LEN.fixDetail + '"' +
          ' placeholder="แก้จริงยังไง ผลเป็นยังไง" data-help="il-e-detail-help" aria-describedby="il-e-detail-help">' + esc(v.fixDetail) + '</textarea>' +
        '<small class="il-help" id="il-e-detail-help">ยังแก้ไม่เสร็จ เว้นไว้ก่อนได้ แล้วค่อยกลับมากรอก</small>' +
        fieldErrSlot('il-e-detail') + '</label>' +
      // หลักฐาน 2 ช่อง: Canva / Google Drive (PE-223) — ไม่บังคับทั้งคู่ ใส่ช่องเดียวหรือทั้งสองช่องก็ได้
      '<fieldset class="il-fs"><legend>หลักฐาน <span class="il-opt">(ไม่บังคับ · ใส่ช่องเดียวหรือทั้งสองช่องก็ได้)</span></legend>' +
        '<div class="il-row2">' +
          '<label class="adm-field"><span>ลิงก์ Canva</span>' +
            '<span class="search-box il-url">' + icon(ICON_FOR.link) +
              '<input type="url" inputmode="url" class="input" id="il-e-ev" value="' + esc(v.evidence) + '"' +
                ' placeholder="https://www.canva.com/design/..." autocomplete="off" autocapitalize="none" spellcheck="false"' +
                ' data-help="il-e-ev-help" aria-describedby="il-e-ev-help"></span>' +
            fieldErrSlot('il-e-ev') + '</label>' +
          '<label class="adm-field"><span>ลิงก์ Google Drive</span>' +
            '<span class="search-box il-url">' + icon('files') +
              '<input type="url" inputmode="url" class="input" id="il-e-drv" value="' + esc(v.drive) + '"' +
                ' placeholder="https://drive.google.com/..." autocomplete="off" autocapitalize="none" spellcheck="false"' +
                ' data-help="il-e-ev-help" aria-describedby="il-e-ev-help"></span>' +
            fieldErrSlot('il-e-drv') + '</label>' +
        '</div>' +
        '<small class="il-help" id="il-e-ev-help">ตั้งแชร์เป็น "ทุกคนที่มีลิงก์ดูได้" ก่อนวาง ไม่งั้นฝ่ายอื่นกดเปิดไม่ได้</small>' +
      '</fieldset>' +
      '<fieldset class="il-fs"><legend>ประสานงานกับใคร <span class="il-opt">(เลือกได้หลายฝ่าย · ไม่ได้ประสานก็ไม่ต้องเลือก)</span></legend>' +
        '<div class="il-coord">' + coordBtns + '</div></fieldset>' +
      '<fieldset class="il-fs"><legend>สถานะ</legend>' +
        '<div class="il-seg">' +
          '<button type="button" class="il-seg-btn il-seg-doing" data-il-sv="doing" aria-pressed="' + (v.status === 'doing' ? 'true' : 'false') + '">' +
            icon(ICON_FOR.wait, { size: 16 }) + 'ดำเนินการอยู่</button>' +
          '<button type="button" class="il-seg-btn il-seg-done" data-il-sv="done" aria-pressed="' + (v.status === 'done' ? 'true' : 'false') + '">' +
            icon(ICON_FOR.ok, { size: 16 }) + 'เสร็จแล้ว</button>' +
        '</div>' +
        '<div class="il-help" id="il-e-st-help" aria-live="polite">' + esc(stHelp(v.status)) + '</div>' +
      '</fieldset>' +
      fieldErrSlot('il-e-form') +
    '</div>' +
    '<div class="modal-actions il-actions">' +
      (isNew ? '' : '<button type="button" class="btn danger il-del" id="il-e-del">' + icon(ICON_FOR.delete, { size: 16 }) + 'ลบบันทึกนี้</button>') +
      '<button type="button" class="btn modal-close">ยกเลิก</button>' +
      '<button type="button" class="btn primary" id="il-e-save">' + icon('check', { size: 16 }) + (isNew ? 'บันทึก' : 'บันทึกการแก้ไข') + '</button>' +
    '</div>',
    // ปิดได้เฉพาะ ✕ / ยกเลิก — คลิกพลาดข้างนอกแล้วฟอร์มหาย (พีสั่ง 28 พ.ย. 69)
    { cls: 'il-modal', lockClose: true, onClose: () => { if (!done) keepDraft(); } },
  );

  // จับช่องไว้ตั้งแต่ตอนเปิด — ตอน onClose หน้าต่างถูกถอดออกจากหน้าแล้ว แต่ช่องที่จับไว้ยังอ่านค่าได้
  const $ = (id: string) => document.getElementById(id) as HTMLInputElement | null;
  const elDate = $('il-e-date'), elUnit = $('il-e-unit'), elProblem = $('il-e-problem');
  const elFirst = $('il-e-first'), elDetail = $('il-e-detail'), elEv = $('il-e-ev'), elDrv = $('il-e-drv');
  const root = document.getElementById('modal-root');
  const modal = root ? (root.querySelector('.il-modal') as HTMLElement | null) : null;
  let status: Status = v.status;
  const coord = v.coord.slice();
  let done = false;

  const read = (): FormVals => ({
    date: (elDate && elDate.value) || '',
    unit: ((elUnit && elUnit.value) || '').trim(),
    problem: (elProblem && elProblem.value) || '',
    firstFix: (elFirst && elFirst.value) || '',
    fixDetail: (elDetail && elDetail.value) || '',
    evidence: ((elEv && elEv.value) || '').trim(),
    drive: ((elDrv && elDrv.value) || '').trim(),
    coord: d.coordOptions.filter((c) => coord.indexOf(c) >= 0),
    status,
  });
  // รุ่นของบันทึกที่ข้อความค้างนี้เริ่มพิมพ์ — คืนข้อความค้างที่ล้าสมัยแล้วปิดอีกรอบ ต้องยังเตือนรอบหน้า
  const baseVer = own ? own.ver : (e ? e.ver : '');
  /** ข้อความค้างแยกช่องต่อฟอร์ม (เรื่องใหม่ 1 ช่อง + บันทึกละ 1 ช่อง) — ปิดฟอร์มหนึ่งต้องไม่ทับของอีกฟอร์ม */
  function keepDraft(): void {
    const cur = read();
    const typed = !!(cur.problem.trim() || cur.firstFix.trim() || cur.fixDetail.trim() || cur.evidence || cur.drive);
    if (typed && !sameVals(cur, initial)) drafts[key] = { ver: baseVer, v: cur };
    else delete drafts[key];
  }
  /** บันทึก/ลบสำเร็จ — ทิ้งเฉพาะข้อความค้างของฟอร์มนี้ (ของเรื่องอื่นที่พิมพ์ค้างไว้ต้องยังอยู่) */
  const dropOwnDraft = () => { delete drafts[key]; };
  /** มีคนแก้/ลบตัดหน้า — ดึงรายการล่าสุดมาวาดข้างหลังหน้าต่าง กดแก้ไขอีกครั้งจะได้ของล่าสุด (เดิมได้ของเก่า → ชนซ้ำไม่จบ) */
  const onStale = (code: string): boolean => {
    if (code !== 'conflict' && code !== 'gone') return false;
    fetchAndRender(container);
    return true;
  };

  if (!modal) return;
  // แถบปุ่มท้ายติดขอบล่างบังเนื้อหาส่วนล่าง — กันที่ไว้ให้การเลื่อนไปหาช่อง/ข้อความแจ้ง (focus, scrollIntoView)
  // หยุดเหนือแถบ ไม่ใช่ไปจมใต้แถบ · วัดจริงตอนเปิด เพราะมือถือปุ่มเรียงลงมา 2-3 ปุ่ม สูงกว่าจอคอมมาก
  const bar = modal.querySelector('.modal-actions') as HTMLElement | null;
  if (bar) modal.style.scrollPaddingBottom = (bar.offsetHeight + 12) + 'px';

  // เปลี่ยนวันที่ → บรรทัดช่วยบอกวันในสัปดาห์ (กันเลือกพลาดวัน)
  if (elDate) {
    elDate.addEventListener('change', () => {
      const help = document.getElementById('il-e-date-help');
      if (help) help.textContent = dateHelp(elDate.value, d.today);
      setFieldErr('il-e-date', '');
    });
  }
  // พิมพ์แก้แล้วข้อความแดงของช่องนั้นหายเอง
  [['il-e-unit', 'change'], ['il-e-unit', 'input'], ['il-e-problem', 'input'], ['il-e-first', 'input'],
    ['il-e-detail', 'input'], ['il-e-ev', 'input'], ['il-e-drv', 'input']].forEach(([id, evName]) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(evName, () => { setFieldErr(id, ''); setFieldErr('il-e-form', ''); });
  });

  modal.addEventListener('click', (ev) => {
    const t = ev.target as Element | null;
    if (!t || !t.closest) return;
    const co = t.closest('[data-il-co]') as HTMLElement | null;
    if (co) {
      const c = co.getAttribute('data-il-co') || '';
      const i = coord.indexOf(c);
      if (i >= 0) coord.splice(i, 1); else coord.push(c);
      const on = coord.indexOf(c) >= 0;
      co.setAttribute('aria-pressed', on ? 'true' : 'false');
      co.innerHTML = (on ? icon('check', { size: 14 }) : '') + '<span>' + esc(c) + '</span>';
      return;
    }
    const sv = t.closest('[data-il-sv]') as HTMLElement | null;
    if (sv) {
      status = sv.getAttribute('data-il-sv') === 'done' ? 'done' : 'doing';
      modal.querySelectorAll('[data-il-sv]').forEach((b) =>
        b.setAttribute('aria-pressed', b.getAttribute('data-il-sv') === status ? 'true' : 'false'));
      const help = document.getElementById('il-e-st-help');
      if (help) help.textContent = stHelp(status);
      return;
    }
    if (t.closest('#il-e-reset')) {
      // ทิ้งข้อความค้าง กลับไปค่าตั้งต้น (เพิ่มใหม่ = ฟอร์มว่าง · แก้ = ค่าที่บันทึกไว้ล่าสุด)
      dropOwnDraft();
      done = true;
      closeModal();
      openEditor(container, e ? (findEntry(e.id) || e) : null);
    }
  });

  const saveBtn = document.getElementById('il-e-save');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      ['il-e-date', 'il-e-unit', 'il-e-problem', 'il-e-first', 'il-e-detail', 'il-e-ev', 'il-e-drv', 'il-e-form'].forEach((id) => setFieldErr(id, ''));
      const vals = read();
      // ตรวจเบื้องต้นก่อนส่ง (กติกาเดียวกับเซิร์ฟเวอร์ — เซิร์ฟเวอร์ตรวจซ้ำและเป็นคนตัดสินจริง)
      let bad = false;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(vals.date)) { setFieldErr('il-e-date', 'เลือกวันที่ก่อนบันทึก'); bad = true; }
      else if (vals.date > d.today) { setFieldErr('il-e-date', 'เลือกวันที่ล่วงหน้าไม่ได้'); bad = true; }
      if (!vals.unit) { setFieldErr('il-e-unit', 'เลือกยูนิตก่อนบันทึก'); bad = true; }
      if (!vals.problem.trim()) { setFieldErr('il-e-problem', 'กรอกปัญหาที่เจอก่อนบันทึก'); bad = true; }
      // ช่องลิงก์ไม่ใส่ maxlength — ใส่แล้ววางลิงก์ยาวจะถูกตัดเงียบๆ เหลือลิงก์เสียที่ยังผ่านด่าน · ยาวเกินบอกตรงๆ แทน
      if (vals.evidence.length > MAX_LEN.evidence) { setFieldErr('il-e-ev', 'ลิงก์ยาวเกินไป (เกิน ' + MAX_LEN.evidence + ' ตัวอักษร)'); bad = true; }
      else if (vals.evidence && !CANVA_RE.test(vals.evidence)) {
        // วางลิงก์ Drive ผิดช่อง — บอกให้ย้ายไปช่องข้างๆ แทนที่จะบอกแค่ว่าผิด
        setFieldErr('il-e-ev', DRIVE_RE.test(vals.evidence) ? 'ลิงก์ Google Drive ให้วางในช่อง Google Drive' : CANVA_MSG);
        bad = true;
      }
      if (vals.drive.length > MAX_LEN.drive) { setFieldErr('il-e-drv', 'ลิงก์ยาวเกินไป (เกิน ' + MAX_LEN.drive + ' ตัวอักษร)'); bad = true; }
      else if (vals.drive && !DRIVE_RE.test(vals.drive)) {
        setFieldErr('il-e-drv', CANVA_RE.test(vals.drive) ? 'ลิงก์ Canva ให้วางในช่อง Canva' : DRIVE_MSG);
        bad = true;
      }
      if (bad) {
        const first = modal.querySelector('[aria-invalid="true"]') as HTMLElement | null;
        if (first) first.focus();
        return;
      }
      const params = isNew
        ? { action: 'create', ...vals }
        : { action: 'update', id: e!.id, ver: e!.ver, ...vals };
      try {
        const r: any = await withBusy(saveBtn, 'กำลังบันทึก…', () => serverCall('apiIssueLog', params));
        done = true;
        dropOwnDraft();
        closeModal();
        toast(isNew ? 'บันทึกแล้ว ฝ่ายอื่นเห็นแล้ว' : 'บันทึกการแก้ไขแล้ว', 'ok');
        if (isNew) {
          // เรื่องใหม่ต้องเห็นทันที — ล้างตัวกรองที่อาจซ่อนมันไว้ และขยับช่วงวันที่ให้ครอบวันของเรื่อง
          flt.unit = ''; flt.coord = ''; flt.by = ''; flt.q = ''; flt.mine = false; flt.status = 'all';
          rangeToInclude(vals.date, d);
        }
        flashId = r && r.entry ? Number(r.entry.id) : 0;
        fetchAndRender(container);
      } catch (err) {
        const { msg, code } = errInfo(err, 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง');
        if (onStale(code)) {
          setFieldErr('il-e-form', code === 'gone'
            ? msg + ' — คัดลอกข้อความที่ต้องการเก็บไว้ก่อนปิดหน้าต่าง'
            : msg + ' (ข้อความที่พิมพ์ไว้ยังอยู่)');
          return;
        }
        setFieldErr(serverErrField(msg), msg);
      }
    });
  }

  const delBtn = document.getElementById('il-e-del');
  if (delBtn && e) {
    delBtn.addEventListener('click', async () => {
      setFieldErr('il-e-form', '');
      const ok = await confirmDialog({
        title: 'ลบบันทึกนี้?',
        body: 'ลบแล้วกู้คืนไม่ได้ ฝ่ายอื่นจะไม่เห็นบันทึกนี้อีก',
        confirmText: 'ลบบันทึก',
        danger: true,
      });
      if (!ok) return;
      try {
        await withBusy(delBtn, 'กำลังลบ…', () => serverCall('apiIssueLog', { action: 'delete', id: e.id, ver: e.ver }));
        done = true;
        dropOwnDraft();
        closeModal();
        toast('ลบบันทึกแล้ว', 'ok');
        fetchAndRender(container);
      } catch (err) {
        const { msg, code } = errInfo(err, 'ลบไม่สำเร็จ ลองใหม่อีกครั้ง');
        if (code === 'gone') {
          // คนอื่นลบไปก่อนแล้ว = ได้ผลเดียวกับที่ตั้งใจ
          done = true;
          dropOwnDraft();
          closeModal();
          toast('บันทึกนี้ถูกลบไปแล้ว', 'info');
          fetchAndRender(container);
          return;
        }
        onStale(code);
        setFieldErr('il-e-form', msg);
      }
    });
  }
}

/* ---------------- event (ผูกครั้งเดียวต่อ container — innerHTML ข้างในเปลี่ยนได้ตลอด) ---------------- */

function bindOnce(container: HTMLElement): void {
  if (container.getAttribute('data-il-bound')) return;
  container.setAttribute('data-il-bound', '1');

  container.addEventListener('click', (ev) => {
    const t = ev.target as Element | null;
    const d = lastData;
    if (!t || !t.closest || !d) return;
    let b: Element | null;

    if (t.closest('[data-il-add]')) { if (d.me.canAdd) openEditor(container, null); return; }

    if ((b = t.closest('[data-il-edit]'))) {
      const en = findEntry(Number(b.getAttribute('data-il-edit')));
      if (en && en.canEdit) openEditor(container, en);
      return;
    }

    if ((b = t.closest('[data-il-more]'))) {
      const id = Number(b.getAttribute('data-il-more'));
      const en = findEntry(id);
      if (!en) return;
      if (expanded[id]) delete expanded[id]; else expanded[id] = 1;
      // วาดใหม่เฉพาะการ์ดใบนี้ (รายการยาวๆ ไม่ต้องวาดทั้งก้อน) แล้วคืนโฟกัสที่ปุ่มเดิม
      const card = b.closest('.il-card');
      if (card) {
        card.outerHTML = cardHtml(en);
        const nb = container.querySelector('[data-il-more="' + id + '"]') as HTMLElement | null;
        if (nb) { try { nb.focus({ preventScroll: true }); } catch { nb.focus(); } }
      }
      return;
    }

    if ((b = t.closest('[data-il-st]'))) {
      const k = (b.getAttribute('data-il-st') || 'all') as StatusF;
      // กดกล่องที่เลือกอยู่ซ้ำ = กลับไปดูทั้งหมด
      flt.status = flt.status === k && k !== 'all' ? 'all' : k;
      renderDyn(container, '[data-il-st="' + k + '"]');
      return;
    }

    if (t.closest('[data-il-stale]')) {
      showStale = !showStale;
      renderDyn(container, '[data-il-stale]');
      return;
    }

    if (t.closest('[data-il-mine]')) {
      flt.mine = !flt.mine;
      renderDyn(container);
      return;
    }

    if (t.closest('[data-il-clear]')) {
      flt.unit = ''; flt.coord = ''; flt.by = ''; flt.q = ''; flt.mine = false; flt.status = 'all';
      render(container);
      const tg = container.querySelector('[data-il-ftoggle]') as HTMLElement | null;
      const sel = container.querySelector('#il-f-unit') as HTMLElement | null;
      const target = sel && sel.offsetParent !== null ? sel : tg;
      if (target) { try { target.focus({ preventScroll: true }); } catch { target.focus(); } }
      return;
    }

    if ((b = t.closest('[data-il-ftoggle]'))) {
      fOpen = !fOpen;
      b.setAttribute('aria-expanded', fOpen ? 'true' : 'false');
      const p = container.querySelector('#il-fpanel') as HTMLElement | null;
      if (p) p.hidden = !fOpen;
    }
  });

  container.addEventListener('change', (ev) => {
    const t = ev.target as HTMLSelectElement | null;
    if (!t || !lastData) return;
    if (t.id === 'il-f-unit') flt.unit = t.value;
    else if (t.id === 'il-f-coord') flt.coord = t.value;
    else if (t.id === 'il-f-by') flt.by = t.value;
    else return;
    renderDyn(container);
  });

  container.addEventListener('input', (ev) => {
    const t = ev.target as HTMLInputElement | null;
    if (!t || t.id !== 'il-q') return;
    if (qTimer) clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      flt.q = t.value;
      renderDyn(container);
    }, 150);
  });
}

export const issuelog = {
  load: async (container: HTMLElement, force?: boolean): Promise<void> => {
    bindOnce(container);
    if (lastData && !force) {
      // กลับมาหน้านี้ / รีเฟรชอัตโนมัติ: ของเดิมยังอยู่บนจอ (หรือวาดจากที่จำไว้) แล้วเช็คของใหม่เบื้องหลังแบบประหยัด
      if (!container.querySelector('#il-dyn') && !lastData.setupNeeded) render(container);
      fetchAndRender(container, true);
    } else {
      container.innerHTML = issuelogSkel();
      fetchAndRender(container);
    }
  },
};

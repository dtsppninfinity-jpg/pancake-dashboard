/* ============================================================
   scripts — "ข้อความตอบลูกค้า" ของฝ่ายขาย (พีสั่ง 29 ธ.ค. 69 · PE-357 · แบบที่อนุมัติ: ทำเหมือนกล่องแชท)
   ย้ายมาจาก Google Sheet 2 ไฟล์: Step การตอบ (ข้อความ+รูปที่ส่งตามลำดับ) และ Bot บิ้ว (ตอบตามคีย์เวิร์ด)
   - ซ้าย = รายการขั้น/คำถาม · กลาง = ข้อความกับรูปแบบแชท กดแก้ตรงนั้น · ขวา = ประวัติของขั้นนั้น
   - แท็บ "ประวัติการแก้" = รวมทุกยูนิต เทียบของเดิมกับของใหม่ ย้อนกลับได้
   - ทุกคนในฝ่ายขายแก้ได้ทุกยูนิต (เซิร์ฟเวอร์ตรวจซ้ำ) · ข้อมูลมาจาก apiReplyScripts (lib/api/replyscripts.ts)
   ⚠️ แก้ที่นี่ไม่ได้เปลี่ยนบอทใน Botcake
   ============================================================ */

import {
  serverCall, esc, fmtNum, dateTh, toast, undoToast, withBusy, confirmDialog, copyText, stateHtml, showError,
  openModal, closeModal, modalCloseBtn, floaterOpened, floaterClosed,
} from '@/lib/ui/helpers';
import { icon, ICON_FOR } from '@/lib/ui/icons';
import { replyscriptsSkel, scGridSkel } from '@/lib/ui/skeletons';

type Tab = 'step' | 'bot';
type Kind = 't' | 'i';
interface Item { id: number; k: Kind; v: string; w: number | null; h: number | null; rev: number }
interface Row { id: number; n: string; kw: string; ban: string; note: string; rev: number; it: Item[] }
interface Set_ { id: number; kind: Tab; name: string; rows: Row[] }
interface Hist {
  id: number; at: string; by: string; mine: boolean; unit: string; kind: Tab; setId: number; setName: string;
  rowId: number | null; rowName: string; itemId: number | null; itemKind: '' | Kind; label: string;
  action: string; before: string | null; after: string | null;
  meta: { b?: Array<number | null>; a?: Array<number | null>; why?: string };   // why = เหตุผลที่แก้
  alive: boolean; itemAlive: boolean; revert: boolean;
}
interface UnitOpt { u: string; name: string; fresh: number; empty?: boolean }
interface Data {
  setupNeeded?: boolean; unchanged?: boolean;
  stamp: string; unit: string; maxId: number; seenId: number; freshTotal: number;
  units: UnitOpt[]; sets: Set_[]; hist: Hist[]; me: { name: string };
}
type Field = 'name' | 'kw' | 'ban' | 'note';
/** สิ่งที่กำลังพิมพ์แก้อยู่ (ทีละจุด) — v เก็บทุกตัวอักษรที่พิมพ์ วาดหน้าใหม่แล้วข้อความไม่หาย */
interface Edit {
  target: 'item' | 'newItem' | 'field' | 'newRow';
  id: number;                 // รหัสข้อความ/รูป (item) หรือขั้น (field)
  rowId: number;              // ขั้นที่กำลังแก้อยู่ (newRow = 0) — ของใหม่ต้องลงขั้นนี้ แม้ขั้นอื่นถูกเพิ่ม/ลบระหว่างพิมพ์
  field?: Field;
  kind?: Kind;
  v: string; orig: string; rev: number;
  why?: string;               // แก้เพราะอะไร (ไม่บังคับ)
  warn?: string;              // มีคนแก้ตัดหน้า — โชว์เหนือช่องพิมพ์
  latest?: string;            // ของล่าสุดของคนนั้น
}

/* ---------------- สถานะของหน้า (อยู่ข้ามการสลับเมนู) ---------------- */

const S = {
  tab: 'step' as Tab | 'hist', unit: '', q: '', detail: false, edit: null as Edit | null,
  set: { step: 0, bot: 0 }, row: { step: 0, bot: 0 }, open: {} as Record<number, 1>,
};
const HT = { unit: '', by: '', type: '', rows: [] as Hist[], top: 0, more: false, people: [] as string[], state: '' as '' | 'loading' | 'ok' | 'error', seq: 0 };
let data: Data | null = null;
let loadSeq = 0;
/** ยูนิตที่กำลังเปลี่ยนไป (ข้อมูลยังไม่มา) — ระหว่างนี้โชว์โครงรอโหลด ห้ามโชว์ข้อความยูนิตเก่าใต้ชื่อยูนิตใหม่ */
let pendingUnit = '';
let host: HTMLElement | null = null;
/** นับครั้งที่แก้สำเร็จ — ผลโหลดที่ขอไว้ก่อนการแก้เป็นของเก่า ห้ามเอามาทับ */
let editSeq = 0;
let saving = false;

/** ต้องตรงกับ MAX_LEN ใน lib/api/replyscripts.ts — เซิร์ฟเวอร์ตรวจซ้ำ */
const MAX_LEN = { text: 5000, name: 1000, kw: 3000, ban: 3000, note: 3000, setName: 80, why: 300 };
const UNIT_KEY = 'pn-reply-unit';
const DRAFT_KEY = 'pn-reply-draft';
const TAB_NAME: Record<Tab, string> = { step: 'Step การตอบ', bot: 'Bot บิ้ว' };
const FIELD_NAME: Record<Field, string> = { name: 'ชื่อขั้น', kw: 'คีย์เวิร์ดที่ทำให้บอทตอบ', ban: 'คำที่ห้ามมี', note: 'หมายเหตุ' };

/* ---------------- ตัวช่วย ---------------- */

const mqWide = (px: number): boolean => typeof window !== 'undefined' && window.matchMedia('(min-width: ' + px + 'px)').matches;

function errInfo(e: any, fallback: string): { msg: string; code: string } {
  let m = String((e && e.message) || '').trim();
  let code = '';
  if (m.charAt(0) === '{') {
    try {
      const j = JSON.parse(m);
      if (j && typeof j.code === 'string') code = j.code;
      m = j && j.error === 'forbidden' && typeof j.detail === 'string' ? j.detail : String((j && j.error) || '');
    } catch { /* ใช้ข้อความเดิม */ }
  }
  if (m === 'unauthorized') m = 'หมดเวลาเข้าระบบ กำลังพาไปหน้าเข้าสู่ระบบ';
  return { msg: /[฀-๿]/.test(m) ? m : fallback, code };
}

/** รหัสไฟล์จากลิงก์ Google Drive — ต้องตรงกับ driveId ใน lib/api/replyscripts.ts */
function driveId(v: string): string {
  const s = String(v || '').trim();
  if (/^[\w-]{20,120}$/.test(s)) return s;
  if (!/^https:\/\/(drive\.google\.com|lh3\.googleusercontent\.com)\//i.test(s) || /\/folders\//i.test(s)) return '';
  const m = s.match(/(?:\/d\/|[?&]id=)([\w-]{20,120})/);
  return m ? m[1] : '';
}
const driveUrl = (id: string): string => 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view';
const imgUrl = (id: string, w: number): string => 'https://lh3.googleusercontent.com/d/' + encodeURIComponent(id) + '=w' + w;

function sets(tab?: Tab): Set_[] { const t = tab || (S.tab as Tab); return data ? data.sets.filter((s) => s.kind === t) : []; }
function curSet(tab?: Tab): Set_ | null {
  const t = tab || (S.tab as Tab);
  const a = sets(t);
  return a.filter((s) => s.id === S.set[t])[0] || a[0] || null;
}
function rows(): Row[] { const s = curSet(); return s ? s.rows : []; }
function curIdx(): number {
  const a = rows();
  const i = a.findIndex((r) => r.id === S.row[S.tab as Tab]);
  return i >= 0 ? i : (a.length ? 0 : -1);
}
function cur(): Row | null { return rows()[curIdx()] || null; }
function rowName(r: Row, i: number): string { return r.n.trim() || (S.tab === 'bot' ? 'ยังไม่ได้ใส่คำถาม' : 'ขั้นที่ ' + (i + 1)); }
function labelsOf(r: Row): string[] { let t = 0, p = 0; return r.it.map((x) => (x.k === 't' ? 'ข้อความ ' + (++t) : 'รูป ' + (++p))); }
function countOf(r: Row): [number, number] { const t = r.it.filter((x) => x.k === 't').length; return [t, r.it.length - t]; }
function isFresh(h: Hist): boolean { return !!data && !h.mine && h.id > data.seenId; }
const day = (at: string): string => dateTh(at.slice(0, 10));
const clock = (at: string): string => at.slice(11, 16);

/* ---------------- เทียบของเดิมกับของใหม่ (แยกคำไทยด้วย Intl.Segmenter) ---------------- */

let seg_: any;
function words(s: string): string[] {
  if (seg_ === undefined) {
    const I = typeof Intl !== 'undefined' ? (Intl as any) : null;
    seg_ = I && I.Segmenter ? new I.Segmenter('th', { granularity: 'word' }) : null;
  }
  // เบราว์เซอร์เก่าที่ไม่มีตัวแยกคำ: แยกทีละกลุ่มตัวอักษร (พยัญชนะ + สระ/วรรณยุกต์ที่เกาะกัน) ไม่ให้วรรณยุกต์หลุดจากตัว
  return seg_ ? Array.from(seg_.segment(s), (x: any) => x.segment as string) : (s.match(/[a-zA-Z0-9]+|\s+|[^\s][ัิ-ฺ็-๎︎️‍]*/gu) || []);
}

type Op = [-1 | 0 | 1, string];
/** LCS ระดับคำ · ตัดหัวท้ายที่เหมือนกันออกก่อน (ข้อความส่วนใหญ่แก้ไม่กี่คำ) — ก้อนกลางใหญ่เกินไป = ถือว่าเปลี่ยนทั้งก้อน */
function diff(a: string, b: string): Op[] {
  const A = words(a), B = words(b);
  let h = 0;
  while (h < A.length && h < B.length && A[h] === B[h]) h++;
  let t = 0;
  while (t < A.length - h && t < B.length - h && A[A.length - 1 - t] === B[B.length - 1 - t]) t++;
  const X = A.slice(h, A.length - t), Y = B.slice(h, B.length - t);
  const out: Op[] = [];
  const push = (o: Op[0], s: string): void => { if (!s) return; const l = out[out.length - 1]; if (l && l[0] === o) l[1] += s; else out.push([o, s]); };
  push(0, A.slice(0, h).join(''));
  const n = X.length, m = Y.length;
  if (n * m > 1_500_000) { push(-1, X.join('')); push(1, Y.join('')); }
  else {
    const L: Uint16Array[] = [];
    for (let i = n; i >= 0; i--) {
      L[i] = new Uint16Array(m + 1);
      if (i < n) for (let j = m - 1; j >= 0; j--) L[i][j] = X[i] === Y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && X[i] === Y[j]) { push(0, X[i]); i++; j++; }
      else if (j >= m || (i < n && L[i + 1][j] >= L[i][j + 1])) push(-1, X[i++]);
      else push(1, Y[j++]);
    }
  }
  push(0, t ? A.slice(A.length - t).join('') : '');
  return out;
}

/** ตัดข้อความช่วงที่ไม่เปลี่ยนให้เหลือหัว/ท้ายสั้น ๆ — ตัดที่ขอบคำ ไม่ตัดกลางสระ */
function clip(s: string, n: number, tail?: boolean): string {
  const w = words(s);
  let o = '';
  if (tail) { while (w.length && o.length < n) o = w.pop() + o; } else while (w.length && o.length < n) o += w.shift();
  return o;
}
function sideHtml_(ops: Op[], which: -1 | 1): string {
  return ops.map(([o, s], i) => {
    if (o === 0) {
      if (s.length <= 70) return esc(s);
      return (i === 0 ? '' : esc(clip(s, 26))) + '<span class="sc-gap"> … </span>' + (i === ops.length - 1 ? '' : esc(clip(s, 26, true)));
    }
    if (o !== which) return '';
    return which < 0 ? '<del>' + esc(s) + '</del>' : '<ins>' + esc(s) + '</ins>';
  }).join('');
}

function verHtml(old: boolean, body: string): string {
  return '<div class="sc-ver"><div class="sc-ver-k">' + icon(old ? 'minus' : 'plus', { size: 12 }) + (old ? 'เดิม' : 'ใหม่') + '</div>' + body + '</div>';
}
function cmpHtml(h: Hist): string {
  const dim = (a?: Array<number | null>): [number | null, number | null] => [(a && a[0]) || null, (a && a[1]) || null];
  if (h.action === 'image') {
    return '<div class="sc-cmp sc-pics">' + verHtml(true, picHtml(h.before || '', dim(h.meta.b), 200)) + verHtml(false, picHtml(h.after || '', dim(h.meta.a), 200)) + '</div>';
  }
  if (/^(row_|set_)?(add|del)$/.test(h.action)) {
    const add = /add$/.test(h.action);
    const v = (add ? h.after : h.before) || '';
    const one = h.itemKind === 'i' && h.itemId ? picHtml(v, dim(add ? h.meta.a : h.meta.b), 200)
      : '<div class="sc-ver-t">' + (add ? '<ins>' : '<del>') + esc(v) + (add ? '</ins>' : '</del>') + '</div>';
    return '<div class="sc-cmp sc-one">' + verHtml(!add, one) + '</div>';
  }
  const ops = diff(h.before || '', h.after || '');
  const none = '<span class="sc-gap">(ว่าง)</span>';
  return '<div class="sc-cmp">' + verHtml(true, '<div class="sc-ver-t">' + (h.before ? sideHtml_(ops, -1) : none) + '</div>') +
    verHtml(false, '<div class="sc-ver-t">' + (h.after ? sideHtml_(ops, 1) : none) + '</div>') + '</div>';
}

function kindLabel(h: Hist): string {
  const row = h.kind === 'bot' ? 'คำถาม' : 'ขั้น';
  const m: Record<string, string> = {
    text: 'แก้ข้อความ', image: 'เปลี่ยนรูป', add: h.itemKind === 'i' ? 'เพิ่มรูป' : 'เพิ่มข้อความ', del: h.itemKind === 'i' ? 'ลบรูป' : 'ลบข้อความ',
    name: h.kind === 'bot' ? 'แก้คำถาม' : 'เปลี่ยนชื่อขั้น', kw: 'แก้คีย์เวิร์ด', ban: 'แก้คำที่ห้ามมี', note: 'แก้หมายเหตุ', move: 'ย้ายลำดับ',
    row_add: 'เพิ่ม' + row, row_del: 'ลบ' + row, row_move: 'ย้ายลำดับ' + row, set_add: 'เพิ่มชุด', set_del: 'ลบชุด', set_name: 'เปลี่ยนชื่อชุด',
  };
  return m[h.action] || h.action;
}
function kindTone(h: Hist): string {
  return h.action === 'text' ? 'info' : h.action === 'image' ? 'brand' : /add$/.test(h.action) ? 'ai' : /del$/.test(h.action) ? 'urgent' : 'neutral';
}

/* ---------------- ชิ้นส่วนหน้า ---------------- */

function picHtml(id: string, dim: [number | null, number | null], maxH = 260): string {
  if (!id) return '<div class="sc-pic"><div class="sc-bad">' + icon('image', { size: 18 }) + 'ยังไม่มีรูป</div></div>';
  let st = '';
  if (dim[0] && dim[1]) {
    const k = Math.min(maxH / dim[1], 460 / dim[0], 1);
    st = ' style="width:' + Math.round(dim[0] * k) + 'px;aspect-ratio:' + dim[0] + '/' + dim[1] + '"';
  }
  return '<button type="button" class="sc-pic" data-sc-zoom="' + esc(id) + '" aria-label="ดูรูปใหญ่"><img src="' + esc(imgUrl(id, 640)) + '"' + st +
    ' alt="รูปที่ส่งให้ลูกค้า" loading="lazy" decoding="async" referrerpolicy="no-referrer"></button>';
}

function tabsHtml(d: Data): string {
  const n = (t: Tab): number => { const s = curSet(t); return s ? s.rows.length : 0; };
  const one = (k: Tab | 'hist', name: string, num: string, fresh?: boolean): string =>
    '<button type="button" role="tab" class="tab" id="sc-tab-' + k + '" data-sc-tab="' + k + '" aria-selected="' + (S.tab === k ? 'true' : 'false') + '">' + name +
      (num ? '<span class="sc-tabn' + (fresh ? ' is-new' : '') + '">' + num + '</span>' : '') + '</button>';
  return '<div class="tabs sc-tabs" role="tablist" aria-label="มุมมองของหน้าข้อความตอบลูกค้า">' +
    one('step', TAB_NAME.step, String(n('step'))) + one('bot', TAB_NAME.bot, String(n('bot'))) +
    one('hist', 'ประวัติการแก้', d.freshTotal ? 'ใหม่ ' + fmtNum(d.freshTotal) : '', true) + '</div>';
}

function unitOptsHtml(d: Data, sel: string, all: boolean): string {
  const opt = (u: UnitOpt): string => '<option value="' + esc(u.u) + '"' + (u.u === sel ? ' selected' : '') + '>' +
    esc(u.u + (u.name ? ' · ' + u.name : '')) + (u.empty ? ' (ยังไม่มีข้อความ)' : u.fresh ? ' (แก้ใหม่ ' + u.fresh + ')' : '') + '</option>';
  return (all ? '<option value="">ยูนิต: ทุกยูนิต</option>' : '') + d.units.filter((u) => !all || !u.empty || u.u === sel).map(opt).join('');
}

function toolbarHtml(d: Data): string {
  const t = S.tab as Tab;
  const a = sets(t);
  const on = curSet(t);
  return '<div class="sc-tb"><select class="input sc-unit" id="sc-unit" aria-label="เลือกยูนิต">' + unitOptsHtml(d, pendingUnit || S.unit, false) + '</select>' +
    (pendingUnit ? '' : a.length > 1 ? '<div class="sc-sets" role="group" aria-label="เลือกชุดข้อความ">' + a.map((s) =>
      '<button type="button" class="filter-btn" data-sc-set="' + s.id + '" aria-pressed="' + (on && s.id === on.id ? 'true' : 'false') + '">' + esc(s.name) + '</button>').join('') + '</div>' +
      '<button type="button" class="sc-ib" data-sc-setedit aria-label="แก้ชื่อหรือลบชุด ' + esc(on ? on.name : '') + '" title="แก้ชื่อหรือลบชุดที่เปิดอยู่">' + icon(ICON_FOR.edit, { size: 16 }) + '</button>' : '') +
    (a.length && !pendingUnit ? '<button type="button" class="sc-link" data-sc-setadd>' + icon(ICON_FOR.add, { size: 14 }) + 'เพิ่มชุด</button>' : '') + '</div>';
}

function freshBarHtml(d: Data): string {
  if (!d.freshTotal) return '';
  const u = d.units.filter((x) => x.u === S.unit)[0];
  const here = (S.tab !== 'hist' && u && u.fresh) || 0;
  return '<div class="sc-new" role="status">' + icon('bell-ring', { size: 18 }) + '<span class="sc-new-t">มี ' + fmtNum(d.freshTotal) + ' จุดที่ถูกแก้หลังจากดูครั้งล่าสุด' +
    (here && here < d.freshTotal ? ' (ยูนิตนี้ ' + here + ' จุด)' : '') + '</span>' +
    (S.tab === 'hist' ? '' : '<button type="button" class="btn-mini" data-sc-gonew>' + icon('eye', { size: 14 }) + 'ดูว่าแก้อะไร</button>') +
    '<button type="button" class="btn-mini" data-sc-seen>' + icon('check-check', { size: 14 }) + 'ดูครบแล้ว</button></div>';
}

function matches(r: Row, i: number): boolean {
  const q = S.q.trim().toLowerCase();
  if (!q) return true;
  return [rowName(r, i), r.kw, r.ban, r.note].concat(r.it.filter((x) => x.k === 't').map((x) => x.v)).join('\n').toLowerCase().indexOf(q) >= 0;
}

function listRowsHtml(): string {
  const a = rows();
  const at = S.edit && S.edit.target === 'newRow' ? -1 : curIdx();
  const html = a.map((r, i) => {
    if (!matches(r, i)) return '';
    const [t, p] = countOf(r);
    const first = r.it.filter((x) => x.k === 't')[0];
    const fresh = !!data && data.hist.some((h) => h.rowId === r.id && isFresh(h));
    const pv = S.tab === 'bot' ? (r.kw || 'ยังไม่มีคีย์เวิร์ด') : first ? first.v.replace(/\s+/g, ' ').slice(0, 160) : 'ยังไม่มีข้อความ';
    return '<button type="button" class="sc-row" data-sc-row="' + r.id + '"' + (i === at ? ' aria-current="true"' : '') +
      ' aria-label="' + esc((i + 1) + ' ' + rowName(r, i) + ' ' + t + ' ข้อความ ' + p + ' รูป' + (fresh ? ' แก้ใหม่' : '')) + '">' +
      '<span class="sc-no">' + (i + 1) + '</span><span class="sc-row-m">' +
      // ขั้นที่ไม่ได้ตั้งชื่อ: เลขอยู่ในวงกลมแล้ว ใช้ที่ว่างโชว์ข้อความ 2 บรรทัดแทนคำว่า "ขั้นที่ n"
      (S.tab === 'step' && !r.n.trim() ? '<span class="sc-row-p sc-two">' + esc(pv) + '</span>'
        : '<span class="sc-row-t' + (S.tab === 'bot' ? ' sc-two' : '') + '">' + esc(rowName(r, i)) + '</span><span class="sc-row-p">' + esc(pv) + '</span>') +
      '</span><span class="sc-row-r">' + (fresh ? '<span class="sc-tag">แก้ใหม่</span>' : '') +
      '<span class="sc-cnt">' + icon('message-square', { size: 12 }) + t + (p ? ' ' + icon('image', { size: 12 }) + p : '') + '</span></span></button>';
  }).join('');
  if (html) return html;
  return '<div class="sc-none">' + (S.q.trim() ? 'ไม่เจอ “' + esc(S.q.trim()) + '” ในชุดนี้' : 'ยังไม่มี' + (S.tab === 'bot' ? 'คำถาม' : 'ขั้น') + 'ในยูนิตนี้') + '</div>';
}

function listHtml(): string {
  return '<div class="card sc-list"><div class="sc-find"><div class="search-box">' + icon(ICON_FOR.search) +
      '<input class="input" id="sc-q" type="search" autocomplete="off" placeholder="ค้นในชุดนี้" aria-label="ค้นหาข้อความในชุดนี้" value="' + esc(S.q) + '"></div></div>' +
    '<div class="sc-rows" id="sc-rows">' + listRowsHtml() + '</div>' +
    '<button type="button" class="btn sc-dash sc-addrow" data-sc-addrow>' + icon(ICON_FOR.add, { size: 16 }) + (S.tab === 'bot' ? 'เพิ่มคำถาม' : 'เพิ่มขั้น') + '</button></div>';
}

/* ---- ช่องแก้ (อยู่ตรงตำแหน่งข้อความนั้นเลย) ---- */

function editorHtml(o: { label: string; showLabel?: boolean; rows?: number; hint?: string; del?: string; move?: boolean; max: number }): string {
  const e = S.edit as Edit;
  const img = e.kind === 'i';
  const id = img ? driveId(e.v) : '';
  const warn = e.warn ? '<div class="sc-warn" role="alert">' + icon('triangle-alert', { size: 14 }) + '<div><div>' + esc(e.warn) + '</div>' +
    (e.latest !== undefined ? (img ? '' : '<div class="sc-latest">' + esc(e.latest) + '</div>') : '') + '</div></div>' : '';
  const input = img
    ? '<div class="sc-pv" id="sc-pv">' + picHtml(id, [null, null]) + '</div><label class="sc-lb" for="sc-in">ลิงก์รูปจาก Google Drive</label>' +
      '<input class="input" id="sc-in" type="url" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="sc-err sc-hint"' +
      ' placeholder="วางลิงก์ที่คัดลอกจาก Google Drive" value="' + esc(e.v) + '">'
    : (o.showLabel ? '<label class="sc-lb" for="sc-in">' + esc(o.label) + '</label>' : '') +
      '<textarea class="input" id="sc-in" rows="' + (o.rows || 4) + '" maxlength="' + o.max + '" aria-describedby="sc-err"' + (o.showLabel ? '' : ' aria-label="' + esc(o.label) + '"') + '>' + esc(e.v) + '</textarea>';
  const add = e.target === 'newItem' || e.target === 'newRow';
  const why = '<label class="sc-lb sc-why-l" for="sc-why">' + (add ? 'เพิ่ม' : 'แก้') + 'เพราะอะไร ' + '<span class="sc-opt">(ไม่ใส่ก็ได้)</span>' + '</label>' +
    '<input class="input" id="sc-why" type="text" autocomplete="off" enterkeyhint="done" maxlength="' + MAX_LEN.why + '" aria-describedby="sc-who" placeholder="เช่น ราคาเปลี่ยน" value="' + esc(e.why || '') + '">' +
    '<div class="sc-hint" id="sc-who">บันทึกในชื่อ <b>' + esc(data ? data.me.name : '') + '</b></div>';
  const hint = img ? 'รูปต้องเปิดแชร์แบบ “ทุกคนที่มีลิงก์”' : o.hint || '';
  return '<div class="sc-ed">' + warn + input + '<div id="sc-err" role="alert"></div>' + (hint ? '<div class="sc-hint" id="sc-hint">' + hint + '</div>' : '') + why +
    '<div class="sc-ed-f"><button type="button" class="btn primary" data-sc-save>' + icon(ICON_FOR.save, { size: 16 }) + 'บันทึก</button>' +
      '<button type="button" class="btn" data-sc-cancel>ยกเลิก</button>' + (o.move || o.del ? '<span class="sc-sp"></span>' : '') +
      (o.move ? '<button type="button" class="sc-ib" data-sc-move="-1" aria-label="เลื่อนขึ้น" title="เลื่อนขึ้น">' + icon('arrow-up', { size: 16 }) + '</button>' +
        '<button type="button" class="sc-ib" data-sc-move="1" aria-label="เลื่อนลง" title="เลื่อนลง">' + icon('arrow-down', { size: 16 }) + '</button>' : '') +
      (o.del ? '<button type="button" class="btn danger" data-sc-del>' + icon(ICON_FOR.delete, { size: 16 }) + o.del + '</button>' : '') + '</div></div>';
}

const editing = (target: Edit['target'], id: number, field?: Field): boolean =>
  !!S.edit && S.edit.target === target && S.edit.id === id && (!field || S.edit.field === field);

function msgHtml(x: Item, label: string): string {
  const d = data as Data;
  const hs = d.hist.filter((h) => h.itemId === x.id);
  const h = hs.filter((y) => y.action !== 'move')[0];
  const fresh = hs.some(isFresh);
  const head = (inner: string): string => '<div class="sc-msg-h"><span class="sc-msg-k">' + label + '</span>' + inner + '</div>';
  if (editing('item', x.id)) {
    return '<div class="sc-msg" id="sc-m' + x.id + '">' + head('') +
      editorHtml({ label, rows: Math.min(14, Math.max(4, (S.edit as Edit).v.split('\n').length + 1)), del: 'ลบ', move: true, max: MAX_LEN.text }) + '</div>';
  }
  const canDiff = !!h && (h.action === 'text' || h.action === 'image');
  const open = canDiff && !!S.open[x.id];
  return '<div class="sc-msg' + (fresh ? ' is-new' : '') + '" id="sc-m' + x.id + '">' +
    head((fresh ? '<span class="sc-tag">แก้ใหม่</span>' : '') + '<span class="sc-msg-a">' +
      (x.k === 't' ? '<button type="button" class="sc-ib" data-sc-copy="' + x.id + '" aria-label="คัดลอก' + label + '" title="คัดลอก">' + icon(ICON_FOR.copy, { size: 16 }) + '</button>'
        : '<a class="sc-ib" href="' + esc(driveUrl(x.v)) + '" target="_blank" rel="noopener noreferrer" aria-label="เปิด' + label + 'ใน Google Drive" title="เปิดใน Google Drive">' + icon(ICON_FOR.open, { size: 16 }) + '</a>') +
      '<button type="button" class="sc-ib" data-sc-edit="' + x.id + '" aria-label="แก้' + label + '" title="แก้">' + icon(ICON_FOR.edit, { size: 16 }) + '</button></span>') +
    (x.k === 't' ? '<div class="sc-bub" data-sc-edit="' + x.id + '">' + esc(x.v) + '</div>' : picHtml(x.v, [x.w, x.h])) +
    (h ? '<div class="sc-meta"><span>' + (h.action === 'add' ? 'เพิ่ม ' : 'แก้ ') + day(h.at) + ' ' + clock(h.at) + ' โดย <b>' + esc(h.by) + '</b></span>' +
      (canDiff ? '<button type="button" class="sc-link" data-sc-open="' + x.id + '" aria-expanded="' + (open ? 'true' : 'false') + '">' + (open ? 'ซ่อนของเดิม' : 'ดูของเดิม') + '</button>' : '') + '</div>' + whyHtml(h) +
      (open ? '<div class="sc-inl">' + cmpHtml(h) + '</div>' : '') : '') + '</div>';
}

function chipsHtml(v: string, ban?: boolean): string {
  const a = v.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return a.length ? '<div class="sc-chips">' + a.map((k) => '<span class="chip' + (ban ? ' sc-ban' : '') + '">' + esc(k) + '</span>').join('') + '</div>'
    : '<div class="sc-note is-empty">ยังไม่มี</div>';
}

function botFieldsHtml(r: Row): string {
  const f = (k: Field, body: string, hint?: string): string => {
    if (editing('field', r.id, k)) return '<div>' + editorHtml({ label: FIELD_NAME[k], showLabel: true, rows: 3, hint, max: MAX_LEN[k] }) + '</div>';
    return '<div><div class="sc-kw-k"><span>' + FIELD_NAME[k] + '</span><button type="button" class="sc-ib" data-sc-field="' + k + '" aria-label="แก้' + FIELD_NAME[k] + '" title="แก้">' +
      icon(ICON_FOR.edit, { size: 16 }) + '</button></div>' + body + '</div>';
  };
  const comma = 'คั่นแต่ละคำด้วยเครื่องหมาย ,';
  const extra: string[] = [];
  if (!r.ban && !editing('field', r.id, 'ban')) extra.push('<button type="button" class="sc-link" data-sc-field="ban">' + icon(ICON_FOR.add, { size: 14 }) + 'คำที่ห้ามมี</button>');
  if (!r.note && !editing('field', r.id, 'note')) extra.push('<button type="button" class="sc-link" data-sc-field="note">' + icon(ICON_FOR.add, { size: 14 }) + 'หมายเหตุ</button>');
  return '<div class="sc-kw">' + f('kw', chipsHtml(r.kw), comma) +
    (r.ban || editing('field', r.id, 'ban') ? f('ban', chipsHtml(r.ban, true), comma) : '') +
    (r.note || editing('field', r.id, 'note') ? f('note', '<div class="sc-note">' + esc(r.note) + '</div>') : '') +
    (extra.length ? '<div class="sc-extra">' + extra.join('') + '</div>' : '') + '</div>';
}

function backBtn(): string {
  return '<button type="button" class="btn sc-back" data-sc-back aria-label="กลับไปรายการ">' + icon(ICON_FOR.back, { size: 16 }) + '</button>';
}

function threadHtml(): string {
  const bot = S.tab === 'bot';
  const rowWord = bot ? 'คำถาม' : 'ขั้น';
  if (S.edit && S.edit.target === 'newRow') {
    return '<div class="card sc-thread"><div class="sc-th">' + backBtn() + '<div class="sc-th-m"><h3>เพิ่ม' + rowWord + '</h3></div></div><div class="sc-chat">' +
      editorHtml({ label: bot ? 'คำถามจากลูกค้า' : 'ชื่อขั้น', showLabel: true, rows: 2, max: MAX_LEN.name,
        hint: bot ? 'เช่น สินค้านี้คืออะไร ดียังไง' : 'เช่น ตาม1 (5 นาที) เว้นว่างได้ ระบบจะใช้เลขลำดับแทน' }) + '</div></div>';
  }
  const r = cur();
  if (!r) {
    return '<div class="card sc-thread">' + stateHtml('nodata', {
      title: 'ยูนิตนี้ยังไม่มี ' + TAB_NAME[S.tab as Tab],
      body: 'กด “เพิ่ม' + rowWord + '” เพื่อเริ่มชุดแรก',
    }) + '</div>';
  }
  const i = curIdx(), n = rows().length;
  const [t, p] = countOf(r);
  const lb = labelsOf(r);
  const nameEd = editing('field', r.id, 'name');
  const newItem = S.edit && S.edit.target === 'newItem' ? S.edit : null;
  return '<div class="card sc-thread"><div class="sc-th">' + backBtn() + '<div class="sc-th-m">' +
      (nameEd ? editorHtml({ label: bot ? 'คำถามจากลูกค้า' : 'ชื่อขั้น', showLabel: true, rows: 2, del: 'ลบ' + rowWord + 'นี้', move: true, max: MAX_LEN.name })
        : '<h3><span>' + esc(rowName(r, i)) + '</span><button type="button" class="sc-ib" data-sc-field="name" aria-label="แก้ชื่อ ย้ายลำดับ หรือลบ' + rowWord + 'นี้" title="แก้ชื่อ ย้ายลำดับ หรือลบ">' +
          icon(ICON_FOR.edit, { size: 14 }) + '</button></h3><div class="sc-th-s">' + (r.it.length ? 'ส่ง ' + t + ' ข้อความ' + (p ? ' ' + p + ' รูป' : '') + ' เรียงตามนี้' : 'ยังไม่มีข้อความ') + '</div>') + '</div>' +
    (nameEd ? '' : '<div class="sc-nav"><button type="button" class="btn" data-sc-step="-1" aria-label="' + rowWord + 'ก่อนหน้า" title="ก่อนหน้า"' + (i > 0 ? '' : ' disabled') + '>' + icon(ICON_FOR.back, { size: 16 }) + '</button>' +
      '<button type="button" class="btn" data-sc-step="1" aria-label="' + rowWord + 'ถัดไป" title="ถัดไป"' + (i < n - 1 ? '' : ' disabled') + '>' + icon(ICON_FOR.next, { size: 16 }) + '</button></div>') + '</div>' +
    (bot ? botFieldsHtml(r) : '') +
    '<div class="sc-chat">' + (bot && r.n.trim() ? '<div class="sc-cust"><span class="sc-msg-k">ลูกค้าถาม</span><div class="sc-cust-b">' + esc(r.n) + '</div></div>' : '') +
      r.it.map((x, k) => msgHtml(x, lb[k])).join('') +
      (newItem ? '<div class="sc-msg" id="sc-m-new"><div class="sc-msg-h"><span class="sc-msg-k">' + (newItem.kind === 'i' ? 'รูปใหม่' : 'ข้อความใหม่') + '</span></div>' +
        editorHtml({ label: newItem.kind === 'i' ? 'รูปใหม่' : 'ข้อความใหม่', rows: 4, max: MAX_LEN.text }) + '</div>'
        : '<div class="sc-adds"><button type="button" class="btn sc-dash" data-sc-add="t">' + icon(ICON_FOR.add, { size: 16 }) + 'เพิ่มข้อความ</button>' +
          '<button type="button" class="btn sc-dash" data-sc-add="i">' + icon('image', { size: 16 }) + 'เพิ่มรูป</button></div>') +
    '</div></div>';
}

function whyHtml(h: Hist): string {
  return h.meta && h.meta.why ? '<div class="sc-why">' + icon('message-square', { size: 14 }) + '<span><b>เหตุผล:</b> ' + esc(h.meta.why) + '</span></div>' : '';
}

function histActionsHtml(h: Hist, big: boolean): string {
  const c = big ? 'btn-mini' : 'sc-link';
  const what = h.itemAlive ? (h.itemKind === 'i' ? 'รูปนี้' : 'ข้อความนี้') : h.kind === 'bot' ? 'คำถามนี้' : 'ขั้นนี้';
  return ((h.itemAlive || (big && h.alive)) ? '<button type="button" class="' + c + '" data-sc-goto="' + h.id + '">' + icon('arrow-right', { size: 14 }) + 'ไปที่' + what + '</button>' : '') +
    (h.revert ? '<button type="button" class="' + c + '" data-sc-revert="' + h.id + '">' + icon(ICON_FOR.undo, { size: 14 }) +
      (/add$/.test(h.action) ? 'เอาที่เพิ่มออก' : /del$/.test(h.action) ? 'เอากลับมา' : 'กลับไปใช้ของเดิม') + '</button>' : '') +
    // ย้ายลำดับ/ย้อนกลับ เป็นปุ่มกดครั้งเดียวจบ ไม่มีช่องให้พิมพ์ก่อน — ใส่เหตุผลตามหลังได้ที่นี่ (เฉพาะของตัวเอง)
    (h.mine ? '<button type="button" class="' + c + '" data-sc-why="' + h.id + '">' + icon(h.meta && h.meta.why ? ICON_FOR.edit : ICON_FOR.add, { size: 14 }) + (h.meta && h.meta.why ? 'แก้เหตุผล' : 'ใส่เหตุผล') + '</button>' : '');
}

function sideHtml(): string {
  const r = S.edit && S.edit.target === 'newRow' ? null : cur();
  if (!r || !data) return '<div class="sc-side"></div>';
  const word = S.tab === 'bot' ? 'คำถามนี้' : 'ขั้นนี้';
  const hs = data.hist.filter((h) => h.rowId === r.id);
  return '<div class="card sc-side"><div class="sc-side-h">' + icon('history', { size: 18 }) + '<h3>ประวัติของ' + word + '</h3></div>' +
    (hs.length ? hs.slice(0, 20).map((h) => '<div class="sc-ev"><div class="sc-ev-h"><b>' + kindLabel(h) + (h.label ? ' · ' + esc(h.label) : '') + '</b>' +
        (isFresh(h) ? '<span class="sc-tag">ใหม่</span>' : '') + '<span class="sc-ev-w">' + day(h.at) + ' ' + clock(h.at) + ' โดย <b>' + esc(h.by) + '</b></span></div>' +
        whyHtml(h) + cmpHtml(h) + '<div class="sc-ev-f">' + histActionsHtml(h, false) + '</div></div>').join('') +
        (hs.length > 20 || data.hist.length >= 100 ? '<div class="sc-none">ที่เก่ากว่านี้ดูได้ในแท็บ “ประวัติการแก้”</div>' : '')
      : '<div class="sc-none">ยังไม่มีใครแก้' + word + ' ตั้งแต่ย้ายมาจากชีต</div>') + '</div>';
}

/* ---- แท็บประวัติการแก้ (ทุกยูนิต) ---- */

const HTYPES: Array<[string, string]> = [['', 'ทั้งหมด'], ['text', 'แก้ข้อความ'], ['image', 'เปลี่ยนรูป'], ['ad', 'เพิ่ม / ลบ'], ['ot', 'คีย์เวิร์ดและอื่น ๆ']];

function histTabHtml(d: Data): string {
  const people = HT.people.concat(HT.by && HT.people.indexOf(HT.by) < 0 ? [HT.by] : []);
  let out = '<div class="sc-tb"><select class="input sc-unit" id="sc-hu" aria-label="กรองตามยูนิต">' + unitOptsHtml(d, HT.unit, true) + '</select>' +
    '<select class="input sc-who" id="sc-hw" aria-label="กรองตามคนแก้"><option value="">คนแก้: ทุกคน</option>' +
      people.map((w) => '<option value="' + esc(w) + '"' + (w === HT.by ? ' selected' : '') + '>' + esc(w) + '</option>').join('') + '</select>' +
    '<div class="sc-kinds" role="group" aria-label="ชนิดการแก้">' + HTYPES.map(([k, n]) =>
      '<button type="button" class="filter-btn" data-sc-ht="' + k + '" aria-pressed="' + (HT.type === k ? 'true' : 'false') + '">' + n + '</button>').join('') + '</div></div>';
  if (HT.state === 'error' && !HT.rows.length) {
    return out + '<div class="card">' + stateHtml('error', { actionsHtml: '<button type="button" class="btn" data-sc-hretry>' + icon(ICON_FOR.refresh, { size: 16 }) + 'ลองใหม่</button>' }) + '</div>';
  }
  if (HT.state !== 'ok' && !HT.rows.length) return out + '<div class="card">' + stateHtml('wait', { title: 'กำลังโหลดประวัติ' }) + '</div>';
  if (!HT.rows.length) {
    const filtered = !!(HT.unit || HT.by || HT.type);
    return out + '<div class="card">' + stateHtml('nodata', filtered ? { title: 'ไม่มีการแก้ตามที่กรอง', body: 'ลองเลือกยูนิตหรือชนิดการแก้อื่น' }
      : { title: 'ยังไม่มีการแก้', body: 'แก้ข้อความหรือรูปเมื่อไร จะขึ้นที่นี่ว่าใครแก้อะไรตรงไหน' }) + '</div>';
  }
  const today = todayBkk();
  let cur_ = '';
  HT.rows.forEach((h) => {
    const dd = h.at.slice(0, 10);
    if (dd !== cur_) { out += (cur_ ? '</div>' : '') + '<h4 class="sc-day">' + (dd === today ? 'วันนี้ ' : '') + dateTh(dd) + '</h4><div class="sc-feed">'; cur_ = dd; }
    const path = [TAB_NAME[h.kind]].map(esc)
      .concat(h.setName && h.setName !== 'ชุดหลัก' ? [esc(h.setName)] : [])
      .concat(h.rowName ? ['<b>' + esc(h.rowName) + '</b>'] : []).concat(h.label ? ['<b>' + esc(h.label) + '</b>'] : []);
    out += '<article class="card sc-hc' + (isFresh(h) ? ' is-new' : '') + '"><div class="sc-hc-h"><span class="sc-hc-u">' + esc(h.unit) + '</span>' +
      '<span class="badge ' + kindTone(h) + '">' + kindLabel(h) + '</span><span class="sc-hc-p">' + path.join(' › ') + '</span>' +
      (isFresh(h) ? '<span class="sc-tag">ใหม่</span>' : '') + '<span class="sc-hc-w">' + clock(h.at) + ' โดย <b>' + esc(h.by) + '</b></span></div>' +
      whyHtml(h) + cmpHtml(h) + '<div class="sc-hc-f">' + histActionsHtml(h, true) + '</div></article>';
  });
  return out + '</div>' + (HT.more ? '<div class="sc-more"><button type="button" class="btn" data-sc-hmore>' + icon(ICON_FOR.expand, { size: 16 }) + 'ดูที่เก่ากว่านี้</button></div>' : '');
}

function todayBkk(): string { return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10); }

/* ---------------- วาด ---------------- */

/** วาดทั้งหน้า · focus = ตัวเลือก CSS ของปุ่มที่ต้องคืนโฟกัส (ปุ่มเดิมถูกวาดทับ) */
function render(focus?: string): void {
  const c = host, d = data;
  if (!c || !d) return;
  if (d.setupNeeded) {
    c.innerHTML = '<div class="card">' + stateHtml('notready', {
      title: 'หน้านี้ยังไม่พร้อมใช้', body: 'ผู้ดูแลระบบต้องเปิดใช้ที่เก็บข้อความก่อน แล้วหน้านี้จะใช้ได้ทันที',
      adminDetail: 'รัน db/migrations/2026-12-29-reply-scripts.sql ใน Supabase → SQL Editor',
    }) + '</div>';
    return;
  }
  const box = c.querySelector('#sc-rows') as HTMLElement | null;
  const keepTop = box ? box.scrollTop : -1;
  c.innerHTML = tabsHtml(d) + freshBarHtml(d) + (S.tab === 'hist' ? '<div id="sc-hist">' + histTabHtml(d) + '</div>'
    : toolbarHtml(d) + (pendingUnit ? scGridSkel() : '<div class="sc-grid" id="sc-grid">' + listHtml() + threadHtml() + sideHtml() + '</div>'));
  c.classList.toggle('sc-in-detail', S.detail && S.tab !== 'hist');
  const nb = c.querySelector('#sc-rows') as HTMLElement | null;
  const on = c.querySelector('.sc-row[aria-current]') as HTMLElement | null;
  if (nb && keepTop >= 0) nb.scrollTop = keepTop;
  // ขั้นที่เลือกต้องอยู่ในช่องที่เห็น (กด ‹ › หรือมาจากหน้าประวัติ)
  if (nb && on && nb.scrollHeight > nb.clientHeight) {
    const a = on.offsetTop - nb.offsetTop;
    if (a < nb.scrollTop || a + on.offsetHeight > nb.scrollTop + nb.clientHeight) nb.scrollTop = Math.max(0, a - nb.clientHeight / 3);
  }
  const inp = S.edit ? (c.querySelector('#sc-in') as HTMLTextAreaElement | null) : null;
  if (inp) {
    growInput(inp);
    if (!focus) {
      inp.focus({ preventScroll: true });
      if (inp.tagName === 'TEXTAREA') inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  }
  if (focus) {
    const el = c.querySelector(focus) as HTMLElement | null;
    if (el) el.focus({ preventScroll: true });
  }
  syncOverlay();
  syncBadge(d);
  keepDraft();
}

/** ช่องพิมพ์สูงเท่าข้อความที่มี (ไม่ต้องเลื่อนในช่องเล็ก ๆ) — เพดาน 60% ของจอ เกินนั้นค่อยเลื่อนข้างใน */
function growInput(el: HTMLElement): void {
  if (el.tagName !== 'TEXTAREA') return;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight + 4, Math.round(window.innerHeight * 0.6)) + 'px';
}

function syncBadge(d: Data): void {
  try { document.dispatchEvent(new CustomEvent('pn:nav-badge', { detail: { view: 'scripts', count: d.freshTotal } })); } catch { /* เบราว์เซอร์เก่า */ }
}

/** มือถือ: เปิดขั้นอยู่ = ปุ่มย้อนกลับของเครื่องพากลับมารายการก่อน ไม่ใช่ออกจากหน้า (ลงทะเบียนเป็นของลอย) */
function closeDetail(): void {
  if (!S.detail) return;
  // กดย้อนกลับทั้งที่พิมพ์ค้าง: ถามก่อน — ยังไม่ปิด แล้ว syncOverlay จะลงทะเบียนให้ใหม่
  leaveEdit().then((ok) => {
    if (ok) { S.detail = false; render('.sc-row[aria-current]'); } else syncOverlay();
  });
}
function syncOverlay(): void {
  const on = !!host && host.classList.contains('active') && S.detail && S.tab !== 'hist' && !mqWide(900);
  if (on) floaterOpened(closeDetail); else floaterClosed(closeDetail);
}

function toTop(): void {
  const g = host && host.querySelector('#sc-grid');
  if (g && g.getBoundingClientRect().top < 60) window.scrollTo(0, 0);
}

function reveal(sel: string, flash?: boolean): void {
  const el = host && (host.querySelector(sel) as HTMLElement | null);
  if (!el) return;
  el.scrollIntoView({ block: 'center' });
  if (flash) el.classList.add('is-flash');
}

/* ---------------- ร่างที่พิมพ์ค้าง ---------------- */

interface Draft { me: string; unit: string; tab: Tab; set: typeof S.set; row: typeof S.row; edit: Edit }
/** มือถือ: สลับไปคัดลอกลิงก์ใน Google Drive แล้วเบราว์เซอร์ทิ้งแท็บนี้ได้ — กลับมาแล้วข้อความต้องยังอยู่ (เก็บเฉพาะแท็บนี้) */
let draft_: Draft | null = null;
function keepDraft(): void {
  try {
    if (dirty() && data) sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ me: data.me.name, unit: data.unit, tab: S.tab, set: S.set, row: S.row, edit: S.edit }));
    else sessionStorage.removeItem(DRAFT_KEY);
  } catch { /* เก็บไม่ได้ก็ใช้งานต่อได้ */ }
}
function readDraft(): void {
  try { draft_ = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null'); } catch { draft_ = null; }
  if (draft_ && draft_.unit) S.unit = draft_.unit;
}
function restoreDraft(d: Data): void {
  const x = draft_;
  draft_ = null;
  if (!x || !x.edit || x.me !== d.me.name || x.unit !== d.unit) return;
  S.tab = x.tab; S.set = x.set; S.row = x.row; S.edit = x.edit; S.detail = true;
  toast('ข้อความที่พิมพ์ค้างไว้ยังอยู่ กดบันทึกได้เลย', 'info');
}

/** โหลดของใหม่มาแล้ว จุดที่กำลังแก้อาจถูกคนอื่นลบไป — ข้อความที่พิมพ์ต้องไม่หาย: เพิ่มเป็นข้อความใหม่ท้ายขั้นเดิม หรือให้คัดลอกเก็บ */
function ensureEdit(): void {
  const e = S.edit;
  if (!e || !data || e.target === 'newRow') return;
  const row = data.sets.reduce<Row[]>((a, x) => a.concat(x.rows), []).filter((r) => r.id === e.rowId)[0];
  if (row && (e.target !== 'item' || row.it.some((x) => x.id === e.id))) return;
  const lost = typed() ? e.v : '';
  S.edit = null;
  if (lost && row) {
    S.edit = { target: 'newItem', id: 0, rowId: row.id, kind: e.kind, v: lost, orig: '', rev: 0, why: e.why, warn: 'จุดนี้เพิ่งถูกลบไป กดบันทึกถ้าจะเพิ่มกลับเข้าไปท้ายขั้น' };
  } else {
    toast('ส่วนที่กำลังแก้เพิ่งถูกลบไป', 'error', lost.trim() ? { action: { label: 'คัดลอกที่พิมพ์ไว้', fn: () => copyText(lost, 'คัดลอกแล้ว', 'คัดลอกข้อความ') }, ms: 20_000 } : undefined);
  }
}

/* ---------------- โหลด ---------------- */

/** ให้ชุด/ขั้นที่เลือกค้างไว้ชี้ของที่ยังมีอยู่จริง (ถูกคนอื่นลบไประหว่างนั้น = ตัวแรก) */
function settle(): void {
  (['step', 'bot'] as Tab[]).forEach((t) => {
    const s = curSet(t);
    S.set[t] = s ? s.id : 0;
    if (!s || !s.rows.some((r) => r.id === S.row[t])) S.row[t] = s && s.rows.length ? s.rows[0].id : 0;
  });
}

async function load(opts: { silent?: boolean; unit?: string; keepEdit?: boolean } = {}): Promise<boolean> {
  const c = host;
  if (!c) return false;
  const seq = ++loadSeq, es = editSeq;
  const unit = opts.unit !== undefined ? opts.unit : pendingUnit || S.unit;
  const since = opts.silent && data && !data.setupNeeded && data.unit === unit ? data.stamp : '';
  try {
    const d = await serverCall<Data>('apiReplyScripts', { action: 'load', unit, ...(since ? { since } : {}) });
    if (seq !== loadSeq) return false;
    if (es !== editSeq) return load(opts);   // แก้สำเร็จระหว่างที่โหลดอยู่ — ผลนี้เก่ากว่าของบนจอ ขอใหม่
    if (d.unchanged) { if (c.querySelector('.skel')) render(); return true; }
    // เริ่มพิมพ์แก้ระหว่างที่รีเฟรชเบื้องหลังกำลังโหลด — ไม่วาดทับ รอบหน้าค่อยอัปเดต
    if (opts.silent && S.edit && !opts.keepEdit) return true;
    data = d;
    pendingUnit = '';
    if (!d.setupNeeded) {
      if (S.unit !== d.unit) { S.set = { step: 0, bot: 0 }; S.row = { step: 0, bot: 0 }; }
      S.unit = d.unit;
      try { localStorage.setItem(UNIT_KEY, d.unit); } catch { /* ไม่จำก็ได้ */ }
      if (draft_) restoreDraft(d);
      settle();
      ensureEdit();
    }
    render();
    return true;
  } catch (e) {
    if (seq !== loadSeq) return false;
    pendingUnit = '';
    const { msg } = errInfo(e, 'โหลดข้อความไม่สำเร็จ ลองใหม่อีกครั้ง');
    if (opts.silent && data) return false;                       // ของเดิมยังอยู่บนจอ
    if (data && !data.setupNeeded) { toast(msg, 'error'); render(); return false; }
    showError(c, msg, () => { c.innerHTML = replyscriptsSkel(); load(opts); });
    return false;
  }
}

/** more = ต่อท้ายที่เก่ากว่า · keep = รีเฟรชโดยไม่หุบรายการที่กด "ดูที่เก่ากว่านี้" ไว้แล้ว */
async function loadHist(more?: boolean, keep?: boolean): Promise<void> {
  const seq = ++HT.seq;
  const last = HT.rows[HT.rows.length - 1];
  if (!more) HT.state = HT.rows.length ? HT.state : 'loading';
  try {
    const r = await serverCall<{ rows: Hist[]; more: boolean; people: string[] }>('apiReplyScripts', {
      action: 'history', unit: HT.unit, by: HT.by, type: HT.type, before: more && last ? last.id : 0,
    });
    if (seq !== HT.seq) return;
    const end = r.rows[r.rows.length - 1];
    const merge = !more && !!keep && !!end && HT.rows.some((h) => h.id === end.id);
    HT.rows = more ? HT.rows.concat(r.rows) : merge ? r.rows.concat(HT.rows.filter((h) => h.id < end.id)) : r.rows;
    if (!merge) HT.more = r.more;
    if (!more && !HT.unit && !HT.by && !HT.type) HT.top = r.rows.length ? r.rows[0].id : 0;
    HT.people = r.people; HT.state = 'ok';
  } catch (e) {
    if (seq !== HT.seq) return;
    HT.state = 'error';
    if (HT.rows.length) toast(errInfo(e, 'โหลดประวัติไม่สำเร็จ ลองใหม่อีกครั้ง').msg, 'error');
  }
  const box = host && host.querySelector('#sc-hist');
  if (box && data && S.tab === 'hist') box.innerHTML = histTabHtml(data);
}

/* ---------------- แก้ / บันทึก ---------------- */

/** ข้อความ/ลิงก์ถูกพิมพ์แก้แล้ว */
const typed = (): boolean => !!S.edit && S.edit.v.trim() !== S.edit.orig.trim();
/** มีอะไรที่พิมพ์ไว้แล้วจะหายถ้าออกไป (รวมช่องเหตุผล) */
const dirty = (): boolean => typed() || !!S.edit && !!(S.edit.why || '').trim();

/** กำลังจะไปที่อื่นทั้งที่พิมพ์ค้าง — ถามก่อนทิ้ง · คืน true = ไปได้ */
async function leaveEdit(): Promise<boolean> {
  if (!S.edit) return true;
  if (dirty()) {
    const ok = await confirmDialog({ title: 'ทิ้งข้อความที่พิมพ์ไว้ไหม', body: 'ยังไม่ได้บันทึก ถ้าไปต่อ ข้อความที่พิมพ์จะหาย', confirmText: 'ทิ้งข้อความ', cancelText: 'กลับไปแก้ต่อ', danger: true });
    if (!ok) return false;
  }
  S.edit = null;
  return true;
}

/** ส่งคำสั่งแก้ แล้วเอาผลมาใส่ในข้อมูลบนจอ (ไม่ต้องโหลดทั้งยูนิตใหม่) · reload = เปลี่ยนโครง (เพิ่ม/ลบ/ย้ายขั้นหรือชุด) */
async function send(p: Record<string, unknown>, reload?: boolean): Promise<any> {
  const res = await serverCall<any>('apiReplyScripts', { action: 'edit', ...p });
  if (res.histId) editSeq++;
  const d = data;
  if (!d) return res;
  if (res.hist) {
    if (res.hist.unit === d.unit) {
      // แถวเก่าของจุดเดียวกัน: ปุ่ม "กลับไปใช้ของเดิม" ต้องตรงกับค่าปัจจุบัน
      d.hist = [res.hist as Hist].concat(d.hist.filter((h) => h.id !== res.hist.id).map((h) => refreshRevert(h, res)));
    }
    HT.rows = HT.rows.map((h) => refreshRevert(h, res));
  }
  if (res.row) d.sets.forEach((s) => { s.rows = s.rows.map((r) => (r.id === res.row.id ? (res.row as Row) : r)); });
  if (reload && res.unit === d.unit) await load({ unit: d.unit, silent: true, keepEdit: true });
  return res;
}

/** หลังแก้ 1 ครั้ง สถานะ "ยังอยู่ไหม/ย้อนได้ไหม" ของประวัติเก่าในขั้นเดียวกันเปลี่ยนตาม — คิดจากแถวล่าสุดที่เซิร์ฟเวอร์ส่งกลับมา */
function refreshRevert(h: Hist, res: any): Hist {
  const row = res.row as Row | null;
  if (!row || h.rowId !== row.id) return h;
  const it = h.itemId ? row.it.filter((x) => x.id === h.itemId)[0] : undefined;
  const f: Record<string, string> = { name: row.n, kw: row.kw, ban: row.ban, note: row.note };
  let revert = h.revert;
  if (h.action === 'text' || h.action === 'image') revert = !!it && it.v !== h.before;
  else if (h.action === 'add') revert = !!it;
  else if (h.action === 'del') revert = !it;
  else if (h.action in f) revert = f[h.action] !== h.before;
  else if (h.action === 'row_del') revert = false;
  else if (h.action === 'row_add') revert = true;
  return { ...h, alive: true, itemAlive: !!it, revert };
}

function setErr(msg: string): void {
  const slot = host && host.querySelector('#sc-err');
  const inp = host && (host.querySelector('#sc-in') as HTMLElement | null);
  if (slot) slot.innerHTML = msg ? '<div class="sc-err">' + icon('circle-alert', { size: 14 }) + '<span>' + esc(msg) + '</span></div>' : '';
  if (inp) { if (msg) { inp.setAttribute('aria-invalid', 'true'); inp.focus({ preventScroll: true }); } else inp.removeAttribute('aria-invalid'); }
}

/** เปิดรูปดูก่อนบันทึก: เปิดไม่ได้ = ลูกค้าก็ไม่เห็น · ได้ขนาดไว้จองที่บนหน้าจอด้วย */
function probeImage(id: string): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const im = new Image();
    const t = setTimeout(() => resolve(null), 15_000);
    im.referrerPolicy = 'no-referrer';
    im.onload = () => { clearTimeout(t); resolve(im.naturalWidth > 1 ? { w: im.naturalWidth, h: im.naturalHeight } : null); };
    im.onerror = () => { clearTimeout(t); resolve(null); };
    im.src = imgUrl(id, 640);
  });
}

function undoOf(res: any, msg: string): void {
  if (res && res.whyFailed) msg += ' แต่เหตุผลไม่เข้า ใส่ใหม่ได้ในประวัติ';
  if (!res || !res.histId || res.noop) { toast(msg, 'ok'); return; }
  undoToast(msg, () => { revert(res.histId, true); }, 7000);
}

async function save(btn: HTMLElement | null): Promise<void> {
  const e = S.edit;
  if (!e || !data || saving) return;
  const v = e.v.replace(/\s+$/, '');
  setErr('');
  const img = e.kind === 'i';
  let dim: { w: number; h: number } | null = null;
  const id = img ? driveId(v) : '';
  if (img && !id) { setErr('ลิงก์นี้ไม่ใช่ลิงก์ไฟล์ใน Google Drive ลองกด “คัดลอกลิงก์” ที่ไฟล์รูปแล้ววางใหม่'); return; }
  if (!img && (e.target === 'item' || e.target === 'newItem') && !v.trim()) { setErr(e.target === 'item' ? 'ข้อความว่าง ถ้าไม่ใช้แล้วให้กด “ลบ”' : 'พิมพ์ข้อความก่อนบันทึก'); return; }
  if (e.target === 'newRow' && S.tab === 'bot' && !v.trim()) { setErr('ใส่คำถามจากลูกค้าก่อน'); return; }
  // ล็อกช่องระหว่างบันทึก — ตัวอักษรที่พิมพ์ต่อระหว่างรอจะไม่ได้ถูกส่งไปด้วย
  const inp = host && (host.querySelector('#sc-in') as HTMLTextAreaElement | null);
  const whyIn = host && (host.querySelector('#sc-why') as HTMLInputElement | null);
  const why = (e.why || '').trim();
  if (inp) inp.readOnly = true;
  if (whyIn) whyIn.readOnly = true;
  saving = true;
  let fail: { x: unknown } | null = null;
  try {
    await withBusy(btn, 'กำลังบันทึก…', async () => {
      if (img) {
        dim = await probeImage(id);
        if (!dim) throw { message: 'เปิดรูปนี้ไม่ได้ ตรวจว่าไฟล์เป็นรูป และเปิดแชร์แบบ “ทุกคนที่มีลิงก์” แล้ว' };
      }
      const val = { ...(img ? { itemKind: 'i', val: id, w: dim!.w, h: dim!.h } : { val: v }), why };
      let res: any;
      let msg = 'บันทึกแล้ว ของเดิมเก็บไว้ในประวัติ';
      let focus = '';
      if (e.target === 'item') { res = await send({ op: 'item_update', id: e.id, rev: e.rev, ...val }); focus = '#sc-m' + e.id + ' .sc-ib[data-sc-edit]'; if (!res.noop) S.open[e.id] = 1; }
      else if (e.target === 'field') { res = await send({ op: 'row_set', id: e.id, rev: e.rev, field: e.field, ...val }); focus = '[data-sc-field="' + e.field + '"]'; }
      else if (e.target === 'newItem') { res = await send({ op: 'item_add', rowId: e.rowId, itemKind: e.kind, ...val }); msg = img ? 'เพิ่มรูปแล้ว' : 'เพิ่มข้อความแล้ว'; focus = '[data-sc-add="' + e.kind + '"]'; }
      else {
        const s = curSet();
        res = await send({ op: 'row_add', ...(s ? { setId: s.id } : { unit: S.unit, kind: S.tab }), ...val }, true);
        S.set[S.tab as Tab] = res.setId; S.row[S.tab as Tab] = res.rowId;
        msg = S.tab === 'bot' ? 'เพิ่มคำถามแล้ว' : 'เพิ่มขั้นแล้ว'; focus = '[data-sc-add="t"]';
      }
      if (S.edit === e) S.edit = null;
      render(focus);
      if (res.noop) { if (why) toast('ข้อความเหมือนเดิม จึงไม่มีรายการแก้ให้ใส่เหตุผล', 'info'); return; }
      undoOf(res, msg);
    });
  } catch (x) { fail = { x }; } finally {
    saving = false;
    if (inp) inp.readOnly = false;
    if (whyIn) whyIn.readOnly = false;
  }
  if (!fail || S.edit !== e) return;
  const { msg, code } = errInfo(fail.x, 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง');
  if (code !== 'conflict' && code !== 'gone') { setErr(msg); return; }
  if (await recover(e, code, msg)) await save(host && host.querySelector('[data-sc-save]'));
}

/** มีคนแก้/ลบตัดหน้า — ดึงของล่าสุดมา แต่ข้อความที่พิมพ์ไว้ต้องไม่หาย · คืน true = บันทึกซ้ำได้เลย ไม่มีอะไรชนกันจริง */
async function recover(e: Edit, code: string, msg: string): Promise<boolean> {
  const fresh = await load({ silent: true, keepEdit: true });
  if (!data || (!fresh && S.edit === e)) { setErr('จุดนี้' + msg + ' แต่ดึงของล่าสุดมาไม่ได้ ลองใหม่อีกครั้ง'); return false; }
  if (S.edit === e) { ensureEdit(); if (S.edit !== e) render(); }
  if (S.edit !== e) {   // ถูกลบไปแล้ว — ensureEdit ย้ายข้อความไปเป็นข้อความใหม่ หรือบอกแล้ว
    if (S.edit && (S.edit as Edit).target === 'newItem') reveal('#sc-m-new');
    return false;
  }
  const row = data.sets.reduce<Row[]>((a, s) => a.concat(s.rows), []).filter((y) => y.id === e.rowId)[0];
  if (code !== 'conflict' || !row) { setErr(msg); return false; }
  const it = row.it.filter((z) => z.id === e.id)[0];
  const f = e.field;
  e.rev = it && e.target === 'item' ? it.rev : row.rev;
  e.latest = it && e.target === 'item' ? it.v : f === 'name' ? row.n : f ? row[f] : '';
  // ช่องอื่นของขั้นเดียวกันถูกแก้ แต่ช่องนี้ยังเหมือนเดิม — ไม่ต้องให้คนตัดสินใจ
  if (e.target === 'field' && e.latest === e.orig) { delete e.latest; render(); return true; }
  e.warn = 'จุดนี้' + msg + ' กดบันทึกอีกครั้งถ้าจะใช้ของคุณแทน' + (e.kind === 'i' ? '' : ' ของล่าสุดคือ');
  render();
  return false;
}

/** undo = กด "เลิกทำ" จากแถบแจ้ง (คนอื่นแก้ต่อไปแล้ว = ไม่ทับ) · ไม่ใส่ = กดจากประวัติ ตั้งใจกลับไปใช้ของเก่า */
async function revert(histId: number, undo?: boolean): Promise<void> {
  if (!(await leaveEdit())) return;
  const h = (data ? data.hist : []).concat(HT.rows).filter((x) => x.id === histId)[0];
  if (!undo && h && (h.action === 'row_add' || h.action === 'set_add')) {
    const word = h.action === 'set_add' ? 'ชุดนี้ทั้งชุด' : h.kind === 'bot' ? 'คำถามนี้ทั้งข้อ' : 'ขั้นนี้ทั้งขั้น';
    const ok = await confirmDialog({ title: 'เอา' + word + 'ออกไหม', body: (h.after || '') + '\nรวมข้อความและรูปที่ใส่ไว้ข้างในด้วย · เอากลับมาได้จากแท็บ “ประวัติการแก้”', confirmText: 'เอาออก', danger: true });
    if (!ok) { render(); return; }
  }
  try {
    const structural = !h || !h.itemId || h.action === 'del';
    const res = await send({ op: 'revert', id: histId, ...(undo ? { strict: true } : {}) }, structural);
    settle();
    render();
    toast(res.noop ? 'ตรงนี้เป็นของเดิมอยู่แล้ว' : undo ? 'เลิกทำแล้ว' : 'กลับไปใช้ของเดิมแล้ว บันทึกไว้ในประวัติด้วย', 'ok');
  } catch (e) {
    const { msg: m, code } = errInfo(e, 'ย้อนกลับไม่สำเร็จ ลองใหม่อีกครั้ง');
    render();   // ช่องพิมพ์ที่เปิดไว้ถูกปิดไปแล้ว (leaveEdit) — จอต้องตรงกัน
    toast(code === 'gone' ? 'ย้อนไม่ได้แล้ว รายการนี้ถูกลบหรือย้อนไปก่อนแล้ว' : code === 'conflict' ? 'เลิกทำไม่ได้ จุดนี้' + m : m, 'error');
    if (code) await load({ silent: true });
  }
  if (S.tab === 'hist') await loadHist(false, true);
}

async function removeCurrent(btn: HTMLElement): Promise<void> {
  const e = S.edit, r = cur();
  if (!e || !r) return;
  if (e.target === 'field') {   // ลบทั้งขั้น/คำถาม
    const word = S.tab === 'bot' ? 'คำถาม' : 'ขั้น';
    const [t, p] = countOf(r);
    const ok = await confirmDialog({
      title: 'ลบ' + word + 'นี้ทั้ง' + (S.tab === 'bot' ? 'ข้อ' : 'ขั้น') + 'ไหม',
      body: rowName(r, curIdx()) + '\nมี ' + t + ' ข้อความ ' + p + ' รูป · เอากลับมาได้จากแท็บ “ประวัติการแก้”', confirmText: 'ลบ' + word, danger: true,
    });
    if (!ok) return;
    const a = rows(), i = curIdx();
    const next = a[i + 1] || a[i - 1];
    await run(btn, 'กำลังลบ…', async () => {
      const res = await send({ op: 'row_delete', id: r.id, why: e.why });
      S.edit = null;   // ปิดช่องแก้ก่อนโหลดใหม่ ไม่งั้นหน้าจะเตือนว่าคนอื่นลบขั้นที่กำลังแก้
      if (next) S.row[S.tab as Tab] = next.id;
      await load({ silent: true, keepEdit: true });
      settle();
      if (!mqWide(900)) S.detail = false;
      render('.sc-row[aria-current]');
      undoOf(res, 'ลบ' + word + 'แล้ว');
    });
    return;
  }
  if (typed()) {
    const what = e.kind === 'i' ? 'รูป' : 'ข้อความ';
    const ok = await confirmDialog({ title: 'ลบ' + what + 'นี้ไหม', body: 'ที่พิมพ์แก้ไว้ยังไม่ได้บันทึก จะหายไปด้วย', confirmText: 'ลบ' + what, danger: true });
    if (!ok || S.edit !== e) return;
  }
  await run(btn, 'กำลังลบ…', async () => {
    const res = await send({ op: 'item_delete', id: e.id, rev: e.rev, why: e.why });
    S.edit = null;
    render();
    undoOf(res, (e.kind === 'i' ? 'ลบรูป' : 'ลบข้อความ') + 'แล้ว ของเดิมเก็บไว้ในประวัติ');
  });
}

async function move(btn: HTMLElement, dir: number): Promise<void> {
  const e = S.edit;
  if (!e) return;
  const row = e.target === 'field';
  await run(btn, '', async () => {
    const res = await send({ op: row ? 'row_move' : 'item_move', id: e.id, dir }, row);
    if (res.code === 'edge') { toast(dir < 0 ? 'อยู่บนสุดแล้ว' : 'อยู่ล่างสุดแล้ว', 'info'); return; }
    render();
    reveal(row ? '.sc-row[aria-current]' : '#sc-m' + e.id);
  });
}

/** คำสั่งจากปุ่ม: กดซ้ำไม่ได้ระหว่างรอ + บอกเมื่อพลาด */
async function run(btn: HTMLElement, busy: string, fn: () => Promise<void>): Promise<void> {
  try { await withBusy(btn, busy, fn); } catch (x) {
    const { msg, code } = errInfo(x, 'ทำรายการไม่สำเร็จ ลองใหม่อีกครั้ง');
    const e = S.edit;
    if (code && e && typed()) { await recover(e, code, msg); return; }   // พิมพ์ค้างอยู่ — ห้ามทิ้ง
    toast(code === 'conflict' ? 'จุดนี้' + msg + ' ดูของล่าสุดก่อนแล้วลองอีกครั้ง' : msg, 'error');
    if (code) { S.edit = null; await load({ silent: true }); render(); }
  }
}

/* ---- เหตุผลที่แก้ (ใส่ตามหลัง) ---- */

function openWhyForm(h: Hist): void {
  const old = (h.meta && h.meta.why) || '';
  openModal('<div class="modal-head"><h3>' + (old ? 'แก้เหตุผล' : 'ใส่เหตุผล') + '</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub">' + esc([h.unit, h.rowName, kindLabel(h) + (h.label ? ' ' + h.label : '')].filter(Boolean).join(' · ')) + '</div>' +
    '<label class="adm-field"><span>แก้เพราะอะไร</span><input class="input" id="sc-why-in" maxlength="' + MAX_LEN.why + '" autocomplete="off" enterkeyhint="done" data-autofocus placeholder="เช่น ราคาเปลี่ยน" value="' + esc(old) + '"></label>' +
    '<div class="sc-err-slot" id="sc-why-err" role="alert"></div><div class="modal-actions"><button type="button" class="btn modal-close">ยกเลิก</button>' +
    '<button type="button" class="btn primary" id="sc-why-save">' + icon(ICON_FOR.save, { size: 16 }) + 'บันทึก</button></div>', { lockClose: true });
  const inp = document.getElementById('sc-why-in') as HTMLInputElement, btn = document.getElementById('sc-why-save') as HTMLElement;
  const go = async (): Promise<void> => {
    const v = inp.value.trim();
    if (v === old) { closeModal(); return; }
    try {
      const r = await withBusy(btn, 'กำลังบันทึก…', () => serverCall<{ why: string }>('apiReplyScripts', { action: 'why', id: h.id, val: v }));
      const put = (x: Hist): Hist => (x.id === h.id ? { ...x, meta: { ...x.meta, why: r.why } } : x);
      editSeq++;   // ผลโหลดที่ขอไว้ก่อนหน้านี้ยังไม่มีเหตุผลนี้
      if (data) data.hist = data.hist.map(put);
      HT.rows = HT.rows.map(put);
      closeModal();
      render('[data-sc-why="' + h.id + '"]');
      toast(r.why ? 'บันทึกเหตุผลแล้ว' : 'เอาเหตุผลออกแล้ว', 'ok');
    } catch (e) {
      const el = document.getElementById('sc-why-err');
      if (el) el.innerHTML = '<div class="sc-err">' + icon('circle-alert', { size: 14 }) + '<span>' + esc(errInfo(e, 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง').msg) + '</span></div>';
    }
  };
  btn.addEventListener('click', go);
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
}

/* ---- ชุดข้อความ ---- */

function openSetForm(edit: boolean): void {
  const s = curSet(), t = S.tab as Tab;
  if (edit && !s) return;
  openModal('<div class="modal-head"><h3>' + (edit ? 'แก้ชุดข้อความ' : 'เพิ่มชุดข้อความ') + '</h3>' + modalCloseBtn() + '</div>' +
    '<div class="card-sub">' + esc(S.unit) + ' · ' + TAB_NAME[t] + '</div>' +
    '<label class="adm-field"><span>ชื่อชุด</span><input class="input" id="sc-set-name" maxlength="' + MAX_LEN.setName + '" autocomplete="off" data-autofocus placeholder="เช่น CN หรือชื่อเพจ" value="' + esc(edit && s ? s.name : '') + '"></label>' +
    (!edit && s ? '<label class="adm-field sc-set-from"><span>เริ่มจาก</span><select class="input" id="sc-set-from"><option value="' + s.id + '">คัดลอกจากชุด “' + esc(s.name) + '”</option><option value="">ชุดเปล่า</option></select></label>' : '') +
    '<label class="adm-field sc-set-from"><span>' + (edit ? 'แก้' : 'เพิ่ม') + 'เพราะอะไร (ไม่ใส่ก็ได้)</span><input class="input" id="sc-set-why" maxlength="' + MAX_LEN.why + '" autocomplete="off" placeholder="เช่น แยกตามเพจ"></label>' +
    '<div class="sc-err-slot" id="sc-set-err" role="alert"></div><div class="modal-actions">' +
    (edit ? '<button type="button" class="btn danger sc-set-del" id="sc-set-del">' + icon(ICON_FOR.delete, { size: 16 }) + 'ลบชุดนี้</button>' : '') +
    '<button type="button" class="btn modal-close">ยกเลิก</button><button type="button" class="btn primary" id="sc-set-save">' + icon(ICON_FOR.save, { size: 16 }) + 'บันทึก</button></div>', { lockClose: true });
  const name = document.getElementById('sc-set-name') as HTMLInputElement;
  const from = document.getElementById('sc-set-from') as HTMLSelectElement | null;
  const bad = (m: string): void => { const el = document.getElementById('sc-set-err'); if (el) el.innerHTML = m ? '<div class="sc-err">' + icon('circle-alert', { size: 14 }) + '<span>' + esc(m) + '</span></div>' : ''; };
  const go = async (btn: HTMLElement, busy: string, p: Record<string, unknown>, msg: string): Promise<void> => {
    try {
      const why = (document.getElementById('sc-set-why') as HTMLInputElement | null)?.value.trim() || '';
      const res = await withBusy(btn, busy, () => send({ ...p, why }, true));
      closeModal();
      if (p.op === 'set_add') { S.set[t] = res.setId; S.row[t] = 0; S.detail = false; }
      settle(); render('[data-sc-setadd]');
      undoOf(res, msg);
    } catch (e) { bad(errInfo(e, 'บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง').msg); }
  };
  const sv = document.getElementById('sc-set-save') as HTMLElement;
  const submit = (): void => {
    const v = name.value.trim();
    if (!v) { bad('ใส่ชื่อชุดก่อน'); name.focus(); return; }
    if (sets(t).some((x) => x.name === v && !(edit && s && x.id === s.id))) { bad('มีชุดชื่อนี้แล้ว'); name.focus(); return; }
    if (edit && s) go(sv, 'กำลังบันทึก…', { op: 'set_name', id: s.id, val: v }, 'เปลี่ยนชื่อชุดแล้ว');
    else go(sv, 'กำลังเพิ่ม…', { op: 'set_add', unit: S.unit, kind: t, val: v, ...(from && from.value ? { copyFrom: Number(from.value) } : {}) }, 'เพิ่มชุด ' + v + ' แล้ว');
  };
  sv.addEventListener('click', submit);
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  name.addEventListener('input', () => bad(''));
  const del = document.getElementById('sc-set-del');
  if (del && s) del.addEventListener('click', async () => {
    const ok = await confirmDialog({ title: 'ลบชุด “' + s.name + '” ไหม', body: 'มี ' + s.rows.length + (t === 'bot' ? ' คำถาม' : ' ขั้น') + ' · เอากลับมาได้จากแท็บ “ประวัติการแก้”', confirmText: 'ลบชุด', danger: true });
    if (ok) go(del, 'กำลังลบ…', { op: 'set_delete', id: s.id }, 'ลบชุดแล้ว');
  });
}

/* ---------------- event (ผูกครั้งเดียวต่อ container) ---------------- */

function startEdit(e: Edit, scrollTo?: string): void {
  S.edit = e;
  render();
  if (scrollTo) reveal(scrollTo);
}

async function gotoHist(h: Hist): Promise<void> {
  if (!h.rowId) return;
  // ยูนิตเดียวกันก็ต้องเช็คของใหม่ก่อน — ประวัติมาสด แต่ข้อความบนจออาจเก่ากว่า
  if (!data || data.unit !== h.unit) { if (!(await load({ unit: h.unit }))) return; } else await load({ silent: true });
  S.tab = h.kind; S.set[h.kind] = h.setId; S.row[h.kind] = h.rowId; S.q = ''; S.detail = true;
  if (h.itemId) S.open[h.itemId] = 1;
  settle();
  render();
  if (h.itemId) reveal('#sc-m' + h.itemId, true); else window.scrollTo(0, 0);
}

function bindOnce(c: HTMLElement): void {
  if (c.getAttribute('data-sc-bound')) return;
  c.setAttribute('data-sc-bound', '1');

  c.addEventListener('click', async (ev) => {
    const t = ev.target as Element | null;
    if (!t || !t.closest || !data) return;
    const hit = (k: string): HTMLElement | null => t.closest('[data-sc-' + k + ']');
    const val = (el: HTMLElement, k: string): string => el.getAttribute('data-sc-' + k) || '';
    let b: HTMLElement | null;

    if ((b = hit('zoom'))) {
      openModal('<div class="modal-head"><h3>รูปที่ส่งให้ลูกค้า</h3>' + modalCloseBtn() + '</div><div class="sc-zoom"><img src="' + esc(imgUrl(val(b, 'zoom'), 1400)) + '" alt="รูปที่ส่งให้ลูกค้า" referrerpolicy="no-referrer"></div>' +
        '<div class="modal-actions"><a class="btn" href="' + esc(driveUrl(val(b, 'zoom'))) + '" target="_blank" rel="noopener noreferrer">' + icon(ICON_FOR.open, { size: 16 }) + 'เปิดใน Google Drive</a></div>', { cls: 'sc-zoom-m' });
      return;
    }
    if (hit('save')) { save(hit('save')); return; }
    if (hit('cancel')) {
      const e = S.edit;
      if (!e) { render(); return; }
      if (dirty() && !(await leaveEdit())) return;
      S.edit = null;
      if (e.target === 'newRow' && !cur()) S.detail = false;
      render(e.target === 'item' ? '#sc-m' + e.id + ' .sc-ib[data-sc-edit]' : e.target === 'field' ? '[data-sc-field="' + e.field + '"]' : e.target === 'newRow' ? '[data-sc-addrow]' : '[data-sc-add="' + e.kind + '"]');
      return;
    }
    if ((b = hit('del'))) { removeCurrent(b); return; }
    if ((b = hit('move'))) { move(b, Number(val(b, 'move'))); return; }
    if ((b = hit('copy'))) {
      const r = cur(), x = r && r.it.filter((y) => y.id === Number(val(b as HTMLElement, 'copy')))[0];
      if (x) copyText(x.v, 'คัดลอกแล้ว', 'คัดลอกข้อความ');
      return;
    }
    if ((b = hit('open'))) {
      const id = Number(val(b, 'open'));
      if (S.open[id]) delete S.open[id]; else S.open[id] = 1;
      render('[data-sc-open="' + id + '"]');
      return;
    }
    if ((b = hit('edit'))) {
      // ลากเลือกข้อความเพื่อคัดลอก ไม่ใช่กดแก้
      if (b.classList.contains('sc-bub') && String(window.getSelection() || '')) return;
      const id = Number(val(b, 'edit'));
      if (!(await leaveEdit())) return;
      const r = cur(), x = r && r.it.filter((y) => y.id === id)[0];
      if (!x) return;
      const v = x.k === 'i' ? driveUrl(x.v) : x.v;
      startEdit({ target: 'item', id, rowId: (r as Row).id, kind: x.k, v, orig: v, rev: x.rev });
      return;
    }
    if ((b = hit('field'))) {
      const f = val(b, 'field') as Field;
      if (!(await leaveEdit())) return;
      const r = cur();
      if (!r) return;
      const v = f === 'name' ? r.n : r[f];
      startEdit({ target: 'field', id: r.id, rowId: r.id, field: f, v, orig: v, rev: r.rev });
      return;
    }
    if ((b = hit('add'))) {
      if (!(await leaveEdit())) return;
      const r = cur();
      if (!r) return;
      startEdit({ target: 'newItem', id: 0, rowId: r.id, kind: val(b, 'add') === 'i' ? 'i' : 't', v: '', orig: '', rev: 0 }, '#sc-m-new');
      return;
    }
    if ((b = hit('revert'))) { const h = data.hist.concat(HT.rows).filter((x) => x.id === Number(val(b as HTMLElement, 'revert')))[0]; if (h) run(b, 'กำลังย้อน…', () => revert(h.id)); return; }

    if ((b = hit('why'))) { const h = data.hist.concat(HT.rows).filter((x) => x.id === Number(val(b as HTMLElement, 'why')))[0]; if (h) openWhyForm(h); return; }

    // ตั้งแต่ตรงนี้ลงไป = ไปที่อื่น — พิมพ์ค้างอยู่ต้องถามก่อน
    const nav = hit('tab') || hit('set') || hit('row') || hit('step') || hit('back') || hit('addrow') || hit('setadd') || hit('setedit') || hit('gonew') || hit('goto') || hit('seen');
    if (nav && !hit('back') && !hit('seen') && !(await leaveEdit())) return;

    if ((b = hit('tab')) || (b = hit('gonew'))) {
      const to = (val(b, 'tab') || 'hist') as Tab | 'hist';
      if (hit('gonew')) { HT.unit = ''; HT.by = ''; HT.type = ''; }
      S.tab = to; S.q = ''; S.detail = false;
      render('#sc-tab-' + to);
      window.scrollTo(0, 0);
      if (to === 'hist') loadHist();
      return;
    }
    if ((b = hit('set'))) { S.set[S.tab as Tab] = Number(val(b, 'set')); S.row[S.tab as Tab] = 0; S.detail = false; S.q = ''; settle(); render('[data-sc-set="' + val(b, 'set') + '"]'); return; }
    if ((b = hit('row'))) { S.row[S.tab as Tab] = Number(val(b, 'row')); S.detail = true; render(mqWide(900) ? '.sc-row[aria-current]' : '[data-sc-back]'); toTop(); return; }
    if ((b = hit('step'))) {
      const n = rows()[curIdx() + Number(val(b, 'step'))];
      if (n) { S.row[S.tab as Tab] = n.id; render('[data-sc-step="' + val(b, 'step') + '"]'); toTop(); }
      return;
    }
    if (hit('back')) { closeDetail(); return; }
    if (hit('addrow')) { S.q = ''; S.detail = true; startEdit({ target: 'newRow', id: 0, rowId: 0, v: '', orig: '', rev: 0 }); toTop(); return; }
    if (hit('setadd')) { render(); openSetForm(false); return; }
    if (hit('setedit')) { render(); openSetForm(true); return; }
    if ((b = hit('goto'))) { const h = data.hist.concat(HT.rows).filter((x) => x.id === Number(val(b as HTMLElement, 'goto')))[0]; if (h) run(b, 'กำลังเปิด…', () => gotoHist(h)); return; }
    if ((b = hit('seen'))) {
      // เฉพาะที่ขึ้นจอให้เห็นแล้ว (โหลดครั้งล่าสุด หรือหน้าประวัติแบบไม่กรอง) — ที่คนอื่นเพิ่งแก้หลังจากนั้นต้องยังเตือนอยู่
      const upto = Math.max(data.maxId, S.tab === 'hist' && !HT.unit && !HT.by && !HT.type ? HT.top : 0);
      run(b, 'กำลังบันทึก…', async () => {
        const res = await serverCall<{ prev: number }>('apiReplyScripts', { action: 'seen', id: upto });
        await load({ silent: true, keepEdit: true });
        undoToast('ทำเครื่องหมายว่าดูครบแล้ว', () => {
          serverCall('apiReplyScripts', { action: 'seen', id: res.prev }).then(() => load({ silent: true, keepEdit: true }))
            .catch((e) => toast(errInfo(e, 'เลิกทำไม่สำเร็จ').msg, 'error'));
        });
      });
      return;
    }
    if ((b = hit('ht'))) { HT.type = val(b, 'ht'); HT.rows = []; HT.state = 'loading'; render('[data-sc-ht="' + HT.type + '"]'); loadHist(); return; }
    if ((b = hit('hmore'))) { run(b, 'กำลังโหลด…', () => loadHist(true)); return; }
    if (hit('hretry')) { HT.state = 'loading'; render(); loadHist(); }
  });

  c.addEventListener('change', async (ev) => {
    const t = ev.target as HTMLSelectElement | null;
    if (!t || !data) return;
    if (t.id === 'sc-unit') {
      const u = t.value;
      if (!(await leaveEdit())) { t.value = S.unit; return; }
      S.q = ''; S.detail = false;
      pendingUnit = u === data.unit ? '' : u;
      render('#sc-unit');
      if (!pendingUnit) return;
      await load({ unit: u });   // พลาด = บอก แล้วกลับไปโชว์ยูนิตเดิม (ดู load)
    } else if (t.id === 'sc-hu' || t.id === 'sc-hw') {
      if (t.id === 'sc-hu') HT.unit = t.value; else HT.by = t.value;
      HT.rows = []; HT.state = 'loading';
      render('#' + t.id);
      loadHist();
    }
  });

  c.addEventListener('input', (ev) => {
    const t = ev.target as HTMLInputElement | null;
    if (!t) return;
    if (t.id === 'sc-q') { S.q = t.value; const box = c.querySelector('#sc-rows'); if (box) box.innerHTML = listRowsHtml(); return; }
    if (t.id === 'sc-why' && S.edit) { S.edit.why = t.value; keepDraft(); return; }
    if (t.id === 'sc-in' && S.edit) {
      S.edit.v = t.value;
      growInput(t);
      setErrQuiet();
      keepDraft();
      if (S.edit.kind === 'i') { const id = driveId(t.value), pv = c.querySelector('#sc-pv'); if (pv && pv.getAttribute('data-id') !== id) { pv.setAttribute('data-id', id); pv.innerHTML = picHtml(id, [null, null]); } }
    }
  });

  // รูปที่เปิดไม่ได้ (ถูกลบ/ปิดแชร์) — บอกตรงนั้นแทนรูปแตก · event error ของ img ไม่ลอยขึ้นมา ต้องจับขาลง
  c.addEventListener('error', (ev) => {
    const t = ev.target as HTMLElement | null;
    if (!t || t.tagName !== 'IMG' || !t.parentElement || !t.parentElement.classList.contains('sc-pic')) return;
    t.parentElement.innerHTML = '<span class="sc-bad">' + icon('image', { size: 18 }) + 'เปิดรูปนี้ไม่ได้ อาจถูกลบหรือปิดแชร์</span>';
  }, true);

  c.addEventListener('keydown', (ev) => {
    const id = (ev.target as HTMLElement).id;
    if (!S.edit || (id !== 'sc-in' && id !== 'sc-why')) return;
    if (ev.key === 'Enter' && !ev.isComposing && (ev.ctrlKey || ev.metaKey || id === 'sc-why')) { ev.preventDefault(); save(c.querySelector('[data-sc-save]')); }
    if (ev.key === 'Escape') { ev.preventDefault(); const b = c.querySelector('[data-sc-cancel]') as HTMLElement | null; if (b) b.click(); }
  });

  // ปิดแท็บ/รีเฟรชทั้งที่พิมพ์ค้าง — ให้เบราว์เซอร์ถามก่อน
  window.addEventListener('beforeunload', (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });
  // สลับเมนูออก/กลับมา (คลาส active ของช่องหน้า) และหมุนจอข้าม 900px → การจองปุ่มย้อนกลับต้องตามให้ตรง
  new MutationObserver(syncOverlay).observe(c, { attributes: true, attributeFilter: ['class'] });
  window.matchMedia('(min-width: 900px)').addEventListener('change', syncOverlay);
}

/** ลบข้อความเตือนโดยไม่ย้ายโฟกัส (กำลังพิมพ์อยู่) */
function setErrQuiet(): void {
  const slot = host && host.querySelector('#sc-err');
  if (slot && slot.innerHTML) { slot.innerHTML = ''; const inp = host!.querySelector('#sc-in'); if (inp) inp.removeAttribute('aria-invalid'); }
}

export const replyscripts = {
  load: async (container: HTMLElement, force?: boolean): Promise<void> => {
    host = container;
    bindOnce(container);
    if (data && !data.setupNeeded && (!force || S.edit)) {
      // กลับมาหน้านี้ / รีเฟรชอัตโนมัติ / กดรีเฟรชทั้งที่พิมพ์ค้าง: ของเดิมอยู่บนจอ แล้วเช็คของใหม่เบื้องหลัง
      if (!container.querySelector('.sc-tabs') || container.querySelector('.skel')) render();
      if (S.edit && !force) return;
      await load({ silent: true, keepEdit: force });
      if (S.tab === 'hist') await loadHist(false, true);
      return;
    }
    if (!S.unit) { try { S.unit = localStorage.getItem(UNIT_KEY) || ''; } catch { /* ใช้ยูนิตเริ่มต้น */ } }
    if (!data) readDraft();
    container.innerHTML = replyscriptsSkel();
    await load();
    if (S.tab === 'hist') await loadHist();
  },
};

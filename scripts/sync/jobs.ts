// scripts/sync/jobs.ts — งาน sync ทั้งหมด (port จาก Sync*.gs + Setup.gs trigger entry points)
import {
  requireCredentials, daysAgo, startOfDayBkk, fmtDateBkk, parsePancakeTime, num, sleep, RETENTION_DAYS,
  EXCLUDED_STATUSES, NEED_CHECK_STATUSES, isPlaceholderOrder, money_, cfg, FX_LAK_STATE_KEY,
  EXCLUDED_AD_ACCOUNTS,
} from '../../lib/config';
import {
  posFetchOrders, posFetchUsers, posFetchAds, posFetchCampaigns,
  pageChatStats, pageConversations, pageUserStats, pageUsers, pageAdStats, pageCustomerEngagements,
  pagesListPages, pagesGenerateToken, posListShops, type PosShop,
} from '../../lib/pancake';
import { mapOrder, mapChatHour, mapConversation, mapAd, mapAdDaily, mapEngagementDaily } from '../../lib/mappers';
import {
  metaListAdAccounts, metaAccountAdInsights, metaAccountAdCreatives, metaAdCreativesByIds, metaPool,
} from '../../lib/meta';
import { supabase, upsertRows, replaceTable, setState, getState } from '../../lib/supabase';
// ตัวช่วยอ่านแบบ "หั่นก้อนตามช่วงเวลา" — ใช้แทนการไล่ OFFSET ลึกซึ่งชน statement timeout เมื่อตารางโต
import { fetchAllSliced, fetchAllDateSliced } from '../../lib/db';
import { jobResult, type JobResult } from '../../lib/jobstat';
import { getUnitsForAlert } from '../../lib/api/umap';
import { nicknameByName } from '../../lib/api/adminsettings';
import { googleConfigured, driveListSheets, sheetTabs, sheetValues, sheetValuesBatch } from '../../lib/google';
import { unitFromTitle, parseSalesSummary, parseMonthTotals, parseCommission } from '../../lib/productsheet';
import { parseKpiAdminMonth, parseKpiSubMonth, parseKpiHeadMonth, parseKpiAdminYear } from '../../lib/kpisheet';
import { parseRosterData, type RosterRow } from '../../lib/rostersheet';

/* ---------------- helper: โหลดเพจ + token จาก DB ---------------- */

async function loadPagesWithTokens(): Promise<{ pages: any[]; tokens: Record<string, string> }> {
  const { data: pages } = await supabase.from('pages').select('*');
  const { data: toks } = await supabase.from('page_tokens').select('page_id, token');
  const tokens: Record<string, string> = {};
  (toks || []).forEach((t: any) => { tokens[String(t.page_id)] = t.token; });
  const withToken = (pages || []).filter((p: any) => tokens[String(p.page_id)]);
  return { pages: withToken, tokens };
}

/**
 * เรียก API ระดับเพจ พร้อม "ต่ออายุ token อัตโนมัติ"
 *
 * Pancake หมุน page_access_token เองเป็นระยะ แล้วตอบ `access_token renewed please use new access_token`
 * ของเก่าที่เราเก็บไว้จึงใช้ไม่ได้ทันที — เดิมงานทุกตัวจับ error นี้เป็น "เพจพลาด" เฉยๆ
 * ผลคือสถิติแชท/engagement หายไป 60-120 เพจแบบเงียบๆ (%ปิดการขายคิดจากกลุ่มตัวอย่างจิ๋ว — ทีมจับได้ 2026-08-08)
 * เจอ error นี้เมื่อไหร่: ขอ token ใหม่ → บันทึกลง page_tokens → ลองซ้ำ 1 ครั้ง
 */
const TOKEN_RENEWED_RE = /access_token renewed|invalid page_access_token|page_access_token.*(expired|invalid)/i;

async function withPageToken<T>(
  pageId: string, tokens: Record<string, string>, fn: (token: string) => Promise<T>
): Promise<T> {
  try {
    return await fn(tokens[pageId] || '');
  } catch (e: any) {
    if (!TOKEN_RENEWED_RE.test(String((e && e.message) || ''))) throw e;
    const fresh = await pagesGenerateToken(pageId);
    tokens[pageId] = fresh;
    await supabase.from('page_tokens').upsert(
      { page_id: pageId, token: fresh, updated_at: new Date().toISOString() }, { onConflict: 'page_id' });
    return await fn(fresh);
  }
}

async function platformByPage(): Promise<Record<string, string>> {
  const { data } = await supabase.from('pages').select('page_id, platform');
  const m: Record<string, string> = {};
  (data || []).forEach((p: any) => { m[String(p.page_id)] = p.platform; });
  return m;
}

/* ---------------- แจ้งเตือน "ยูนิตขาดทุน" ---------------- */

/** จำนวนวันย้อนหลังที่ใช้ไล่นับ streak — ยาวพอเห็นแนวโน้ม ไม่ยาวจนคิวรีหนัก */
const LOSS_LOOKBACK_DAYS = 14;

/**
 * หา "ยูนิตที่ขาดทุน" รายวัน แล้วเก็บผลไว้ใน sync_state ให้หน้าเว็บอ่านทีเดียวจบ
 *
 * ⚠️ นิยาม "ขาดทุน" ที่ระบบวัดได้ = **ยอดขาย < ค่าแอด × ROAS จุดคุ้มทุนของยูนิต**
 * ไม่ใช่กำไรขาดทุนจริง เพราะต้นทุนสินค้าในระบบเป็น 0 ทุกตัว (ดูบันทึกเรื่องข้อมูลที่ขาด)
 * ค่าเริ่มต้น breakEven = 1.0 คือ "ขายได้น้อยกว่าค่าแอด" ซึ่งเป็นเพดานล่างสุด — ของจริงแย่กว่านี้
 * ทีมตั้ง breakEven ต่อยูนิตเองได้ที่หน้า Sales เพื่อให้ใกล้ความจริงขึ้น
 *
 * นับเฉพาะ "วันที่จบแล้ว" (ถึงเมื่อวาน) — วันนี้ค่าแอดเดินไปเรื่อยๆ ขณะที่ยอดขายตามมาทีหลัง
 * ถ้าเอาวันนี้มาตัดสินจะเตือนผิดทุกเช้า
 *
 * วันที่ไม่ได้ยิงแอดเลย (spend = 0) ถือว่า "ตัดสินไม่ได้" และทำให้ streak ขาด — ไม่ใช่วันขาดทุน
 */
export async function syncUnitAlerts(): Promise<JobResult> {
  const units = await getUnitsForAlert();
  const unitOf: Record<string, string> = {};
  units.forEach((u) => u.pages.forEach((p) => { unitOf[p] = u.u; }));
  if (!Object.keys(unitOf).length) {
    return jobResult('ข้าม: ยังไม่มีเพจผูกกับยูนิตเลย', { skipped: 'ไม่มีเพจผูกยูนิตในหน้า U Map' });
  }

  const sinceDate = daysAgo(LOSS_LOOKBACK_DAYS);
  const sinceStr = fmtDateBkk(sinceDate);
  const todayStr = fmtDateBkk(new Date());
  // "ทั้งเดือน" ยึดเดือนของเมื่อวาน (วันที่จบแล้ววันล่าสุด) — บอสขอให้การ์ดโชว์ขาดทุนสะสมทั้งเดือน ไม่ใช่แค่ช่วง streak
  const yesterdayStr = fmtDateBkk(daysAgo(1));
  const monthStartStr = yesterdayStr.slice(0, 7) + '-01';
  const profFromStr = monthStartStr < sinceStr ? monthStartStr : sinceStr;

  /* ---- ยอดขายรายวันต่อยูนิต (เฉพาะออเดอร์ที่ยืนยันแล้ว เหมือนนิยามยอดขายหลัก) ----
   * ⚠️ เดิมวน .range(from, from+999) ไล่ OFFSET ไปเรื่อยๆ — 14 วัน = ~40k แถว = OFFSET ลึกถึง 40,000
   * ฐานต้องนับข้ามแถวที่ทิ้งทุกหน้า พอตารางโตขึ้นก็ชน statement timeout แล้วงานล้มทั้งตัว
   * (เจอจริงบน prod 2026-08-10 "canceling statement due to statement timeout" — การ์ดขาดทุนค้างเงียบ)
   * → หั่นเป็นก้อนตามช่วงเวลาแทน แต่ละก้อนตื้น ใช้ index ที่ inserted_at ได้ + มี retry ให้ในตัว
   */
  const rev: Record<string, number> = {};
  {
    let orderRows: any[];
    try {
      orderRows = await fetchAllSliced<any>((f, t) =>
        supabase.from('orders')
          .select('id,inserted_at,status,total_price,items_count,page_id')
          .gte('inserted_at', f).lt('inserted_at', t),
        sinceDate, new Date()
      );
    } catch (e: any) {
      throw new Error(`อ่าน orders ล้มเหลว: ${(e && e.message) || e}`);
    }
    for (const o of orderRows) {
      const st = num(o.status);
      if (EXCLUDED_STATUSES.indexOf(st) >= 0 || NEED_CHECK_STATUSES.indexOf(st) >= 0) continue;
      if (isPlaceholderOrder(o)) continue;
      const u = unitOf[String(o.page_id || '')];
      if (!u) continue;
      const d = fmtDateBkk(new Date(o.inserted_at));
      rev[`${d}|${u}`] = (rev[`${d}|${u}`] || 0) + money_(o.total_price);
    }
  }

  // ---- ค่าแอดรายวันต่อยูนิต ----
  const spend: Record<string, number> = {};
  {
    let adRows: any[];
    try {
      adRows = await fetchAllDateSliced<any>((f, t) =>
        supabase.from('ad_daily').select('date,ad_id,page_id,spend').gte('date', f).lte('date', t),
        sinceStr, todayStr, { orderColumn: 'date,ad_id' }
      );
    } catch (e: any) {
      throw new Error(`อ่าน ad_daily ล้มเหลว: ${(e && e.message) || e}`);
    }
    for (const a of adRows) {
      const u = unitOf[String(a.page_id || '')];
      if (!u) continue;
      const d = String(a.date || '').slice(0, 10);
      spend[`${d}|${u}`] = (spend[`${d}|${u}`] || 0) + num(a.spend);
    }
  }

  // ---- กำไรสุทธิจริงรายวันต่อยูนิต (unit_daily จากชีท) ----
  // มีข้อมูล = ตัดสินด้วย "กำไรจริง < 0" ตรงๆ (ชีทหักต้นทุน+สำรองตีกลับแล้ว)
  // ROAS < breakEven เหลือเป็น fallback สำหรับวัน/ยูนิตที่ชีทไม่มี — ROAS 1.0 หลวมเกินไป
  // (ชีททีมเขียนเองว่า "ROAS รวม *ห้าม ≤ 3" — ขาย 2 เท่าของค่าแอดก็ยังขาดทุนจริง)
  const prof: Record<string, { profit: number; sales: number; ads: number }> = {};
  try {
    const profRows = await fetchAllDateSliced<any>((f, t) =>
      supabase.from('unit_daily').select('key,u,date,profit,sales,ads').gte('date', f).lte('date', t),
      profFromStr, todayStr, { orderColumn: 'key' }
    );
    for (const p of profRows) {
      const d = String(p.date || '').slice(0, 10);
      prof[`${d}|${String(p.u)}`] = { profit: num(p.profit), sales: num(p.sales), ads: num(p.ads) };
    }
  } catch { /* ยังไม่รัน migration unit_daily → ใช้ ROAS ล้วนเหมือนเดิม */ }
  const profUnits = new Set(Object.keys(prof).map((k) => k.split('|')[1]));

  // ---- ไล่ย้อนจากเมื่อวานหา streak ----
  // ยาวพอครอบทั้งเดือน — ยูนิตที่มีกำไรจริงจากชีทจะนับ streak ได้เกิน 14 วัน (เช่น "ขาดทุน 29 วันติด")
  // ยูนิตสาย ROAS ไม่มีข้อมูล orders/ads เกิน 14 วัน → streak หยุดที่ 14 เหมือนเดิม (spend ว่าง = ตัดสินไม่ได้)
  const dayCount = Math.max(LOSS_LOOKBACK_DAYS, Number(yesterdayStr.slice(8, 10)));
  const dayList: string[] = [];
  for (let i = 1; i <= dayCount; i++) dayList.push(fmtDateBkk(daysAgo(i)));   // เมื่อวาน → เก่าสุด

  // ตัวเลขแถว "รวม" รายเดือนจากชีท (product-sheets เก็บไว้) — บอสสั่งให้ใช้เลขช่องนี้ตรงๆ
  // จะได้เปิดชีทเทียบแล้วตรงทุกสตางค์ (รวมรายวันเองต่างได้เพราะวันนี้ยังเดินอยู่ในชีท)
  let sheetTotals: Record<string, Record<string, any>> = {};
  try { sheetTotals = JSON.parse(await getState('unit_month_totals') || '{}').units || {}; } catch { /* ยังไม่เคย sync */ }
  const monthKey = yesterdayStr.slice(0, 7);
  const nickBy = await nicknameByName().catch(() => ({} as Record<string, string>));

  const alerts: any[] = [];
  for (const u of units) {
    // ไม่มีทั้งเพจผูก (คิด ROAS ไม่ได้) และข้อมูลชีท (คิดกำไรไม่ได้) → ข้าม
    if (!u.pages.length && !profUnits.has(u.u)) continue;
    const daily: Array<{ date: string; revenue: number; spend: number; profit: number | null }> = [];
    let streak = 0, lossRev = 0, lossSpend = 0, lossProfit = 0, broke = false;
    let usedProfit = 0, usedRoas = 0;
    for (const d of dayList) {
      const r = rev[`${d}|${u.u}`] || 0;
      const s = spend[`${d}|${u.u}`] || 0;
      const pd = prof[`${d}|${u.u}`];
      // แถวที่ทุกช่องเป็น 0 = ชีทยังไม่กรอกวันนั้น (สูตรคืนค่าว่าง) — ห้ามตีความว่า "กำไร 0 บาท"
      const hasProfit = !!pd && (pd.profit !== 0 || pd.sales > 0 || pd.ads > 0);
      if (!broke) {
        if (hasProfit) {
          // กำไรจริงตัดสินได้เสมอ — วันไม่ยิงแอดแต่ขาดทุนก็คือขาดทุน (ไม่เหมือน ROAS ที่ตัดสินไม่ได้)
          if (pd!.profit < 0) {
            streak++; lossProfit += pd!.profit; usedProfit++;
            lossRev += pd!.sales || r; lossSpend += pd!.ads || s;
          } else broke = true;
        } else if (s <= 0) broke = true;                // ไม่ได้ยิงแอด = ตัดสินไม่ได้ streak ขาด
        else if (r < s * u.breakEven) { streak++; lossRev += r; lossSpend += s; usedRoas++; }
        else broke = true;
      }
      // กราฟบนการ์ดโชว์ 14 วันพอ — dayList อาจยาวถึงทั้งเดือน (ไว้นับ streak/ยอดสะสม)
      if (daily.length < LOSS_LOOKBACK_DAYS) daily.push({
        date: d, revenue: Math.round(r), spend: Math.round(s),
        profit: hasProfit ? Math.round(pd!.profit) : null,
      });
    }
    if (!streak) continue;

    // ---- กำไรสุทธิทั้งเดือน — หลัก: แถว "รวม" ในชีท (ตรงกับที่ทีมเห็น) / รอง: รวมรายวันเอง ----
    let monthProfit = 0, monthSales = 0, monthAds = 0, monthLossDays = 0, monthHas = false;
    for (const d of dayList) {
      if (d < monthStartStr) continue;
      const pd = prof[`${d}|${u.u}`];
      if (!pd || (pd.profit === 0 && pd.sales <= 0 && pd.ads <= 0)) continue;
      monthHas = true;
      monthProfit += pd.profit; monthSales += pd.sales; monthAds += pd.ads;
      if (pd.profit < 0) monthLossDays++;
    }
    const sheetTot = (sheetTotals[u.u] || {})[monthKey];
    if (sheetTot) {
      monthHas = true;
      monthProfit = num(sheetTot.profit); monthSales = num(sheetTot.sales); monthAds = num(sheetTot.ads);
    }
    alerts.push({
      u: u.u,
      product: u.product,
      days: streak,
      level: streak >= 2 ? 'urgent' : 'warn',
      revenue: Math.round(lossRev),
      spend: Math.round(lossSpend),
      loss: usedProfit ? Math.abs(Math.round(lossProfit)) : Math.round(lossSpend - lossRev),
      // basis บอกหน้าเว็บว่าตัวเลขนี้มาจากอะไร: กำไรจริงจากชีท หรือ ROAS โดยประมาณ
      basis: usedProfit && usedRoas ? 'mixed' : usedProfit ? 'profit' : 'roas',
      profitLoss: usedProfit ? Math.round(lossProfit) : null, // ยอดขาดทุนจริงรวม (ติดลบ)
      // สะสมทั้งเดือนนี้ (กำไรสุทธิรวมทุกวันที่ชีทกรอก รวมวันบวกด้วย) — การ์ดใช้ตัวนี้เป็นหลัก
      monthProfit: monthHas ? Math.round(monthProfit) : null,
      monthSales: monthHas ? Math.round(monthSales) : null,
      monthAds: monthHas ? Math.round(monthAds) : null,
      monthLossDays,
      roas: lossSpend > 0 ? Math.round((lossRev / lossSpend) * 100) / 100 : null,
      breakEven: u.breakEven,
      // ผู้รับผิดชอบ = แอดมินที่ผูกกับยูนิตในหน้า U Map แสดงเป็นชื่อเล่นตามที่ทีมขอ
      owners: u.admins.map((n) => nickBy[String(n).replace(/\s+/g, ' ').trim()] || n),
      daily: daily.slice().reverse(),   // เก่า → ใหม่ ให้กราฟอ่านง่าย
    });
  }
  alerts.sort((a, b) => (b.days - a.days) || (b.loss - a.loss));

  const noOwner = alerts.filter((a) => !a.owners.length).length;
  await setState('unit_loss_alerts', JSON.stringify({
    computedAt: new Date().toISOString(),
    throughDate: dayList[0],     // วันล่าสุดที่นับ (= เมื่อวาน)
    todayStr,
    alerts,
  }));
  const msg = `unit alerts: เตือน ${alerts.length} ยูนิต (ด่วน ${alerts.filter((a) => a.level === 'urgent').length}` +
    (noOwner ? `, ไม่มีผู้รับผิดชอบ ${noOwner}` : '') + `) ถึง ${dayList[0]}`;
  // จำนวนยูนิตที่เตือนขึ้นลงตามผลประกอบการจริง — ไม่ใช่ตัววัดความครบของข้อมูล จึงไม่ใส่ scope
  return jobResult(msg, { subject: 'ยูนิต', unitsTotal: units.length, unitsOk: units.length, unitsFailed: 0 });
}

/* ---------------- ชีทสรุปรายสินค้า (กำไรจริง + ค่าคอมแอดมิน) ---------------- */

/** โฟลเดอร์ "สรุปยอดรายสินค้า" — รับได้ทั้งลิงก์เต็มและรหัสโฟลเดอร์เปล่าๆ
 * มี fallback ฝังไว้เหมือน KPI_SHEET_ID/RETURNS_FOLDER — เจ็บมาแล้ว: env ตัวนี้ไม่ได้ตั้งบน Vercel
 * ทำให้ cron "ข้าม" งานนี้เงียบๆ ทุกวัน (กำไร/ค่าคอมแช่แข็ง 31 ก.ค.–7 ส.ค. โดยไม่มีใครรู้) */
function productFolderId_(): string {
  const raw = String(process.env.GOOGLE_DRIVE_PRODUCT_SALES_SUMMARY || '').trim() || '1p4A0HO_FmxSW3wf6-tAu_HJ1c2JlmBpz';
  const m = raw.match(/\/folders\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : raw;
}

/**
 * ดึง "กำไรสุทธิรายวันต่อยูนิต" + "ค่าคอมแอดมินรายเดือน" จากชีทสรุปรายสินค้า
 *
 * ทำไมต้องเอาจากชีท: กำไรจริงคำนวณเองไม่ได้ — ต้นทุนสินค้าใน Pancake POS เป็น 0 ทุกตัว
 * ชีทของทีมหักต้นทุน + สำรองตีกลับมาแล้ว จึงเป็นแหล่งเดียวที่บอก "กำไร" ได้จริง
 *
 * 1 ไฟล์ = 1 ยูนิต โดยดูรหัสจากชื่อไฟล์ (`สร. UN3 : ...` → UN3)
 * ไฟล์ที่อ่านรหัสไม่ออกจะถูกข้ามและฟ้องชื่อไว้ท้ายข้อความ — ดีกว่าเดาแล้วยัดผิดยูนิต
 */
export async function syncProductSheets(): Promise<JobResult> {
  if (!googleConfigured()) return jobResult('ข้าม: ยังไม่ได้ตั้ง GOOGLE_SA_KEY', { skipped: 'ไม่มี GOOGLE_SA_KEY' });
  const folder = productFolderId_();

  const files = await driveListSheets(folder);
  if (!files.length) throw new Error(`ไม่พบไฟล์ในโฟลเดอร์ ${folder} — บัญชีระบบอาจถูกถอดสิทธิ์`);

  const dailyRows: any[] = [];
  const comRows: any[] = [];
  const skipped: string[] = [];
  const problems: string[] = [];
  // คำนวณครั้งเดียว — ใช้ทั้งตอนกรองแถวอนาคตและตอนลบ ถ้าคิดใหม่ตอนลบแล้วคร่อมเที่ยงคืนจะลบของที่เพิ่งเขียน
  const todayStr = fmtDateBkk(new Date());
  // ตัวเลขจากแถว "รวม" รายเดือนของแต่ละยูนิต — ตรงกับที่ทีมเห็นในชีทเป๊ะ (การ์ดแจ้งเตือนใช้)
  const monthTotals: Record<string, Record<string, any>> = {};
  const now = new Date().toISOString();

  for (const f of files) {
    const u = unitFromTitle(f.name);
    if (!u) { skipped.push(f.name); continue; }
    // 2 แท็บ 1 คำขอ — ประหยัดโควตา Sheets API
    const batch = await sheetValuesBatch(f.id, [`'สรุปยอดขาย'!A1:BZ700`, `'Com:Admin'!A1:AZ700`]);
    const salesGrid = batch[`'สรุปยอดขาย'!A1:BZ700`] || [];
    const comGrid = batch[`'Com:Admin'!A1:AZ700`] || [];

    // ชีทมีแถวสูตรล่วงหน้าทั้งเดือน — วันอนาคตเป็นค่าขยะ (หักต้นทุน/Fixcost แล้วแต่ยอดยังไม่เกิด)
    // เคยหลุดเข้า DB ทำแจ้งเตือนขาดทุนเพี้ยน (เคส U3 2026-08-07) — ตัดทิ้งตั้งแต่ตรงนี้
    const daily = parseSalesSummary(salesGrid).filter((d) => d.date <= todayStr);
    if (!daily.length) problems.push(`${u}: ไม่เจอข้อมูลในแท็บ สรุปยอดขาย`);
    parseMonthTotals(salesGrid).forEach((t) => {
      (monthTotals[u] = monthTotals[u] || {})[t.month] = {
        sales: t.sales, orders: t.orders, ads: t.ads, profit: t.profit, margin: t.margin,
      };
    });
    daily.forEach((d) => dailyRows.push({
      key: `${u}|${d.date}`, u, date: d.date, file_id: f.id,
      sales: d.sales, orders: d.orders, ads: d.ads, profit: d.profit, margin: d.margin,
      updated_at: now,
    }));

    parseCommission(comGrid).forEach((c) => comRows.push({
      key: `${u}|${c.month}|${c.admin}`, u, month: c.month, admin: c.admin,
      real_name: c.realName,
      sales: c.sales, returns: c.returns, cancel: c.cancel, remaining: c.remaining,
      com: c.com, com_sub: c.comSub, com_head: c.comHead, close_rate: c.closeRate,
      updated_at: now,
    }));
  }

  if (dailyRows.length) {
    await upsertRows('unit_daily', dailyRows, 'key');
    // ล้างแถววันอนาคตที่เคยหลุดเข้ามาก่อนมีตัวกรอง (upsert ไม่ลบของเก่าให้)
    // ทำเฉพาะรอบที่อ่านชีทได้จริง — ถ้า Drive ล่มแล้วยังลบ จะเสียข้อมูลฟรีๆ
    await supabase.from('unit_daily').delete().gt('date', todayStr);
  }
  await setState('unit_month_totals', JSON.stringify({ updatedAt: now, units: monthTotals }));
  // ค่าคอมใช้ replace ทั้งตาราง — parser เปลี่ยนที่มา (ตารางประเมิน) แล้ว แถวชุดเก่าที่ key
  // ไม่ตรงกับรอบใหม่จะค้างเป็นข้อมูลผีถ้า upsert เฉยๆ (ตารางนี้ derive จากชีทล้วนๆ ลบสร้างใหม่ได้)
  // ⚠️ เช็คคอลัมน์ใหม่ก่อนลบ — ถ้ายังไม่รัน migration v2 แล้ว replace จะ "ลบสำเร็จ insert พัง"
  // เหลือตารางว่างเปล่าไปจนกว่าจะรัน (ลำดับผิดพลาดที่เจ็บจริง ไม่ใช่แค่ error เฉยๆ)
  if (comRows.length) {
    const probe = await supabase.from('admin_commission').select('remaining').limit(1);
    if (probe.error) {
      return jobResult(
        `product sheets: รายวัน ${dailyRows.length} แถวเข้าแล้ว | ⏳ ค่าคอมข้าม — ` +
        `รอรัน db/migrations/2026-07-31-admin-commission-v2.sql (${probe.error.message.slice(0, 60)})`,
        { skipped: 'ยังไม่ได้รัน migration admin-commission-v2', rowsWritten: dailyRows.length }
      );
    }
    await replaceTable('admin_commission', comRows, 'key');
  }

  const units = new Set(dailyRows.map((r) => r.u));
  let msg = `product sheets: ${units.size} ยูนิต | รายวัน ${dailyRows.length} แถว | ค่าคอม ${comRows.length} แถว`;
  if (skipped.length) msg += ` | อ่านรหัส U ไม่ออก ${skipped.length}: ${skipped.slice(0, 3).join(', ')}`;
  if (problems.length) msg += ` | ⚠️ ${problems.slice(0, 3).join('; ')}`;
  return jobResult(msg, {
    subject: 'ไฟล์', unitsTotal: files.length,
    unitsFailed: skipped.length + problems.length, unitsOk: units.size,
    rowsWritten: dailyRows.length, scope: 'product-sheets',
  });
}

/* ---------------- ชีท KPI กลางของทีม (คะแนน KPI ทุกตำแหน่ง) ---------------- */

/** ชีท KPI — เปลี่ยนได้ผ่าน env เผื่อทีมทำชีทปีใหม่ */
const KPI_SHEET_ID = process.env.KPI_SHEET_ID || '1J_sTV9obDUXrYuQzPK7bCyz4ZC6Fygjc8cLZrYNtgK0';
const KPI_SHEET_YEAR = 2026; // ชีทนี้คือ KPI ปี 2026 — ปีหน้าทีมสร้างชีทใหม่ค่อยอัปเดต
/** ราคาเซ็ต + เป้าเปอร์บิลรายยูนิต (N=Unit, O=ราคาเซ็ต, P=เปอร์บิล) — ใช้ระบายสีเปอร์บิลหน้า Sales */
const KPI_DATA_RANGE = process.env.KPI_DATA_RANGE || `'data'!N1:P60`;

/**
 * ดึงคะแนน KPI รายคนรายเดือน (แอดมิน/รองหัวหน้า/หัวหน้า + สรุปปี) จากชีท KPI ของทีม
 * เก็บเป็น JSON ก้อนเดียวใน sync_state 'kpi_scores' — ไม่ต้องรัน migration
 * เราไม่คำนวณคะแนนเอง (สูตรอยู่ในชีท) — อ่านผลมาแสดงอย่างเดียว ดู lib/kpisheet.ts
 */
export async function syncKpiSheet(): Promise<JobResult> {
  if (!googleConfigured()) return jobResult('ข้าม: ยังไม่ได้ตั้ง GOOGLE_SA_KEY', { skipped: 'ไม่มี GOOGLE_SA_KEY' });
  const ranges = [
    `'KPI ADMIN/month'!A1:HH300`,
    `'KPI รอง ADMIN/month'!A1:HH100`,
    `'KPI หัวหน้า ADMIN/month'!A1:DZ60`,
    `'KPI ADMIN/year'!A1:AB300`,
    `'เป้ายอดขาย'!A1:P40`,
    `'0.ข้อมูล'!A1:B60`,
  ];
  const batch = await sheetValuesBatch(KPI_SHEET_ID, ranges);
  const admin = parseKpiAdminMonth(batch[ranges[0]] || []);
  const sub = parseKpiSubMonth(batch[ranges[1]] || []);
  const head = parseKpiHeadMonth(batch[ranges[2]] || []);
  const year = parseKpiAdminYear(batch[ranges[3]] || []);

  // เป้ายอดขายรายเดือน×ยูนิต (คอลัมน์ C..N = ม.ค...ธ.ค., '-' = ไม่ตั้งเป้า)
  const targets: Record<string, number[]> = {};
  for (const row of batch[ranges[4]] || []) {
    const m = String(row[1] || '').toUpperCase().match(/^(UN?\d{1,3})\b/);
    if (!m) continue;
    const arr: number[] = [];
    for (let i = 0; i < 12; i++) {
      const n = Number(String(row[2 + i] ?? '').replace(/,/g, ''));
      arr.push(isFinite(n) && n > 0 ? n : 0);
    }
    // ยูนิตซ้ำ (เช่น U4 สองแถว = สินค้าคนละตัวในยูนิตเดียว) → รวมเป้าเข้าด้วยกัน
    const prev = targets[m[1]];
    targets[m[1]] = prev ? prev.map((v, i) => v + arr[i]) : arr;
  }

  // สินค้าเทส/สถานะยูนิต จากแท็บ 0.ข้อมูล — "U7 : ครีมรกแกะ ❌" = เทสแล้วไม่ติด, ✅ = ติด, ไม่มีเครื่องหมาย = ยังไม่ตัดสิน
  const testProducts: Array<{ u: string; name: string; ok: boolean | null }> = [];
  for (const row of batch[ranges[5]] || []) {
    const s = String(row[0] || '').trim();
    const m = s.toUpperCase().match(/^(UN?\d{1,3})\s*:/);
    if (!m) continue;
    const name = s.replace(/^[^:]*:\s*/, '').replace(/[✅❌]/g, '').trim();
    const ok = s.includes('✅') ? true : s.includes('❌') ? false : null;
    testProducts.push({ u: m[1], name, ok });
  }

  const months = Object.keys(admin).map(Number).sort((a, b) => a - b);
  // อ่านไม่เจอเลย = โครงชีทเปลี่ยน — ต้องฟ้องเป็นงานล้ม ไม่ใช่ผ่านพร้อมข้อความเตือนที่ไม่มีใครอ่าน
  if (!months.length) throw new Error('อ่านชีท KPI ไม่เจอข้อมูลเลย — โครงชีทอาจเปลี่ยน (ดู lib/kpisheet.ts)');

  // เป้าเปอร์บิลรายยูนิต จากแท็บ data — ทีมกำหนดตามราคาเซ็ต (แท็บ ตัวชี้วัด: 390 → ฿500, 490 → ฿600)
  // อ่านคอลัมน์เปอร์บิลตรงๆ ไม่คำนวณจากราคาเอง: ทีมเปลี่ยนเกณฑ์ในชีทเมื่อไหร่ หน้าเว็บตามทันที
  // ⚠️ อ่านแยกจาก batch ข้างบนโดยตั้งใจ: Google batchGet ล้มทั้งคำขอถ้ามีแท็บเดียวหาย (400 Unable to parse range)
  //    ถ้ารวมไว้ด้วยกัน ทีมเปลี่ยนชื่อแท็บ data ครั้งเดียว = คะแนน KPI + เป้ายอดขายหยุดอัปเดตทั้งหมด
  const perBill: Record<string, number> = {};
  const setPrice: Record<string, number> = {};
  let dataTabError = '';
  try {
    for (const row of await sheetValues(KPI_SHEET_ID, KPI_DATA_RANGE)) {
      const m = String(row[0] || '').trim().toUpperCase().match(/^(UN?\d{1,3})\b/);
      if (!m || perBill[m[1]]) continue;   // แถวหัวตาราง "Unit" ไม่ตรง regex / ยูนิตซ้ำ = ยึดแถวแรกที่มีเป้า
      const pb = Number(String(row[2] ?? '').replace(/,/g, ''));
      if (!(isFinite(pb) && pb > 0)) continue;
      perBill[m[1]] = pb;
      const price = Number(String(row[1] ?? '').replace(/,/g, ''));
      if (isFinite(price) && price > 0) setPrice[m[1]] = price;
    }
  } catch (e: any) {
    dataTabError = String((e && e.message) || e);
  }

  await setState('kpi_scores', JSON.stringify({
    year: KPI_SHEET_YEAR, sheetId: KPI_SHEET_ID,
    admin, sub, head, adminYear: year, targets, testProducts,
    updatedAt: new Date().toISOString(),
  }));

  // ก้อนเล็กแยกให้หน้า Sales (รีเฟรชเองทุก 75 วิ) — อ่าน kpi_scores ทั้งก้อนทุกรอบจะเผา egress
  // แท็บ data อ่านไม่ได้/ว่าง (ทีมเปลี่ยนชื่อแท็บ ย้ายคอลัมน์) → คงเป้าเปอร์บิลเดิมไว้ สีจะได้ไม่หายทั้งตาราง
  // แล้วโยน error ให้งานขึ้นว่าล้ม — ข้อความเตือนในงานที่ "ผ่าน" ไม่มีใครอ่าน
  let perBillOut = perBill;
  let setPriceOut = setPrice;
  let writeGoals = true;
  const perBillMissing = !Object.keys(perBill).length;
  if (perBillMissing) {
    // อ่านตรงพร้อมเช็ค error — getState กลืน error เป็น '' ซึ่งจะทำให้เขียน perBill ว่างทับของเดิม
    const { data: prevRow, error: prevErr } = await supabase
      .from('sync_state').select('value').eq('key', 'unit_goals').maybeSingle();
    let prev: any = null;
    if (!prevErr) {
      try { prev = prevRow && prevRow.value ? JSON.parse(String(prevRow.value)) : {}; } catch { prev = null; }
    }
    if (prev) {
      perBillOut = prev.perBill || {};
      setPriceOut = prev.setPrice || {};
    } else {
      writeGoals = false;   // อ่านค่าเดิมไม่ได้ = ไม่เขียนทับเลย เป้ายอดค้างรอบก่อน 1 ชม. ดีกว่าสีหายทั้งตาราง
    }
  }
  if (writeGoals) {
    await setState('unit_goals', JSON.stringify({
      year: KPI_SHEET_YEAR, sheetId: KPI_SHEET_ID, targets, perBill: perBillOut, setPrice: setPriceOut,
      updatedAt: new Date().toISOString(),
    }));
  }
  if (perBillMissing) {
    throw new Error(`อ่านเป้าเปอร์บิลจากชีท KPI ${KPI_DATA_RANGE} ไม่ได้ ` +
      `(${dataTabError || 'ไม่เจอแถวยูนิตที่มีเปอร์บิล — คาดว่าคอลัมน์ N=Unit O=ราคาเซ็ต P=เปอร์บิล'}) — ` +
      (writeGoals
        ? `ใช้เป้าเปอร์บิลเดิม ${Object.keys(perBillOut).length} ยูนิต เป้ายอดขายอัปเดตแล้ว`
        : 'อ่านเป้าเดิมจากฐานข้อมูลไม่ได้ จึงไม่เขียนทับเป้า') +
      ' • คะแนน KPI บันทึกแล้วตามปกติ');
  }
  const last = months[months.length - 1];
  const msg = `KPI sheet: แอดมิน ${months.length} เดือน (ล่าสุดเดือน ${last}: ${(admin[last] || []).length} แถว) | ` +
    `รอง ${(sub[last] || []).length} แถว | หัวหน้า ${(head[last] || []).length} คน | สรุปปี ${year.length} คน | ` +
    `เป้ายอด ${Object.keys(targets).length} ยูนิต | เป้าเปอร์บิล ${Object.keys(perBill).length} ยูนิต`;
  return jobResult(msg, { rowsWritten: (admin[last] || []).length });
}

/* ---------------- ทะเบียนแอดมิน (ชีท "ยันยอดแอดมิน" แท็บ Data) ---------------- */

/** ชีทยันยอดแอดมิน — เปลี่ยนได้ผ่าน env เผื่อทีมย้ายไฟล์ */
const ROSTER_SHEET_ID = process.env.ROSTER_SHEET_ID || '1ZQJ1tskuG9-PzVVvydDXNgTQXLVxPwFlIiV6cdyllxo';
const ROSTER_RANGE = `'Data'!A1:D200`;

const rosterNorm_ = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * ตั้งชื่อเล่นแอดมิน + ปิดคนที่ลาออก ตามชีททะเบียนของทีม
 *
 * ทำไมต้อง sync ไม่ใช่ seed มือ: ชื่อ Facebook ในชีทคือกุญแจจับคู่ ซึ่งทีม "ส่งต่อบัญชีเฟส"
 * ให้คนใหม่ได้ตลอด ถ้าเขียนเฉพาะช่องที่ว่าง (แบบสคริปต์ seed เดิม) ชื่อเก่าจะค้างผิดถาวร
 * — จึงเขียนทับเสมอเมื่อชีทกับ DB ไม่ตรง
 *
 * ทำไมไม่เปิด enabled=true ให้คนที่ไม่ได้ลาออก: หัวหน้าปิดแอดมินเองได้จากหน้า Admin Management
 * ด้วยเหตุผลอื่น (ลาคลอด/พักงาน) งานนี้จึงปิดได้อย่างเดียว ไม่เปิดคืนทับการตัดสินใจของคน
 */
export async function syncRosterSheet(): Promise<JobResult> {
  if (!googleConfigured()) return jobResult('ข้าม: ยังไม่ได้ตั้ง GOOGLE_SA_KEY', { skipped: 'ไม่มี GOOGLE_SA_KEY' });

  let grid: string[][];
  try {
    const batch = await sheetValuesBatch(ROSTER_SHEET_ID, [ROSTER_RANGE]);
    grid = batch[ROSTER_RANGE] || [];
  } catch (e: any) {
    const msg = String(e?.message || e);
    // 403 = ยังไม่ได้แชร์ชีทให้บัญชีระบบ — เป็นงานของคน ไม่ใช่บั๊ก รันซ้ำกี่รอบก็เหมือนเดิม
    if (/permission|403|404/i.test(msg)) {
      return jobResult(`ข้าม: อ่านชีทยันยอดแอดมินไม่ได้ — แชร์ไฟล์ให้อีเมลบัญชีระบบ (สิทธิ์ Viewer) ก่อน`,
        { skipped: 'ยังไม่ได้แชร์ชีทให้ service account' });
    }
    throw e;
  }

  const rows = parseRosterData(grid);
  if (!rows.length) throw new Error('อ่านชีทยันยอดแอดมินไม่เจอข้อมูลเลย — โครงแท็บ Data อาจเปลี่ยน (ดู lib/rostersheet.ts)');

  const res = await applyRosterRows(rows);
  let msg = `roster sheet: ชีท ${rows.length} แถว | ตั้งชื่อเล่น ${res.renamed} | ปิดคนที่ออก ${res.disabled}`;
  if (res.unmatched.length) {
    // จับคู่ไม่ได้ = ชื่อเฟสในชีทไม่ตรงกับที่ Pancake เห็น (เปลี่ยนชื่อ/พิมพ์ผิด) — ต้องมีคนไปแก้ชีท
    msg += ` | ⚠️ จับคู่ชื่อเฟสไม่ได้ ${res.unmatched.length}: ` +
      res.unmatched.slice(0, 3).map((r) => `${r.nick}(${r.fbRaw})`).join(', ');
  }
  return jobResult(msg, {
    subject: 'คน', unitsTotal: rows.length, unitsOk: rows.length - res.unmatched.length,
    unitsFailed: res.unmatched.length, rowsWritten: res.written, scope: 'roster-sheet',
  });
}

/**
 * เขียนทะเบียนลง admin_settings — แยกออกมาให้สคริปต์มือ (scripts/setup/seed-nicknames.ts)
 * ใช้ตัวเดียวกับงาน sync ได้ ตอนที่ชีทยังไม่ถูกแชร์ให้บัญชีระบบและต้องกรอกจากไฟล์ส่งออกไปก่อน
 */
export async function applyRosterRows(rows: RosterRow[], dryRun = false): Promise<{
  renamed: number; disabled: number; written: number;
  unmatched: RosterRow[];
  changes: Array<{ uid: string; fb: string; from: string; to: string; off: boolean; why: string }>;
}> {
  const { data: admins, error: aErr } = await supabase.from('admins').select('user_id,name,pos_user_id');
  if (aErr) throw new Error('อ่าน admins ไม่สำเร็จ: ' + aErr.message);
  const { data: settings, error: sErr } = await supabase.from('admin_settings')
    .select('user_id,nickname,enabled,pos_user_id,snap_name');
  if (sErr) throw new Error('อ่าน admin_settings ไม่สำเร็จ: ' + sErr.message);

  // ชื่อเดียวกันมีได้หลาย user_id (บัญชีซ้ำใน Pancake) — เก็บทุกตัวแล้วตั้งชื่อให้ครบ
  const byName: Record<string, string[]> = {};
  (admins || []).forEach((a: any) => {
    const k = rosterNorm_(a.name);
    if (k) (byName[k] = byName[k] || []).push(String(a.user_id));
  });
  const nameOf: Record<string, string> = {};
  const posOf: Record<string, string> = {};
  (admins || []).forEach((a: any) => {
    nameOf[String(a.user_id)] = String(a.name || '');
    posOf[String(a.user_id)] = String(a.pos_user_id || '');
  });
  const cur: Record<string, { nickname: string; enabled: boolean; pos_user_id: string; snap_name: string }> = {};
  (settings || []).forEach((x: any) => {
    cur[String(x.user_id)] = {
      nickname: String(x.nickname || ''), enabled: x.enabled !== false,
      pos_user_id: String(x.pos_user_id || ''), snap_name: String(x.snap_name || ''),
    };
  });

  /**
   * แถวที่จะ upsert ต้องมี "คีย์ครบชุดเท่ากันทุกแถว" เสมอ
   *
   * เจ็บมาแล้ว 2026-08-19: ส่งก้อนที่บางแถวมี enabled บางแถวไม่มี → PostgREST เอา union ของคีย์
   * ทั้งก้อนไปสร้าง statement เดียว แถวที่ไม่ได้ส่งคอลัมน์นั้นเลยได้ NULL ทับของเดิม
   * (แอดมิน 9 คนมี enabled = NULL อยู่บน prod จนต้องมาไล่ซ่อม)
   * จึงตั้งค่าเริ่มจาก "ค่าปัจจุบันใน DB" ทุกคอลัมน์ก่อน แล้วค่อยทับเฉพาะที่ต้องเปลี่ยน
   */
  const seed = (uid: string) => {
    const c = cur[uid];
    return {
      user_id: uid,
      nickname: c ? c.nickname : '',
      enabled: c ? c.enabled : true,
      // snapshot กัน "seller ผี": ยอดเก่าของคนที่ปิดไปแล้วยังโผล่เป็นแถวใหม่ได้ถ้าไม่มีคู่นี้
      pos_user_id: (c && c.pos_user_id) || posOf[uid] || '',
      snap_name: (c && c.snap_name) || nameOf[uid] || '',
    };
  };

  const patch: Record<string, any> = {};   // user_id → แถวที่จะ upsert (รวมหลายเหตุผลไว้แถวเดียว)
  const changes: Array<{ uid: string; fb: string; from: string; to: string; off: boolean; why: string }> = [];
  const unmatched: RosterRow[] = [];
  let renamed = 0, disabled = 0;
  for (const r of rows) {
    // ลองชื่อดิบก่อน (เผื่อชื่อเฟสจริงมีวงเล็บ) แล้วค่อยลองแบบตัดหมายเหตุท้ายชื่อ
    const ids = byName[rosterNorm_(r.fbRaw)] || byName[rosterNorm_(r.fb)] || [];
    if (!ids.length) { unmatched.push(r); continue; }
    for (const uid of ids) {
      const c = cur[uid];
      const nickChanged = !c || rosterNorm_(c.nickname) !== rosterNorm_(r.nick);
      const turnOff = r.left && (!c || c.enabled);
      // ปิดไว้อยู่แล้วแต่ยังไม่มี snapshot (ปิดก่อนที่โค้ดจะเขียนคู่นี้) — เติมย้อนหลังให้ด้วย
      const needSnap = r.left && c && !c.enabled && !c.pos_user_id && !!posOf[uid];
      if (nickChanged) { (patch[uid] = patch[uid] || seed(uid)).nickname = r.nick; renamed++; }
      if (turnOff || needSnap) {
        const row = (patch[uid] = patch[uid] || seed(uid));
        row.enabled = false;
        // ตอนปิดต้องมี snapshot แน่นอน — คนที่ออกแล้วยอดเก่ายังไหลเข้ามาได้อีกหลายวัน
        row.pos_user_id = row.pos_user_id || posOf[uid] || '';
        row.snap_name = row.snap_name || nameOf[uid] || '';
        if (turnOff) disabled++;
      }
      if (nickChanged || turnOff || needSnap) {
        changes.push({
          uid, fb: nameOf[uid] || r.fbRaw, from: (c && c.nickname) || '(ไม่มี)', to: r.nick, off: turnOff,
          why: turnOff ? 'ปิดใช้งาน: ลาออก' : nickChanged ? 'ตั้งชื่อเล่นตามชีท' : 'เติม snapshot ของคนที่ปิดไปแล้ว',
        });
      }
    }
  }

  const toWrite = Object.keys(patch).map((uid) => ({ ...patch[uid], updated_at: new Date().toISOString() }));
  if (toWrite.length && !dryRun) {
    const { error } = await supabase.from('admin_settings').upsert(toWrite, { onConflict: 'user_id' });
    if (error) throw new Error('เขียน admin_settings ไม่สำเร็จ: ' + error.message);
  }
  return { renamed, disabled, written: dryRun ? 0 : toWrite.length, unmatched, changes };
}

/* ---------------- RETURNS (สินค้าตีกลับ — จาก Google Sheets ของทีม) ---------------- */

/** โฟลเดอร์ "สรุปตีกลับ PN 2569" — ทีมย้ายไฟล์รายเดือนมารวมไว้ที่นี่ (เปลี่ยนได้ผ่าน env) */
const RETURNS_FOLDER = process.env.RETURNS_FOLDER_ID || '1-TRsabuDqS6x9KynI7niTncbCqwMh1Pd';

/** 'd/m/yyyy' (รูปแบบที่ชีทใช้) → 'YYYY-MM-DD' — คืน null ถ้าอ่านไม่ออก */
function parseSheetDate_(s: unknown): string | null {
  const t = String(s || '').trim();
  if (!t) return null;
  const m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) {
    const [, d, mo, y] = m;
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  const iso = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return iso ? iso[0] : null;
}

function sheetNum_(s: unknown): number {
  const n = Number(String(s || '').replace(/,/g, '').trim());
  return isFinite(n) ? n : 0;
}

/**
 * ดึงสินค้าตีกลับจากชีทรายเดือนทั้งโฟลเดอร์ ลงตาราง `returns`
 *
 * โครงตารางในชีท: หัวตารางคือแถวที่มีทั้ง "วันที่สั่งซื้อ" และ "พนักงาน"
 * คอลัมน์ถัดจากนั้น: เลขพัสดุขาออก | ลูกค้า | เบอร์โทร | วันที่รับตีกลับ | เลขพัสดุขากลับ |
 *                    ชื่อสินค้า | ราคา | จำนวนชิ้น | พนักงาน | เดือนที่รับตีกลับ
 * ตำแหน่งคอลัมน์อ่านจากหัวตารางจริง ไม่ fix index — ทีมแทรกคอลัมน์เพิ่มได้โดยไม่พัง
 *
 * ⚠️ บางไฟล์มีแท็บที่เนื้อหาซ้ำกันเป๊ะ (ก๊อปไว้ให้ฝ่ายแพ็ค) จึงตัดซ้ำด้วยลายนิ้วมือของแถว
 * ไม่งั้นยอดตีกลับจะเบิ้ลเป็นสองเท่าแบบเงียบๆ
 */
export async function syncReturns(): Promise<JobResult> {
  if (!googleConfigured()) return jobResult('ข้าม: ยังไม่ได้ตั้ง GOOGLE_SA_KEY', { skipped: 'ไม่มี GOOGLE_SA_KEY' });
  const files = await driveListSheets(RETURNS_FOLDER);
  if (!files.length) throw new Error(`ไม่พบไฟล์ในโฟลเดอร์ ${RETURNS_FOLDER} — บัญชีระบบอาจถูกถอดสิทธิ์`);

  let total = 0;
  const parts: string[] = [];
  for (const f of files) {
    const tabs = await sheetTabs(f.id);
    const ranges = tabs.map((t) => `'${t.replace(/'/g, "''")}'!A1:R2000`);
    const batch = await sheetValuesBatch(f.id, ranges);

    const rows: any[] = [];
    const seen = new Set<string>();
    let rowNo = 0;
    for (const rangeKey of Object.keys(batch)) {
      const grid = batch[rangeKey];
      // หาแถวหัวตาราง
      let head = -1;
      const idx: Record<string, number> = {};
      for (let i = 0; i < grid.length && head < 0; i++) {
        const cells = grid[i].map((c) => String(c || '').trim());
        if (cells.indexOf('วันที่สั่งซื้อ') >= 0 && cells.indexOf('พนักงาน') >= 0) {
          head = i;
          cells.forEach((c, j) => { if (c && idx[c] === undefined) idx[c] = j; });
        }
      }
      if (head < 0) continue;

      const at = (r: string[], name: string) => {
        const j = idx[name];
        return j === undefined ? '' : String(r[j] || '').trim();
      };
      let blanks = 0;
      for (let i = head + 1; i < grid.length; i++) {
        const r = grid[i];
        const orderDate = parseSheetDate_(at(r, 'วันที่สั่งซื้อ'));
        const staff = at(r, 'พนักงาน');
        if (!orderDate || !staff) {
          if (++blanks > 30) break;   // เจอช่องว่างยาว = จบตาราง (เว้นบรรทัดคั่นกลางมีบ้าง)
          continue;
        }
        blanks = 0;
        const product = at(r, 'ชื่อสินค้า');
        const price = sheetNum_(at(r, 'ราคา'));
        const shipTracking = at(r, 'เลขพัสดุขาออก');
        // ลายนิ้วมือกันแท็บซ้ำ — ออเดอร์เดียวกันของพนักงานคนเดียวกัน สินค้าเดียวกัน ราคาเดียวกัน
        const fp = [orderDate, shipTracking, product, staff, price].join('|');
        if (seen.has(fp)) continue;
        seen.add(fp);

        const returnDate = parseSheetDate_(at(r, 'วันที่รับตีกลับ'));
        rows.push({
          key: `${f.id}#${++rowNo}`,
          file_id: f.id,
          month: (returnDate || orderDate).slice(0, 7),
          order_date: orderDate,
          ship_tracking: shipTracking,
          customer: at(r, 'ลูกค้า'),
          phone: at(r, 'เบอร์โทร'),
          return_date: returnDate,
          return_tracking: at(r, 'เลขพัสดุขากลับ'),
          product,
          price,
          qty: sheetNum_(at(r, 'จำนวนชิ้น')) || 1,
          staff,
          is_crm: /^crm/i.test(staff),
          updated_at: new Date().toISOString(),
        });
      }
    }

    // ลบของไฟล์นี้ทิ้งก่อนใส่ใหม่ — ทีมแทรก/ลบแถวกลางตารางได้ การ upsert อย่างเดียวจะเหลือขยะค้าง
    const { error: delErr } = await supabase.from('returns').delete().eq('file_id', f.id);
    if (delErr) throw new Error(`ลบ returns ของ ${f.name} ไม่สำเร็จ: ${delErr.message}`);
    if (rows.length) await upsertRows('returns', rows, 'key');
    total += rows.length;
    parts.push(`${f.name.replace(/^📦สรุปตีกลับ\s*/, '').trim()}=${rows.length}`);
  }
  return jobResult(`returns: ${total} ใบ จาก ${files.length} ไฟล์ (${parts.join(', ')})`, {
    subject: 'ไฟล์', unitsTotal: files.length, unitsOk: files.length, unitsFailed: 0,
    rowsWritten: total, scope: 'returns',
  });
}

/* ---------------- PAGES ---------------- */

/**
 * ค้นเพจทั้งหมดจาก Pancake → upsert ตาราง `pages` + ออก page_access_token ให้เพจที่ยังไม่มี
 *
 * ⚠️ เดิมงานนี้อยู่แค่ใน scripts/setup/discover-pages.ts ที่ "รันมือครั้งเดียวตอน setup"
 * เพจที่เปิดใหม่หลังจากนั้นจึงไม่เคยเข้าตาราง pages เลย → ออเดอร์ของเพจพวกนั้นไม่มีชื่อ ไม่มียูนิต
 * และไม่ถูกดึงสถิติแชท (ตรวจ 2026-07-29 พบ 12 page_id มียอดขายจริงรวม ~฿134k/90 วัน แต่ไม่มีในตาราง)
 * จึงย้ายมาเป็นงานรายวัน — ทีมเปิดเพจใหม่แล้วระบบเห็นเองภายใน 1 วัน ไม่ต้องเรียกให้ใครรันมือ
 *
 * ไม่แตะคอลัมน์ในโพสต์อื่น (เช่น in_pos_shop) — upsert ของ PostgREST อัปเดตเฉพาะคอลัมน์ที่ส่งไป
 */
export async function syncPages(): Promise<JobResult> {
  requireCredentials();
  const pages = await pagesListPages();
  if (!pages.length) throw new Error('ไม่พบเพจเลย — เช็คว่า PANCAKE_ACCESS_TOKEN ยังไม่หมดอายุ (~90 วัน)');

  const { data: existTok } = await supabase.from('page_tokens').select('page_id');
  const have = new Set((existTok || []).map((t: any) => String(t.page_id)));
  const { data: existPages } = await supabase.from('pages').select('page_id');
  const known = new Set((existPages || []).map((p: any) => String(p.page_id)));

  const rows = pages.map((p: any) => ({
    page_id: String(p.id),
    name: p.name || '',
    platform: String(p.platform || 'facebook').toLowerCase(),
    has_token: have.has(String(p.id)),
    updated_at: new Date().toISOString(),
  }));
  // pages ต้องมีก่อน page_tokens (FK อ้างอยู่)
  const { error: pErr } = await supabase.from('pages').upsert(rows, { onConflict: 'page_id' });
  if (pErr) throw new Error(`บันทึก pages ล้มเหลว: ${pErr.message}`);

  // ออก token ให้เฉพาะเพจใหม่ (เพจเก่ามี token อยู่แล้ว — ยิงซ้ำทุกวันเปลืองและเสี่ยงโดน rate limit)
  const fresh = pages.filter((p: any) => !have.has(String(p.id)));
  const tokRows: any[] = [];
  const fail: string[] = [];
  for (const p of fresh) {
    try {
      const tok = await pagesGenerateToken(String(p.id));
      tokRows.push({ page_id: String(p.id), token: tok, updated_at: new Date().toISOString() });
      await sleep(300);
    } catch { fail.push(p.name || String(p.id)); }
  }
  if (tokRows.length) {
    const { error: tErr } = await supabase.from('page_tokens').upsert(tokRows, { onConflict: 'page_id' });
    if (tErr) throw new Error(`บันทึก page_tokens ล้มเหลว: ${tErr.message}`);
    await supabase.from('pages').upsert(
      tokRows.map((t) => ({ page_id: t.page_id, has_token: true, updated_at: t.updated_at })),
      { onConflict: 'page_id' }
    );
  }
  const added = pages.filter((p: any) => !known.has(String(p.id))).length;
  const msg = `pages: ${pages.length} เพจ (ใหม่ ${added}, ออก token ${tokRows.length}` +
    (fail.length ? `, ออกไม่ได้ ${fail.length}: ${fail.slice(0, 5).join(', ')}` : '') + ')';
  // unitsFailed นับเฉพาะเพจใหม่ที่ออก token ไม่ได้ — เพจเก่าไม่ได้ถูกแตะในรอบนี้
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: fail.length,
    unitsOk: pages.length - fail.length, rowsWritten: pages.length,
  });
}

/* ---------------- ORDERS ---------------- */

/** งานประจำ: ออเดอร์ที่อัปเดตใน 48 ชม.ล่าสุด */
export async function syncOrders(): Promise<JobResult> {
  requireCredentials();
  const since = new Date(Date.now() - 48 * 3600 * 1000);
  const until = new Date(Date.now() + 3600 * 1000);
  // เพดาน 120 หน้า = 12,000 ออเดอร์/48 ชม. — ทีมทำ ~2,800/วัน จึงเหลือที่เผื่ออีกเท่าตัว
  // เดิมตั้งไว้ 30 หน้า (3,000 ใบ) ซึ่ง "ชนพอดี" ทุกรอบ = ออเดอร์หายเงียบทุก 15 นาที
  const raw = await posFetchOrders(since, until, 120);
  const map = await platformByPage();
  const rows = raw.map((o) => mapOrder(o, map));
  const n = await upsertRows('orders', rows, 'id');
  // หน้าต่าง 48 ชม.เลื่อนตลอด — จำนวนออเดอร์ควรใกล้เคียงรอบก่อน ตกครึ่ง = ต้นทางตัดข้อมูล
  return jobResult(`orders: ${raw.length} รายการ (upsert ${n})`, { rowsWritten: n, scope: 'orders|48h' });
}

/**
 * "ยอดเรียลไทม์": เฉพาะออเดอร์ที่ขยับใน N นาทีล่าสุด — เบาพอให้ยิงได้ทุก 1 นาที
 *
 * ต่างจาก syncOrders ตรงที่ตัวนั้นกวาดย้อน 48 ชม. (สูงสุด 120 หน้า ~30 วิ) ซึ่งหนักเกินรอบ 1 นาที
 * ตัวนี้ทีมทำ ~2,800 ใบ/วัน = ~40 ใบ/20 นาที → 1 หน้าเกือบทุกครั้ง จบใน ~2-3 วิ
 *
 * หน้าต่างกว้าง 20 นาที (ไม่ใช่ 1 นาทีตามคาบ) เพื่อให้รอบที่พลาด/ดีเลย์ 19 ครั้งติดยังไม่เกิดรู
 * — ถึงพลาดยาวกว่านั้น รอบ fast ทุก 15 นาที (48 ชม.) ก็ยังตามเก็บให้อยู่ดี
 */
export async function syncOrdersDelta(minutes = 20): Promise<string> {
  requireCredentials();
  const since = new Date(Date.now() - Math.max(1, minutes) * 60 * 1000);
  const until = new Date(Date.now() + 60 * 1000);
  const raw = await posFetchOrders(since, until, 20);
  const map = await platformByPage();
  const rows = raw.map((o) => mapOrder(o, map));
  const n = await upsertRows('orders', rows, 'id');
  return `delta ${minutes} นาที: ${raw.length} รายการ (upsert ${n})`;
}

/**
 * Backfill ออเดอร์ย้อนหลัง (GitHub Actions ไม่มีลิมิต 6 นาที → ทำรวดเดียวได้เลย)
 * slice ทีละ 2 วัน + เพดาน 120 หน้า (12,000 ออเดอร์/slice) — ทีมทำ ~2,800/วัน
 * ⚠️ ห้ามกลับไปใช้ slice 7 วัน + 50 หน้า (5,000 cap) — เคยทำข้อมูล 1-4 ก.ค. 2026 หายเงียบๆ มาแล้ว
 */
export async function syncOrdersBackfill(days = 30): Promise<string> {
  requireCredentials();
  const map = await platformByPage();
  let count = 0;
  const failed: string[] = [];
  for (let start = days; start > 0; start -= 2) {
    const since = daysAgo(start);
    const until = start - 2 <= 0 ? new Date(Date.now() + 3600 * 1000) : daysAgo(start - 2);
    const label = since.toISOString().slice(0, 10);

    // เน็ตสะดุดครั้งเดียว (fetch failed) ไม่ควรทิ้งงานที่ทำมาแล้ว 10-20 นาที — ลองซ้ำ 3 ครั้ง
    // ถอยเวลาเพิ่มขึ้นเรื่อยๆ แล้วค่อยข้ามไป slice ถัดไป (เก็บชื่อไว้ฟ้องตอนจบ ไม่เงียบ)
    let raw: any[] | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { raw = await posFetchOrders(since, until, 120); break; }
      catch (e: any) {
        if (attempt === 3) { failed.push(label); break; }
        await sleep(attempt * 10000);
      }
    }
    if (!raw) continue;

    if (raw.length >= 12000) {
      // ชนเพดาน = มีข้อมูลถูกตัดแน่นอน — ฟ้องดังๆ ดีกว่าเงียบ
      throw new Error(`backfill slice ${label} ชนเพดาน 12,000 ออเดอร์ — ลด slice ให้เล็กลง`);
    }
    const rows = raw.map((o) => mapOrder(o, map));
    await upsertRows('orders', rows, 'id');
    count += raw.length;
  }
  if (failed.length) {
    throw new Error(`backfill ออเดอร์ ${days} วัน: ได้ ${count} รายการ แต่ ${failed.length} ช่วงล้มเหลว ` +
      `(${failed.join(', ')}) — รันซ้ำเฉพาะช่วงนั้น ข้อมูลยังไม่ครบ`);
  }
  return `backfill ออเดอร์ ${days} วัน: ${count} รายการ`;
}

/* ---------------- ORDERS: ร้านลาว (เงินกีบ) ---------------- */

/**
 * อัตรา "กีบต่อ 1 บาท" จากแหล่งฟรีที่ไม่ต้องใช้กุญแจ (อัปเดตวันละครั้ง) — ตัวแรกล่มใช้ตัวที่สอง
 * ใช้แปลงยอดกีบเป็นบาทเฉพาะตอนคิด ROAS / หลังหักค่าแอด ของยูนิตลาว (ค่าแอด Meta จ่ายเป็นบาท)
 * ไม่ส่งข้อมูลอะไรของเราออกไป — เป็นคำขอ GET เปล่าๆ
 */
async function fetchLakPerThb(): Promise<{ rate: number; source: string } | null> {
  const sources: Array<{ name: string; url: string; pick: (j: any) => number }> = [
    { name: 'open.er-api.com', url: 'https://open.er-api.com/v6/latest/THB',
      pick: (j) => (j && j.result === 'success' && j.rates ? Number(j.rates.LAK) : NaN) },
    { name: 'fawazahmed0/currency-api', url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/thb.json',
      pick: (j) => (j && j.thb ? Number(j.thb.lak) : NaN) },
  ];
  for (const s of sources) {
    try {
      const res = await fetch(s.url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const rate = s.pick(await res.json());
      // กันแหล่งส่งค่าเพี้ยน: ปี 2569 1 บาท ≈ 600-700 กีบ — นอกช่วงกว้างๆ นี้ไม่บันทึก
      if (rate > 200 && rate < 3000) return { rate, source: s.name };
    } catch { /* ลองแหล่งถัดไป */ }
  }
  return null;
}

/** เติมอัตราของ "วันนี้" ลง sync_state ถ้ายังไม่มี (วันละ 1 คำขอ) — วันที่ดึงไม่ได้ หน้าเว็บใช้อัตราวันก่อนหน้า */
async function refreshLakRate(): Promise<string> {
  const today = fmtDateBkk(new Date());
  let doc: any = {};
  try { doc = JSON.parse((await getState(FX_LAK_STATE_KEY)) || '{}'); } catch { doc = {}; }
  const rates: Record<string, number> = (doc && doc.rates) || {};
  if (rates[today]) return `อัตรา ${rates[today]} กีบ/บาท`;
  const got = await fetchLakPerThb();
  if (!got) return 'อัตราแลกเปลี่ยนวันนี้ดึงไม่ได้ (หน้าเว็บใช้อัตราวันก่อนหน้า)';
  rates[today] = Math.round(got.rate * 100) / 100;
  const trimmed: Record<string, number> = {};
  Object.keys(rates).sort().slice(-400).forEach((d) => { trimmed[d] = rates[d]; });   // พอสำหรับเลือกช่วงรายปี
  await setState(FX_LAK_STATE_KEY, JSON.stringify({ rates: trimmed, source: got.source, fetchedAt: new Date().toISOString() }));
  return `อัตราใหม่ ${rates[today]} กีบ/บาท (${got.source})`;
}

let laosShopCache: { id: string; currency: string } | null = null;

/** เลขร้านลาว: ใช้ POS_LAOS_SHOP_ID ถ้าตั้งไว้ ไม่งั้นถามจากกุญแจเอง (เลือกร้านที่สกุลเงิน LAK) */
async function laosShop(): Promise<PosShop & { currency: string }> {
  if (!laosShopCache) {
    if (cfg.posLaosShopId) {
      laosShopCache = { id: cfg.posLaosShopId, currency: '' };   // สกุลเงินยึดจากออเดอร์ (order_currency)
    } else {
      const shops = await posListShops(cfg.posLaosApiKey);
      const pick = shops.find((s) => s.currency.toUpperCase() === 'LAK') || (shops.length === 1 ? shops[0] : null);
      if (!pick) {
        throw new Error(`หาร้านลาวจากกุญแจ POS_LAOS_API_KEY ไม่เจอ (กุญแจเปิดได้ ${shops.length} ร้าน ไม่มีร้านเงินกีบ) — ตั้ง POS_LAOS_SHOP_ID ให้ชัด`);
      }
      laosShopCache = { id: pick.id, currency: pick.currency };
    }
  }
  return { apiKey: cfg.posLaosApiKey, shopId: laosShopCache.id, currency: laosShopCache.currency };
}

/**
 * ออเดอร์ร้าน POS ลาว → ตาราง orders_laos (แยกจาก orders โดยตั้งใจ — ดูหัวไฟล์ migration)
 * ไม่ตั้ง POS_LAOS_API_KEY = ข้าม (ไม่ใช่ error) · รอบแรกที่ตารางว่างย้อน 60 วัน รอบปกติย้อน 48 ชม.เหมือนร้านไทย
 * ยอดลาวอัปเดตตามรอบ 15 นาทีนี้เท่านั้น (ไม่ได้อยู่ในรอบสด 1 นาทีบน Vercel)
 */
const LAOS_CURSOR_KEY = 'orders_laos_cursor';   // เวลาที่ดึงสำเร็จล่าสุด (ISO) — ไว้เก็บตกช่วงที่งานล่มนานเกิน 48 ชม.

export async function syncOrdersLaos(): Promise<string> {
  if (!cfg.posLaosApiKey) return 'ข้าม: ยังไม่ได้ตั้ง POS_LAOS_API_KEY (ยูนิตลาวยังโชว์ ฿0)';
  const shop = await laosShop();
  // ใส่กุญแจผิดเป็นของร้านไทย = ยอดบาทจะถูกนับซ้ำเป็นกีบ → หยุดดังๆ (ด่านที่ 2 = สกุลเงินรายออเดอร์ ด้านล่าง)
  if (cfg.posShopId && shop.shopId === cfg.posShopId) {
    throw new Error('POS_LAOS_API_KEY ชี้ไปร้านไทย (ร้านเดียวกับ POS_SHOP_ID) — ต้องเป็นกุญแจของร้านลาว');
  }
  const { error } = await supabase.from('orders_laos').select('id', { count: 'exact', head: true });
  if (error) {
    throw new Error('อ่านตาราง orders_laos ไม่ได้ — รัน db/migrations/2026-11-20-orders-laos.sql ก่อน (' + error.message + ')');
  }
  // ช่วงที่ดึง: ย้อน 48 ชม.เหมือนร้านไทย แต่ถ้างานล่มนานกว่านั้น ย้อนถึงรอบที่สำเร็จล่าสุด (เผื่อ 1 ชม.)
  // ยังไม่เคยสำเร็จ = รอบแรก ย้อน 60 วัน (ร้านลาวขายวันละไม่กี่ใบ) — เพดาน 60 วันเสมอ
  const cursorIso = await getState(LAOS_CURSOR_KEY);
  const cursorMs = cursorIso ? new Date(cursorIso).getTime() : NaN;
  const firstRun = !(cursorMs > 0);
  const maxBackMs = Date.now() - 60 * 864e5;
  const sinceMs = firstRun ? maxBackMs : Math.max(maxBackMs, Math.min(Date.now() - 48 * 3600e3, cursorMs - 3600e3));
  const since = new Date(sinceMs);
  const until = new Date(Date.now() + 3600 * 1000);
  const startedAt = new Date().toISOString();
  const raw = await posFetchOrders(since, until, 120, shop);
  // ด่านกันกุญแจผิดร้าน: ออเดอร์ที่ระบุสกุลเงินมาและไม่ใช่กีบ = ไม่ใช่ร้านลาว → ไม่บันทึกสักใบ
  const wrongCur = raw.filter((o) => o.order_currency && String(o.order_currency).toUpperCase() !== 'LAK');
  if (wrongCur.length) {
    throw new Error(`ร้านของ POS_LAOS_API_KEY ส่งออเดอร์สกุล ${String(wrongCur[0].order_currency)} มา ${wrongCur.length} ใบ ` +
      '— ไม่ใช่ร้านเงินกีบ ไม่บันทึก (เช็คว่ากุญแจ/POS_LAOS_SHOP_ID เป็นของร้านลาว)');
  }
  const map = await platformByPage();
  const rows = raw.map((o) => {
    const m = mapOrder(o, map);
    return {
      id: m.id, shop_id: shop.shopId, currency: String(o.order_currency || shop.currency || ''),
      display_id: m.display_id, status: m.status, status_name: m.status_name,
      inserted_at: m.inserted_at, updated_at: m.updated_at, total_price: m.total_price,
      items_count: m.items_count, product_names: m.product_names, customer_id: m.customer_id,
      page_id: m.page_id, platform: m.platform, ad_id: m.ad_id,
    };
  });
  const n = await upsertRows('orders_laos', rows, 'id');
  await setState(LAOS_CURSOR_KEY, startedAt);
  const fx = await refreshLakRate();
  return `orders-laos: ${raw.length} รายการ (upsert ${n})${firstRun ? ' • รอบแรกย้อน 60 วัน' : ''} • ${fx}`;
}

/* ---------------- CHAT STATS (ChatHourly) ---------------- */

export async function syncChatStats(since: Date, until: Date): Promise<JobResult> {
  requireCredentials();
  const { pages, tokens } = await loadPagesWithTokens();
  const rows: any[] = [];
  const errors: string[] = [];
  for (const p of pages) {
    try {
      const buckets = await withPageToken(String(p.page_id), tokens, (tok) => pageChatStats(String(p.page_id), tok, since, until));
      for (const b of buckets) { const row = mapChatHour(p, b); if (row) rows.push(row); }
    } catch (e: any) { errors.push(`${p.name}: ${e.message}`); }
    await sleep(100);
  }
  if (rows.length) await upsertRows('chat_hourly', rows, 'key');
  let msg = `chat stats: ${rows.length} ชั่วโมง จาก ${pages.length} เพจ`;
  if (errors.length) msg += ` | ผิดพลาด ${errors.length} เพจ: ${errors.slice(0, 3).join('; ')}`;
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: errors.length,
    unitsOk: pages.length - errors.length, rowsWritten: rows.length,
    scope: 'chat|' + fmtDateBkk(since),
  });
}

export const syncChatToday = () => syncChatStats(startOfDayBkk(new Date()), new Date());

/* ---------------- CUSTOMER ENGAGEMENTS (ตัวเลขชุดเดียวกับหน้าสถิติแชท Pancake) ---------------- */

/**
 * ดึง statistics/customer_engagements ของทุกเพจ ลง chat_engagement_daily
 *
 * ทำไมต้องมีทั้งที่มี chat_hourly อยู่แล้ว: chat_hourly (statistics/pages) นับ "ข้อความ"
 * ส่วน endpoint นี้นับ "ลูกค้า" แบบตัดซ้ำ + ให้ order_count/old_order_count มาด้วย
 * → เป็นตัวหาร/ตัวตั้งของ %ปิดการขายแบบที่ Pancake โชว์ ("ยอดสั่งซื้อจากลูกค้าทั้งหมด")
 *
 * ⚠️ บางเพจตอบ HTTP 500 — จับรายเพจ ไม่ให้ล้มทั้ง job (ตรวจแล้วเป็นเพจที่ไม่มีทราฟฟิก)
 */
export async function syncEngagementsForDate(dateStr: string, skip?: Set<string>): Promise<JobResult> {
  requireCredentials();
  const { pages, tokens } = await loadPagesWithTokens();
  const since = parsePancakeTime(`${dateStr}T00:00:00`)!;
  const until = parsePancakeTime(`${dateStr}T23:59:59`)!;
  const rows: any[] = [];
  const errors: string[] = [];
  let total = 0;
  let orderCount = 0;
  for (const p of pages) {
    // backfill ส่ง set ของเพจที่ 500 มาแล้วมาให้ข้าม — ไม่งั้นเสียเวลา retry ซ้ำทุกวัน
    if (skip && skip.has(String(p.page_id))) continue;
    try {
      const s = await withPageToken(String(p.page_id), tokens, (tok) => pageCustomerEngagements(String(p.page_id), tok, since, until));
      const row = mapEngagementDaily(p, s, dateStr);
      // เพจที่ไม่มีความเคลื่อนไหวเลย ไม่ต้องเขียนแถวศูนย์ให้ตารางบวม
      if (row.total || row.order_count || row.inbox) {
        rows.push(row);
        total += row.total;
        orderCount += row.order_count;
      }
    } catch (e: any) {
      errors.push(`${p.name}: ${e.message}`);
      if (skip) skip.add(String(p.page_id));
    }
    await sleep(80);
  }
  if (rows.length) await upsertRows('chat_engagement_daily', rows, 'key');
  let msg = `engagements ${dateStr}: ${rows.length} เพจ | ลูกค้า ${total} | ออเดอร์ ${orderCount}`;
  if (errors.length) msg += ` | ผิดพลาด ${errors.length} เพจ: ${errors.slice(0, 2).join('; ')}`;
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: errors.length,
    unitsOk: pages.length - errors.length, rowsWritten: rows.length,
    scope: 'engagements|' + dateStr,
  });
}

export const syncEngagementsToday = () => syncEngagementsForDate(fmtDateBkk(new Date()));
export const syncEngagementsYesterday = () => syncEngagementsForDate(fmtDateBkk(daysAgo(1)));

/* ---------------- CONVERSATIONS ---------------- */

export async function syncConversations(): Promise<JobResult> {
  requireCredentials();
  const { pages, tokens } = await loadPagesWithTokens();
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const until = new Date();
  const rows: any[] = [];
  const errors: string[] = [];
  for (const p of pages) {
    try {
      const convs = await withPageToken(String(p.page_id), tokens, (tok) => pageConversations(String(p.page_id), tok, since, until, 2));
      convs.forEach((c) => rows.push(mapConversation(p, c)));
    } catch (e: any) { errors.push(`${p.name}: ${e.message}`); }
    await sleep(100);
  }
  if (rows.length) await upsertRows('conversations', rows, 'id');
  let msg = `conversations: ${rows.length} บทสนทนา จาก ${pages.length} เพจ`;
  if (errors.length) msg += ` | ผิดพลาด ${errors.length} เพจ`;
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: errors.length,
    unitsOk: pages.length - errors.length, rowsWritten: rows.length,
    scope: 'conversations|24h',   // หน้าต่าง 24 ชม.เลื่อนตลอด — จำนวนแถวควรใกล้เคียงกันทุกรอบ
  });
}

/* ---------------- AD STATS รายวัน (ค่าแอดจริง) ---------------- */

/**
 * ดึงค่าแอดรายแอดของทุกเพจ ลง ad_daily (1 วัน = 1 ชุด)
 * แหล่ง: pages /statistics/ads?type=by_id — ตัวเดียวของ Pancake ที่ให้ spend
 * (POS /ads_manager/ads_v2 คืน 0 แถวเสมอ ตาราง `ads` เดิมจึงว่างมาตลอด)
 *
 * รอบจริง: ชั่วโมงละครั้ง (runHourly) — วนทุกเพจ 130+ เพจ × sleep 80ms ช้าเกินรอบ 15 นาที
 * หน้าที่หลักคือเติม page_id / ชื่อแอด / สถานะ ให้ ad_daily ส่วน spend ที่แม่นยำมาจาก
 * syncMetaAds* (Meta Marketing API) ซึ่งรันทุก 15 นาทีและทับค่า spend ทีหลัง
 */
export async function syncAdStatsForDate(dateStr: string): Promise<JobResult> {
  requireCredentials();
  const { pages, tokens } = await loadPagesWithTokens();
  const since = parsePancakeTime(`${dateStr}T00:00:00`)!;
  const until = parsePancakeTime(`${dateStr}T23:59:59`)!;
  const rows: any[] = [];
  const errors: string[] = [];
  let spend = 0;
  for (const p of pages) {
    try {
      const ads = await withPageToken(String(p.page_id), tokens, (tok) => pageAdStats(String(p.page_id), tok, since, until));
      for (const a of ads) {
        const row = mapAdDaily(p, a, dateStr);
        if (row) { rows.push(row); spend += row.spend; }
      }
    } catch (e: any) { errors.push(`${p.name}: ${e.message}`); }
    await sleep(80);
  }
  if (rows.length) await upsertRows('ad_daily', rows, 'date,ad_id');
  let msg = `ad stats ${dateStr}: ${rows.length} แอด จาก ${pages.length} เพจ | spend ฿${spend.toFixed(2)}`;
  if (errors.length) msg += ` | ผิดพลาด ${errors.length} เพจ: ${errors.slice(0, 2).join('; ')}`;
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: errors.length,
    unitsOk: pages.length - errors.length, rowsWritten: rows.length,
    scope: 'ad-stats|' + dateStr,
  });
}

export const syncAdStatsToday = () => syncAdStatsForDate(fmtDateBkk(new Date()));
/** ยอดของ Meta ยังขยับย้อนหลังได้อีก 1-2 วัน — งานรายวันตามเก็บซ้ำ */
export const syncAdStatsYesterday = () => syncAdStatsForDate(fmtDateBkk(daysAgo(1)));

/* ---------------- META ADS (ค่าแอด "จริง" จาก Meta Marketing API) ---------------- */

/** ยิงกี่บัญชีพร้อมกัน — 125 บัญชีแบบทีละตัวใช้ ~3.5 นาที ซึ่งดันรอบ fast (15 นาที) จนเกือบชน */
const META_POOL = 4;

/** ส่วนต่างที่ "คงค่าเดิม" ไว้ตั้งแต่เท่านี้ขึ้นไปถึงจะเขียนลงข้อความงาน — ต่ำกว่านี้คือ Meta กับ Pancake
 *  ตัดยอดคนละจังหวะตามปกติ (หลักสิบบาท) ไม่ใช่ Meta ส่งช้า เขียนทุกรอบจะกลบสัญญาณจริง */
const SPEND_GUARD_NOTE_MIN = 1000;

/**
 * กันค่าแอดของวันหนึ่ง (วันนี้ / เมื่อวานช่วงตี 0-6) ไม่ให้ลดลงเพราะ Meta รายงานช้า (พีเลือก 22 ต.ค. 69)
 *
 * เกิดจริงคืน 21 ต.ค.: Meta ส่งค่าแอดของวันนั้นมาแค่ ~59% จนถึง 23:37 (คืนปกติ ~93% ตอนสี่ทุ่ม)
 * ROAS ทั้งเว็บพองเกินจริง (UN7 15.97x — บัญชีหลักใช้จริงไปแล้ว ฿15k แต่ Meta ยังไม่ส่ง)
 * ทั้งที่ค่าที่ Pancake เขียนไว้รอบชั่วโมงเห็นครบกว่ามาก (฿307k vs ฿219k)
 *
 * วิธี: บัญชีที่ "Meta ส่งมาต่ำกว่าค่าในตารางชัดเจน" (ยอดทั้งบัญชีของวันนั้นต่ำกว่าเกิน 3% และเกิน ฿500
 * = หน้าตาของ Meta ส่งช้า) แถวของวันนั้นในบัญชีนั้นใช้ค่าที่สูงกว่าระหว่าง Meta รอบนี้ กับค่าที่อยู่ในตารางแล้ว
 * (Pancake รอบชั่วโมง / Meta รอบก่อน) — บัญชีที่ไม่ได้ช้า Meta ทับตรงๆ เหมือนเดิม
 * เกณฑ์รายบัญชีกันค่าสูงผิดของแอดเดียว (เช่น Pancake เขียนพลาดแล้วเพจนั้นดึงไม่สำเร็จทั้งวัน) ค้างทั้งวัน
 * ปลอดภัยเพราะค่าแอดในวันสะสมขึ้นอย่างเดียว และ Pancake ไม่เคยสูงกว่ายอดสุดท้ายของ Meta
 * (วัด 20-21 ต.ค.: 2,746 แอด สูงกว่าแค่ 1 แอด ฿3) · พอ Meta ส่งครบ ยอด Meta ไม่ต่ำกว่าแล้วจึงกลับมาใช้ของ Meta
 * วันที่กันเลือกที่ syncMetaAdsRange — นอกนั้น Meta ทับตรงๆ เพื่อรับยอดปรับย้อนหลัง (ยอดสุดท้ายต้องเป็นของ Meta)
 * แก้ rows ในที่ · คืนจำนวนแอด/บัญชี/บาทที่คงค่าเดิมไว้ + ยอดรายบัญชี (ให้ป้ายเตือนหน้ายอดขายบอกได้ว่าบัญชีไหน)
 */
const SPEND_LAG_RATIO = 0.97;
const SPEND_LAG_MIN = 500;
export function keepLaggedSpend_(
  rows: Array<{ date: string; ad_id: string; account_id: string; spend: number }>,
  stored: Record<string, number>, date: string,
): { ads: number; accounts: number; amount: number; byAccount: Record<string, number> } {
  const metaSum: Record<string, number> = {}, storedSum: Record<string, number> = {};
  for (const r of rows) {
    if (r.date !== date) continue;
    metaSum[r.account_id] = (metaSum[r.account_id] || 0) + (Number(r.spend) || 0);
    storedSum[r.account_id] = (storedSum[r.account_id] || 0) + (stored[String(r.ad_id)] || 0);
  }
  const lagging = new Set(Object.keys(metaSum).filter((a) =>
    metaSum[a] < storedSum[a] * SPEND_LAG_RATIO && storedSum[a] - metaSum[a] > SPEND_LAG_MIN));
  let ads = 0, amount = 0;
  const byAccount: Record<string, number> = {};
  for (const r of rows) {
    if (r.date !== date || !lagging.has(r.account_id)) continue;
    const s = stored[String(r.ad_id)] || 0;
    if (s > r.spend) {
      amount += s - r.spend; ads++;
      byAccount[r.account_id] = (byAccount[r.account_id] || 0) + s - r.spend;
      r.spend = s;
    }
  }
  return { ads, accounts: Object.keys(byAccount).length, amount, byAccount };
}

/** ค่าแอดที่มีอยู่แล้วของวันหนึ่ง (เฉพาะแถวที่ > 0) — keyset ตาม ad_id ไม่ใช้ OFFSET ลึก */
async function storedSpendOf_(date: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  let after = '';
  for (;;) {
    const { data, error } = await supabase.from('ad_daily').select('ad_id,spend')
      .eq('date', date).gt('spend', 0).gt('ad_id', after).order('ad_id').limit(1000);
    if (error) throw new Error(error.message);
    (data || []).forEach((r: any) => { out[String(r.ad_id)] = Number(r.spend) || 0; });
    if (!data || data.length < 1000) break;
    after = String(data[data.length - 1].ad_id);
  }
  return out;
}

/** บัญชีโฆษณาที่ต้องดึง = เปิดใช้งานอยู่ (status 1) และไม่ใช่บัญชีนอกฝ่ายขาย (EXCLUDED_AD_ACCOUNTS) */
function salesAdAccounts_<T extends { account_id: string; account_status: number }>(accounts: T[]): T[] {
  return accounts.filter((a) => a.account_status === 1 && !EXCLUDED_AD_ACCOUNTS.has(String(a.account_id)));
}

/**
 * ดึง spend/impressions/clicks/purchases/value ระดับแอด จาก Meta ของ "ทุกบัญชีที่ยิงจริง"
 * แล้วทับลง ad_daily (merge — คงค่า page_id/name ที่ Pancake ใส่) → ค่าแอดตรงจอ Meta เป๊ะ
 * ต้องรัน "หลัง" syncAdStats (Pancake) ในรอบเดียวกัน เพื่อให้ค่า Meta ทับค่า Pancake
 */
export async function syncMetaAdsRange(since: string, until: string): Promise<JobResult> {
  const token = process.env.META_ACCESS_TOKEN || '';
  if (!token) return jobResult('ข้าม: ยังไม่ได้ตั้ง META_ACCESS_TOKEN', { skipped: 'ไม่มี META_ACCESS_TOKEN' });
  // เดิมบรรทัด metaListAdAccounts อยู่นอก try → me/adaccounts โดน rate limit ทีเดียวล้มทั้งงาน
  // ไม่ได้เขียนสักแถว (เกิดจริง 27 ส.ค. 08:20 และ 09:04)
  const ACCOUNTS_KEY = 'meta_ad_accounts';
  const ACCOUNTS_CACHE_MAX_MS = 6 * 60 * 60 * 1000;   // แคชเก่ากว่า 6 ชม. = ไม่ยอมใช้ ล้มดังๆ ดีกว่าเงียบ
  // จับเฉพาะรหัส rate-limit ที่ metaGet ปล่อยผ่านมาเป็น `meta <code>: ...`
  // ห้ามรวม 190 (token หมดอายุ) — วันที่ token ตายต้องขึ้น ❌ ไม่ใช่เขียวด้วยแคช
  const RATE_LIMITED_RE = /^meta (4|17|32|613|8000[0-4]):/;
  let accounts: Awaited<ReturnType<typeof metaListAdAccounts>>;
  let cacheNote = '';   // '' = รายชื่อสดจาก Meta
  try {
    accounts = await metaListAdAccounts();
  } catch (e: any) {
    const emsg = String((e && e.message) || e);
    if (!RATE_LIMITED_RE.test(emsg)) throw e;
    let cached: { ts?: string; accounts?: any[] } | null = null;
    try { cached = JSON.parse((await getState(ACCOUNTS_KEY)) || 'null'); } catch { cached = null; }
    const ageMs = (cached && cached.ts) ? Date.now() - new Date(cached.ts).getTime() : Number.POSITIVE_INFINITY;
    if (!cached || !Array.isArray(cached.accounts) || !cached.accounts.length || !(ageMs < ACCOUNTS_CACHE_MAX_MS)) {
      return jobResult(`ข้าม: ขอรายชื่อบัญชี Meta ไม่สำเร็จ (${emsg.slice(0, 200)}) — ไม่มีรายชื่อแคชที่ยังสด`,
        { skipped: 'metaListAdAccounts ติด rate limit และแคชหมดอายุ/ไม่มี' });
    }
    accounts = cached.accounts as any;
    cacheNote = ` | ⚠️ ใช้รายชื่อบัญชีจากแคชอายุ ${Math.round(ageMs / 60000)} นาที (${emsg.slice(0, 160)})`;
    console.warn('⚠️ metaListAdAccounts ล้ม — ใช้รายชื่อแคช ' + accounts.length + ' บัญชี: ' + emsg);
    // ให้ตัวเฝ้าระวังเห็นด้วย ไม่ใช่เห็นแค่ console ของ GitHub Actions
    await setState('meta_ad_accounts_fallback_at', new Date().toISOString()).catch(() => {});
  }
  // เขียนแคช "นอก" try — ถ้า setState เองพัง ต้องไม่ถูกตีความว่า Meta ล้มแล้วไปหยิบของเก่ามาใช้แทนของสด
  if (!cacheNote && accounts.length) {
    try { await setState(ACCOUNTS_KEY, JSON.stringify({ ts: new Date().toISOString(), accounts })); }
    catch { /* แคชเขียนไม่ได้ ไม่ควรทำให้รอบ sync ล้ม */ }
  }
  // ตัดที่นี่ (ไม่ใช่ใน metaListAdAccounts) เพื่อให้ครอบรายชื่อจากแคชด้วย — แคชเขียนก่อนตัดเสมอ
  const active = salesAdAccounts_(accounts);
  const rows: any[] = [];
  const errors: string[] = [];
  let spend = 0;
  const now = new Date().toISOString();
  await metaPool(active, META_POOL, async (acc) => {
    try {
      const ins = await metaAccountAdInsights(acc.account_id, since, until);
      for (const it of ins) {
        if (!it.ad_id || !it.date) continue;
        rows.push({
          date: it.date, ad_id: it.ad_id, account_id: acc.account_id,
          spend: it.spend, impressions: it.impressions, clicks: it.clicks, reach: it.reach,
          meta_purchases: it.purchases, meta_purchase_value: it.purchase_value,
          // "คนทัก" จาก Meta ตรงๆ (messaging_conversation_started) — รายงานสดระหว่างวัน
          // เดิมลืมเขียนคอลัมน์นี้ ค่าเลยค้างเป็นของ Pancake ที่มาช้า → %ปิดจากแอดเพี้ยนเป็นพันเปอร์เซ็นต์
          msgs_started: it.msgs,
          // ฐาน %ปิด แบบทีมแอด: ทัก (first_reply) + คอมเมนต์ — แยกคอลัมน์จาก first_replies
          // ของ Pancake ไว้ เพราะคนละแหล่งคนละเวลาตัดยอด (Pancake ช้ากว่าและไม่ครบทุกบัญชี)
          meta_first_replies: it.firstReplies,
          meta_comments: it.comments,
          updated_at: now,
        });
        spend += it.spend;
      }
    } catch (e: any) { errors.push(`${acc.account_id}: ${e.message}`); }
    await sleep(120);
  });
  // กันค่าแอดลดเพราะ Meta ส่งช้า (ดู keepLaggedSpend_) — วันนี้เสมอ + "เมื่อวาน" ช่วงเที่ยงคืนถึงตี 6
  // คืนที่ Meta ช้าข้ามเที่ยงคืน (21 ต.ค. กลับมาครบ 23:37 เฉียดมาก) รอบแรกของวันใหม่จะทับค่าเมื่อวานด้วยตัวเลขที่ยังขาด
  // หลังตี 6 ปล่อย Meta ทับเมื่อวานตรงๆ เพื่อรับยอดปรับย้อนหลัง · อ่านค่าเดิมไม่ได้ก็แค่ข้ามตัวกัน ไม่ทำงานล้ม
  const today = fmtDateBkk(new Date());
  const bkkHour = new Date(Date.now() + 7 * 3600000).getUTCHours();
  const guardDates = [today].concat(bkkHour < 6 ? [fmtDateBkk(daysAgo(1))] : [])
    .filter((d) => rows.some((r) => r.date === d));
  let guardNote = '';
  if (guardDates.length) {
    const nameOf: Record<string, string> = {};
    active.forEach((a) => { nameOf[String(a.account_id)] = String(a.name || ''); });
    try {
      const days: Record<string, unknown> = {};
      for (const d of guardDates) {
        const g = keepLaggedSpend_(rows, await storedSpendOf_(d), d);
        if (g.amount >= SPEND_GUARD_NOTE_MIN) {
          guardNote += ` | ⚠️ Meta ส่งค่าแอด ${d} ช้า ${g.accounts} บัญชี — คงค่าเดิม ${g.ads} แอด +฿${g.amount.toFixed(0)}`;
        }
        const ranked = Object.entries(g.byAccount).sort((a, b) => b[1] - a[1]);
        days[d] = {
          amount: Math.round(g.amount), ads: g.ads, accIds: ranked.map(([id]) => id),
          top: ranked.slice(0, 5).map(([id, amt]) => ({ id, name: nameOf[id] || '', amount: Math.round(amt) })),
        };
      }
      // สถานะให้หน้ายอดขายขึ้นป้ายเตือน (lib/api/sales.ts อ่าน 'meta_spend_lag') — เขียนทุกรอบ ป้ายจึงหายเองเมื่อ Meta ส่งครบ
      await setState('meta_spend_lag', JSON.stringify({ ts: now, days })).catch(() => { /* ป้ายเตือนไม่ควรทำให้รอบ sync ล้ม */ });
    } catch (e: any) {
      // ไม่เขียนสถานะทับ: ป้ายเดิม (ถ้ามี) ค้างจนอายุเกิน 45 นาทีแล้วหายเอง — รอบที่ตัวกันไม่ได้ทำงานห้ามลบป้ายทิ้ง
      guardNote = ` | ข้ามตัวกันค่าแอดลด (อ่านค่าเดิมไม่ได้: ${String((e && e.message) || e).slice(0, 120)})`;
    }
  }
  // ยังไม่ได้รัน migration 2026-09-18-ad-daily-meta-actions.sql → ยังไม่มีคอลัมน์ meta_first_replies/
  // meta_comments ห้ามให้ค่าแอดทั้งงานล้มเพราะเรื่องนี้ — ตัด 2 คอลัมน์ออก ลองใหม่ แล้วบอกไว้ในข้อความงาน
  let needMigration = false;
  if (rows.length) {
    try {
      await upsertRows('ad_daily', rows, 'date,ad_id');
    } catch (e: any) {
      const emsg = String((e && e.message) || e);
      if (!/meta_first_replies|meta_comments/.test(emsg)) throw e;
      rows.forEach((r) => { delete r.meta_first_replies; delete r.meta_comments; });
      await upsertRows('ad_daily', rows, 'date,ad_id');
      needMigration = true;
    }
  }
  const range = since === until ? since : `${since}..${until}`;
  // ⚠️ ตัวเฝ้าระวังเทียบ rowsWritten ข้ามรอบ (now < prev/2) และเทียบได้เฉพาะเมื่อ scope ตรงกัน
  // ถ้ารายงานผลรวม 2 วัน แถวของ "เมื่อวาน" (~4,200) เป็นพื้นคงที่กลบการหายของ "วันนี้" จนสัญญาณ
  // ดังไม่ได้เลย → รายงานเฉพาะวันปลายช่วง สัญญาณจึงบริสุทธิ์เท่าเดิม
  // (ช่วงวันเดียว since===until ค่าทุกตัวเท่าของเดิมเป๊ะ = ไม่รีเซ็ต baseline)
  const perDate: Record<string, number> = {};
  rows.forEach((r) => { perDate[r.date] = (perDate[r.date] || 0) + 1; });
  // spend ในข้อความ = ยอดดิบที่ Meta ส่งมา (ก่อนตัวกัน) — ใช้ดูย้อนหลังว่า Meta ช้าแค่ไหน
  let msg = `meta ads ${range}: ${rows.length} แถว จาก ${active.length}/${accounts.length} บัญชี | spend ฿${spend.toFixed(2)}` + cacheNote +
    (needMigration ? ' | ⚠️ ยังไม่ได้รัน migration 2026-09-18-ad-daily-meta-actions.sql — ยังไม่ได้เก็บ ทัก/คอมเมนต์ ของ Meta' : '');
  if (errors.length) msg += ` | ผิดพลาด ${errors.length} บัญชี: ${errors.slice(0, 2).join('; ')}`;
  msg += guardNote;   // ท้ายสุด: job stat ตัดข้อความที่ 300 ตัวอักษร ส่วน "ผิดพลาด N บัญชี" สำคัญกว่าต้องไม่โดนตัด
  return jobResult(msg, {
    subject: 'บัญชี', unitsTotal: active.length, unitsFailed: errors.length,
    unitsOk: active.length - errors.length,
    rowsWritten: perDate[until] || 0,
    scope: 'meta-ads|' + until,
  });
}

export const syncMetaAdsForDate = (dateStr: string) => syncMetaAdsRange(dateStr, dateStr);
export const syncMetaAdsToday = () => syncMetaAdsForDate(fmtDateBkk(new Date()));
export const syncMetaAdsYesterday = () => syncMetaAdsForDate(fmtDateBkk(daysAgo(1)));

/**
 * เมื่อวาน + วันนี้ ในคำขอชุดเดียว — metaAccountAdInsights ใช้ time_increment=1 จึงคืนแถวรายวัน
 * อยู่แล้ว: ช่วง 2 วันใช้จำนวน call เท่ากับดึงวันเดียว (ยกเว้นบัญชีใหญ่ที่ทะลุ limit=500 ต่อหน้า
 * แล้วต้องพลิกอีก 1 หน้า — วัด 26 ส.ค. มี 4 บัญชี = +4 call ต่อการเรียก 1 ครั้ง)
 * แลกกับการที่ค่าแอด "เมื่อวาน" อัปเดตทุก 15 นาทีแทนชั่วโมงละครั้ง — Meta ยังปรับยอดของเมื่อวาน
 * ต่อทั้งเช้า (26 ส.ค.: ฿303,619 ตอน 00:04 → ฿305,713 ตอน 08:02)
 */
export const syncMetaAdsRecent = () => syncMetaAdsRange(fmtDateBkk(daysAgo(1)), fmtDateBkk(new Date()));

/** ถามเฉพาะ id ที่ต้องการ คุ้มกว่ากวาดทั้งตารางก็ต่อเมื่อ id ยังไม่เยอะ
 *  ad_creative ~56k แถว = 57 คำขอ/สแกน เทียบกับ .in() ทีละ 300 → จุดคุ้มทุนจริง ~17,100 id
 *  ตั้ง 8,000 เผื่อโต (วัด 2026-08-27: distinct ad_id 2 วัน = 4,859 / 14 วัน = 20,056) */
const CREATIVE_IN_MAX = 8000;
const CREATIVE_IN_CHUNK = 300;   // เกินกว่านี้ URL ของ PostgREST เสี่ยง 414 (300 id ~ 6.4k ตัวอักษร)

/**
 * เติม page_id ให้แถว ad_daily ที่ Pancake ผูกเพจให้ไม่ได้ โดยอ่านจากครีเอทีฟของแอด
 *
 * ที่มาของรู: แถวจาก Meta ถูกเขียนโดยไม่มี page_id (Meta insights ไม่ได้บอกเพจ) แล้วรอ
 * syncAdStats ของ Pancake มาเติมให้ทีหลัง — แต่แอดที่ Pancake มองไม่เห็นก็ไม่มีใครเติม
 * ผลคือค่าแอดก้อนนั้นผูกยูนิตไม่ได้ (ตรวจ 2026-07-29: ฿885,725 = 9.6% ของ 30 วัน)
 *
 * ad_creative.post_id ของ Meta อยู่ในรูป "<page_id>_<post_id>" — ตัดหน้ามาใช้ได้ตรงๆ
 * ครอบคลุม 99.4% ของยอดที่ขาด (เหลือ 101 แอดที่ยังไม่มีครีเอทีฟในระบบ)
 */
export async function syncAdPageFill(days = 45): Promise<string> {
  const from = fmtDateBkk(daysAgo(days));
  const holes: any[] = [];
  for (let page = 0; ; page++) {
    const { data, error } = await supabase.from('ad_daily')
      .select('date,ad_id').eq('page_id', '').gte('date', from)
      .order('date', { ascending: true }).order('ad_id', { ascending: true })
      .range(page * 1000, page * 1000 + 999);
    if (error) throw new Error(`อ่าน ad_daily ล้มเหลว: ${error.message}`);
    holes.push(...(data || []));
    if ((data || []).length < 1000) break;
  }
  if (!holes.length) return 'ad page fill: ไม่มีแถวที่ขาดเพจ';

  const wanted = Array.from(new Set(holes.map((h) => String(h.ad_id))));
  const pageOfAd: Record<string, string> = {};
  const take_ = (c: any) => {
    const pid = String(c.post_id || '').split('_')[0];
    if (pid) pageOfAd[String(c.ad_id)] = pid;
  };
  if (wanted.length <= CREATIVE_IN_MAX) {
    // งานนี้รันรายชั่วโมง — ถามเฉพาะ id ที่ต้องการ (holes 2 วัน ~1,250 id = 5 คำขอ)
    for (let i = 0; i < wanted.length; i += CREATIVE_IN_CHUNK) {
      const { data, error } = await supabase.from('ad_creative')
        .select('ad_id,post_id').in('ad_id', wanted.slice(i, i + CREATIVE_IN_CHUNK));
      if (error) throw new Error(`อ่าน ad_creative ล้มเหลว: ${error.message}`);
      (data || []).forEach(take_);
    }
  } else {
    // id เยอะเกินคุ้ม (fill-ad-pages 400 วัน = 43k แถวไร้เพจ) → กวาดทั้งตารางแบบเดิม
    const want_ = new Set(wanted);
    for (let page = 0; ; page++) {
      const { data, error } = await supabase.from('ad_creative')
        .select('ad_id,post_id').order('ad_id', { ascending: true })
        .range(page * 1000, page * 1000 + 999);
      if (error) throw new Error(`อ่าน ad_creative ล้มเหลว: ${error.message}`);
      (data || []).forEach((c: any) => { if (want_.has(String(c.ad_id))) take_(c); });
      if ((data || []).length < 1000) break;
    }
  }

  const { data: pgs } = await supabase.from('pages').select('page_id,name');
  const nameOf: Record<string, string> = {};
  (pgs || []).forEach((p: any) => { nameOf[String(p.page_id)] = String(p.name || ''); });

  const rows = holes
    .filter((h) => pageOfAd[String(h.ad_id)])
    .map((h) => ({
      date: h.date, ad_id: String(h.ad_id),
      page_id: pageOfAd[String(h.ad_id)],
      page_name: nameOf[pageOfAd[String(h.ad_id)]] || '',
      updated_at: new Date().toISOString(),
    }));
  if (rows.length) await upsertRows('ad_daily', rows, 'date,ad_id');
  const stillMissing = new Set(holes.filter((h) => !pageOfAd[String(h.ad_id)]).map((h) => String(h.ad_id)));
  return `ad page fill: เติม ${rows.length}/${holes.length} แถว` +
    (stillMissing.size ? ` | ยังไม่มีครีเอทีฟ ${stillMissing.size} แอด` : '');
}

/* ---------------- AD CREATIVE (รูป/คลิป/ลิงก์โพสต์ของแอด) ---------------- */

/** เพดานต่อรอบ — กันวันที่มีแอดใหม่พรวดเดียวเป็นหมื่นแล้วงาน daily ค้างยาว (ที่เหลือไปรอบหน้า) */
const CREATIVE_CAP = 4000;

/**
 * ad_id ไม่ซ้ำที่มีใน ad_daily ตั้งแต่ N วันก่อน ถึง "พรุ่งนี้" (บัญชี Meta ที่ตั้งโซนเวลาเร็วกว่าไทยลงวันถัดไปได้)
 *
 * อ่านทีละวัน (eq date) แล้วต่อหน้าด้วย ad_id ตัวสุดท้ายของหน้าก่อน (keyset) = ลำดับเดียวกับ pk (date, ad_id)
 * Postgres เดินดัชนี pk เฉพาะช่วงวันนั้นตรงๆ ไม่ต้องเรียงใหม่ ไม่ต้องไล่ข้ามแถวแบบ OFFSET
 * ภายในวันเดียว ad_id ไม่ซ้ำ (pk) จึงต่อหน้าด้วย ad_id อย่างเดียวได้โดยไม่ข้ามแถว
 *
 * เดิม .gte(date).order(ad_id, date) + OFFSET → Postgres เลือกเดินดัชนี ad_id ทั้งตาราง (ย้อนถึง พ.ค.)
 * แล้วค่อยกรองวันที่ หน้ายิ่งลึกยิ่งช้า (วัด 29 ก.ย.: 14 วัน = 51 หน้า 23.5 วิ หน้าช้าสุด 6.9 วิ)
 * จนโดน statement timeout — งาน ad-creatives ล้ม 22 ครั้งใน 26-29 ก.ย. รูปแอดใหม่ขึ้นช้าไปหลายชั่วโมง
 */
async function adIdsFromDaily_(days: number): Promise<string[]> {
  const set: Record<string, 1> = {};
  // คิดรายชื่อวันครั้งเดียวก่อนวน — daysAgo() อ่านนาฬิกาทุกครั้ง ถ้ารอบนี้คร่อมเที่ยงคืนจะข้าม "วันนี้" ไปทั้งวัน
  const base = daysAgo(0).getTime();
  const dates: string[] = [];
  for (let k = Math.max(0, days - 1); k >= -1; k--) dates.push(fmtDateBkk(new Date(base - k * 86400000)));
  for (const date of dates) {
    let after: string | null = null;
    for (;;) {
      let q = supabase.from('ad_daily').select('ad_id').eq('date', date);
      if (after !== null) q = q.gt('ad_id', after);
      const { data, error } = await q.order('ad_id', { ascending: true }).limit(1000);
      if (error) throw new Error(`อ่าน ad_daily ไม่ได้ (${date}): ${error.message}`);
      const batch = data || [];
      batch.forEach((r: any) => { const id = String(r.ad_id || ''); if (id) set[id] = 1; });
      if (batch.length < 1000) break;
      after = String(batch[batch.length - 1].ad_id);
    }
  }
  return Object.keys(set);
}

/** ad_id ที่มีครีเอทีฟแล้ว — null = ยังไม่ได้สร้างตาราง (ให้ job ข้ามแบบไม่ล้ม) */
async function existingCreativeIds_(ids?: string[]): Promise<Record<string, 1> | null> {
  const have: Record<string, 1> = {};
  // ยังไม่ได้รัน migration → ข้ามแบบไม่ล้ม; error อื่น (เน็ต/สิทธิ์) ต้องฟ้อง ไม่ใช่กลืน
  const skip_ = (error: any): boolean => {
    const m = String(error.message || '');
    if (m.includes('ad_creative') || m.includes('schema cache')) return true;
    throw new Error(`อ่าน ad_creative ไม่ได้: ${error.message}`);
  };
  if (ids && ids.length && ids.length <= CREATIVE_IN_MAX) {
    for (let i = 0; i < ids.length; i += CREATIVE_IN_CHUNK) {
      const { data, error } = await supabase.from('ad_creative').select('ad_id')
        .in('ad_id', ids.slice(i, i + CREATIVE_IN_CHUNK));
      if (error && skip_(error)) return null;
      (data || []).forEach((r: any) => { have[String(r.ad_id)] = 1; });
    }
    return have;
  }
  // ids ว่าง หรือเยอะเกินคุ้ม → สแกนทั้งตารางแบบเดิม
  // (กิ่งนี้ยังจำเป็น เพื่อให้เคส ids ว่างยังยิงจริง 1 ครั้ง = ตรวจเจอ "ยังไม่รัน migration")
  let offset = 0;
  for (;;) {
    // ad_id เป็น pk อยู่แล้ว → order ตัวเดียวก็ unique พอสำหรับแบ่งหน้า
    const { data, error } = await supabase.from('ad_creative').select('ad_id')
      .order('ad_id', { ascending: true }).range(offset, offset + 999);
    if (error && skip_(error)) return null;
    const batch = data || [];
    batch.forEach((r: any) => { have[String(r.ad_id)] = 1; });
    if (batch.length < 1000) break;
    offset += 1000;
  }
  return have;
}

/**
 * เติมครีเอทีฟของแอดที่เรามีใน ad_daily แต่ยังไม่มีใน ad_creative
 *
 * ครีเอทีฟไม่เปลี่ยนรายวัน → รันวันละครั้งพอ และดึงเฉพาะ "ตัวที่ยังไม่มี" (รอบแรกหนัก รอบต่อไปแทบว่าง)
 * แอดที่ Meta ปฏิเสธ (ถูกลบ / token ไม่มีสิทธิ์) เขียนแถวเปล่าไว้กันวนถามซ้ำทุกวัน —
 * อยากลองใหม่ให้รัน `npm run backfill:ad-creatives <วัน> force`
 */
export async function syncAdCreatives(days = 14, refresh = false): Promise<JobResult> {
  const token = process.env.META_ACCESS_TOKEN || '';
  if (!token) return jobResult('ข้าม: ยังไม่ได้ตั้ง META_ACCESS_TOKEN', { skipped: 'ไม่มี META_ACCESS_TOKEN' });
  const ids = await adIdsFromDaily_(days);
  // refresh = ดึงทับทั้งหมดอยู่แล้ว ไม่ต้องรู้ว่ามีอะไรแล้ว
  // (เดิมโหมด force เสียคำขอฟรี 57 ครั้งทุกครั้ง เพราะ have ถูกทิ้งทั้งก้อนที่บรรทัดถัดไป)
  const have = refresh ? ({} as Record<string, 1>) : await existingCreativeIds_(ids);
  if (!have) {
    return jobResult('ข้าม: ยังไม่มีตาราง ad_creative (รัน db/migrations/2026-07-27-ad-creative.sql ก่อน)',
      { skipped: 'ยังไม่ได้รัน migration ad-creative' });
  }
  const want = refresh ? ids : ids.filter((id) => !have[id]);
  // ไม่มีอะไรต้องดึง = ปกติของงานนี้ (ครีเอทีฟไม่เปลี่ยนรายวัน) ไม่ใช่การข้าม
  if (!want.length) return jobResult(`ad creatives: ครบแล้ว (${ids.length} แอดใน ${days} วันล่าสุด)`);
  const capped = want.slice(0, CREATIVE_CAP);

  const now = new Date().toISOString();
  const { rows, missing } = await metaAdCreativesByIds(capped);
  const payload: any[] = rows.map((r) => ({ ...r, updated_at: now }));
  // "ไม่มีแอดนี้" มากผิดปกติ = น่าจะเป็นปัญหาฝั่ง token/Meta ไม่ใช่แอดถูกลบจริง (15 ต.ค.–5 พ.ย. 69 ทุกตัว
  // กลายเป็นแถวเปล่าจนค่าแอดผูกยูนิตไม่ได้ 3 สัปดาห์) → ไม่เขียนแถวเปล่า ให้รอบหน้าถามใหม่ + ป้ายแดงฟ้อง
  const suspicious = capped.length >= 30 && missing.length * 3 > capped.length;
  // แถวเปล่าของแอดที่ดึงไม่ได้ — มีไว้เป็น "เครื่องหมายว่าเคยลองแล้ว" ไม่ให้รอบหน้าถามซ้ำ
  if (!suspicious) missing.forEach((id) => payload.push(emptyCreative_(id, now)));
  const n = await upsertRows('ad_creative', payload, 'ad_id');

  const withMedia = rows.filter((r) => r.image_url || r.thumb_url).length;
  const withPost = rows.filter((r) => r.permalink || r.ig_permalink).length;
  const unknown = capped.length - rows.length - missing.length;
  let msg = `ad creatives: ขอ ${capped.length} แอด → ได้ ${rows.length} (upsert ${n}) | ` +
    `มีรูป ${withMedia} | มีลิงก์โพสต์ ${withPost}`;
  if (missing.length) msg += ` | ดึงไม่ได้ ${missing.length}` + (suspicious ? ' (มากผิดปกติ — ไม่เขียนแถวเปล่า)' : '');
  if (unknown) msg += ` | ยังไม่รู้ ${unknown} ไว้ถามรอบหน้า`;
  if (want.length > capped.length) msg += ` | เหลือ ${want.length - capped.length} ไว้รอบหน้า`;
  return jobResult(msg, {
    subject: 'แอด',
    // รอบชั่วโมงมีแอดใหม่แค่ 2-30 ตัว — ดึงไม่ได้ 1 จาก 2 = 50% > COVERAGE_FAIL_RATIO 1/3
    // แล้วหน้าเว็บจะปักป้ายแดงทุกชั่วโมงทั้งที่ปกติ จึงรายงานสัดส่วนเฉพาะเมื่อกลุ่มตัวอย่างใหญ่พอ
    // (แนวเดียวกับพื้น 50 แถวของเกณฑ์ "แถวหายเกินครึ่ง") · นับ "ยังไม่รู้" เป็นพลาดด้วย — ไม่งั้นรอบที่ได้ 0 ดูปกติ
    ...(capped.length >= 30 ? { unitsTotal: capped.length, unitsFailed: capped.length - rows.length } : {}),
    unitsOk: rows.length, rowsWritten: n,
  });
}

function emptyCreative_(id: string, now: string) {
  return {
    ad_id: id, account_id: '', name: '', thumb_url: '', image_url: '', video_id: '',
    object_type: '', post_id: '', permalink: '', ig_permalink: '', cta: '', link_url: '',
    updated_at: now,
  };
}

/**
 * ถามใหม่เฉพาะแอดที่ค้างเป็น "แถวเปล่า" (account_id='' และ post_id='') ซึ่งเขียนไว้ตั้งแต่ `days` วันก่อน
 * ได้ = เขียนทับด้วยของจริง · ยังไม่ได้ = ปล่อยแถวเปล่าเดิมไว้ (ไม่เขียนซ้ำ)
 * ใช้กู้หลังเหตุ 15 ต.ค.–5 พ.ย. 69 (v26 เลิก /?ids=) — จากนั้นรัน fill-ad-pages ให้ค่าแอดกลับเข้ายูนิต
 * (โหมด force เดิมกู้ไม่ได้: ขอทุกแอดในช่วงแล้วตัดที่ 4,000 ตัวแรกเหมือนเดิมทุกครั้ง)
 */
export async function syncAdCreativesRetryEmpty(days: number): Promise<string> {
  const since = daysAgo(days).toISOString();
  const ids: string[] = [];
  let after = '';
  for (;;) {
    const { data, error } = await supabase.from('ad_creative').select('ad_id')
      .eq('account_id', '').eq('post_id', '').gte('updated_at', since)
      .gt('ad_id', after).order('ad_id', { ascending: true }).limit(1000);
    if (error) throw new Error(`อ่าน ad_creative ล้มเหลว: ${error.message}`);
    (data || []).forEach((r: any) => ids.push(String(r.ad_id)));
    if (!data || data.length < 1000) break;
    after = ids[ids.length - 1];
  }
  if (!ids.length) return `ad creatives (กู้แถวเปล่า): ไม่มีแถวเปล่าใน ${days} วัน`;
  let got = 0;
  let written = 0;
  let gone = 0;
  for (let i = 0; i < ids.length; i += CREATIVE_CAP) {
    const now = new Date().toISOString();
    const { rows, missing } = await metaAdCreativesByIds(ids.slice(i, i + CREATIVE_CAP));
    got += rows.length;
    gone += missing.length;
    if (rows.length) written += await upsertRows('ad_creative', rows.map((r) => ({ ...r, updated_at: now })), 'ad_id');
  }
  return `ad creatives (กู้แถวเปล่า ${days} วัน): แถวเปล่า ${ids.length} → ได้ของจริง ${got} (upsert ${written}) | ` +
    `Meta บอกว่าไม่มีแล้ว ${gone} | ยังไม่รู้ ${ids.length - got - gone}`;
}

/**
 * กวาดครีเอทีฟของ "ทุกแอดในทุกบัญชี" ผ่าน /act_{id}/ads (ไม่อิง ad_daily)
 * ใช้กับ backfill ครั้งแรกเมื่ออยากได้ครบจริงๆ — ช้ากว่าแบบ by-id มาก (25k+ แอด)
 */
export async function syncAdCreativesAllAccounts(): Promise<string> {
  const token = process.env.META_ACCESS_TOKEN || '';
  if (!token) return 'ข้าม: ยังไม่ได้ตั้ง META_ACCESS_TOKEN';
  const accounts = await metaListAdAccounts();
  const active = salesAdAccounts_(accounts);
  const now = new Date().toISOString();
  const errors: string[] = [];
  let total = 0;
  await metaPool(active, META_POOL, async (acc) => {
    try {
      const rows = await metaAccountAdCreatives(acc.account_id);
      if (rows.length) {
        await upsertRows('ad_creative', rows.map((r) => ({ ...r, updated_at: now })), 'ad_id');
        total += rows.length;
      }
    } catch (e: any) { errors.push(`${acc.account_id}: ${e.message}`); }
  });
  let msg = `ad creatives (ทุกบัญชี): ${total} แอด จาก ${active.length} บัญชี`;
  if (errors.length) msg += ` | ผิดพลาด ${errors.length} บัญชี: ${errors.slice(0, 2).join('; ')}`;
  return msg;
}

/* ---------------- ADS (ตารางเดิม — POS endpoint ตายแล้ว) ---------------- */

export async function syncAds(): Promise<JobResult> {
  requireCredentials();
  const campaigns: Record<string, string> = {};
  try {
    (await posFetchCampaigns(5)).forEach((c: any) => { campaigns[String(c.id)] = c.name || ''; });
  } catch { /* ไม่มีชื่อแคมเปญก็ใช้ id แทนได้ */ }
  const ads = await posFetchAds(10);
  const rows = ads.map((a) => mapAd(a, campaigns));
  // กันข้อมูลหาย: ถ้า API คืนว่าง (ล่ม/ไม่มีสิทธิ์ชั่วคราว) อย่าเขียนทับตาราง ads ด้วยของว่าง
  // POS /ads_manager/ads_v2 คืน 0 แถวมาตลอด (endpoint ตายแล้ว) — ไม่ใช่ความผิดปกติของรอบนี้
  // จึงไม่ตี skipped ไม่งั้นจะขึ้นป้ายแดงค้างถาวร ค่าแอดจริงมาจาก ad_daily อยู่แล้ว
  if (!rows.length) return jobResult('ads: 0 แอด (ข้ามการเขียนทับ — คงข้อมูลเดิม)');
  await replaceTable('ads', rows, 'ad_id');
  return jobResult(`ads: ${rows.length} แอด`, { rowsWritten: rows.length, scope: 'ads' });
}

/* ---------------- ADMINS (roster + online) ---------------- */

/**
 * บันทึกการเปลี่ยนสถานะออนไลน์ลง admin_online_log (ให้หน้า Admin คำนวณ
 * "ออนไลน์ X ชม. / หาย Y นาที" ของจริง) — non-fatal: ตารางยังไม่ถูกสร้างก็ไม่ล้ม sync
 */
async function logOnlineChanges(rows: { user_id: string; is_online: boolean }[]): Promise<string> {
  if (!rows.length) return '';
  try {
    const now = new Date().toISOString();
    const { error } = await supabase.from('admin_online_log').insert(
      rows.map((r) => ({ user_id: String(r.user_id), is_online: !!r.is_online, changed_at: now }))
    );
    if (error) throw error;
    return ` | log ${rows.length} จุด`;
  } catch (e: any) {
    return ` | log ไม่สำเร็จ: ${String(e.message || e).slice(0, 80)}`;
  }
}

export async function syncAdminsRoster(): Promise<JobResult> {
  requireCredentials();
  const { pages, tokens } = await loadPagesWithTokens();
  const byUser: Record<string, any> = {};
  const errors: string[] = [];
  const failedPages: string[] = []; // เพจที่ดึงพลาดรอบนี้ — ห้ามตัดสินว่าคนของเพจนั้นออฟไลน์/หายไป
  let okPages = 0;

  for (const p of pages) {
    try {
      const res = await withPageToken(String(p.page_id), tokens, (tok) => pageUsers(String(p.page_id), tok));
      okPages++;
      for (const u of res.users) {
        const uid = String(u.id);
        let rec = byUser[uid];
        if (!rec) {
          rec = byUser[uid] = {
            user_id: uid, pos_user_id: '', name: u.name || '', email: u.email || '',
            fb_id: u.fb_id || '', is_online: false, status_in_page: '', pagesList: [],
            permissions: '', department: '', sale_group: '', avatar_url: u.avatar_url || '',
          };
        }
        rec.pagesList.push(p.name);
        if (u.is_online) rec.is_online = true;
        if (u.status_in_page && !rec.status_in_page) rec.status_in_page = String(u.status_in_page);
        if (u.status && !rec.status_in_page) rec.status_in_page = String(u.status);
        const perms = u.page_permissions && u.page_permissions.permissions;
        if (perms && perms.length && !rec.permissions) rec.permissions = perms.join(', ').slice(0, 300);
      }
    } catch (e: any) {
      errors.push(`${p.name}: ${e.message}`);
      failedPages.push(String(p.name || p.page_id));
    }
    await sleep(150);
  }

  // เติมข้อมูลจาก POS users (แผนก / กลุ่มขาย / pos_user_id สำหรับ join กับออเดอร์)
  try {
    const posUsers = await posFetchUsers();
    const pancakeList = Object.keys(byUser).map((k) => byUser[k]);
    for (const pu of posUsers) {
      const u = pu.user || {};
      const posId = String(pu.user_id || u.id || '');
      const match = pancakeList.find((r) =>
        (u.email && r.email && u.email.toLowerCase() === r.email.toLowerCase()) ||
        (u.fb_id && r.fb_id && String(u.fb_id) === String(r.fb_id)));
      if (match) {
        match.pos_user_id = posId;
        match.department = (pu.department && pu.department.name) || '';
        match.sale_group = (pu.sale_group && pu.sale_group.name) || '';
      } else {
        byUser['pos:' + posId] = {
          user_id: 'pos:' + posId, pos_user_id: posId, name: u.name || '', email: u.email || '',
          fb_id: u.fb_id ? String(u.fb_id) : '', is_online: false, status_in_page: '',
          pagesList: [], permissions: '', department: (pu.department && pu.department.name) || '',
          sale_group: (pu.sale_group && pu.sale_group.name) || '', avatar_url: '',
        };
      }
    }
  } catch (e: any) { errors.push(`POS users: ${e.message}`); }

  // กันข้อมูลหาย: ถ้าดึงไม่สำเร็จเลยสักเพจ ห้ามเขียนทับตาราง admins
  if (pages.length && !okPages) {
    throw new Error('ดึงรายชื่อแอดมินไม่สำเร็จทุกเพจ — คงข้อมูลเดิม: ' + errors.slice(0, 3).join('; '));
  }

  const now = new Date().toISOString();
  const rows = Object.keys(byUser).map((k) => {
    const r = byUser[k];
    return {
      user_id: r.user_id, pos_user_id: r.pos_user_id, name: r.name, email: r.email, fb_id: r.fb_id,
      is_online: r.is_online, status_in_page: r.status_in_page,
      pages: r.pagesList.join(', ').slice(0, 400), page_count: r.pagesList.length,
      permissions: r.permissions, department: r.department, sale_group: r.sale_group,
      avatar_url: r.avatar_url, updated_at: now,
    };
  });

  // สถานะเดิม (อ่านทั้งแถว — ใช้ทั้งเทียบ flip, กันเพจล้ม และ carry-forward คนที่หายชั่วคราว)
  const { data: prevRows, error: prevErr } = await supabase.from('admins').select('*');
  const prevList: any[] | null = prevErr ? null : (prevRows || []);
  const newIds: Record<string, boolean> = {};
  rows.forEach((r) => { newIds[r.user_id] = true; });
  const rowById: Record<string, any> = {};
  rows.forEach((r) => { rowById[r.user_id] = r; });

  if (prevList) {
    const touchesFailed = (pr: any) =>
      failedPages.length > 0 && failedPages.some((fp) => String(pr.pages || '').includes(fp));
    for (const pr of prevList) {
      const uid = String(pr.user_id);
      if (!newIds[uid]) {
        // หายจาก roster ใหม่ — ถ้าเพจของเขาดึงพลาดรอบนี้ ให้คงแถวเดิมไว้ (กันหลุดจากระบบชั่วคราว)
        if (touchesFailed(pr)) {
          const kept = { ...pr, updated_at: now };
          rows.push(kept);
          newIds[uid] = true;
          rowById[uid] = kept;
        }
      } else if (pr.is_online === true && rowById[uid].is_online !== true && touchesFailed(pr)) {
        // เดิมออนไลน์ แต่รอบนี้สัญญาณหายเพราะเพจล้ม — คงออนไลน์ไว้ (guard เดียวกับ syncOnlineStatus)
        rowById[uid].is_online = true;
      }
    }
  }

  // flip สถานะออนไลน์ (เทียบได้ต่อเมื่ออ่าน prev สำเร็จ — ห้ามเทียบกับ baseline ว่าง เดี๋ยว log มั่ว)
  let flips: { user_id: string; is_online: boolean }[] = [];
  if (prevList) {
    const prevOnline: Record<string, boolean> = {};
    prevList.forEach((r: any) => { prevOnline[String(r.user_id)] = r.is_online === true; });
    flips = rows.filter((r) => (prevOnline[r.user_id] || false) !== (r.is_online === true))
      .map((r) => ({ user_id: r.user_id, is_online: r.is_online === true }));
    // คนที่เคยออนไลน์แล้วหายจาก roster จริงๆ (ถูกถอดจากทุกเพจ) → ปิด log เป็นออฟไลน์
    prevList.forEach((pr: any) => {
      const uid = String(pr.user_id);
      if (pr.is_online === true && !newIds[uid]) flips.push({ user_id: uid, is_online: false });
    });
  }

  // เขียนแบบไม่ให้ตารางว่าง: upsert ก่อน แล้วค่อยลบแถวที่ไม่อยู่แล้ว
  // (replaceTable เดิม delete-ทั้งตาราง-แล้ว-insert → มีจังหวะที่หน้าเว็บเห็นตารางว่าง)
  await upsertRows('admins', rows, 'user_id');
  if (rows.length) {
    const keep = rows.map((r) => '"' + String(r.user_id).replace(/"/g, '') + '"').join(',');
    const { error: delErr } = await supabase.from('admins').delete().not('user_id', 'in', '(' + keep + ')');
    if (delErr) errors.push(`ลบแถวเก่า: ${delErr.message}`);
  }

  let msg = `admins: ${rows.length} คน`;
  msg += await logOnlineChanges(flips);
  if (prevErr) msg += ' | อ่านสถานะเดิมพลาด (ข้าม log รอบนี้)';
  if (errors.length) msg += ` | ผิดพลาด: ${errors.slice(0, 3).join('; ')}`;
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: failedPages.length,
    unitsOk: okPages, rowsWritten: rows.length, scope: 'admins-roster',
  });
}

/** อัปเดตเฉพาะสถานะออนไลน์ (เบากว่า full roster) */
export async function syncOnlineStatus(): Promise<JobResult> {
  requireCredentials();
  const { pages, tokens } = await loadPagesWithTokens();
  if (!pages.length) return jobResult('ยังไม่มีเพจ', { skipped: 'ไม่มีเพจที่มี token' });
  const { data: existing } = await supabase.from('admins').select('*');
  if (!existing || !existing.length) return syncAdminsRoster();

  const online: Record<string, boolean> = {};
  let checked = 0;
  const failedPages: string[] = [];
  for (const p of pages) {
    try {
      const res = await withPageToken(String(p.page_id), tokens, (tok) => pageUsers(String(p.page_id), tok));
      res.users.forEach((u: any) => { if (u.is_online) online[String(u.id)] = true; });
      checked++;
    } catch { failedPages.push(String(p.name || p.page_id)); }
    await sleep(100);
  }
  if (!checked) throw new Error('เช็คสถานะออนไลน์ไม่ได้สักเพจ');

  const now = new Date().toISOString();
  const changed = existing.filter((r: any) => {
    const want = !!online[String(r.user_id)];
    const cur = r.is_online === true;
    if (want === cur) return false;
    // ปิดออนไลน์ได้ต่อเมื่อเพจของคนนั้นไม่ได้อยู่ในกลุ่มที่ดึงพลาด (กันเพจล่มชั่วคราว)
    if (!want && failedPages.length) {
      const pagesStr = String(r.pages || '');
      for (const fp of failedPages) if (pagesStr.includes(fp)) return false;
    }
    return true;
  }).map((r: any) => ({ ...r, is_online: !!online[String(r.user_id)], updated_at: now }));

  if (changed.length) await upsertRows('admins', changed, 'user_id');
  let msg = `online status: เปลี่ยน ${changed.length} คน (${Object.keys(online).length} ออนไลน์)`;
  msg += await logOnlineChanges(changed.map((r: any) => ({ user_id: r.user_id, is_online: r.is_online })));
  if (failedPages.length) msg += ` | ดึงพลาด ${failedPages.length} เพจ`;
  // rowsWritten ของงานนี้คือ "จำนวนคนที่สถานะเปลี่ยน" ซึ่งขึ้นลงตามธรรมชาติ (กลางคืนเป็น 0 ได้)
  // จึงไม่ส่ง rowsWritten — ไม่งั้นกฎ "แถวหายเกินครึ่ง" จะเตือนมั่วทุกดึก
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: failedPages.length, unitsOk: checked,
  });
}

/* ---------------- ADMIN CHAT DAILY ---------------- */

export async function syncAdminChatForDate(dateStr: string): Promise<JobResult> {
  const { pages, tokens } = await loadPagesWithTokens();
  const from = parsePancakeTime(`${dateStr}T00:00:00`)!;
  const to = parsePancakeTime(`${dateStr}T23:59:59`)!;
  const rows: any[] = [];
  const errors: string[] = [];
  for (const p of pages) {
    try {
      const data = await withPageToken(String(p.page_id), tokens, (tok) => pageUserStats(String(p.page_id), tok, from, to));
      const totals = data.users || {};
      for (const uid of Object.keys(totals)) {
        const u = totals[uid] || {};
        rows.push({
          key: `${dateStr}|${p.page_id}|${uid}`,
          date: dateStr, page_id: String(p.page_id), page_name: p.name,
          user_id: String(uid), user_name: u.user_name || '',
          inbox_count: num(u.inbox_count), comment_count: num(u.comment_count),
          unique_inbox_count: num(u.unique_inbox_count), private_reply_count: num(u.private_reply_count),
          phone_number_count: num(u.phone_number_count), avg_response_ms: num(u.average_response_time),
          updated_at: new Date().toISOString(),
        });
      }
    } catch (e: any) { errors.push(`${p.name}: ${e.message}`); }
    await sleep(150);
  }
  if (rows.length) await upsertRows('admin_chat_daily', rows, 'key');
  let msg = `admin chat ${dateStr}: ${rows.length} แถว`;
  if (errors.length) msg += ` | ผิดพลาด ${errors.length} เพจ`;
  return jobResult(msg, {
    subject: 'เพจ', unitsTotal: pages.length, unitsFailed: errors.length,
    unitsOk: pages.length - errors.length, rowsWritten: rows.length,
    scope: 'admin-chat|' + dateStr,
  });
}

export const syncAdminChatToday = () => syncAdminChatForDate(fmtDateBkk(new Date()));

export async function syncAdminChatBackfill(days = 7): Promise<JobResult> {
  const parts: JobResult[] = [];
  for (let i = days; i >= 1; i--) parts.push(await syncAdminChatForDate(fmtDateBkk(daysAgo(i))));
  // รวมสถิติของทุกวันเป็นใบเดียว — ไม่งั้นตัวเฝ้าระวังเห็นแค่วันสุดท้าย
  const sum = (f: (r: JobResult) => number) => parts.reduce((a, r) => a + (f(r) || 0), 0);
  return jobResult(parts.map((r) => r.message).join(' | '), {
    subject: 'เพจ-วัน',
    unitsTotal: sum((r) => r.unitsTotal || 0),
    unitsFailed: sum((r) => r.unitsFailed || 0),
    unitsOk: sum((r) => r.unitsOk || 0),
    rowsWritten: sum((r) => r.rowsWritten || 0),
    scope: 'admin-chat-backfill|' + days,
  });
}

/* ---------------- DAILY: catch-up + prune ---------------- */

export const syncChatYesterday = () => syncChatStats(daysAgo(1), startOfDayBkk(new Date()));

async function deleteOlder(table: string, col: string, cutoff: string): Promise<number> {
  const { count, error } = await supabase.from(table).delete({ count: 'exact' }).lt(col, cutoff);
  if (error) throw new Error(`prune ${table}: ${error.message}`);
  return count || 0;
}

/**
 * ลบแถวที่เก่ากว่า cutoff ทีละช่วงเวลา (ไล่จากแถวเก่าสุด ช่วงละ stepMs) — ใช้กับคอลัมน์ timestamptz
 * DELETE ก้อนเดียวหลายหมื่นแถวโดน statement timeout: 5 ต.ค. 69 conversations ค้างลบ 4 วัน (~2.4 หมื่นแถว)
 * งานล้มทั้งก้อน แล้วไม่มีรอบไหนลบได้อีก จนค้าง 2.2 แสนแถว (62% ของตาราง)
 * เลย deadline = หยุดไว้ก่อน (done=false) รอบหน้าทำต่อ — ไม่ให้งานรายวันกินเวลาจนโดน GitHub ตัดที่ 30 นาที
 */
async function deleteOlderChunked(
  table: string, col: string, cutoffIso: string, deadline: number, stepMs = 6 * 3600 * 1000,
): Promise<{ n: number; done: boolean }> {
  const cutMs = Date.parse(cutoffIso);
  let n = 0;
  for (;;) {
    const { data, error } = await supabase.from(table).select(col).lt(col, cutoffIso)
      .order(col, { ascending: true }).limit(1);
    if (error) throw new Error(`prune ${table}: ${error.message}`);
    if (!data || !data.length) return { n, done: true };
    if (Date.now() > deadline) return { n, done: false };
    const oldest = Date.parse(String((data[0] as any)[col]));
    n += await deleteOlder(table, col, new Date(Math.min(oldest + stepMs, cutMs)).toISOString());
  }
}

/** budgetMs = เวลาสูงสุดที่ยอมให้ลบทีละช่วง (รวมทุกตาราง) — งานรายวันใช้ค่าตั้งต้น · ล้างของค้างด้วยมือส่งค่ายาวกว่าได้ */
export async function prune(budgetMs = 4 * 60 * 1000): Promise<string> {
  const deadline = Date.now() + budgetMs;
  const cutIso = (d: number) => daysAgo(d).toISOString();
  const cutDate = (d: number) => fmtDateBkk(daysAgo(d));
  let removed = 0;
  const left: string[] = [];
  const errors: string[] = [];
  // ตารางหนึ่งล้ม ตารางอื่นยังต้องได้ล้าง (เดิม conversations ล้มแล้ว sync_log ไม่เคยถูกลบอีกเลย)
  const run = async (fn: () => Promise<number>, optional = false) => {
    try { removed += await fn(); }
    catch (e: any) { if (!optional) errors.push(String((e && e.message) || e)); }
  };
  const chunked = (table: string, col: string, cut: string) => async () => {
    const r = await deleteOlderChunked(table, col, cut, deadline);
    if (!r.done) left.push(table);
    return r.n;
  };
  await run(chunked('conversations', 'updated_at', cutIso(RETENTION_DAYS.CONVERSATIONS)));
  await run(chunked('sync_log', 'ts', cutIso(RETENTION_DAYS.SYNC_LOG)));
  await run(chunked('orders', 'inserted_at', cutIso(RETENTION_DAYS.ORDERS)));
  await run(() => deleteOlder('chat_hourly', 'date', cutDate(RETENTION_DAYS.CHAT_HOURLY)));
  await run(() => deleteOlder('admin_chat_daily', 'date', cutDate(RETENTION_DAYS.ADMIN_CHAT_DAILY)));
  // ตารางใหม่ อาจยังไม่ถูกสร้าง — ข้ามได้โดยไม่ให้งาน prune ทั้งก้อนล้ม
  await run(chunked('admin_online_log', 'changed_at', cutIso(RETENTION_DAYS.ADMIN_ONLINE_LOG)), true);
  await run(() => deleteOlder('ad_daily', 'date', cutDate(RETENTION_DAYS.AD_DAILY)), true);
  await run(() => deleteOlder('chat_engagement_daily', 'date', cutDate(RETENTION_DAYS.CHAT_ENGAGEMENT)), true);
  let msg = `ลบข้อมูลเก่า ${removed} แถว`;
  if (left.length) msg += ` | หมดเวลารอบนี้ ยังเหลือ: ${left.join(', ')} (รอบหน้าทำต่อ)`;
  if (errors.length) throw new Error(msg + ' | ล้ม: ' + errors.join(' ; '));
  return msg;
}

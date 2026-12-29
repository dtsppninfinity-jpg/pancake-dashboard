import { apiReplyScripts } from '@/lib/api/replyscripts';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  const params = await req.json().catch(() => ({}));
  try {
    const data = await apiReplyScripts(params);
    return Response.json(data);
  } catch (e: any) {
    // code = รหัสที่ lib/api/replyscripts.ts ตั้งเอง (conflict / gone) — ไม่ส่งรหัสของฐานข้อมูลออกไป
    return Response.json(
      { error: e?.message || 'ทำรายการไม่สำเร็จ', ...(e?.pnCode ? { code: e.pnCode } : {}) },
      { status: e?.status || 500 },
    );
  }
}

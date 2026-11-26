import { NextResponse } from "next/server";
import { reconcilePayments } from "@/lib/reconcile";

export const dynamic = "force-dynamic";

// يُستدعى من Vercel Cron (vercel.json). لا يُرجع أي بيانات عملاء — أرقام فقط.
export async function GET(req: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const isCron = cronSecret
    ? req.headers.get("authorization") === `Bearer ${cronSecret}`
    : !!req.headers.get("x-vercel-cron");
  if (!isCron) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  try {
    const r = await reconcilePayments({ apply: true });
    const applied = r.matched.filter((m) => m.applied).length;
    console.log("[cron reconcile] checked", r.checkedBookings, "bookings, applied", applied);
    return NextResponse.json({ ok: true, checked: r.checkedBookings, applied });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "error" }, { status: 502 });
  }
}

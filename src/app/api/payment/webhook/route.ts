import { NextResponse } from "next/server";
import { getBookings, updateBooking, type Booking } from "@/lib/store";

export const dynamic = "force-dynamic";

// Webhook من ميسر — يصل حتى لو أغلق العميل المتصفح بعد الدفع،
// وهو ما يمنع بقاء الحجز "قيد الانتظار / مدفوع 0" بعد عملية دفع ناجحة.
// يُسجَّل الرابط في لوحة ميسر: https://sewarmarine.com/api/payment/webhook
// الأحداث: payment_paid (وإن أمكن payment_failed).

const WEBHOOK_SECRET = process.env.MOYASAR_WEBHOOK_SECRET || "";

type Payload = {
  type?: string;
  secret_token?: string;
  data?: {
    id?: string;
    status?: string;
    amount?: number;
    created_at?: string;
    invoice_id?: string | null;
    metadata?: Record<string, unknown> | null;
  };
};

export async function POST(req: Request) {
  let body: Payload;
  try {
    body = (await req.json()) as Payload;
  } catch {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }

  if (WEBHOOK_SECRET && body.secret_token !== WEBHOOK_SECRET) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const p = body.data;
  if (!p || p.status !== "paid") {
    return NextResponse.json({ ok: true, ignored: body.type ?? "unknown" });
  }

  const paidSAR = Math.round((p.amount ?? 0) / 100);
  let bookingId = String(p.metadata?.booking_id ?? "");

  if (!bookingId) {
    // fallback: مطابقة بالمبلغ والوقت للحجوزات الإلكترونية المعلّقة
    try {
      const bookings = await getBookings();
      const when = p.created_at ? new Date(p.created_at).getTime() : Date.now();
      const hit = bookings.find((b) => {
        if (b.payMethod !== "online" || b.status === "cancelled") return false;
        if ((b.paid || 0) >= b.amountDue) return false;
        if (Math.round(b.amountDue) !== paidSAR && Math.round(b.total) !== paidSAR) return false;
        return Math.abs(new Date(b.createdAt).getTime() - when) <= 12 * 3600 * 1000;
      });
      if (hit) bookingId = hit.id;
    } catch {
      /* ignore */
    }
  }

  if (!bookingId) {
    console.error("[Moyasar webhook] paid payment with no matching booking:", p.id);
    return NextResponse.json({ ok: true, matched: false });
  }

  try {
    await updateBooking(bookingId, { paid: paidSAR, status: "confirmed" } as Partial<Booking>);
  } catch {
    return NextResponse.json({ error: "update failed" }, { status: 500 });
  }

  console.log("[Moyasar webhook] booking", bookingId, "marked paid:", paidSAR, "SAR");
  return NextResponse.json({ ok: true, matched: true, bookingId });
}

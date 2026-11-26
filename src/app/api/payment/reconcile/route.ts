import { NextResponse } from "next/server";
import { getBookings, updateBooking, type Booking } from "@/lib/store";

export const dynamic = "force-dynamic";

const SECRET_KEY = process.env.MOYASAR_SECRET_KEY || "";
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "sewar2026";
const CAPTAIN_PASSWORD = process.env.CAPTAIN_PASSWORD || "captain2026";
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || "owner2026";

type Role = "admin" | "captain" | "owner" | null;

function getRole(req: Request): Role {
  const params = new URL(req.url).searchParams;
  const user = req.headers.get("x-admin-user") || params.get("user");
  const pass = req.headers.get("x-admin-password") || params.get("password");
  if (user === ADMIN_USERNAME && pass === ADMIN_PASSWORD) return "admin";
  if (user === "captain" && pass === CAPTAIN_PASSWORD) return "captain";
  if (user === "owner" && pass === OWNER_PASSWORD) return "owner";
  return null;
}

type MoyasarPayment = {
  id: string;
  status: string;
  amount: number;
  fee?: number;
  currency: string;
  description?: string;
  created_at: string;
  invoice_id?: string | null;
  metadata?: Record<string, unknown> | null;
  source?: { type?: string; company?: string; name?: string; number?: string; message?: string } | null;
};

async function moyasarPayments(pages = 4): Promise<MoyasarPayment[]> {
  const auth = "Basic " + Buffer.from(SECRET_KEY + ":").toString("base64");
  const out: MoyasarPayment[] = [];
  for (let page = 1; page <= pages; page++) {
    const res = await fetch(`https://api.moyasar.com/v1/payments?page=${page}&per=50`, {
      headers: { Authorization: auth },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Moyasar ${res.status}: ${await res.text().catch(() => "")}`);
    const data = (await res.json()) as { payments?: MoyasarPayment[] };
    const list = data.payments ?? [];
    out.push(...list);
    if (list.length < 50) break;
  }
  return out;
}

function hoursApart(a: string, b: string) {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) / 3600000;
}

function expectedHalalas(b: Booking) {
  return [Math.round(b.amountDue * 100), Math.round(b.total * 100)];
}

function safePayment(p: MoyasarPayment) {
  return {
    id: p.id,
    status: p.status,
    amountSAR: p.amount / 100,
    created_at: p.created_at,
    description: p.description,
    method: p.source?.type,
    brand: p.source?.company,
    last4: p.source?.number ? String(p.source.number).slice(-4) : undefined,
    message: p.source?.message,
    invoice_id: p.invoice_id ?? undefined,
  };
}

export async function GET(req: Request) {
  const role = getRole(req);
  if (role !== "admin" && role !== "owner" && role !== "captain") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!SECRET_KEY) return NextResponse.json({ error: "Payment not configured" }, { status: 500 });

  const params = new URL(req.url).searchParams;
  const apply = params.get("apply") === "1" && role !== "captain";
  const onlyId = params.get("id");
  const windowHours = Number(params.get("hours")) || 12;

  let payments: MoyasarPayment[];
  try {
    payments = await moyasarPayments();
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Moyasar error" }, { status: 502 });
  }

  const bookings = await getBookings();
  const targets = bookings.filter((b) => {
    if (onlyId) return b.id === onlyId;
    return b.payMethod === "online" && b.status !== "cancelled" && (b.paid || 0) < b.amountDue;
  });

  const used = new Set<string>();
  const matched: Array<Record<string, unknown>> = [];
  const unmatchedBookings: Array<Record<string, unknown>> = [];

  for (const b of targets) {
    const byMeta = payments.find(
      (p) => !used.has(p.id) && String(p.metadata?.booking_id ?? "") === b.id,
    );
    const byAmount = payments.find((p) => {
      if (used.has(p.id)) return false;
      if (!expectedHalalas(b).includes(p.amount)) return false;
      return hoursApart(p.created_at, b.createdAt) <= windowHours;
    });
    const hit = byMeta || byAmount;

    if (!hit) {
      unmatchedBookings.push({ bookingId: b.id, name: b.name, phone: b.phone, amountDue: b.amountDue, createdAt: b.createdAt });
      continue;
    }
    used.add(hit.id);

    const paidNow = hit.status === "paid";
    let applied = false;
    if (apply && paidNow) {
      await updateBooking(b.id, { paid: Math.round(hit.amount / 100), status: "confirmed" } as Partial<Booking>);
      applied = true;
    }
    matched.push({
      bookingId: b.id,
      name: b.name,
      phone: b.phone,
      bookingCreatedAt: b.createdAt,
      amountDue: b.amountDue,
      total: b.total,
      storedPaid: b.paid,
      matchedBy: byMeta ? "metadata" : "amount+time",
      payment: safePayment(hit),
      applied,
    });
  }

  // paid payments in the gateway that no booking claims
  const orphanPaid = payments
    .filter((p) => p.status === "paid" && !used.has(p.id))
    .filter((p) => !bookings.some((b) => (b.paid || 0) >= b.amountDue && expectedHalalas(b).includes(p.amount) && hoursApart(p.created_at, b.createdAt) <= windowHours))
    .slice(0, 20)
    .map(safePayment);

  return NextResponse.json({
    ok: true,
    apply,
    scannedPayments: payments.length,
    checkedBookings: targets.length,
    matched,
    unmatchedBookings,
    orphanPaid,
  });
}

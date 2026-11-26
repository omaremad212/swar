import { getBookings, updateBooking, type Booking } from "@/lib/store";

const SECRET_KEY = process.env.MOYASAR_SECRET_KEY || "";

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


export type ReconcileReport = {
  ok: boolean;
  apply: boolean;
  scannedPayments: number;
  checkedBookings: number;
  matched: Array<Record<string, unknown>>;
  unmatchedBookings: Array<Record<string, unknown>>;
  orphanPaid: Array<Record<string, unknown>>;
};

/** يطابق الحجوزات الإلكترونية المعلّقة مع مدفوعات ميسر، ويحدّث المدفوع/المتبقي عند apply. */
export async function reconcilePayments(opts: { apply: boolean; onlyId?: string | null; windowHours?: number }): Promise<ReconcileReport> {
  if (!SECRET_KEY) throw new Error("Payment not configured");
  const { apply, onlyId } = opts;
  const windowHours = opts.windowHours ?? 12;

  const payments = await moyasarPayments();
  const bookings = await getBookings();
  const targets = bookings.filter((b) => {
    if (onlyId) return b.id === onlyId;
    return b.payMethod === "online" && b.status !== "cancelled" && (b.paid || 0) < b.amountDue;
  });

  const used = new Set<string>();
  const matched: Array<Record<string, unknown>> = [];
  const unmatchedBookings: Array<Record<string, unknown>> = [];

  for (const b of targets) {
    const byMeta = payments.find((p) => !used.has(p.id) && String(p.metadata?.booking_id ?? "") === b.id);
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
      const paidSAR = Math.round(hit.amount / 100);
      const partial = paidSAR < b.total;
      await updateBooking(b.id, {
        paid: paidSAR,
        status: "confirmed",
        // دفع جزئي عبر البوابة = عربون → يظهر المتبقي بشكل صحيح في اللوحة
        payType: partial ? "deposit" : "full",
        deposit: partial ? paidSAR : 0,
      } as Partial<Booking>);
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

  const orphanPaid = payments
    .filter((p) => p.status === "paid" && !used.has(p.id))
    .filter((p) => !bookings.some((b) => (b.paid || 0) >= b.amountDue && expectedHalalas(b).includes(p.amount) && hoursApart(p.created_at, b.createdAt) <= windowHours))
    .slice(0, 20)
    .map(safePayment);

  return { ok: true, apply, scannedPayments: payments.length, checkedBookings: targets.length, matched, unmatchedBookings, orphanPaid };
}

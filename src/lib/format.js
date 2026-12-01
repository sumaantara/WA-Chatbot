// Helper tampilan (tanggal, angka, label) yang dipakai semua halaman.

export const TIMEZONE = process.env.DASHBOARD_TIMEZONE || "Asia/Makassar";

const VISA_LABELS = {
  "skilled-migration": "Skilled Migration",
  "employer-sponsored": "Employer Sponsored",
  "partner-family": "Partner & Family",
  student: "Student",
  "visitor-tourist": "Visitor / Tourist",
  "working-holiday": "Working Holiday",
  citizenship: "Citizenship",
  "refusal-cancellation-overstay": "Refusal / Cancellation / Overstay",
  "business-talent": "Business & Talent",
  "tribunal-ministerial": "Tribunal & Ministerial",
};

export function visaLabel(keyOrLabel) {
  if (!keyOrLabel) return null;
  if (VISA_LABELS[keyOrLabel]) return VISA_LABELS[keyOrLabel];
  // Label dari Insightly, mis. "Employer Sponsored (482/TSS dkk)" -> buang kurung.
  return String(keyOrLabel).replace(/\s*\(.*\)\s*$/, "").trim() || keyOrLabel;
}

function toDate(value) {
  if (!value) return null;
  // Insightly mengirim "2026-11-24 04:13:03" (UTC tanpa zona).
  const s = typeof value === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(value) ? `${value.replace(" ", "T")}Z` : value;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function fmtDate(value) {
  const d = toDate(value);
  if (!d) return "—";
  return d.toLocaleDateString("id-ID", { timeZone: TIMEZONE, day: "numeric", month: "short", year: "numeric" });
}

export function fmtDateTime(value) {
  const d = toDate(value);
  if (!d) return "—";
  return d.toLocaleString("id-ID", {
    timeZone: TIMEZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function timeAgo(value) {
  const d = toDate(value);
  if (!d) return "—";
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "baru saja";
  if (diff < 3600) return `${Math.floor(diff / 60)} menit lalu`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} jam lalu`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} hari lalu`;
  return fmtDate(d);
}

export function fmtMoney(amount, currency) {
  if (amount == null || amount === "") return "—";
  const n = Number(amount);
  if (Number.isNaN(n)) return String(amount);
  const cur = (currency || process.env.DEFAULT_CURRENCY || "AUD").toUpperCase();
  try {
    return n.toLocaleString("id-ID", { style: "currency", currency: cur, maximumFractionDigits: 2 });
  } catch {
    return `${cur} ${n.toLocaleString("id-ID")}`;
  }
}

export function fmtNumber(n) {
  return Number(n || 0).toLocaleString("id-ID");
}

export function pct(part, whole) {
  if (!whole) return "—";
  return `${Math.round((part / whole) * 1000) / 10}%`;
}

export function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts[1]?.[0] || "")).toUpperCase();
}

/** Tanggal (YYYY-MM-DD) di zona waktu dashboard, untuk pengelompokan harian. */
export function dayKey(value) {
  const d = toDate(value);
  if (!d) return null;
  return d.toLocaleDateString("en-CA", { timeZone: TIMEZONE });
}

/** "General Visa Consultation | Indah Melindasari" -> "General Visa Consultation". */
export function consultationType(type) {
  if (!type) return "Konsultasi";
  return String(type).split("|")[0].trim() || type;
}

/** Nominal yang ditampilkan: yang dibayar kalau lunas, harga kalau belum. */
export function bookingAmount(b) {
  return b.paid ? (b.amount_paid != null && Number(b.amount_paid) > 0 ? b.amount_paid : b.price) : b.price;
}

export { toDate };

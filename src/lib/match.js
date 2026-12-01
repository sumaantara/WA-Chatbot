// Pencocokan data antar sumber (Insightly lead, kontak bot, booking Acuity,
// meeting summary Granola). Kuncinya email (huruf kecil) atau nomor telepon
// (9 digit terakhir, supaya +62812..., 0812..., dan 62812... dianggap sama).

export function normEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  return e.includes("@") ? e : null;
}

export function normPhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 8 ? digits.slice(-9) : null;
}

/** Ambil semua alamat email dari teks bebas (mis. daftar attendee Granola). */
export function extractEmails(text) {
  if (!text) return [];
  const found = String(text).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  return [...new Set(found.map((e) => e.toLowerCase()))];
}

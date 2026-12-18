// Menggabungkan semua sumber data jadi satu gambaran per lead:
//   Insightly (lead dari bot WA)  +  bot_contacts (statistik chat dari bot)
//   + consultation_bookings (booking/bayar)  +  meeting_summaries (Granola/manual)
// lalu menghitung funnel: chat masuk -> qualified -> lead CRM -> sudah bayar.

import { query, pool } from "./db.js";
import { isInsightlyConfigured, listRecentLeads, parseLeadDescription } from "./insightly.js";
import { normEmail, normPhone } from "./match.js";
import { dayKey, toDate, visaLabel } from "./format.js";

export const PERIODS = {
  "7d": { label: "7 hari", days: 7 },
  "30d": { label: "30 hari", days: 30 },
  "90d": { label: "90 hari", days: 90 },
  all: { label: "Semua", days: null },
};

async function safeQuery(sql, params) {
  if (!pool) return { rows: [], error: "DATABASE_URL belum diisi" };
  try {
    return await query(sql, params);
  } catch (err) {
    return { rows: [], error: err.message };
  }
}

export async function loadLeads({ forceRefresh = false } = {}) {
  if (!isInsightlyConfigured()) {
    return { leads: [], error: "INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi -- data Leads tidak bisa diambil." };
  }
  try {
    const raw = await listRecentLeads({ limit: 300, forceRefresh });
    return { leads: raw, error: null };
  } catch (err) {
    return { leads: [], error: `Gagal mengambil Leads dari Insightly: ${err.message}` };
  }
}

function leadName(l) {
  return [l.FIRST_NAME, l.LAST_NAME].filter(Boolean).join(" ").trim() || "(tanpa nama)";
}

function bookingMatchesLead(b, lead) {
  if (b.insightly_lead_id && String(b.insightly_lead_id) === String(lead.id)) return true;
  if (b.insightly_lead_id) return false; // sudah dihubungkan manual ke lead lain
  const be = normEmail(b.email);
  if (be && be === lead.emailKey) return true;
  const bp = normPhone(b.phone);
  return Boolean(bp && lead.phoneKey && bp === lead.phoneKey);
}

export function enrichDashboardLeads(rawLeads, { contacts, bookings, summaries }) {
  const contactByLead = new Map();
  const contactByEmail = new Map();
  for (const contact of contacts) {
    if (contact.insightly_lead_id) contactByLead.set(String(contact.insightly_lead_id), contact);
    const email = normEmail(contact.email);
    if (email) contactByEmail.set(email, contact);
  }

  const leads = rawLeads.map((raw) => {
    const parsed = parseLeadDescription(raw.LEAD_DESCRIPTION);
    const lead = {
      id: String(raw.LEAD_ID),
      name: leadName(raw),
      email: raw.EMAIL || null,
      phone: raw.PHONE || null,
      emailKey: normEmail(raw.EMAIL),
      phoneKey: normPhone(raw.PHONE),
      createdAt: raw.DATE_CREATED_UTC,
      visa: visaLabel(parsed.visaCategory),
      raw,
    };
    lead.contact = contactByLead.get(lead.id) || (lead.emailKey && contactByEmail.get(lead.emailKey)) || null;
    if (!lead.visa && lead.contact?.visa_category) lead.visa = visaLabel(lead.contact.visa_category);
    lead.bookings = bookings.filter((booking) => bookingMatchesLead(booking, lead));
    const activeBookings = lead.bookings.filter((booking) => !booking.canceled);
    const paidBookings = activeBookings.filter((booking) => booking.paid);
    lead.paid = paidBookings.length > 0;
    lead.paidAt = paidBookings.length
      ? paidBookings.map((booking) => toDate(booking.created_at)).sort((a, b) => a - b)[0]
      : null;
    lead.amountPaid = paidBookings.reduce(
      (sum, booking) => sum + Number(booking.amount_paid > 0 ? booking.amount_paid : booking.price ?? 0),
      0
    );
    lead.currency = paidBookings[0]?.currency || null;
    lead.nextAppointment = activeBookings
      .map((booking) => toDate(booking.appointment_at))
      .filter((date) => date && date > new Date())
      .sort((a, b) => a - b)[0] || null;
    lead.summaries = summaries.filter((summary) => summary.insightly_lead_id && String(summary.insightly_lead_id) === lead.id);
    lead.meetingSummaryReady = lead.paid && lead.summaries.length > 0;
    lead.stage = lead.meetingSummaryReady ? "summary" : lead.paid ? "paid" : activeBookings.length ? "booked" : "lead";
    return lead;
  });
  leads.sort((a, b) => (toDate(b.createdAt) || 0) - (toDate(a.createdAt) || 0));
  return leads;
}

/**
 * Ambil semua data & gabungkan per lead. Dipanggil oleh halaman Ringkasan,
 * Leads, Booking, dan Meeting Summary.
 */
export async function loadDashboardData({ forceRefresh = false } = {}) {
  const [leadRes, contactsRes, bookingsRes, summariesRes] = await Promise.all([
    loadLeads({ forceRefresh }),
    safeQuery("SELECT * FROM bot_contacts"),
    safeQuery("SELECT * FROM consultation_bookings ORDER BY COALESCE(appointment_at, created_at) DESC"),
    safeQuery(
      "SELECT id, insightly_lead_id, lead_name, lead_email, source, title, meeting_date, consultant_name, created_at FROM meeting_summaries ORDER BY created_at DESC"
    ),
  ]);

  const contacts = contactsRes.rows;
  const bookings = bookingsRes.rows;
  const summaries = summariesRes.rows;

  const leads = enrichDashboardLeads(leadRes.leads, { contacts, bookings, summaries });

  const matchedBookingIds = new Set(leads.flatMap((l) => l.bookings.map((b) => b.id)));
  const unmatchedBookings = bookings.filter((b) => !matchedBookingIds.has(b.id));
  const unmatchedSummaries = summaries.filter((s) => !s.insightly_lead_id);

  return {
    leads,
    contacts,
    bookings,
    summaries,
    unmatchedBookings,
    unmatchedSummaries,
    errors: {
      leads: leadRes.error,
      db: contactsRes.error || bookingsRes.error || summariesRes.error || null,
    },
    syncConfigured: contacts.length > 0,
  };
}

/** Hitung funnel & grafik untuk periode tertentu. */
export function computeMetrics(data, periodKey = "30d") {
  const period = PERIODS[periodKey] || PERIODS["30d"];
  const now = new Date();
  const start = period.days ? new Date(now.getTime() - period.days * 86400000) : null;
  const inRange = (value) => {
    const d = toDate(value);
    return Boolean(d) && (!start || d >= start);
  };

  const chatContacts = data.contacts.filter((c) => inRange(c.first_seen_at));
  const activeContacts = data.contacts.filter((c) => inRange(c.last_seen_at));
  const qualifiedContacts = data.contacts.filter((c) => inRange(c.qualified_at));
  const leadsInRange = data.leads.filter((l) => inRange(l.createdAt));
  const paidLeads = data.leads.filter((l) => l.paid && inRange(l.paidAt));
  const paidLeadIds = new Set(paidLeads.map((lead) => String(lead.id)));
  const summariesInRange = data.summaries.filter((summary) =>
    summary.insightly_lead_id &&
    paidLeadIds.has(String(summary.insightly_lead_id)) &&
    inRange(summary.created_at)
  );

  const funnel = [
    {
      key: "chats",
      label: "Chat masuk",
      hint: "Kontak baru yang chat ke bot WhatsApp",
      value: chatContacts.length,
    },
    {
      key: "qualified",
      label: "Qualified",
      hint: "Dinilai layak konsultasi (CV eligible / ditawari booking RMA)",
      value: qualifiedContacts.length,
    },
    {
      key: "leads",
      label: "Lead di CRM",
      hint: "Lead yang berhasil dibuat bot di Insightly",
      value: leadsInRange.length,
    },
    {
      key: "paid",
      label: "Sudah bayar konsultasi",
      hint: "Lead dari bot yang sudah membayar sesi konsultasi",
      value: paidLeads.length,
    },
  ];
  funnel.forEach((stage, i) => {
    const prev = funnel[i - 1];
    stage.conversion = prev && prev.value ? stage.value / prev.value : null;
  });
  const top = funnel[0].value || Math.max(...funnel.map((f) => f.value), 1);
  funnel.forEach((stage) => (stage.width = top ? Math.max(4, Math.round((stage.value / top) * 100)) : 4));

  // Grafik harian (maks 30 hari terakhir supaya tetap terbaca).
  const chartDays = Math.min(period.days || 30, 30);
  const series = [];
  for (let i = chartDays - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    series.push({ key: dayKey(d), label: d, chats: 0, leads: 0 });
  }
  const byKey = new Map(series.map((s) => [s.key, s]));
  for (const c of data.contacts) {
    const s = byKey.get(dayKey(c.first_seen_at));
    if (s) s.chats += 1;
  }
  for (const l of data.leads) {
    const s = byKey.get(dayKey(l.createdAt));
    if (s) s.leads += 1;
  }
  const seriesMax = Math.max(1, ...series.map((s) => Math.max(s.chats, s.leads)));

  // Kategori visa dari chat masuk di periode ini.
  const visaCounts = new Map();
  for (const c of chatContacts) {
    const label = visaLabel(c.visa_category) || "Belum terdeteksi";
    visaCounts.set(label, (visaCounts.get(label) || 0) + 1);
  }
  const visaBreakdown = [...visaCounts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count);

  const revenueByCurrency = new Map();
  for (const l of paidLeads) {
    const cur = (l.currency || process.env.DEFAULT_CURRENCY || "AUD").toUpperCase();
    revenueByCurrency.set(cur, (revenueByCurrency.get(cur) || 0) + l.amountPaid);
  }

  return {
    period: { key: periodKey in PERIODS ? periodKey : "30d", ...period },
    funnel,
    totals: {
      messages: chatContacts.reduce((s, c) => s + (c.user_message_count || 0), 0),
      activeContacts: activeContacts.length,
      cvReceived: chatContacts.filter((c) => c.cv_received_at).length,
      summaries: summariesInRange.length,
      revenue: [...revenueByCurrency.entries()].map(([currency, amount]) => ({ currency, amount })),
      overallConversion: funnel[0].value ? paidLeads.length / funnel[0].value : null,
    },
    series,
    seriesMax,
    visaBreakdown,
    visaMax: Math.max(1, ...visaBreakdown.map((v) => v.count)),
  };
}

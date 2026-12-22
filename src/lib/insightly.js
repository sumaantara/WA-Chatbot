// Ambil data Leads langsung dari Insightly API (REST v3.1) -- SUMBER UTAMA
// data leads untuk dashboard ini (keputusan eksplisit pemilik bisnis,
// 2026-11-24: "langsung dari Insightly tiap kali dashboard dibuka", BUKAN
// disalin ke database sendiri). Kredensial SAMA dengan yang dipakai bot
// WhatsApp (src/insightly.js di proyek wa-chatbot) untuk generate Lead.
//
// PENTING (ditemukan 2026-11-24 saat membangun dashboard ini): akun
// Insightly ONEderland BUKAN akun baru -- sudah berisi puluhan ribu Leads
// lama dari sumber lain (Tawk.to, formulir web, chatbot LAIN di website,
// dst) sejak 2021. Dashboard ini HANYA boleh menampilkan Leads yang dibuat
// BOT WHATSAPP ini, jadi semua query di sini memfilter berdasarkan DUA
// syarat sekaligus (lihat wa-chatbot/src/insightly.js untuk sisi penulisnya):
//   1. LEAD_SOURCE_ID = "Chatbots" (CHATBOT_LEAD_SOURCE_ID) -- TAPI source
//      ini TERNYATA dipakai BERSAMA chatbot lain di website ONEderland
//      sejak 2025, jadi TIDAK CUKUP sendirian untuk identifikasi bot WA.
//   2. Lead itu bertag "wachatbot" (LEAD_TAG) -- inilah penanda yang
//      BENAR-BENAR unik untuk bot WhatsApp ini.
// Insightly TIDAK mendukung filter berdasarkan tag lewat endpoint Search
// (field "TAGS" ditolak dengan error), jadi strategi yang dipakai: filter
// di sisi Insightly berdasarkan Lead Source dulu (mengecilkan jumlah data
// yang ditarik dari puluhan ribu jadi beberapa ribu), LALU filter tag
// "wachatbot" di SISI KITA dari hasil itu (lihat `filterByWaChatbotTag()`).
//
// Endpoint list biasa (`GET /Leads`) TIDAK mendukung $orderby/$filter
// dengan baik di akun ini (selalu mengembalikan urutan ASCENDING by
// insertion, mengabaikan parameter sorting) -- jadi dipakai endpoint
// `GET /Leads/Search?field_name=...&field_value=...` yang mendukung
// top/skip dengan benar, dikombinasikan dengan strategi "cari total lalu
// skip ke ekor" di bawah supaya Leads TERBARU yang tampil duluan.

const API_KEY = process.env.INSIGHTLY_API_KEY;
const POD = process.env.INSIGHTLY_POD;

// HARUS SAMA dengan nilai di wa-chatbot/.env.
const CHATBOT_LEAD_SOURCE_ID = process.env.INSIGHTLY_CHATBOT_LEAD_SOURCE_ID
  ? Number(process.env.INSIGHTLY_CHATBOT_LEAD_SOURCE_ID)
  : 3832232;
const CASE_TICKET_ORGANISATION_NAME = "ONE derland Consulting";
const LEAD_TAG = (process.env.INSIGHTLY_LEAD_TAG || "wachatbot").toLowerCase();

function hasWaChatbotTag(lead) {
  return Array.isArray(lead.TAGS) && lead.TAGS.some((t) => (t.TAG_NAME || "").toLowerCase() === LEAD_TAG);
}

export function isInsightlyConfigured() {
  return Boolean(API_KEY && POD);
}

function apiBase() {
  return `https://api.${POD}.insightly.com/v3.1`;
}

function authHeader() {
  const token = Buffer.from(`${API_KEY}:`).toString("base64");
  return { Authorization: `Basic ${token}` };
}

// Insightly membatasi 10 panggilan API per detik per akun (HTTP 429 kalau
// dilanggar) -- ditemukan 2026-11-24 saat strategi "binary search total"
// di bawah ini sempat memanggil API beruntun lebih cepat dari itu. Dua
// jaring pengaman dipasang: (1) jeda minimum antar panggilan supaya tidak
// pernah lebih dari ~8/detik, (2) retry dengan jeda lebih panjang kalau
// toh masih kena 429 (mis. ada proses lain yang juga memanggil API
// bersamaan, seperti bot WA yang sedang generate Lead).
const MIN_CALL_INTERVAL_MS = 130; // ~7-8 panggilan/detik, di bawah batas 10/detik
let lastCallAt = 0;

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function throttledFetch(url, options) {
  const wait = MIN_CALL_INTERVAL_MS - (Date.now() - lastCallAt);
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();

  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, options);
    if (res.status !== 429) return res;
    const backoff = 600 * (attempt + 1);
    console.warn(`[insightly-dashboard] Kena rate limit Insightly (429), coba lagi dalam ${backoff}ms...`);
    await sleep(backoff);
    lastCallAt = Date.now();
  }
  return fetch(url, options); // percobaan terakhir, apa adanya
}

async function fetchLeadsPage({ top, skip }) {
  const url = `${apiBase()}/Leads/Search?field_name=LEAD_SOURCE_ID&field_value=${CHATBOT_LEAD_SOURCE_ID}&top=${top}&skip=${skip}`;
  const res = await throttledFetch(url, { headers: authHeader() });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

// --- Estimasi total jumlah Leads bersumber WhatsApp, supaya kita bisa
// langsung "skip" ke bagian EKOR (= paling baru, karena endpoint Search
// selalu mengembalikan urutan ascending by insertion) tanpa harus menarik
// seluruh data tiap kali. Di-cache di memori proses & diperbarui secara
// murah (linear probe) tiap kali dashboard dibuka, bukan binary search
// penuh ulang setiap saat.
let totalCache = { total: null, lastProbeAt: 0 };
const PROBE_MIN_INTERVAL_MS = 15_000;
const LINEAR_PROBE_MAX_STEPS = 80; // cukup untuk leads baru yang masuk dalam ~15 detik terakhir

async function countAt(skip) {
  const data = await fetchLeadsPage({ top: 1, skip });
  return Array.isArray(data) ? data.length : 0;
}

async function binarySearchTotal(loStart = 0, hiStart = 4000) {
  let lo = loStart;
  let hi = hiStart;
  // pastikan hi benar2 kosong, kalau belum, lipat gandakan dulu
  // (jaring pengaman kalau jumlah leads WhatsApp sudah tumbuh jauh melebihi hiStart)
  let guard = 0;
  while ((await countAt(hi)) > 0 && guard < 20) {
    hi *= 2;
    guard++;
  }
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const c = await countAt(mid);
    if (c > 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function getTotalCount({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (totalCache.total == null) {
    totalCache.total = await binarySearchTotal();
    totalCache.lastProbeAt = now;
    return totalCache.total;
  }
  if (forceRefresh || now - totalCache.lastProbeAt > PROBE_MIN_INTERVAL_MS) {
    let t = totalCache.total;
    let steps = 0;
    while (steps < LINEAR_PROBE_MAX_STEPS && (await countAt(t)) > 0) {
      t += 1;
      steps += 1;
    }
    if (steps === LINEAR_PROBE_MAX_STEPS) {
      // lonjakan leads baru lebih dari batas probe linear -- lakukan binary
      // search penuh dari titik ini supaya tidak terus-menerus linear 1-per-1.
      t = await binarySearchTotal(t, t + 5000);
    }
    totalCache.total = t;
    totalCache.lastProbeAt = now;
  }
  return totalCache.total;
}

const CACHE_TTL_MS = 20_000;
let leadsCache = { at: 0, key: null, data: null };

/**
 * Ambil Leads TERBARU dari bot WhatsApp (urut dari yang paling baru dibuat
 * duluan), sampai `limit` item. Dipakai untuk halaman daftar leads.
 *
 * Karena Lead Source "Chatbots" dipakai BERSAMA chatbot lain (lihat catatan
 * di atas file ini), kita ambil jendela data dari ekor (leads Source
 * "Chatbots" TERBARU) lebih besar dari `limit`, lalu saring di sisi kita
 * untuk yang bertag "wachatbot" saja. Kalau hasil saringan masih kurang
 * dari `limit` dan masih ada data lebih lama yang belum ditarik, jendelanya
 * diperbesar bertahap (maks beberapa kali) -- supaya tetap dapat `limit`
 * leads TERBARU milik bot WA, bukan cuma leads dari "Chatbots" secara umum.
 */
export async function listRecentLeads({ limit = 200, forceRefresh = false } = {}) {
  if (!isInsightlyConfigured()) {
    throw new Error("INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di .env");
  }

  const cacheKey = `limit:${limit}`;
  if (!forceRefresh && leadsCache.data && leadsCache.key === cacheKey && Date.now() - leadsCache.at < CACHE_TTL_MS) {
    return leadsCache.data;
  }

  const total = await getTotalCount({ forceRefresh });

  let windowSize = Math.max(limit * 3, 60);
  let filtered = [];
  const MAX_EXPANSIONS = 5;
  for (let attempt = 0; attempt <= MAX_EXPANSIONS; attempt++) {
    const skip = Math.max(0, total - windowSize);
    const data = await fetchLeadsPage({ top: Math.min(windowSize, total), skip });
    filtered = data.filter(hasWaChatbotTag);
    const reachedStart = skip === 0;
    if (filtered.length >= limit || reachedStart || attempt === MAX_EXPANSIONS) {
      break;
    }
    windowSize *= 3; // perbesar jendela, coba lagi dari ekor yang lebih jauh ke belakang
  }

  filtered.sort((a, b) => new Date(b.DATE_CREATED_UTC) - new Date(a.DATE_CREATED_UTC));
  const result = filtered.slice(0, limit);

  leadsCache = { at: Date.now(), key: cacheKey, data: result };
  return result;
}

/**
 * Ambil 1 Lead berdasarkan LEAD_ID (dipakai di halaman detail lead). TIDAK
 * memfilter berdasarkan LEAD_SOURCE_ID -- kalau konsultan punya link
 * langsung ke Lead manapun di Insightly, halaman detail tetap bisa
 * menampilkannya.
 */
export async function getLeadById(leadId) {
  if (!isInsightlyConfigured()) {
    throw new Error("INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di .env");
  }
  const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}`, {
    headers: authHeader(),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

function meetingSummaryNote(summary) {
  const date = summary.meeting_date
    ? String(summary.meeting_date).slice(0, 10)
    : null;
  const title = (String(summary.title || "").trim() || "Meeting summary").slice(0, 255);
  const marker = `[Dashboard Meeting Summary: ${summary.id}]`;
  const details = [
    marker,
    date && `Tanggal meeting: ${date}`,
    summary.consultant_name && `Konsultan: ${summary.consultant_name}`,
    summary.attendees && `Peserta: ${summary.attendees}`,
    summary.external_url && `Sumber: ${summary.external_url}`,
    "",
    String(summary.summary || "").trim(),
  ].filter((line) => line !== null && line !== undefined && line !== "");

  return { TITLE: title, BODY: details.join("\n") };
}

function numericNoteId(noteId) {
  const value = Number(noteId);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("ID Note Insightly tidak valid untuk diperbarui.");
  }
  return value;
}

async function leadNotes(leadId) {
  const notes = [];
  const pageSize = 100;
  const maxPages = 50;
  for (let page = 0; page < maxPages; page++) {
    const url = `${apiBase()}/Leads/${encodeURIComponent(leadId)}/Notes?top=${pageSize}&skip=${page * pageSize}`;
    const res = await throttledFetch(url, { headers: authHeader() });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
    }
    const data = await res.json();
    if (!Array.isArray(data)) {
      throw new Error("Insightly mengembalikan format Notes yang tidak valid.");
    }
    notes.push(...data);
    if (data.length < pageSize) return notes;
  }
  throw new Error("Lead memiliki terlalu banyak Note untuk memastikan ekspor tidak membuat duplikat.");
}

async function updateMeetingSummaryNote(leadId, noteId, payload) {
  const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}/Notes`, {
    method: "PUT",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, NOTE_ID: numericNoteId(noteId) }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
}

export async function exportMeetingSummaryToInsightly(summary) {
  if (!isInsightlyConfigured()) {
    throw new Error("INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di .env");
  }

  const leadId = String(summary.insightly_lead_id || "");
  if (!/^\d+$/.test(leadId)) {
    throw new Error("Meeting summary harus dihubungkan ke Lead Insightly terlebih dahulu.");
  }
  if (!summary.id) {
    throw new Error("ID meeting summary tidak valid.");
  }

  const lead = await getLeadById(leadId);
  if (!lead) {
    throw new Error(`Lead Insightly #${leadId} tidak ditemukan.`);
  }

  const payload = meetingSummaryNote(summary);
  let noteId = summary.insightly_note_id ? String(summary.insightly_note_id) : null;
  if (noteId && !/^\d+$/.test(noteId)) {
    throw new Error("ID Note Insightly yang tersimpan tidak valid.");
  }
  if (noteId && String(summary.insightly_note_lead_id) !== leadId) {
    throw new Error("Meeting summary ini sudah diekspor ke Lead lain dan tidak dapat dipindahkan otomatis.");
  }

  if (noteId) {
    const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}/Notes`, {
      method: "PUT",
      headers: { ...authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, NOTE_ID: numericNoteId(noteId) }),
    });
    if (res.status === 404) {
      noteId = null;
    } else if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
    } else {
      return { noteId, action: "updated" };
    }
  }

  const marker = `[Dashboard Meeting Summary: ${summary.id}]`;
  const existingNote = (await leadNotes(leadId))
    .find((note) => String(note.BODY || "").includes(marker));
  if (existingNote) {
    noteId = String(existingNote.NOTE_ID || "");
    if (!/^\d+$/.test(noteId)) {
      throw new Error("Note ekspor sebelumnya ditemukan, tetapi ID Note tidak valid.");
    }
    await updateMeetingSummaryNote(leadId, noteId, payload);
    return { noteId, action: "updated" };
  }

  const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}/Notes`, {
    method: "POST",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const note = await res.json();
  if (!/^\d+$/.test(String(note?.NOTE_ID || ""))) {
    throw new Error("Insightly menerima Note tetapi tidak mengembalikan NOTE_ID yang valid.");
  }
  return { noteId: String(note.NOTE_ID), action: "created" };
}

// Keep the chatbot's pre-consultation briefing as a dedicated Insightly Note.
// The stable marker lets retries update the same Note instead of creating duplicates.
export async function exportInitialAssessmentToInsightly(assessment, { caseManagerName, rmaName, appointmentAt } = {}) {
  if (!isInsightlyConfigured()) {
    throw new Error("INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di environment.");
  }
  const leadId = String(assessment.lead_id || "");
  if (!/^\d+$/.test(leadId)) {
    throw new Error("lead_id harus berupa ID numerik Lead Insightly.");
  }
  const lead = await getLeadById(leadId);
  if (!lead) throw new Error(`Lead Insightly #${leadId} tidak ditemukan.`);
  if (!String(caseManagerName || "").trim()) throw new Error("Case Manager untuk kategori visa belum ditentukan.");
  if (!String(rmaName || "").trim()) throw new Error("Nama RMA belum tersedia dari data booking.");

  const marker = `[Dashboard Initial Assessment: ${leadId}]`;
  const answers = assessment.assessment_answers || {};
  const labels = {
    full_name: "Nama lengkap", date_of_birth_or_age: "Tanggal lahir / usia",
    current_location: "Lokasi saat ini", nationality_citizenship: "Kewarganegaraan",
    marital_status: "Status pernikahan", children: "Anak", previous_relationship: "Hubungan sebelumnya",
    health_issue: "Isu kesehatan", character_issue: "Isu karakter", family_whereabouts: "Lokasi keluarga",
    relatives_partners_in_australia: "Kerabat / pasangan di Australia", australian_visa: "Visa Australia",
    arrival_date: "Tanggal kedatangan", breach_of_visa_conditions: "Pelanggaran kondisi visa",
    visa_refusal: "Penolakan visa", visa_cancellation: "Pembatalan visa", overstay: "Overstay",
    immigration_travel_history: "Riwayat imigrasi / perjalanan", current_occupation: "Pekerjaan saat ini",
    occupation_preference: "Preferensi pekerjaan", english_test: "Tes bahasa Inggris",
    english_test_type: "Jenis tes bahasa Inggris", english_test_date: "Tanggal tes bahasa Inggris",
    previous_australian_company_sponsorship: "Sponsorship perusahaan Australia sebelumnya",
    skills_assessment: "Skills assessment", education_history: "Riwayat pendidikan", work_experience: "Pengalaman kerja",
  };
  const body = [
    marker,
    `Case Manager: ${String(caseManagerName).trim()}`,
    `RMA konsultasi: ${String(rmaName).trim()}`,
    appointmentAt && `Jadwal konsultasi: ${String(appointmentAt)}`,
    "Briefing Initial Assessment — pra-konsultasi RMA",
    `Kategori: ${assessment.category}`,
    `Tahap: ${assessment.stage}`,
    `Dikumpulkan: ${assessment.collected_at}`,
    "",
    ...Object.entries(labels).map(([key, label]) => `${label}: ${String(answers[key] || "").trim()}`),
  ].filter((line) => line !== null && line !== undefined && line !== "").join("\n");
  const payload = {
    TITLE: `${String(caseManagerName).trim()} - Notes for Meeting ${String(rmaName).trim()}`.slice(0, 255),
    BODY: body,
  };
  const existing = (await leadNotes(leadId)).find((note) => String(note.BODY || "").includes(marker));
  const url = `${apiBase()}/Leads/${encodeURIComponent(leadId)}/Notes`;
  const res = await throttledFetch(url, {
    method: existing ? "PUT" : "POST",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify(existing ? { ...payload, NOTE_ID: numericNoteId(existing.NOTE_ID) } : payload),
  });
  if (!res.ok) {
    const errorBody = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${errorBody.slice(0, 300)}`);
  }
  return { noteId: existing?.NOTE_ID ? String(existing.NOTE_ID) : null, action: existing ? "updated" : "created" };
}

/**
 * Hapus 1 Lead (dipakai untuk membersihkan Lead TEST dari dashboard ini
 * sendiri kalau dibutuhkan -- bukan dipakai dalam alur normal konsultan).
 */
export async function deleteLead(leadId) {
  if (!isInsightlyConfigured()) {
    throw new Error("INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di .env");
  }
  const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}`, {
    method: "DELETE",
    headers: authHeader(),
  });
  if (!res.ok && res.status !== 404) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
}

async function searchLead(fieldName, fieldValue, matches) {
  const url = `${apiBase()}/Leads/Search?field_name=${encodeURIComponent(fieldName)}&field_value=${encodeURIComponent(fieldValue)}&top=100`;
  const res = await throttledFetch(url, { headers: authHeader() });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const leads = await res.json();
  return Array.isArray(leads) ? leads.find(matches) || null : null;
}

async function searchLeads(fieldName, fieldValue) {
  const url = `${apiBase()}/Leads/Search?field_name=${encodeURIComponent(fieldName)}&field_value=${encodeURIComponent(fieldValue)}&top=100`;
  const res = await throttledFetch(url, { headers: authHeader() });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const leads = await res.json();
  return Array.isArray(leads) ? leads : [];
}

export async function findOrCreateAcuityLead({ email, phone, name }) {
  if (!isInsightlyConfigured()) {
    throw new Error("INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di .env");
  }

  const candidates = new Map();
  const uncertainCandidates = new Map();
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const normalizedPhone = String(phone || "").replace(/\D/g, "");

  if (normalizedEmail) {
    const leads = await searchLeads("EMAIL", normalizedEmail);
    for (const lead of leads) {
      if (!lead?.LEAD_ID) continue;
      const id = String(lead.LEAD_ID);
      if (String(lead.EMAIL || "").trim().toLowerCase() === normalizedEmail) candidates.set(id, lead);
      else uncertainCandidates.set(id, lead);
    }
  }
  if (normalizedPhone) {
    const leads = await searchLeads("PHONE", normalizedPhone);
    for (const lead of leads) {
      if (!lead?.LEAD_ID) continue;
      const candidatePhone = String(lead.PHONE || "").replace(/\D/g, "");
      const id = String(lead.LEAD_ID);
      if (candidatePhone.length >= 9 && candidatePhone.slice(-9) === normalizedPhone.slice(-9)) candidates.set(id, lead);
      else uncertainCandidates.set(id, lead);
    }
  }

  if (candidates.size > 1) {
    return { status: "AMBIGUOUS", candidates: [...candidates.values()].map((lead) => ({
      id: String(lead.LEAD_ID),
      name: [lead.FIRST_NAME, lead.LAST_NAME].filter(Boolean).join(" "),
      email: lead.EMAIL || null,
    })) };
  }
  const conflictingUncertain = [...uncertainCandidates.entries()].filter(([id]) => !candidates.has(id));
  if (conflictingUncertain.length) {
    return { status: "AMBIGUOUS", candidates: [
      ...candidates.values(),
      ...conflictingUncertain.map(([, lead]) => lead),
    ].map((lead) => ({
      id: String(lead.LEAD_ID),
      name: [lead.FIRST_NAME, lead.LAST_NAME].filter(Boolean).join(" "),
      email: lead.EMAIL || null,
    })) };
  }
  if (candidates.size === 1) {
    const lead = candidates.values().next().value;
    return {
      status: "MATCHED",
      match: {
        id: String(lead.LEAD_ID),
        name: [lead.FIRST_NAME, lead.LAST_NAME].filter(Boolean).join(" "),
        email: lead.EMAIL || normalizedEmail || null,
      },
    };
  }

  // Insightly search can return a candidate whose stored contact value is
  // formatted differently or incomplete. Fail closed: do not create a new
  // Lead when either contact search returned an unverified existing record.
  if (uncertainCandidates.size) {
    return { status: "AMBIGUOUS", candidates: [...uncertainCandidates.values()].map((lead) => ({
      id: String(lead.LEAD_ID),
      name: [lead.FIRST_NAME, lead.LAST_NAME].filter(Boolean).join(" "),
      email: lead.EMAIL || null,
    })) };
  }

  const nameParts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!nameParts.length && !normalizedEmail && !normalizedPhone) {
    return { status: "NO_MATCH", candidates: [] };
  }

  const lastName = nameParts.pop() || "Acuity Booking";
  const payload = {
    LAST_NAME: lastName,
    ORGANISATION_NAME: CASE_TICKET_ORGANISATION_NAME,
  };
  if (nameParts.length) payload.FIRST_NAME = nameParts.join(" ");
  if (normalizedEmail) payload.EMAIL = normalizedEmail;
  if (normalizedPhone) payload.PHONE = normalizedPhone;

  const res = await throttledFetch(`${apiBase()}/Leads`, {
    method: "POST",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const lead = await res.json();
  if (!lead?.LEAD_ID) {
    throw new Error("Insightly berhasil menerima Lead Acuity tetapi tidak mengembalikan LEAD_ID.");
  }
  return {
    status: "MATCHED",
    created: true,
    match: {
      id: String(lead.LEAD_ID),
      name: [lead.FIRST_NAME, lead.LAST_NAME].filter(Boolean).join(" ") || String(name || "").trim(),
      email: lead.EMAIL || normalizedEmail || null,
    },
  };
}

function caseTicketDescription(ticket, includeSummary = true) {
  const ticketCode = String(ticket.ticket_code || ticket.id);
  const startMarker = `[Case Ticket: ${ticketCode}]`;
  const endMarker = `[/Case Ticket: ${ticketCode}]`;
  const lines = [
    startMarker,
    `Ticket code: ${ticketCode}`,
    ticket.case_manager_category && `Case manager category: ${ticket.case_manager_category}`,
    ticket.status && `Status: ${ticket.status}`,
    ticket.visa_category && `Visa category: ${ticket.visa_category}`,
    ticket.complexity_reason && `Complexity reason: ${ticket.complexity_reason}`,
    includeSummary && ticket.case_summary && `Case summary: ${ticket.case_summary}`,
    endMarker,
  ].filter(Boolean);
  return { startMarker, endMarker, block: lines.join("\n") };
}

function caseTicketNote(ticket) {
  const ticketCode = String(ticket.ticket_code || ticket.id);
  const marker = `[Dashboard Case Ticket: ${ticketCode}]`;
  const details = [
    marker,
    `Ticket code: ${ticketCode}`,
    ticket.case_manager_category && `Case manager category: ${ticket.case_manager_category}`,
    ticket.status && `Status: ${ticket.status}`,
    ticket.visa_category && `Visa category: ${ticket.visa_category}`,
    ticket.complexity_reason && `Complexity reason: ${ticket.complexity_reason}`,
    ticket.case_summary && `Case summary: ${ticket.case_summary}`,
  ].filter(Boolean);
  return {
    TITLE: `Case ticket ${ticketCode}`,
    BODY: details.join("\n"),
  };
}

async function upsertCaseTicketNote(leadId, ticket) {
  const ticketCode = String(ticket.ticket_code || ticket.id);
  const marker = `[Dashboard Case Ticket: ${ticketCode}]`;
  const payload = caseTicketNote(ticket);
  const existingNote = (await leadNotes(leadId))
    .find((note) => String(note.BODY || "").includes(marker));

  if (existingNote) {
    const noteId = String(existingNote.NOTE_ID || "");
    if (!/^\d+$/.test(noteId)) {
      throw new Error("Note tiket Insightly ditemukan, tetapi ID Note tidak valid.");
    }
    const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}/Notes`, {
      method: "PUT",
      headers: { ...authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, NOTE_ID: numericNoteId(noteId) }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
    }
    return { noteId, action: "updated" };
  }

  const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}/Notes`, {
    method: "POST",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const note = await res.json();
  if (!/^\d+$/.test(String(note?.NOTE_ID || ""))) {
    throw new Error("Insightly menerima Note tiket tetapi tidak mengembalikan NOTE_ID yang valid.");
  }
  return { noteId: String(note.NOTE_ID), action: "created" };
}

function mergeCaseTicketDescription(description, ticket) {
  const current = String(description || "");
  const { startMarker, endMarker, block } = caseTicketDescription(ticket);
  const start = current.indexOf(startMarker);
  if (start >= 0) {
    const end = current.indexOf(endMarker, start);
    if (end >= 0) {
      const outsideBlock = `${current.slice(0, start)}${current.slice(end + endMarker.length)}`;
      const summaryAlreadyOutside = ticket.case_summary &&
        outsideBlock.includes(String(ticket.case_summary).trim());
      const updatedBlock = caseTicketDescription(ticket, !summaryAlreadyOutside).block;
      return `${current.slice(0, start)}${updatedBlock}${current.slice(end + endMarker.length)}`.trim();
    }
  }
  const summaryAlreadyPresent = ticket.case_summary &&
    current.includes(String(ticket.case_summary).trim());
  const newBlock = summaryAlreadyPresent
    ? caseTicketDescription(ticket, false).block
    : block;
  return [current.trim(), newBlock].filter(Boolean).join("\n\n");
}

function hasCaseTicketBlock(description) {
  const current = String(description || "");
  let searchFrom = 0;
  while (true) {
    const start = current.indexOf("[Case Ticket:", searchFrom);
    if (start < 0) return false;
    const markerEnd = current.indexOf("]", start);
    if (markerEnd < 0) return false;
    const ticketCode = current.slice(start + "[Case Ticket:".length, markerEnd).trim();
    if (ticketCode && current.includes(`[/Case Ticket: ${ticketCode}]`, markerEnd)) return true;
    searchFrom = markerEnd + 1;
  }
}

function hasCaseTicketBlockForTicket(description, ticket) {
  const current = String(description || "");
  const { startMarker, endMarker } = caseTicketDescription(ticket);
  const start = current.indexOf(startMarker);
  return start >= 0 && current.indexOf(endMarker, start + startMarker.length) >= 0;
}

async function updateLeadForCaseTicket(leadId, description) {
  const numericLeadId = Number(leadId);
  if (!Number.isSafeInteger(numericLeadId)) {
    throw new Error("ID Lead Insightly tidak valid untuk diperbarui.");
  }
  const res = await throttledFetch(`${apiBase()}/Leads/${encodeURIComponent(leadId)}`, {
    method: "PUT",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify({
      LEAD_ID: numericLeadId,
      LEAD_DESCRIPTION: description,
      LEAD_SOURCE_ID: CHATBOT_LEAD_SOURCE_ID,
      ORGANISATION_NAME: CASE_TICKET_ORGANISATION_NAME,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
}

async function createLeadFromCaseTicket(ticket) {
  const contactName = String(ticket.bot_contact_name || "").trim();
  const nameParts = contactName.split(/\s+/).filter(Boolean);
  const lastName = nameParts.length ? nameParts.pop() : `Ticket ${ticket.ticket_code || ticket.id}`;
  const payload = {
    LAST_NAME: lastName,
    LEAD_SOURCE_ID: CHATBOT_LEAD_SOURCE_ID,
    ORGANISATION_NAME: CASE_TICKET_ORGANISATION_NAME,
  };
  if (nameParts.length) payload.FIRST_NAME = nameParts.join(" ");
  if (ticket.bot_contact_email) payload.EMAIL = ticket.bot_contact_email;
  if (ticket.bot_contact_phone) payload.PHONE = ticket.bot_contact_phone;

  const res = await throttledFetch(`${apiBase()}/Leads`, {
    method: "POST",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Insightly API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const lead = await res.json();
  if (!lead?.LEAD_ID) {
    throw new Error("Insightly berhasil menerima Lead tetapi tidak mengembalikan LEAD_ID.");
  }
  return String(lead.LEAD_ID);
}

export async function importCaseTicketToInsightly(ticket) {
  if (!isInsightlyConfigured()) {
    throw new Error("INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di .env");
  }

  let lead = null;
  if (ticket.insightly_lead_id) {
    lead = await getLeadById(ticket.insightly_lead_id);
  }
  if (!lead && ticket.contact_insightly_lead_id) {
    lead = await getLeadById(ticket.contact_insightly_lead_id);
  }

  const email = String(ticket.bot_contact_email || "").trim().toLowerCase();
  if (!lead && email) {
    lead = await searchLead(
      "EMAIL",
      ticket.bot_contact_email,
      (candidate) => String(candidate.EMAIL || "").trim().toLowerCase() === email
    );
  }

  const phone = String(ticket.bot_contact_phone || "").replace(/\D/g, "");
  if (!lead && phone) {
    lead = await searchLead(
      "PHONE",
      ticket.bot_contact_phone,
      (candidate) => String(candidate.PHONE || "").replace(/\D/g, "") === phone
    );
  }

  if (!lead) {
    const leadId = await createLeadFromCaseTicket(ticket);
    const note = await upsertCaseTicketNote(leadId, ticket);
    return { leadId, action: "created", noteId: note.noteId };
  }

  const note = await upsertCaseTicketNote(String(lead.LEAD_ID), ticket);
  return { leadId: String(lead.LEAD_ID), action: note.action, noteId: note.noteId };
}

/**
 * Pecah LEAD_DESCRIPTION (yang diisi bot WA, lihat wa-chatbot/src/insightly.js)
 * jadi { visaCategory, summaryBody } supaya tampilan dashboard lebih rapi
 * daripada menampilkan 1 blok teks panjang mentah-mentah.
 */
export function parseLeadDescription(description) {
  if (!description) return { visaCategory: null, summaryBody: "" };
  const match = description.match(/Kategori visa terdeteksi:\s*([^.]+)\./);
  const visaCategory = match ? match[1].trim() : null;
  const parts = description.split(/\n\n/);
  const summaryBody = parts.length > 1 ? parts.slice(1).join("\n\n") : description;
  return { visaCategory, summaryBody };
}

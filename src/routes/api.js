// Endpoint integrasi (dipanggil Zapier, BUKAN dibuka di browser):
//   POST /api/granola  -> meeting summary dari Granola (trigger "Note Added to
//                         Granola Folder" / "Note Shared to Zapier")
//   POST /api/acuity   -> booking & status bayar dari Acuity (trigger
//                         "New Appointment" / "Appointment Rescheduled" /
//                         "Appointment Canceled")
//   GET  /api/health   -> cek dashboard hidup (tanpa token)
//
// Semua endpoint POST wajib membawa token INTEGRATION_TOKEN, lewat salah
// satu: header "Authorization: Bearer <token>", header "X-Api-Key: <token>",
// atau query "?token=<token>".

import crypto from "node:crypto";
import express from "express";
import { query, pool } from "../lib/db.js";
import { loadLeads } from "../lib/data.js";
import { normEmail, normPhone, extractEmails } from "../lib/match.js";

const router = express.Router();
router.use(express.json({ limit: "5mb" }));
router.use(express.urlencoded({ extended: true, limit: "5mb" }));

const OWN_DOMAINS = (process.env.COMPANY_EMAIL_DOMAINS || "onederland.com.au,onederland.com")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

function tokensMatch(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function requireToken(req, res, next) {
  const expected = process.env.INTEGRATION_TOKEN;
  if (!expected) {
    return res.status(503).json({ ok: false, error: "INTEGRATION_TOKEN belum diisi di environment dashboard." });
  }
  const header = req.get("authorization") || "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : req.get("x-api-key") || req.query.token;
  if (!tokensMatch(given, expected)) {
    return res.status(401).json({ ok: false, error: "Token salah atau tidak ada." });
  }
  if (!pool) return res.status(503).json({ ok: false, error: "DATABASE_URL belum diisi." });
  next();
}

// Zapier kadang mengirim nama field dengan gaya berbeda (snake_case,
// camelCase, atau label dengan spasi) -- ambil nilai pertama yang ada.
function pick(body, ...names) {
  for (const name of names) {
    const variants = [name, name.toLowerCase(), name.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), name.replace(/_/g, " ")];
    for (const v of variants) {
      const val = body[v];
      if (val !== undefined && val !== null && String(val).trim() !== "") return val;
    }
  }
  return null;
}

function asText(value) {
  if (value == null) return null;
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const name = value.name || value.full_name || "";
    const email = value.email || "";
    return [name, email && `<${email}>`].filter(Boolean).join(" ") || JSON.stringify(value);
  }
  return String(value);
}

function toTimestamp(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isNaN(n) ? null : n;
}

function isOwnEmail(email) {
  return OWN_DOMAINS.some((d) => email.endsWith(`@${d}`));
}

/**
 * Cari lead Insightly (dari bot WA) untuk daftar email/telepon kandidat.
 * Urutan: lead Insightly -> booking yang sudah terhubung -> kontak bot.
 */
async function findLeadFor({ emails = [], phone = null }) {
  const keys = emails.map(normEmail).filter(Boolean);
  const phoneKey = normPhone(phone);
  if (!keys.length && !phoneKey) return null;

  const { leads } = await loadLeads();
  for (const l of leads) {
    const le = normEmail(l.EMAIL);
    if ((le && keys.includes(le)) || (phoneKey && normPhone(l.PHONE) === phoneKey)) {
      return { id: String(l.LEAD_ID), name: [l.FIRST_NAME, l.LAST_NAME].filter(Boolean).join(" "), email: l.EMAIL };
    }
  }
  if (keys.length) {
    const viaBooking = await query(
      "SELECT insightly_lead_id, client_name, email FROM consultation_bookings WHERE insightly_lead_id IS NOT NULL AND lower(email) = ANY($1) LIMIT 1",
      [keys]
    );
    if (viaBooking.rows[0]) {
      const r = viaBooking.rows[0];
      return { id: String(r.insightly_lead_id), name: r.client_name, email: r.email };
    }
    const viaContact = await query(
      "SELECT insightly_lead_id, name, email FROM bot_contacts WHERE insightly_lead_id IS NOT NULL AND lower(email) = ANY($1) LIMIT 1",
      [keys]
    );
    if (viaContact.rows[0]) {
      const r = viaContact.rows[0];
      return { id: String(r.insightly_lead_id), name: r.name, email: r.email };
    }
  }
  return null;
}

router.get("/health", (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// ---------------------------------------------------------------------------
// Granola -> meeting summary
// ---------------------------------------------------------------------------
router.post("/granola", requireToken, async (req, res) => {
  try {
    const b = req.body || {};
    const summary = asText(pick(b, "summary", "enhanced_notes", "notes_markdown"));
    const personalNotes = asText(pick(b, "personal_notes", "my_notes", "notes"));
    const transcript = asText(pick(b, "transcript"));
    if (!summary && !personalNotes) {
      return res.status(400).json({ ok: false, error: "Field 'summary' kosong -- petakan field Summary dari Granola di Zapier." });
    }
    const title = asText(pick(b, "title", "note_title")) || "Meeting konsultasi";
    const attendees = asText(pick(b, "attendees", "attendee_emails", "participants"));
    const creatorEmail = normEmail(pick(b, "creator_email"));
    const creatorName = asText(pick(b, "creator_name", "creator", "rma_name", "consultant_name"));
    const noteUrl = asText(pick(b, "link", "note_url", "url"));
    const noteId = asText(pick(b, "note_id", "id")) || noteUrl || null;
    const meetingAt = toTimestamp(pick(b, "meeting_date", "start_time", "calendar_event_start", "start"));
    const explicitEmail = normEmail(pick(b, "lead_email", "client_email"));

    // Kandidat email client: yang disebut eksplisit, lalu attendee yang
    // BUKAN email kantor/RMA sendiri.
    const candidates = [
      ...(explicitEmail ? [explicitEmail] : []),
      ...extractEmails(attendees).filter((e) => e !== creatorEmail && !isOwnEmail(e)),
    ];
    const lead = await findLeadFor({ emails: candidates });

    const params = [
      lead?.id || null,
      lead?.name || null,
      lead?.email || candidates[0] || null,
      meetingAt ? meetingAt.slice(0, 10) : new Date().toISOString().slice(0, 10),
      creatorName ? creatorName.replace(/\s*<[^>]*>\s*/g, "").trim() : null,
      summary || personalNotes,
      title,
      attendees,
      personalNotes,
      transcript,
      noteUrl,
      noteId,
    ];
    const result = await query(
      `INSERT INTO meeting_summaries
         (insightly_lead_id, lead_name, lead_email, meeting_date, consultant_name, summary,
          source, title, attendees, personal_notes, transcript, external_url, external_id)
       VALUES ($1,$2,$3,$4,$5,$6,'granola',$7,$8,$9,$10,$11,$12)
       ON CONFLICT (source, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
         summary = EXCLUDED.summary,
         title = COALESCE(EXCLUDED.title, meeting_summaries.title),
         attendees = COALESCE(EXCLUDED.attendees, meeting_summaries.attendees),
         personal_notes = COALESCE(EXCLUDED.personal_notes, meeting_summaries.personal_notes),
         transcript = COALESCE(EXCLUDED.transcript, meeting_summaries.transcript),
         external_url = COALESCE(EXCLUDED.external_url, meeting_summaries.external_url),
         insightly_lead_id = COALESCE(meeting_summaries.insightly_lead_id, EXCLUDED.insightly_lead_id),
         lead_name = COALESCE(meeting_summaries.lead_name, EXCLUDED.lead_name),
         lead_email = COALESCE(meeting_summaries.lead_email, EXCLUDED.lead_email),
         updated_at = now()
       RETURNING id, insightly_lead_id`,
      params
    );
    const row = result.rows[0];
    console.log(
      `[api/granola] Summary "${title}" diterima (id ${row.id}) -- ${row.insightly_lead_id ? `terhubung ke lead ${row.insightly_lead_id}` : "BELUM terhubung ke lead (masuk inbox)"}.`
    );
    res.json({ ok: true, summary_id: row.id, matched: Boolean(row.insightly_lead_id), lead_id: row.insightly_lead_id });
  } catch (err) {
    console.error("[api/granola] Error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Acuity -> booking & status bayar
// ---------------------------------------------------------------------------
router.post("/acuity", requireToken, async (req, res) => {
  try {
    const b = req.body || {};
    const appointmentId = asText(pick(b, "id", "appointment_id"));
    if (!appointmentId) {
      return res.status(400).json({ ok: false, error: "Field 'id' (ID appointment Acuity) wajib diisi." });
    }
    const email = normEmail(pick(b, "email"));
    const phone = asText(pick(b, "phone"));
    const name =
      asText(pick(b, "client_name", "name")) ||
      [asText(pick(b, "first_name", "firstname")), asText(pick(b, "last_name", "lastname"))].filter(Boolean).join(" ") ||
      null;
    const price = toNumber(pick(b, "price"));
    const amountPaid = toNumber(pick(b, "amount_paid", "amountpaid"));
    const paidRaw = String(pick(b, "paid") ?? "").toLowerCase();
    const paid = ["yes", "true", "1", "paid"].includes(paidRaw) || (amountPaid != null && amountPaid > 0);
    const statusRaw = String(pick(b, "status", "action", "event") ?? "").toLowerCase();
    const canceled = /cancel/.test(statusRaw) || ["true", "1", "yes"].includes(String(pick(b, "canceled", "cancelled") ?? "").toLowerCase());

    const lead = await findLeadFor({ emails: email ? [email] : [], phone });

    const result = await query(
      `INSERT INTO consultation_bookings
         (source, acuity_appointment_id, insightly_lead_id, client_name, email, phone, appointment_type,
          rma_name, appointment_at, price, amount_paid, currency, paid, canceled)
       VALUES ('acuity',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (acuity_appointment_id) DO UPDATE SET
         insightly_lead_id = COALESCE(consultation_bookings.insightly_lead_id, EXCLUDED.insightly_lead_id),
         client_name = COALESCE(EXCLUDED.client_name, consultation_bookings.client_name),
         email = COALESCE(EXCLUDED.email, consultation_bookings.email),
         phone = COALESCE(EXCLUDED.phone, consultation_bookings.phone),
         appointment_type = COALESCE(EXCLUDED.appointment_type, consultation_bookings.appointment_type),
         rma_name = COALESCE(EXCLUDED.rma_name, consultation_bookings.rma_name),
         appointment_at = COALESCE(EXCLUDED.appointment_at, consultation_bookings.appointment_at),
         price = COALESCE(EXCLUDED.price, consultation_bookings.price),
         amount_paid = COALESCE(EXCLUDED.amount_paid, consultation_bookings.amount_paid),
         currency = COALESCE(EXCLUDED.currency, consultation_bookings.currency),
         paid = consultation_bookings.paid OR EXCLUDED.paid,
         canceled = EXCLUDED.canceled,
         updated_at = now()
       RETURNING id, insightly_lead_id, paid, canceled`,
      [
        appointmentId,
        lead?.id || null,
        name,
        email,
        phone,
        asText(pick(b, "type", "appointment_type")),
        asText(pick(b, "calendar", "rma", "rma_name")),
        toTimestamp(pick(b, "datetime", "appointment_at", "start_time")),
        price,
        amountPaid,
        asText(pick(b, "currency")),
        paid,
        canceled,
      ]
    );
    const row = result.rows[0];
    console.log(
      `[api/acuity] Booking ${appointmentId} (${email || "tanpa email"}) disimpan -- paid=${row.paid}, canceled=${row.canceled}, lead=${row.insightly_lead_id || "belum terhubung"}.`
    );
    res.json({ ok: true, booking_id: row.id, paid: row.paid, canceled: row.canceled, lead_id: row.insightly_lead_id });
  } catch (err) {
    console.error("[api/acuity] Error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;

import express from "express";
import { getLeadById, deleteLead, parseLeadDescription } from "../lib/insightly.js";
import { query, pool } from "../lib/db.js";
import { loadDashboardData, computeMetrics, PERIODS } from "../lib/data.js";
import { renderMarkdown } from "../lib/markdown.js";
import { normEmail, normPhone } from "../lib/match.js";
import { visaLabel } from "../lib/format.js";

const router = express.Router();

const STAGES = {
  all: "Semua",
  lead: "Belum booking",
  booked: "Sudah booking",
  paid: "Sudah bayar",
  summary: "Ada meeting summary",
};

function flash(req) {
  return req.query.saved || null;
}

// ---------------------------------------------------------------------------
// Ringkasan (halaman utama)
// ---------------------------------------------------------------------------
router.get("/", async (req, res, next) => {
  try {
    const data = await loadDashboardData({ forceRefresh: req.query.refresh === "1" });
    const metrics = computeMetrics(data, req.query.period || "30d");
    res.render("overview", {
      active: "overview",
      title: "Ringkasan",
      data,
      metrics,
      periods: PERIODS,
      recentLeads: data.leads.slice(0, 6),
      recentSummaries: data.summaries.slice(0, 5),
      upcoming: data.bookings
        .filter((b) => !b.canceled && b.appointment_at && new Date(b.appointment_at) > new Date())
        .sort((a, b) => new Date(a.appointment_at) - new Date(b.appointment_at))
        .slice(0, 5),
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------
router.get("/leads", async (req, res, next) => {
  try {
    const data = await loadDashboardData({ forceRefresh: req.query.refresh === "1" });
    const stage = STAGES[req.query.stage] ? req.query.stage : "all";
    const q = (req.query.q || "").trim().toLowerCase();
    const counts = { all: data.leads.length };
    for (const key of Object.keys(STAGES).filter((k) => k !== "all")) {
      counts[key] = data.leads.filter((l) => matchesStage(l, key)).length;
    }
    const leads = data.leads.filter((l) => {
      if (!matchesStage(l, stage)) return false;
      if (!q) return true;
      return `${l.name} ${l.email || ""} ${l.phone || ""} ${l.visa || ""}`.toLowerCase().includes(q);
    });
    res.render("leads", { active: "leads", title: "Leads", data, leads, stage, stages: STAGES, counts, q: req.query.q || "" });
  } catch (err) {
    next(err);
  }
});

function matchesStage(lead, stage) {
  if (stage === "all") return true;
  if (stage === "lead") return lead.stage === "lead";
  if (stage === "booked") return lead.bookings.some((b) => !b.canceled);
  if (stage === "paid") return lead.paid;
  if (stage === "summary") return lead.summaries.length > 0;
  return true;
}

// ---------------------------------------------------------------------------
// Detail lead
// ---------------------------------------------------------------------------
router.get("/leads/:id", async (req, res, next) => {
  try {
    const leadId = String(req.params.id);
    const data = await loadDashboardData();
    let lead = data.leads.find((l) => l.id === leadId);
    let raw = lead?.raw;
    if (!lead) {
      // Lead lama yang tidak masuk 300 lead terbaru -- ambil langsung.
      raw = await getLeadById(leadId);
      if (!raw) {
        return res.status(404).render("error", { active: null, title: "Tidak ditemukan", message: `Lead #${leadId} tidak ditemukan di Insightly (mungkin sudah dihapus/di-convert).` });
      }
      const emailKey = normEmail(raw.EMAIL);
      const phoneKey = normPhone(raw.PHONE);
      const bookings = data.bookings.filter(
        (b) =>
          String(b.insightly_lead_id) === leadId ||
          (!b.insightly_lead_id && ((emailKey && normEmail(b.email) === emailKey) || (phoneKey && normPhone(b.phone) === phoneKey)))
      );
      lead = {
        id: leadId,
        name: [raw.FIRST_NAME, raw.LAST_NAME].filter(Boolean).join(" ") || "(tanpa nama)",
        email: raw.EMAIL,
        phone: raw.PHONE,
        createdAt: raw.DATE_CREATED_UTC,
        visa: visaLabel(parseLeadDescription(raw.LEAD_DESCRIPTION).visaCategory),
        contact: data.contacts.find((c) => String(c.insightly_lead_id) === leadId || (emailKey && normEmail(c.email) === emailKey)) || null,
        bookings,
        paid: bookings.some((b) => b.paid && !b.canceled),
        summaries: [],
      };
    }
    const { summaryBody } = parseLeadDescription(raw?.LEAD_DESCRIPTION);

    let meetingSummaries = [];
    let loaDocuments = [];
    let dbError = null;
    try {
      const [ms, loa] = await Promise.all([
        query("SELECT * FROM meeting_summaries WHERE insightly_lead_id = $1 ORDER BY meeting_date DESC NULLS LAST, created_at DESC", [leadId]),
        query("SELECT * FROM loa_documents WHERE insightly_lead_id = $1 ORDER BY created_at DESC", [leadId]),
      ]);
      meetingSummaries = ms.rows.map((s) => ({ ...s, html: renderMarkdown(s.summary) }));
      loaDocuments = loa.rows;
    } catch (e) {
      dbError = "Database belum siap (DATABASE_URL belum diisi) -- Meeting Summary, LOA, dan status bayar belum bisa disimpan.";
    }

    res.render("lead-detail", {
      active: "leads",
      title: lead.name,
      lead,
      summaryBody,
      meetingSummaries,
      loaDocuments,
      dbError,
      saved: flash(req),
      unmatchedSummaries: data.unmatchedSummaries,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/meeting-summary", async (req, res, next) => {
  try {
    const leadId = req.params.id;
    const { meeting_date, consultant_name, summary, lead_name, lead_email, title } = req.body;
    if (!summary || !summary.trim()) return res.redirect(`/leads/${leadId}?saved=error-empty#summaries`);
    await query(
      `INSERT INTO meeting_summaries (insightly_lead_id, lead_name, lead_email, meeting_date, consultant_name, summary, source, title)
       VALUES ($1, $2, $3, $4, $5, $6, 'manual', $7)`,
      [leadId, lead_name || null, lead_email || null, meeting_date || null, consultant_name || null, summary.trim(), title || null]
    );
    res.redirect(`/leads/${leadId}?saved=meeting#summaries`);
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/meeting-summary/:summaryId/delete", async (req, res, next) => {
  try {
    const { id: leadId, summaryId } = req.params;
    await query("DELETE FROM meeting_summaries WHERE id = $1 AND insightly_lead_id = $2", [summaryId, leadId]);
    res.redirect(`/leads/${leadId}?saved=deleted#summaries`);
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/loa", async (req, res, next) => {
  try {
    const leadId = req.params.id;
    const { kind, title, content, link_url, lead_name, lead_email } = req.body;
    if (kind === "link" && (!link_url || !link_url.trim())) return res.redirect(`/leads/${leadId}?saved=error-empty#loa`);
    if (kind !== "link" && (!content || !content.trim())) return res.redirect(`/leads/${leadId}?saved=error-empty#loa`);
    await query(
      `INSERT INTO loa_documents (insightly_lead_id, lead_name, lead_email, kind, content, link_url, title)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        leadId,
        lead_name || null,
        lead_email || null,
        kind === "link" ? "link" : "text",
        kind === "link" ? null : content.trim(),
        kind === "link" ? link_url.trim() : null,
        title || null,
      ]
    );
    res.redirect(`/leads/${leadId}?saved=loa#loa`);
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/loa/:loaId/delete", async (req, res, next) => {
  try {
    const { id: leadId, loaId } = req.params;
    await query("DELETE FROM loa_documents WHERE id = $1 AND insightly_lead_id = $2", [loaId, leadId]);
    res.redirect(`/leads/${leadId}?saved=deleted#loa`);
  } catch (err) {
    next(err);
  }
});

// Tandai sudah bayar secara manual (kalau pembayaran tidak lewat Acuity).
router.post("/leads/:id/mark-paid", async (req, res, next) => {
  try {
    const leadId = req.params.id;
    const { amount, currency, appointment_at, rma_name, notes, lead_name, lead_email } = req.body;
    await query(
      `INSERT INTO consultation_bookings
         (source, insightly_lead_id, client_name, email, appointment_type, rma_name, appointment_at, price, amount_paid, currency, paid, notes)
       VALUES ('manual', $1, $2, $3, 'Konsultasi (dicatat manual)', $4, $5, $6, $6, $7, true, $8)`,
      [
        leadId,
        lead_name || null,
        lead_email || null,
        rma_name || null,
        appointment_at || null,
        amount ? Number(String(amount).replace(/[^0-9.]/g, "")) || null : null,
        (currency || process.env.DEFAULT_CURRENCY || "AUD").toUpperCase(),
        notes || null,
      ]
    );
    res.redirect(`/leads/${leadId}?saved=paid#payment`);
  } catch (err) {
    next(err);
  }
});

// Hubungkan summary Granola yang belum terhubung ke lead ini.
router.post("/leads/:id/attach-summary", async (req, res, next) => {
  try {
    const leadId = req.params.id;
    const { summary_id, lead_name, lead_email } = req.body;
    if (summary_id) {
      await query(
        "UPDATE meeting_summaries SET insightly_lead_id = $1, lead_name = COALESCE($2, lead_name), lead_email = COALESCE($3, lead_email), updated_at = now() WHERE id = $4",
        [leadId, lead_name || null, lead_email || null, summary_id]
      );
    }
    res.redirect(`/leads/${leadId}?saved=linked#summaries`);
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/delete-from-insightly", async (req, res, next) => {
  try {
    await deleteLead(req.params.id);
    res.redirect("/leads?refresh=1");
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Booking & pembayaran
// ---------------------------------------------------------------------------
router.get("/bookings", async (req, res, next) => {
  try {
    const data = await loadDashboardData();
    const leadById = new Map(data.leads.map((l) => [l.id, l]));
    const leadForBooking = new Map();
    for (const l of data.leads) for (const b of l.bookings) leadForBooking.set(b.id, l);
    const filter = ["paid", "unpaid", "unmatched", "canceled"].includes(req.query.filter) ? req.query.filter : "all";
    const rows = data.bookings.filter((b) => {
      if (filter === "paid") return b.paid && !b.canceled;
      if (filter === "unpaid") return !b.paid && !b.canceled;
      if (filter === "canceled") return b.canceled;
      if (filter === "unmatched") return !leadForBooking.has(b.id);
      return true;
    });
    res.render("bookings", {
      active: "bookings",
      title: "Booking & Pembayaran",
      data,
      rows,
      filter,
      leadForBooking,
      leadById,
      saved: flash(req),
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Tiket dari tabel case_tickets (Supabase project Chatbot)
// ---------------------------------------------------------------------------
router.get("/tickets", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT * FROM case_tickets AS ticket
       ORDER BY id ASC
       LIMIT 300`
    );
    res.render("tickets", {
      active: "tickets",
      title: "Tiket",
      tickets: result.rows,
      columns: result.fields.map((field) => field.name),
      tableError: null,
      statusSaved: req.query.saved === "status",
    });
  } catch (err) {
    if (err.code === "42P01") {
      return res.status(503).render("tickets", {
        active: "tickets",
        title: "Tiket",
        tickets: [],
        columns: [],
        tableError: "Tabel case_tickets belum tersedia di schema public database Supabase Chatbot.",
        statusSaved: false,
      });
    }
    next(err);
  }
});

router.post("/tickets/:id/status", async (req, res, next) => {
  const wantsJson = (req.get("accept") || "").includes("application/json");
  const status = req.body.status;
  if (status !== "OPEN" && status !== "CLOSED") {
    if (wantsJson) return res.status(400).json({ ok: false, error: "Status tiket harus OPEN atau CLOSED." });
    return res.status(400).render("error", {
      active: "tickets",
      title: "Status tidak valid",
      message: "Status tiket harus OPEN atau CLOSED.",
    });
  }

  try {
    const result = await query(
      "UPDATE case_tickets SET status = $1 WHERE id = $2 RETURNING id",
      [status, req.params.id]
    );
    if (!result.rowCount) {
      if (wantsJson) return res.status(404).json({ ok: false, error: `Tiket #${req.params.id} tidak ditemukan.` });
      return res.status(404).render("error", {
        active: "tickets",
        title: "Tiket tidak ditemukan",
        message: `Tiket #${req.params.id} tidak ditemukan.`,
      });
    }
    if (wantsJson) return res.json({ ok: true, status });
    res.redirect("/tickets?saved=status");
  } catch (err) {
    if (wantsJson) {
      console.error("[dashboard] Gagal memperbarui status tiket:", err);
      return res.status(500).json({ ok: false, error: "Gagal memperbarui status tiket. Silakan coba lagi." });
    }
    next(err);
  }
});

router.post("/bookings/:bid/link", async (req, res, next) => {
  try {
    const leadId = req.body.lead_id || null;
    await query("UPDATE consultation_bookings SET insightly_lead_id = $1, updated_at = now() WHERE id = $2", [leadId, req.params.bid]);
    res.redirect(`/bookings?saved=linked&filter=${encodeURIComponent(req.body.filter || "all")}`);
  } catch (err) {
    next(err);
  }
});

router.post("/bookings/:bid/toggle-paid", async (req, res, next) => {
  try {
    await query("UPDATE consultation_bookings SET paid = NOT paid, updated_at = now() WHERE id = $1", [req.params.bid]);
    res.redirect(req.body.back || "/bookings?saved=updated");
  } catch (err) {
    next(err);
  }
});

router.post("/bookings/:bid/delete", async (req, res, next) => {
  try {
    await query("DELETE FROM consultation_bookings WHERE id = $1 AND source = 'manual'", [req.params.bid]);
    res.redirect(req.body.back || "/bookings?saved=deleted");
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Meeting summary
// ---------------------------------------------------------------------------
router.get("/summaries", async (req, res, next) => {
  try {
    const data = await loadDashboardData();
    const leadById = new Map(data.leads.map((l) => [l.id, l]));
    const filter = req.query.filter === "unmatched" ? "unmatched" : "all";
    const rows = filter === "unmatched" ? data.unmatchedSummaries : data.summaries;
    res.render("summaries", { active: "summaries", title: "Meeting Summary", data, rows, filter, leadById, saved: flash(req) });
  } catch (err) {
    next(err);
  }
});

router.get("/summaries/:sid", async (req, res, next) => {
  try {
    const { rows } = await query("SELECT * FROM meeting_summaries WHERE id = $1", [req.params.sid]);
    const summary = rows[0];
    if (!summary) return res.status(404).render("error", { active: "summaries", title: "Tidak ditemukan", message: "Meeting summary tidak ditemukan." });
    const data = await loadDashboardData();
    const lead = summary.insightly_lead_id ? data.leads.find((l) => l.id === String(summary.insightly_lead_id)) : null;
    res.render("summary-detail", {
      active: "summaries",
      title: summary.title || "Meeting summary",
      summary,
      html: renderMarkdown(summary.summary),
      notesHtml: renderMarkdown(summary.personal_notes),
      lead,
      leads: data.leads,
      saved: flash(req),
    });
  } catch (err) {
    next(err);
  }
});

router.post("/summaries/:sid/link", async (req, res, next) => {
  try {
    const leadId = req.body.lead_id || null;
    const lead = leadId ? (await loadDashboardData()).leads.find((l) => l.id === String(leadId)) : null;
    await query(
      "UPDATE meeting_summaries SET insightly_lead_id = $1, lead_name = COALESCE($2, lead_name), lead_email = COALESCE($3, lead_email), updated_at = now() WHERE id = $4",
      [leadId, lead?.name || null, lead?.email || null, req.params.sid]
    );
    res.redirect(`/summaries/${req.params.sid}?saved=linked`);
  } catch (err) {
    next(err);
  }
});

router.post("/summaries/:sid/delete", async (req, res, next) => {
  try {
    await query("DELETE FROM meeting_summaries WHERE id = $1", [req.params.sid]);
    res.redirect("/summaries?saved=deleted");
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Integrasi (petunjuk setup + status)
// ---------------------------------------------------------------------------
router.get("/integrations", async (req, res, next) => {
  try {
    const data = await loadDashboardData();
    const lastContactSync = data.contacts.reduce((max, c) => (!max || new Date(c.synced_at) > new Date(max) ? c.synced_at : max), null);
    const lastAcuity = data.bookings.filter((b) => b.source === "acuity").reduce((max, b) => (!max || new Date(b.updated_at) > new Date(max) ? b.updated_at : max), null);
    const lastGranola = data.summaries.filter((s) => s.source === "granola").reduce((max, s) => (!max || new Date(s.created_at) > new Date(max) ? s.created_at : max), null);
    const baseUrl = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`;
    res.render("integrations", {
      active: "integrations",
      title: "Integrasi",
      data,
      baseUrl,
      tokenSet: Boolean(process.env.INTEGRATION_TOKEN),
      dbSet: Boolean(pool),
      status: { lastContactSync, lastAcuity, lastGranola },
    });
  } catch (err) {
    next(err);
  }
});

export default router;

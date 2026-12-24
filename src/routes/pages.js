import express from "express";
import { readFile } from "node:fs/promises";
import {
  getLeadById,
  deleteLead,
  exportMeetingSummaryToInsightly,
  importCaseTicketToInsightly,
  parseLeadDescription,
} from "../lib/insightly.js";
import { query, pool } from "../lib/db.js";
import { enrichDashboardLeads, loadDashboardData, computeMetrics, PERIODS } from "../lib/data.js";
import { buildLoaPreview } from "../lib/loa.js";
import { buildLoaStudioDocument } from "../lib/loa-studio.js";
import { resendFinalLoaPdf, sendApprovalRequest, sendApprovedLoaToClient } from "../lib/loa-email.js";
import { renderMarkdown } from "../lib/markdown.js";
import { normEmail, normPhone } from "../lib/match.js";
import { visaLabel } from "../lib/format.js";
import { buildGranolaTitle, extractCaseTicketCodes } from "../lib/granola.js";
import {
  CASE_MANAGER_CATEGORIES,
  PERMISSIONS,
  RMA_PERMISSIONS,
  hashPassword,
  normalizePermissions,
} from "../lib/auth.js";

const router = express.Router();

function granolaTitleForLead(summary, leadName) {
  if (summary?.source !== "granola" || !leadName) return null;
  return buildGranolaTitle({
    rmaName: summary.consultant_name,
    clientName: leadName,
    meetingDate: summary.meeting_date,
  });
}

export function permissionForRequest(req) {
  const path = req.path;
  if (path === "/no-access") return null;
  if (path === "/users" || path.startsWith("/users/")) return "super_admin";
  if (path === "/") return "overview.view";
  if (path === "/rma/loa") return "loa.review";
  if (path.startsWith("/leads")) {
    if (req.auth?.role === "rma") {
      if (req.method === "GET" && /^\/leads\/[^/]+$/.test(path)) return "loa.review";
      if (req.method === "GET" && /^\/leads\/[^/]+\/loa\/[^/]+\/studio$/.test(path)) return "loa.review";
      if (req.method === "GET" && /^\/leads\/[^/]+\/loa\/[^/]+\/final$/.test(path)) return "loa.review";
      if (req.method === "POST" && /^\/leads\/[^/]+\/loa\/[^/]+\/(draft|finalize)$/.test(path)) return "loa.review";
      if (req.method === "POST" && path.endsWith("/email-approval")) return "loa.review";
      if (req.method === "POST" && path.endsWith("/email-pdf-copy")) return "loa.review";
      if (req.method === "POST" && path.endsWith("/send-client")) return "summaries.manage";
      return "leads.view";
    }
    if (path.endsWith("/rma-assignment")) return "leads.assign_rma";
    if (req.method === "POST" && path.endsWith("/email-approval")) return "summaries.manage";
    if (req.method === "POST" && path.endsWith("/email-pdf-copy")) return "summaries.manage";
    if (req.method === "POST" && path.endsWith("/send-client")) return "summaries.manage";
    if (/^\/leads\/[^/]+\/loa\/[^/]+\/studio$/.test(path)) return "summaries.manage";
    if (req.method === "GET" && /^\/leads\/[^/]+\/loa\/[^/]+\/final$/.test(path)) return "summaries.manage";
    if (req.method === "POST" && /^\/leads\/[^/]+\/loa\/[^/]+\/draft$/.test(path)) return "summaries.manage";
    if (req.method === "POST" && /^\/leads\/[^/]+\/loa\/[^/]+\/delete$/.test(path)) return "summaries.manage";
    return "leads.view";
  }
  if (path.startsWith("/bookings")) return req.method === "GET" ? "bookings.view" : "bookings.manage";
  if (path.startsWith("/summaries")) {
    if (req.auth?.role === "rma") {
      if (req.method === "GET" && /^\/summaries\/[^/]+$/.test(path)) return "loa.review";
      return "summaries.view";
    }
    if (path.endsWith("/loa")) return "summaries.manage";
    return req.method === "GET" ? "summaries.view" : "summaries.manage";
  }
  if (path === "/integrations") return "integrations.view";
  if (path.startsWith("/tickets")) {
    if (req.method === "GET") return "tickets.view";
    if (req.method !== "POST") return null;
    if (path.endsWith("/status")) return "tickets.change_status";
    if (path.endsWith("/edit")) return "tickets.edit";
    if (path.endsWith("/import-insightly")) return "tickets.view";
    if (path.endsWith("/delete")) return "tickets.soft_delete";
    if (path.endsWith("/restore")) return "tickets.restore";
  }
  return null;
}

async function isLeadAssignedToRma(rmaUserId, leadId) {
  const { rowCount } = await query(
    "SELECT 1 FROM lead_rma_assignments WHERE rma_user_id = $1 AND insightly_lead_id = $2",
    [rmaUserId, leadId]
  );
  return rowCount > 0;
}

function validLoaCaseData(caseData) {
  if (
    !caseData ||
    typeof caseData !== "object" ||
    Array.isArray(caseData) ||
    caseData.schema !== "ONEderlandDocumentStudio" ||
    caseData.version !== 8 ||
    !caseData.fields ||
    typeof caseData.fields !== "object" ||
    Array.isArray(caseData.fields)
  ) return false;
  return Buffer.byteLength(JSON.stringify(caseData), "utf8") <= 12_000_000;
}

router.use((req, res, next) => {
  if (req.auth?.isSuperAdmin) return next();
  const requiredPermission = permissionForRequest(req);
  const missingTicketView = req.path.startsWith("/tickets") &&
    requiredPermission !== "tickets.view" &&
    !req.auth?.permissions.includes("tickets.view");
  if (
    requiredPermission === "super_admin" ||
    (requiredPermission && !req.auth?.permissions.includes(requiredPermission)) ||
    missingTicketView
  ) {
    if ((req.get("accept") || "").includes("application/json")) {
      return res.status(403).json({ ok: false, error: "Akun Anda tidak memiliki izin untuk tindakan ini." });
    }
    return res.status(403).render("error", {
      active: null,
      title: "Akses tidak diizinkan",
      message: "Akun Anda belum diberi akses ke halaman atau tindakan ini. Hubungi Super Admin.",
    });
  }
  next();
});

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

router.get("/no-access", (req, res) => {
  res.status(403).render("error", {
    active: null,
    title: "Belum ada akses",
    message: "Akun Anda belum diberi akses ke halaman dashboard. Hubungi Super Admin.",
  });
});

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
    const source = req.query.source === "tickets" ? "tickets" : "whatsapp";
    const stage = source === "whatsapp" && STAGES[req.query.stage] ? req.query.stage : "all";
    const q = (req.query.q || "").trim().toLowerCase();
    let sourceLeads = data.leads;
    let ticketCount = 0;
    let ticketFilteredCount = 0;
    let ticketPage = 1;
    let ticketPageCount = 1;
    let ticketStaleCount = 0;
    let ticketDataError = null;
    const ticketConditions = [
      "ticket.insightly_lead_id IS NOT NULL",
      "ticket.deleted_at IS NULL",
    ];
    const ticketParams = [];
    if (!req.auth.isSuperAdmin) {
      ticketParams.push(req.auth.caseManagerCategory || null);
      ticketConditions.push(`ticket.case_manager_category = $${ticketParams.length}`);
    }
    const ticketFromSql = `FROM public.case_tickets AS ticket
      LEFT JOIN public.bot_contacts AS bot_contact ON bot_contact.jid = ticket.contact_jid`;

    if (!pool) {
      ticketDataError = "DATABASE_URL belum dikonfigurasi. Jumlah Lead yang tertaut ke tiket tidak dapat dimuat.";
    } else {
      try {
        const totalResult = await query(
          `SELECT count(DISTINCT ticket.insightly_lead_id)::int AS total
           ${ticketFromSql}
           WHERE ${ticketConditions.join(" AND ")}`,
          ticketParams
        );
        ticketCount = totalResult.rows[0]?.total || 0;
      } catch (err) {
        console.error("[dashboard] Gagal menghitung Lead yang tertaut ke tiket:", err);
        ticketDataError = "Jumlah Lead dari tiket tidak dapat dimuat. Periksa tabel case_tickets dan koneksi database.";
      }
    }

    if (source === "tickets") {
      if (!pool || ticketDataError) {
        sourceLeads = [];
      } else {
        const filteredConditions = [...ticketConditions];
        const filteredParams = [...ticketParams];
        if (q) {
          filteredParams.push(`%${q}%`);
          const searchParam = `$${filteredParams.length}`;
          filteredConditions.push(`(
            COALESCE(bot_contact.name, '') ILIKE ${searchParam}
            OR COALESCE(bot_contact.email, '') ILIKE ${searchParam}
            OR COALESCE(bot_contact.phone, '') ILIKE ${searchParam}
            OR COALESCE(ticket.ticket_code::text, '') ILIKE ${searchParam}
            OR ticket.id::text ILIKE ${searchParam}
            OR ticket.insightly_lead_id::text ILIKE ${searchParam}
          )`);
        }
        const filteredWhere = `WHERE ${filteredConditions.join(" AND ")}`;
        const filteredCountResult = await query(
          `SELECT count(DISTINCT ticket.insightly_lead_id)::int AS total
           ${ticketFromSql}
           ${filteredWhere}`,
          filteredParams
        );
        ticketFilteredCount = filteredCountResult.rows[0]?.total || 0;

        const pageSize = 25;
        const requestedPage = Number.parseInt(req.query.page, 10);
        ticketPageCount = Math.max(1, Math.ceil(ticketFilteredCount / pageSize));
        ticketPage = Number.isInteger(requestedPage) && requestedPage > 0
          ? Math.min(requestedPage, ticketPageCount)
          : 1;

        const pageParams = [...filteredParams, pageSize, (ticketPage - 1) * pageSize];
        const idResult = await query(
          `SELECT ticket.insightly_lead_id
           ${ticketFromSql}
           ${filteredWhere}
           GROUP BY ticket.insightly_lead_id
           ORDER BY MAX(ticket.id) DESC
           LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
          pageParams
        );

        const knownLeads = new Map(data.leads.map((lead) => [lead.id, lead.raw]));
        const rawLeads = [];
        for (const row of idResult.rows) {
          const leadId = String(row.insightly_lead_id);
          const rawLead = knownLeads.get(leadId) || await getLeadById(leadId);
          if (rawLead) rawLeads.push(rawLead);
          else ticketStaleCount += 1;
        }
        sourceLeads = enrichDashboardLeads(rawLeads, data);
      }
    }

    const counts = { all: sourceLeads.length };
    for (const key of Object.keys(STAGES).filter((k) => k !== "all")) {
      counts[key] = sourceLeads.filter((l) => matchesStage(l, key)).length;
    }
    const leads = sourceLeads.filter((l) => {
      if (source === "tickets") return true;
      if (!matchesStage(l, stage)) return false;
      if (!q) return true;
      return `${l.name} ${l.email || ""} ${l.phone || ""} ${l.visa || ""}`.toLowerCase().includes(q);
    });
    res.render("leads", {
      active: "leads",
      title: "Leads",
      data,
      leads,
      source,
      sourceCounts: { whatsapp: data.leads.length, tickets: ticketCount },
      ticketCount,
      ticketFilteredCount,
      ticketPage,
      ticketPageCount,
      ticketStaleCount,
      ticketDataError,
      stage,
      stages: STAGES,
      counts,
      q: req.query.q || "",
    });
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
    if (req.auth.role === "rma" && !(await isLeadAssignedToRma(req.auth.id, leadId))) {
      return res.status(404).render("error", {
        active: null,
        title: "Tidak ditemukan",
        message: "Lead tidak ditemukan.",
      });
    }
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
    const [{ rows: assignmentRows }, rmaUsersResult] = await Promise.all([
      query(
        `SELECT a.rma_user_id, u.display_name
         FROM lead_rma_assignments AS a
         JOIN dashboard_users AS u ON u.id = a.rma_user_id
         WHERE a.insightly_lead_id = $1`,
        [leadId]
      ),
      req.auth.isSuperAdmin || req.auth.permissions.includes("leads.assign_rma")
        ? query("SELECT id, display_name FROM dashboard_users WHERE role = 'rma' AND is_active = true ORDER BY lower(display_name)")
        : Promise.resolve({ rows: [] }),
    ]);
    try {
      const [ms, loa] = await Promise.all([
        query("SELECT * FROM meeting_summaries WHERE insightly_lead_id = $1 ORDER BY meeting_date DESC NULLS LAST, created_at DESC", [leadId]),
        query(
          `SELECT d.*, reviewer.display_name AS finalized_by_name, approval.status AS approval_email_status,
                  approval.email_error AS approval_email_error
           FROM loa_documents AS d
           LEFT JOIN dashboard_users AS reviewer ON reviewer.id = d.finalized_by
           LEFT JOIN loa_email_approvals AS approval ON approval.loa_document_id = d.id
           WHERE d.insightly_lead_id = $1 ORDER BY d.created_at DESC`,
          [leadId]
        ),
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
      rmaAssignment: assignmentRows[0] || null,
      rmaUsers: rmaUsersResult.rows,
      canAssignRma: req.auth.isSuperAdmin || req.auth.permissions.includes("leads.assign_rma"),
      isRma: req.auth.role === "rma",
      dbError,
      saved: flash(req),
      error: req.query.error || null,
      unmatchedSummaries: req.auth.role === "rma" ? [] : data.unmatchedSummaries,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/rma-assignment", async (req, res, next) => {
  try {
    const leadId = String(req.params.id);
    const rmaUserId = String(req.body.rma_user_id || "").trim();
    if (!/^\d+$/.test(leadId)) return res.status(400).redirect("/leads?error=lead");
    if (!rmaUserId) {
      const { rowCount: pendingDrafts } = await query(
        "SELECT 1 FROM loa_documents WHERE insightly_lead_id = $1 AND status = 'draft' LIMIT 1",
        [leadId]
      );
      if (pendingDrafts) return res.redirect(`/leads/${leadId}?error=rma-draft-pending#loa`);
      await query("DELETE FROM lead_rma_assignments WHERE insightly_lead_id = $1", [leadId]);
      return res.redirect(`/leads/${leadId}?saved=rma-unassigned`);
    }

    const { rows } = await query(
      "SELECT id FROM dashboard_users WHERE id = $1 AND role = 'rma' AND is_active = true",
      [rmaUserId]
    );
    if (!rows.length) return res.redirect(`/leads/${leadId}?error=rma-user`);
    await query(
      `INSERT INTO lead_rma_assignments (insightly_lead_id, rma_user_id, assigned_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (insightly_lead_id) DO UPDATE
       SET rma_user_id = EXCLUDED.rma_user_id, assigned_by = EXCLUDED.assigned_by, assigned_at = now()`,
      [leadId, rmaUserId, req.auth.username]
    );
    res.redirect(`/leads/${leadId}?saved=rma-assigned`);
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
    const { rows } = await query(
      `DELETE FROM loa_documents
       WHERE id = $1 AND insightly_lead_id = $2
         AND NOT (case_data IS NOT NULL AND status = 'final')
       RETURNING id`,
      [loaId, leadId]
    );
    if (!rows.length) {
      const { rowCount } = await query(
        "SELECT 1 FROM loa_documents WHERE id = $1 AND insightly_lead_id = $2 AND case_data IS NOT NULL AND status = 'final'",
        [loaId, leadId]
      );
      if (rowCount) return res.redirect(`/leads/${leadId}?error=loa-final#loa`);
    }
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
      const { rows } = await query(
        "SELECT source, consultant_name, meeting_date FROM meeting_summaries WHERE id = $1",
        [summary_id]
      );
      const title = granolaTitleForLead(rows[0], lead_name);
      await query(
        "UPDATE meeting_summaries SET insightly_lead_id = $1, lead_name = COALESCE($2, lead_name), lead_email = COALESCE($3, lead_email), title = COALESCE($4, title), updated_at = now() WHERE id = $5",
        [leadId, lead_name || null, lead_email || null, title, summary_id]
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
    if (!pool) {
      return res.status(503).render("tickets", {
        active: "tickets",
        title: "Tiket",
        tickets: [],
        columns: [],
        editableColumns: [],
        showDeleted: req.query.view === "deleted",
        saved: flash(req),
        tableError: "DATABASE_URL belum dikonfigurasi. Isi koneksi Supabase di file .env, lalu jalankan npm run db:migrate.",
      });
    }
    const ticketColumns = await query(
      `SELECT lower(column_name) AS column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'case_tickets'
         AND lower(column_name) IN ('created_at', 'deleted_at')`
    );
    const hasCreatedAtColumn = ticketColumns.rows.some((column) => column.column_name === "created_at");
    const hasDeletedAtColumn = ticketColumns.rows.some((column) => column.column_name === "deleted_at");
    const showDeleted = req.query.view === "deleted";
    const filters = [];
    const params = [];
    if (hasDeletedAtColumn) {
      filters.push(showDeleted ? "ticket.deleted_at IS NOT NULL" : "ticket.deleted_at IS NULL");
    }
    if (!req.auth.isSuperAdmin) {
      params.push(req.auth.caseManagerCategory || null);
      filters.push(`ticket.case_manager_category = $${params.length}`);
    }
    const result = await query(
      `SELECT ticket.*, bot_contact.name AS bot_contact_name
       FROM case_tickets AS ticket
       LEFT JOIN bot_contacts AS bot_contact ON bot_contact.jid = ticket.contact_jid
       ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
       ORDER BY ${
         [
           hasDeletedAtColumn && showDeleted ? "ticket.deleted_at DESC NULLS LAST" : null,
           hasCreatedAtColumn ? "ticket.created_at DESC NULLS LAST" : null,
           "ticket.id DESC",
         ].filter(Boolean).join(", ")
       }
       LIMIT 300`,
      params
    );
    const idColumn = result.fields.map((field) => field.name).find((column) => column.toLowerCase() === "id") || result.fields[0]?.name;
    const statusColumn = result.fields.map((field) => field.name).find((column) => /^status$/i.test(column));
    const editableColumns = result.fields
      .map((field) => field.name)
      .filter((column) =>
        column !== idColumn &&
        column !== statusColumn &&
        column !== "bot_contact_name" &&
        (req.auth.isSuperAdmin || column !== "case_manager_category") &&
        !/^(created_at|updated_at|deleted_at|deleted_by|synced_at)$/i.test(column)
      );
    res.render("tickets", {
      active: "tickets",
      title: "Tiket",
      tickets: result.rows,
      columns: result.fields.map((field) => field.name),
      editableColumns,
      showDeleted,
      saved: flash(req),
      tableError: null,
    });
  } catch (err) {
    if (err.code === "42P01") {
      return res.status(503).render("tickets", {
        active: "tickets",
        title: "Tiket",
        tickets: [],
        columns: [],
        saved: flash(req),
        tableError: "Tabel case_tickets belum tersedia di schema public database Supabase Chatbot.",
      });
    }
    next(err);
  }
});

router.post("/tickets/:id/import-insightly", async (req, res) => {
  const wantsJson = (req.get("accept") || "").includes("application/json");
  try {
    if (!pool) {
      const error = "DATABASE_URL belum dikonfigurasi. Impor ke Insightly tidak dapat dijalankan.";
      if (wantsJson) return res.status(503).json({ ok: false, error });
      return res.status(503).render("error", { active: "tickets", title: "Database belum dikonfigurasi", message: error });
    }

    const params = [req.params.id];
    let ticketScope = "";
    if (!req.auth.isSuperAdmin) {
      params.push(req.auth.caseManagerCategory || null);
      ticketScope = `AND ticket.case_manager_category = $${params.length}`;
    }
    const { rows } = await query(
      `SELECT ticket.*,
              bot_contact.name AS bot_contact_name,
              bot_contact.email AS bot_contact_email,
              bot_contact.phone AS bot_contact_phone,
              bot_contact.insightly_lead_id AS contact_insightly_lead_id
       FROM case_tickets AS ticket
       LEFT JOIN bot_contacts AS bot_contact ON bot_contact.jid = ticket.contact_jid
       WHERE ticket.id = $1
         AND ticket.deleted_at IS NULL
         ${ticketScope}
       LIMIT 1`,
      params
    );
    const ticket = rows[0];
    if (!ticket) {
      const error = `Tiket #${req.params.id} tidak ditemukan.`;
      if (wantsJson) return res.status(404).json({ ok: false, error });
      return res.status(404).render("error", { active: "tickets", title: "Tiket tidak ditemukan", message: error });
    }

    const result = await importCaseTicketToInsightly(ticket);
    await query(
      "UPDATE case_tickets SET insightly_lead_id = $1 WHERE id = $2",
      [result.leadId, ticket.id]
    );
    await query(
      `UPDATE bot_contacts
       SET insightly_lead_id = $1,
           synced_at = now()
       WHERE jid = $2
         AND (insightly_lead_id IS NULL OR insightly_lead_id = $1)`,
      [result.leadId, ticket.contact_jid]
    );

    if (wantsJson) return res.json({ ok: true, ...result });
    const saved = result.action === "created"
      ? "insightly-created"
      : result.action === "unchanged"
        ? "insightly-unchanged"
        : "insightly-updated";
    res.redirect(`/tickets?saved=${saved}`);
  } catch (err) {
    console.error("[dashboard] Gagal mengirim tiket ke Insightly:", err);
    const statusCode = err.message === "INSIGHTLY_API_KEY/INSIGHTLY_POD belum diisi di .env"
      ? 503
      : err.message?.startsWith("Insightly API error") ? 502 : 500;
    if (wantsJson) return res.status(statusCode).json({ ok: false, error: err.message || "Gagal mengirim tiket ke Insightly." });
    res.status(statusCode).render("error", {
      active: "tickets",
      title: "Impor ke Insightly gagal",
      message: err.message || "Gagal mengirim tiket ke Insightly.",
    });
  }
});

router.post("/tickets/:id/status", async (req, res, next) => {
  const wantsJson = (req.get("accept") || "").includes("application/json");
  const status = req.body.status;
  const resolutionNote = typeof req.body.resolution_note === "string"
    ? req.body.resolution_note.trim() || null
    : null;
  if (status !== "OPEN" && status !== "CLOSED") {
    if (wantsJson) return res.status(400).json({ ok: false, error: "Status tiket harus OPEN atau CLOSED." });
    return res.status(400).render("error", {
      active: "tickets",
      title: "Status tidak valid",
      message: "Status tiket harus OPEN atau CLOSED.",
    });
  }

  let client;
  try {
    if (!pool) throw new Error("DATABASE_URL belum dikonfigurasi.");
    const softDeleteColumns = await query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'case_tickets'
         AND column_name IN ('deleted_at', 'deleted_by')`
    );
    const softDeleteNames = new Set(softDeleteColumns.rows.map((column) => column.column_name));
    if (!softDeleteNames.has("deleted_at") || !softDeleteNames.has("deleted_by")) {
      const error = "Kolom deleted_at/deleted_by belum ada. Jalankan migrasi database atau SQL ALTER TABLE case_tickets terlebih dahulu.";
      if (wantsJson) return res.status(503).json({ ok: false, error });
      return res.status(503).render("error", {
        active: "tickets",
        title: "Migrasi database diperlukan",
        message: error,
      });
    }
    client = await pool.connect();
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT id, ticket_code, contact_jid, assigned_consultant_jid, case_manager_category, status
       FROM case_tickets
       WHERE id = $1
       FOR UPDATE`,
      [req.params.id]
    );
    const ticket = rows[0];
    if (!ticket) {
      await client.query("ROLLBACK");
      if (wantsJson) return res.status(404).json({ ok: false, error: `Tiket #${req.params.id} tidak ditemukan.` });
      return res.status(404).render("error", {
        active: "tickets",
        title: "Tiket tidak ditemukan",
        message: `Tiket #${req.params.id} tidak ditemukan.`,
      });
    }
    if (
      !req.auth.isSuperAdmin &&
      (!req.auth.caseManagerCategory ||
        ticket.case_manager_category !== req.auth.caseManagerCategory)
    ) {
      await client.query("ROLLBACK");
      if (wantsJson) return res.status(404).json({ ok: false, error: "Tiket tidak ditemukan." });
      return res.status(404).render("error", {
        active: "tickets",
        title: "Tiket tidak ditemukan",
        message: "Tiket tidak ditemukan.",
      });
    }

    if (status === "CLOSED") {
      if (String(ticket.status).toUpperCase() !== "CLOSED") {
        await client.query(
          `UPDATE case_tickets
           SET status = 'CLOSED',
               closed_at = now(),
               closed_by = $2,
               resolution_note = $3,
               updated_at = now()
           WHERE id = $1`,
          [ticket.id, req.session.username || "dashboard", resolutionNote]
        );
        await client.query(
          `UPDATE bot_contacts
           SET conversation_mode = 'BOT',
               active_ticket_id = NULL,
               synced_at = now()
           WHERE jid = $1
             AND (active_ticket_id = $2 OR active_ticket_id IS NULL)`,
          [ticket.contact_jid, ticket.id]
        );
        await client.query(
          `INSERT INTO case_ticket_closure_notifications (ticket_id, ticket_code, contact_jid)
           VALUES ($1, $2, $3)`,
          [ticket.id, ticket.ticket_code, ticket.contact_jid]
        );
      }
    } else {
      const { rows: otherActiveTickets } = await client.query(
        `SELECT ticket_code
         FROM case_tickets
         WHERE contact_jid = $1
           AND id <> $2
           AND status IN ('OPEN', 'ASSIGNED')
         LIMIT 1
         FOR UPDATE`,
        [ticket.contact_jid, ticket.id]
      );
      if (otherActiveTickets.length) {
        await client.query("ROLLBACK");
        const error = "Klien ini sudah memiliki tiket aktif lain; tutup atau selesaikan tiket tersebut sebelum membuka kembali tiket ini.";
        if (wantsJson) return res.status(409).json({ ok: false, error });
        return res.status(409).render("error", {
          active: "tickets",
          title: "Tiket aktif lain ditemukan",
          message: error,
        });
      }

      await client.query(
        `UPDATE case_tickets
         SET status = 'OPEN',
             closed_at = NULL,
             closed_by = NULL,
             resolution_note = NULL,
             updated_at = now()
         WHERE id = $1`,
        [ticket.id]
      );
      await client.query(
        `UPDATE case_ticket_closure_notifications
         SET cancelled_at = now()
         WHERE ticket_id = $1
           AND sent_at IS NULL
           AND cancelled_at IS NULL`,
        [ticket.id]
      );
      await client.query(
        `UPDATE bot_contacts
         SET conversation_mode = $3,
             active_ticket_id = $2,
             synced_at = now()
         WHERE jid = $1`,
        [
          ticket.contact_jid,
          ticket.id,
          ticket.assigned_consultant_jid ? "ASSIGNED_CONSULTANT" : "TICKET_OPEN",
        ]
      );
    }

    await client.query("COMMIT");
    if (wantsJson) return res.json({ ok: true, status });
    res.redirect("/tickets");
  } catch (err) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        console.error("[dashboard] Gagal rollback perubahan status tiket:", rollbackErr);
      }
    }
    if (wantsJson) {
      console.error("[dashboard] Gagal memperbarui status tiket:", err);
      return res.status(500).json({ ok: false, error: "Gagal memperbarui status tiket. Silakan coba lagi." });
    }
    next(err);
  } finally {
    client?.release();
  }
});

function quotePostgresIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

router.post("/tickets/:id/edit", async (req, res, next) => {
  const wantsJson = (req.get("accept") || "").includes("application/json");
  try {
    if (!pool) {
      const error = "DATABASE_URL belum dikonfigurasi. Edit tiket tidak dapat dijalankan.";
      if (wantsJson) return res.status(503).json({ ok: false, error });
      return res.status(503).render("error", {
        active: "tickets",
        title: "Database belum dikonfigurasi",
        message: error,
      });
    }
    const idColumn = (await query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'case_tickets'
         AND lower(column_name) = 'id'
       LIMIT 1`
    )).rows[0]?.column_name || "id";
    const columnsResult = await query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'case_tickets'
       ORDER BY ordinal_position`
    );
    const protectedColumns = new Set([
      idColumn,
      columnsResult.rows.find((column) => /^status$/i.test(column.column_name))?.column_name,
      "ticket_code",
      "contact_jid",
      "created_at",
      "updated_at",
      "deleted_at",
      "deleted_by",
      "synced_at",
      ...(!req.auth.isSuperAdmin ? ["case_manager_category"] : []),
    ].filter(Boolean));
    const columnMap = new Map(
      columnsResult.rows
        .filter((column) => !protectedColumns.has(column.column_name))
        .map((column) => [column.column_name, column])
    );

    const assignments = [];
    const params = [];
    for (const [columnName, value] of Object.entries(req.body)) {
      if (!columnMap.has(columnName)) continue;
      const column = columnMap.get(columnName);
      let normalized = value == null ? null : String(value).trim();
      if (normalized === "") normalized = null;

      if (normalized !== null && column.data_type === "boolean") {
        normalized = ["true", "1", "yes", "on"].includes(normalized.toLowerCase());
      } else if (normalized !== null && (column.data_type === "integer" || column.data_type === "bigint")) {
        if (!/^-?\d+$/.test(normalized)) {
          throw new Error(`Nilai kolom ${columnName} harus berupa angka bulat.`);
        }
        normalized = String(normalized);
      } else if (normalized !== null && (column.data_type === "numeric" || column.data_type === "real" || column.data_type === "double precision")) {
        if (!Number.isFinite(Number(normalized))) {
          throw new Error(`Nilai kolom ${columnName} harus berupa angka.`);
        }
        normalized = Number(normalized);
      } else if (normalized !== null && (column.data_type === "json" || column.data_type === "jsonb")) {
        try {
          normalized = JSON.parse(normalized);
        } catch {
          throw new Error(`Nilai kolom ${columnName} harus berupa JSON yang valid.`);
        }
      } else if (column.data_type === "ARRAY") {
        throw new Error(`Kolom ${columnName} bertipe array dan belum dapat diedit dari dashboard.`);
      }

      assignments.push(`${quotePostgresIdentifier(columnName)} = $${params.length + 1}`);
      params.push(normalized);
    }

    if (!assignments.length) {
      if (wantsJson) return res.status(400).json({ ok: false, error: "Tidak ada kolom tiket yang dapat diperbarui." });
      return res.status(400).render("error", {
        active: "tickets",
        title: "Perubahan tidak valid",
        message: "Tidak ada kolom tiket yang dapat diperbarui.",
      });
    }

    params.push(req.params.id);
    let ticketScope = "";
    if (!req.auth.isSuperAdmin) {
      params.push(req.auth.caseManagerCategory || null);
      ticketScope = ` AND case_manager_category = $${params.length}`;
    }
    const updatedAtColumn = columnsResult.rows.some((column) => column.column_name === "updated_at");
    if (updatedAtColumn) assignments.push("updated_at = now()");
    const result = await query(
      `UPDATE case_tickets
       SET ${assignments.join(", ")}
       WHERE ${quotePostgresIdentifier(idColumn)} = $${params.length - (req.auth.isSuperAdmin ? 0 : 1)}${ticketScope}
       RETURNING ${quotePostgresIdentifier(idColumn)} AS id`,
      params
    );
    if (!result.rowCount) {
      if (wantsJson) return res.status(404).json({ ok: false, error: `Tiket #${req.params.id} tidak ditemukan.` });
      return res.status(404).render("error", {
        active: "tickets",
        title: "Tiket tidak ditemukan",
        message: `Tiket #${req.params.id} tidak ditemukan.`,
      });
    }
    if (wantsJson) return res.json({ ok: true, id: result.rows[0].id });
    res.redirect("/tickets");
  } catch (err) {
    if (wantsJson) {
      console.error("[dashboard] Gagal memperbarui tiket:", err);
      return res.status(err.message?.includes("harus") || err.message?.includes("array") ? 400 : 500)
        .json({ ok: false, error: err.message || "Gagal memperbarui tiket." });
    }
    next(err);
  }
});

router.post("/tickets/:id/restore", async (req, res, next) => {
  const wantsJson = (req.get("accept") || "").includes("application/json");
  try {
    if (!pool) {
      const error = "DATABASE_URL belum dikonfigurasi. Pemulihan tiket tidak dapat dijalankan.";
      if (wantsJson) return res.status(503).json({ ok: false, error });
      return res.status(503).render("error", {
        active: "tickets",
        title: "Database belum dikonfigurasi",
        message: error,
      });
    }
    const softDeleteColumns = await query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'case_tickets'
         AND column_name IN ('deleted_at', 'deleted_by')`
    );
    const softDeleteNames = new Set(softDeleteColumns.rows.map((column) => column.column_name));
    if (!softDeleteNames.has("deleted_at") || !softDeleteNames.has("deleted_by")) {
      const error = "Kolom deleted_at/deleted_by belum ada. Jalankan migrasi database atau SQL ALTER TABLE case_tickets terlebih dahulu.";
      if (wantsJson) return res.status(503).json({ ok: false, error });
      return res.status(503).render("error", {
        active: "tickets",
        title: "Migrasi database diperlukan",
        message: error,
      });
    }
    const restoreParams = [req.params.id];
    let ticketScope = "";
    if (!req.auth.isSuperAdmin) {
      restoreParams.push(req.auth.caseManagerCategory || null);
      ticketScope = " AND case_manager_category = $2";
    }
    const result = await query(
      `UPDATE case_tickets
       SET deleted_at = NULL,
           deleted_by = NULL,
           updated_at = now()
       WHERE id = $1
         AND deleted_at IS NOT NULL
         ${ticketScope}
       RETURNING id`,
      restoreParams
    );
    if (!result.rowCount) {
      if (wantsJson) return res.status(404).json({ ok: false, error: `Tiket #${req.params.id} tidak ditemukan dalam riwayat hapus.` });
      return res.status(404).render("error", {
        active: "tickets",
        title: "Tiket tidak ditemukan",
        message: `Tiket #${req.params.id} tidak ditemukan dalam riwayat hapus.`,
      });
    }
    if (wantsJson) return res.json({ ok: true, id: result.rows[0].id });
    res.redirect("/tickets?view=deleted");
  } catch (err) {
    if (wantsJson) {
      console.error("[dashboard] Gagal memulihkan tiket:", err);
      return res.status(500).json({ ok: false, error: "Gagal memulihkan tiket. Silakan coba lagi." });
    }
    next(err);
  }
});

router.post("/tickets/:id/delete", async (req, res, next) => {
  const wantsJson = (req.get("accept") || "").includes("application/json");
  let client;
  try {
    if (!pool) throw new Error("DATABASE_URL belum dikonfigurasi.");
    const softDeleteColumns = await query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'case_tickets'
         AND column_name IN ('deleted_at', 'deleted_by')`
    );
    const softDeleteNames = new Set(softDeleteColumns.rows.map((column) => column.column_name));
    if (!softDeleteNames.has("deleted_at") || !softDeleteNames.has("deleted_by")) {
      const error = "Kolom deleted_at/deleted_by belum ada. Jalankan migrasi database atau SQL ALTER TABLE case_tickets terlebih dahulu.";
      if (wantsJson) return res.status(503).json({ ok: false, error });
      return res.status(503).render("error", {
        active: "tickets",
        title: "Migrasi database diperlukan",
        message: error,
      });
    }
    client = await pool.connect();
    await client.query("BEGIN");

    const { rows: ticketRows } = await client.query(
      `SELECT id, contact_jid, case_manager_category
       FROM case_tickets
       WHERE id = $1
       FOR UPDATE`,
      [req.params.id]
    );
    const ticket = ticketRows[0];
    if (!ticket) {
      await client.query("ROLLBACK");
      if (wantsJson) return res.status(404).json({ ok: false, error: `Tiket #${req.params.id} tidak ditemukan.` });
      return res.status(404).render("error", {
       active: "tickets",
       title: "Tiket tidak ditemukan",
       message: `Tiket #${req.params.id} tidak ditemukan.`,
      });
    }
    if (
      !req.auth.isSuperAdmin &&
      (!req.auth.caseManagerCategory ||
        ticket.case_manager_category !== req.auth.caseManagerCategory)
    ) {
      await client.query("ROLLBACK");
      if (wantsJson) return res.status(404).json({ ok: false, error: "Tiket tidak ditemukan." });
      return res.status(404).render("error", {
        active: "tickets",
        title: "Tiket tidak ditemukan",
        message: "Tiket tidak ditemukan.",
      });
    }

    await client.query(
      `UPDATE bot_contacts
       SET active_ticket_id = NULL,
          synced_at = now()
       WHERE jid = $1
        AND active_ticket_id = $2`,
      [ticket.contact_jid, ticket.id]
    );
    const notificationTable = await client.query(
      `SELECT to_regclass('public.case_ticket_closure_notifications') AS table_name`
    );
    if (notificationTable.rows[0]?.table_name) {
      await client.query(
        `UPDATE case_ticket_closure_notifications
         SET cancelled_at = COALESCE(cancelled_at, now())
         WHERE ticket_id = $1
           AND sent_at IS NULL
           AND cancelled_at IS NULL`,
        [ticket.id]
      );
    }
    const result = await client.query(
      `UPDATE case_tickets
       SET deleted_at = now(),
           deleted_by = $2,
           updated_at = now()
       WHERE id = $1
         AND deleted_at IS NULL
       RETURNING id`,
      [ticket.id, req.session.username || "dashboard"]
    );
    await client.query("COMMIT");

    if (!result.rowCount) {
      if (wantsJson) return res.status(404).json({ ok: false, error: `Tiket #${req.params.id} tidak ditemukan.` });
      return res.status(404).render("error", {
        active: "tickets",
        title: "Tiket tidak ditemukan",
        message: `Tiket #${req.params.id} tidak ditemukan.`,
      });
    }
    if (wantsJson) return res.json({ ok: true, id: result.rows[0].id });
    res.redirect("/tickets");
  } catch (err) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        console.error("[dashboard] Gagal rollback penghapusan tiket:", rollbackErr);
      }
    }
    if (wantsJson) {
      console.error("[dashboard] Gagal menghapus tiket:", err);
      return res.status(500).json({ ok: false, error: "Gagal menghapus tiket. Silakan coba lagi." });
    }
    next(err);
  } finally {
    client?.release();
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
router.get("/rma/loa", async (req, res, next) => {
  if (!req.auth.isSuperAdmin && req.auth.role !== "rma") {
    return res.status(403).render("error", {
      active: null,
      title: "Belum ada akses",
      message: "Halaman ini hanya untuk RMA yang meninjau draft LOA.",
    });
  }

  try {
    const params = req.auth.isSuperAdmin ? [] : [req.auth.id];
    const where = req.auth.isSuperAdmin ? "" : "WHERE a.rma_user_id = $1";
    const { rows } = await query(
      `SELECT a.insightly_lead_id, d.id AS loa_document_id, d.title AS loa_title,
              d.status AS loa_status, d.updated_at AS loa_updated_at
       FROM lead_rma_assignments AS a
       LEFT JOIN LATERAL (
         SELECT document.id, document.title, document.status, document.updated_at
         FROM loa_documents AS document
         WHERE document.insightly_lead_id = a.insightly_lead_id
           AND document.case_data IS NOT NULL
           AND document.status = 'draft'
         UNION ALL
         SELECT final_document.id, final_document.title, final_document.status, final_document.updated_at
         FROM loa_documents AS final_document
         WHERE final_document.id = (
           SELECT latest.id
           FROM loa_documents AS latest
           WHERE latest.insightly_lead_id = a.insightly_lead_id
             AND latest.case_data IS NOT NULL
             AND latest.status = 'final'
           ORDER BY latest.updated_at DESC, latest.id DESC
           LIMIT 1
         )
           AND NOT EXISTS (
             SELECT 1
             FROM loa_documents AS pending
             WHERE pending.insightly_lead_id = a.insightly_lead_id
               AND pending.case_data IS NOT NULL
               AND pending.status = 'draft'
           )
       ) AS d ON true
       ${where}
       ORDER BY d.updated_at DESC NULLS LAST, a.assigned_at DESC`,
      params
    );
    const data = await loadDashboardData();
    const items = [];
    for (const row of rows) {
      const leadId = String(row.insightly_lead_id);
      let lead = data.leads.find((item) => item.id === leadId);
      if (!lead) {
        const rawLead = await getLeadById(leadId);
        if (rawLead) lead = enrichDashboardLeads([rawLead], data)[0];
      }
      items.push({
        leadId,
        leadName: lead?.name || `Lead #${leadId}`,
        leadEmail: lead?.email || "",
        loaDocumentId: row.loa_document_id,
        loaTitle: row.loa_title,
        loaStatus: row.loa_status,
        loaUpdatedAt: row.loa_updated_at,
      });
    }

    res.render("rma-queue", {
      active: "rma",
      title: "Review draft LOA",
      items,
    });
  } catch (err) {
    next(err);
  }
});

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
    if (
      req.auth.role === "rma" &&
      (!summary.insightly_lead_id || !(await isLeadAssignedToRma(req.auth.id, summary.insightly_lead_id)))
    ) {
      return res.status(404).render("error", {
        active: null,
        title: "Tidak ditemukan",
        message: "Meeting summary tidak ditemukan.",
      });
    }
    const { rows: loaRows } = await query(
      "SELECT id, status FROM loa_documents WHERE meeting_summary_id = $1 ORDER BY created_at DESC LIMIT 1",
      [summary.id]
    );
    const loaDocument = loaRows[0] || null;
    const data = await loadDashboardData();
    const leads = req.auth.role === "rma" ? [] : [...data.leads];
    let lead = summary.insightly_lead_id ? leads.find((l) => l.id === String(summary.insightly_lead_id)) : null;
    if (summary.insightly_lead_id && !lead) {
      const rawLead = await getLeadById(summary.insightly_lead_id);
      if (rawLead) {
        lead = enrichDashboardLeads([rawLead], data)[0];
        leads.push(lead);
      }
    }
    let suggestedLeadId = null;
    if (!summary.insightly_lead_id) {
      const ticketCodes = extractCaseTicketCodes(
        summary.title,
        summary.source_summary,
        summary.summary,
        summary.personal_notes,
        summary.transcript,
      );
      if (ticketCodes.length) {
        const { rows: ticketRows } = await query(
          `SELECT DISTINCT COALESCE(ticket.insightly_lead_id, bot_contact.insightly_lead_id) AS id
           FROM case_tickets AS ticket
           LEFT JOIN bot_contacts AS bot_contact ON bot_contact.jid = ticket.contact_jid
           WHERE lower(ticket.ticket_code) = ANY($1)
             AND ticket.deleted_at IS NULL
             AND COALESCE(ticket.insightly_lead_id, bot_contact.insightly_lead_id) IS NOT NULL`,
          [ticketCodes]
        );
        const ticketLeadIds = [...new Set(ticketRows.map((row) => String(row.id)))];
        if (ticketLeadIds.length === 1) suggestedLeadId = ticketLeadIds[0];
        for (const ticketLeadId of ticketLeadIds) {
          if (leads.some((candidate) => candidate.id === ticketLeadId)) continue;
          const rawLead = await getLeadById(ticketLeadId);
          if (rawLead) leads.push(enrichDashboardLeads([rawLead], data)[0]);
        }
      }
    }
    if (req.auth.role !== "rma") {
      const { rows: ticketLeadRows } = await query(
        `SELECT COALESCE(ticket.insightly_lead_id, bot_contact.insightly_lead_id) AS id,
                MAX(bot_contact.name) AS name,
                MAX(bot_contact.email) AS email
         FROM case_tickets AS ticket
         LEFT JOIN bot_contacts AS bot_contact ON bot_contact.jid = ticket.contact_jid
         WHERE ticket.deleted_at IS NULL
           AND COALESCE(ticket.insightly_lead_id, bot_contact.insightly_lead_id) IS NOT NULL
         GROUP BY COALESCE(ticket.insightly_lead_id, bot_contact.insightly_lead_id)
         ORDER BY MAX(ticket.id) DESC
         LIMIT 100`
      );
      for (const ticketLead of ticketLeadRows) {
        const ticketLeadId = String(ticketLead.id);
        if (leads.some((candidate) => candidate.id === ticketLeadId)) continue;
        leads.push({
          id: ticketLeadId,
          name: ticketLead.name || `Lead #${ticketLeadId}`,
          email: ticketLead.email || null,
          paid: false,
          bookings: [],
          summaries: [],
          stage: "lead",
        });
      }
    }
    res.render("summary-detail", {
      active: "summaries",
      title: summary.title || "Meeting summary",
      summary,
      loaPreview: buildLoaPreview(summary),
      html: renderMarkdown(summary.summary),
      notesHtml: renderMarkdown(summary.personal_notes),
      loaDraftId: loaDocument?.status === "draft" ? loaDocument.id : null,
      loaDocument,
      lead,
      leads,
      isRma: req.auth.role === "rma",
      suggestedLeadId,
      saved: flash(req),
      error: req.query.error || null,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/summaries/:sid/loa/draft", async (req, res, next) => {
  if (!pool) return res.status(503).json({ error: "Database belum tersedia." });
  const caseData = req.body?.caseData;
  if (!validLoaCaseData(caseData)) return res.status(400).json({ error: "Data draft LOA tidak valid." });

  try {
    const { rows } = await query("SELECT * FROM meeting_summaries WHERE id = $1", [req.params.sid]);
    const summary = rows[0];
    if (!summary) return res.status(404).json({ error: "Meeting summary tidak ditemukan." });
    if (!summary.insightly_lead_id || !summary.insightly_note_id || !summary.insightly_exported_at) {
      return res.status(409).json({ error: "Summary harus terhubung dan berhasil diekspor ke Insightly terlebih dahulu." });
    }
    const title = `LOA draft — ${summary.lead_name || "Client"}`;
    const result = await query(
      `INSERT INTO loa_documents
         (insightly_lead_id, lead_name, lead_email, kind, title, status, case_data, meeting_summary_id)
       SELECT $1, $2, $3, 'text', $4, 'draft', $5::jsonb, $6
       WHERE EXISTS (
         SELECT 1 FROM lead_rma_assignments WHERE insightly_lead_id = $1
       )
       ON CONFLICT (meeting_summary_id)
         WHERE status = 'draft' AND meeting_summary_id IS NOT NULL
       DO NOTHING
       RETURNING id`,
      [
        summary.insightly_lead_id,
        summary.lead_name || null,
        summary.lead_email || null,
        title,
        JSON.stringify(caseData),
        summary.id,
      ]
    );
    if (!result.rows.length) {
      const { rowCount: assignmentCount } = await query(
        "SELECT 1 FROM lead_rma_assignments WHERE insightly_lead_id = $1",
        [summary.insightly_lead_id]
      );
      if (!assignmentCount) return res.status(409).json({ error: "Tugaskan RMA untuk lead ini sebelum menyimpan draft." });
      const { rows: currentDrafts } = await query(
        "SELECT id FROM loa_documents WHERE meeting_summary_id = $1 AND status = 'draft' LIMIT 1",
        [summary.id]
      );
      if (!currentDrafts.length) return res.status(409).json({ error: "Draft LOA sudah berubah. Muat ulang halaman dan coba lagi." });
      return res.json({
        ok: true,
        documentId: currentDrafts[0].id,
        redirectUrl: `/leads/${summary.insightly_lead_id}/loa/${currentDrafts[0].id}/studio`,
      });
    }
    res.json({
      ok: true,
      documentId: result.rows[0].id,
      redirectUrl: `/leads/${summary.insightly_lead_id}#loa`,
    });
  } catch (err) {
    next(err);
  }
});

router.get("/summaries/:sid/loa", async (req, res, next) => {
  if (!pool) {
    return res.status(503).render("error", {
      active: "summaries",
      title: "Database belum tersedia",
      message: "Generator LOA membutuhkan DATABASE_URL yang terhubung.",
    });
  }

  try {
    const { rows } = await query("SELECT * FROM meeting_summaries WHERE id = $1", [req.params.sid]);
    const summary = rows[0];
    if (!summary) {
      return res.status(404).render("error", {
        active: "summaries",
        title: "Tidak ditemukan",
        message: "Meeting summary tidak ditemukan.",
      });
    }
    if (!summary.insightly_note_id || !summary.insightly_exported_at) {
      return res.redirect(`/summaries/${req.params.sid}?error=loa-not-ready`);
    }
    if (!summary.insightly_lead_id) {
      return res.redirect(`/summaries/${req.params.sid}?error=loa-not-ready`);
    }
    const { rowCount: assignmentCount } = await query(
      "SELECT 1 FROM lead_rma_assignments WHERE insightly_lead_id = $1",
      [summary.insightly_lead_id]
    );
    if (!assignmentCount) return res.redirect(`/summaries/${req.params.sid}?error=loa-unassigned`);
    const { rows: existingDrafts } = await query(
      "SELECT id FROM loa_documents WHERE meeting_summary_id = $1 AND status = 'draft' LIMIT 1",
      [summary.id]
    );
    if (existingDrafts.length) {
      return res.redirect(`/leads/${summary.insightly_lead_id}/loa/${existingDrafts[0].id}/studio`);
    }

    const template = await readFile(new URL("../templates/loa-studio.html", import.meta.url), "utf8");
    res.set("Cache-Control", "private, no-store");
    res.type("html").send(buildLoaStudioDocument(template, summary, {
      saveUrl: `/summaries/${summary.id}/loa/draft`,
      redirectAfterSave: true,
    }));
  } catch (err) {
    next(err);
  }
});

router.get("/leads/:id/loa/:loaId/studio", async (req, res, next) => {
  try {
    const { id: leadId, loaId } = req.params;
    if (req.auth.role === "rma" && !(await isLeadAssignedToRma(req.auth.id, leadId))) {
      return res.status(404).render("error", { active: null, title: "Tidak ditemukan", message: "Draft LOA tidak ditemukan." });
    }
    const assignmentScope = req.auth.role === "rma"
      ? "EXISTS (SELECT 1 FROM lead_rma_assignments WHERE insightly_lead_id = $2 AND rma_user_id = $3)"
      : "EXISTS (SELECT 1 FROM lead_rma_assignments WHERE insightly_lead_id = $2)";
    const documentParams = req.auth.role === "rma" ? [loaId, leadId, req.auth.id] : [loaId, leadId];
    const { rows } = await query(
      `SELECT * FROM loa_documents
       WHERE id = $1 AND insightly_lead_id = $2 AND case_data IS NOT NULL
         AND ${assignmentScope}`,
      documentParams
    );
    const document = rows[0];
    if (!document || document.status !== "draft") {
      return res.status(404).render("error", { active: null, title: "Tidak ditemukan", message: "Draft LOA tidak ditemukan." });
    }
    const template = await readFile(new URL("../templates/loa-studio.html", import.meta.url), "utf8");
    const canFinalize = req.auth.role === "rma";
    res.set("Cache-Control", "private, no-store");
    res.type("html").send(buildLoaStudioDocument(template, document, {
      caseData: document.case_data,
      saveUrl: `/leads/${leadId}/loa/${loaId}/draft`,
      finalizeUrl: canFinalize ? `/leads/${leadId}/loa/${loaId}/finalize` : null,
    }));
  } catch (err) {
    next(err);
  }
});

router.get("/leads/:id/loa/:loaId/final", async (req, res, next) => {
  try {
    const { id: leadId, loaId } = req.params;
    const assignmentScope = req.auth.role === "rma"
      ? "EXISTS (SELECT 1 FROM lead_rma_assignments WHERE insightly_lead_id = $2 AND rma_user_id = $3)"
      : "EXISTS (SELECT 1 FROM lead_rma_assignments WHERE insightly_lead_id = $2)";
    const documentParams = req.auth.role === "rma" ? [loaId, leadId, req.auth.id] : [loaId, leadId];
    const { rows } = await query(
      `SELECT * FROM loa_documents
       WHERE id = $1 AND insightly_lead_id = $2 AND status = 'final'
         AND case_data IS NOT NULL AND ${assignmentScope}`,
      documentParams
    );
    const document = rows[0];
    if (!document) {
      return res.status(404).render("error", {
        active: null,
        title: "Tidak ditemukan",
        message: "Dokumen LOA final tidak ditemukan.",
      });
    }

    const template = await readFile(new URL("../templates/loa-studio.html", import.meta.url), "utf8");
    res.set("Cache-Control", "private, no-store");
    res.type("html").send(buildLoaStudioDocument(template, document, {
      caseData: document.case_data,
      finalized: true,
    }));
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/loa/:loaId/draft", async (req, res, next) => {
  if (!validLoaCaseData(req.body?.caseData)) return res.status(400).json({ error: "Data draft LOA tidak valid." });
  try {
    const { id: leadId, loaId } = req.params;
    const rmaUserId = req.auth.role === "rma" ? req.auth.id : null;
    const { rows } = await query(
      `UPDATE loa_documents
       SET case_data = $1::jsonb, updated_at = now()
       WHERE id = $2 AND insightly_lead_id = $3 AND status = 'draft'
         AND EXISTS (
           SELECT 1 FROM lead_rma_assignments AS assignment
           WHERE assignment.insightly_lead_id = $3
             AND ($4::bigint IS NULL OR assignment.rma_user_id = $4)
         )
       RETURNING id`,
      [JSON.stringify(req.body.caseData), loaId, leadId, rmaUserId]
    );
    if (!rows.length) return res.status(404).json({ error: "Draft LOA tidak ditemukan." });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/loa/:loaId/finalize", async (req, res, next) => {
  if (req.auth.role !== "rma") return res.status(403).json({ error: "Hanya RMA yang ditugaskan yang dapat memfinalisasi LOA." });
  const caseData = req.body?.caseData;
  if (!validLoaCaseData(caseData)) return res.status(400).json({ error: "Data draft LOA tidak valid." });
  const fields = caseData.fields || {};
  if (
    caseData.issuanceMode !== "final" ||
    caseData.reviewValid !== true ||
    !String(fields.reviewName || "").trim() ||
    !String(fields.rmaConfirmedAt || "").trim()
  ) {
    return res.status(409).json({ error: "Catat konfirmasi review RMA dan pilih mode final sebelum menyetujui." });
  }

  try {
    const { id: leadId, loaId } = req.params;
    const { rows } = await query(
      `UPDATE loa_documents
       SET case_data = $1::jsonb, status = 'final', finalized_by = $2,
           finalized_at = now(), updated_at = now()
       WHERE id = $3 AND insightly_lead_id = $4 AND status = 'draft'
         AND EXISTS (
           SELECT 1 FROM lead_rma_assignments AS assignment
           WHERE assignment.insightly_lead_id = $4 AND assignment.rma_user_id = $2
         )
       RETURNING id`,
      [JSON.stringify(caseData), req.auth.id, loaId, leadId]
    );
    if (!rows.length) return res.status(409).json({ error: "Draft sudah difinalisasi atau tidak dapat ditemukan." });
    try {
      const email = await sendApprovalRequest(loaId);
      res.json({ ok: true, approval_email_sent: email.action === "sent", approval_status: email.status });
    } catch (err) {
      console.error("[loa] LOA final, tetapi email persetujuan gagal dikirim:", err.message);
      res.status(202).json({
        ok: true,
        approval_email_sent: false,
        approval_status: "send_failed",
        message: "LOA sudah final, tetapi email persetujuan belum terkirim. Periksa konfigurasi email dan kirim ulang dari halaman detail Lead.",
      });
    }
  } catch (err) {
    next(err);
  }
});

router.post("/leads/:id/loa/:loaId/email-approval", async (req, res, next) => {
  try {
    const { rows } = await query(
      "SELECT id FROM loa_documents WHERE id = $1 AND insightly_lead_id = $2 AND status = 'final' AND case_data IS NOT NULL",
      [req.params.loaId, req.params.id]
    );
    if (!rows.length) return res.status(404).redirect(`/leads/${req.params.id}?error=loa-not-found#loa`);
    await sendApprovalRequest(req.params.loaId);
    res.redirect(`/leads/${req.params.id}?saved=loa-approval-sent#loa`);
  } catch (err) {
    console.error("[loa] Gagal mengirim ulang email persetujuan:", err.message);
    res.redirect(`/leads/${req.params.id}?error=loa-approval-email#loa`);
  }
});

router.post("/leads/:id/loa/:loaId/email-pdf-copy", async (req, res) => {
  try {
    const { rows } = await query(
      "SELECT id FROM loa_documents WHERE id = $1 AND insightly_lead_id = $2 AND status = 'final' AND case_data IS NOT NULL",
      [req.params.loaId, req.params.id]
    );
    if (!rows.length) return res.status(404).redirect(`/leads/${req.params.id}?error=loa-not-found#loa`);
    await resendFinalLoaPdf(req.params.loaId);
    res.redirect(`/leads/${req.params.id}?saved=loa-pdf-resent#loa`);
  } catch (err) {
    console.error("[loa] Gagal mengirim ulang PDF LOA:", err.message);
    res.redirect(`/leads/${req.params.id}?error=loa-pdf-email#loa`);
  }
});

router.post("/leads/:id/loa/:loaId/send-client", async (req, res) => {
  const back = `/leads/${req.params.id}#loa`;
  try {
    const { rows } = await query(
      `SELECT a.* FROM loa_email_approvals AS a
       JOIN loa_documents AS d ON d.id = a.loa_document_id
       WHERE a.loa_document_id = $1 AND d.insightly_lead_id = $2 AND d.status = 'final'`,
      [req.params.loaId, req.params.id]
    );
    const approval = rows[0];
    if (!approval || !["approved", "client_send_failed"].includes(approval.status)) {
      return res.redirect(`/leads/${req.params.id}?error=loa-not-approved#loa`);
    }
    await sendApprovedLoaToClient(approval);
    await query(
      "UPDATE loa_email_approvals SET status = 'sent_to_client', client_sent_at = now(), email_error = NULL, updated_at = now() WHERE id = $1",
      [approval.id]
    );
    res.redirect(`/leads/${req.params.id}?saved=loa-sent-to-client#loa`);
  } catch (err) {
    console.error("[loa] Gagal mengirim LOA ke klien dari Case Manager:", err.message);
    const { rows } = await query(
      "SELECT id FROM loa_email_approvals WHERE loa_document_id = $1",
      [req.params.loaId]
    ).catch(() => ({ rows: [] }));
    if (rows[0]) await query(
      "UPDATE loa_email_approvals SET status = 'client_send_failed', email_error = $1, updated_at = now() WHERE id = $2",
      [err.message, rows[0].id]
    ).catch(() => {});
    res.redirect(`/leads/${req.params.id}?error=loa-client-email#loa`);
  }
});

router.post("/summaries/:sid/link", async (req, res, next) => {
  try {
    const leadId = req.body.lead_id || null;
    const { rows: currentRows } = await query(
      "SELECT insightly_note_id, insightly_note_lead_id FROM meeting_summaries WHERE id = $1",
      [req.params.sid]
    );
    if (!currentRows.length) {
      return res.status(404).render("error", {
        active: "summaries",
        title: "Tidak ditemukan",
        message: "Meeting summary tidak ditemukan.",
      });
    }
    if (
      currentRows[0].insightly_note_id &&
      String(currentRows[0].insightly_note_lead_id) !== String(leadId || "")
    ) {
      return res.redirect(`/summaries/${req.params.sid}?error=exported-link`);
    }
    const data = await loadDashboardData();
    let lead = leadId ? data.leads.find((l) => l.id === String(leadId)) : null;
    if (leadId && !lead) {
      const rawLead = await getLeadById(leadId);
      if (rawLead) {
        lead = {
          id: String(rawLead.LEAD_ID),
          name: [rawLead.FIRST_NAME, rawLead.LAST_NAME].filter(Boolean).join(" ") || "(tanpa nama)",
          email: rawLead.EMAIL || null,
        };
      }
    }
    const { rows: summaryRows } = await query(
      "SELECT source, consultant_name, meeting_date FROM meeting_summaries WHERE id = $1",
      [req.params.sid]
    );
    const title = granolaTitleForLead(summaryRows[0], lead?.name);
    await query(
      "UPDATE meeting_summaries SET insightly_lead_id = $1, lead_name = COALESCE($2, lead_name), lead_email = COALESCE($3, lead_email), title = COALESCE($4, title), updated_at = now() WHERE id = $5",
      [leadId, lead?.name || null, lead?.email || null, title, req.params.sid]
    );
    res.redirect(`/summaries/${req.params.sid}?saved=linked`);
  } catch (err) {
    next(err);
  }
});

router.post("/summaries/:sid/export-insightly", async (req, res) => {
  if (!pool) {
    return res.status(503).render("error", {
      active: "summaries",
      title: "Database belum tersedia",
      message: "Ekspor Meeting Summary membutuhkan DATABASE_URL yang terhubung.",
    });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    transactionStarted = true;
    const { rows } = await client.query(
      "SELECT * FROM meeting_summaries WHERE id = $1 FOR UPDATE",
      [req.params.sid]
    );
    const summary = rows[0];
    if (!summary) {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.status(404).render("error", {
        active: "summaries",
        title: "Tidak ditemukan",
        message: "Meeting summary tidak ditemukan.",
      });
    }
    if (!summary.insightly_lead_id) {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.redirect(`/summaries/${req.params.sid}?error=not-linked`);
    }

    const result = await exportMeetingSummaryToInsightly(summary);
    await client.query(
      `UPDATE meeting_summaries
       SET insightly_note_id = $1,
           insightly_note_lead_id = $2,
           insightly_exported_at = now(),
           updated_at = now()
       WHERE id = $3`,
      [result.noteId, summary.insightly_lead_id, summary.id]
    );
    await client.query("COMMIT");
    transactionStarted = false;
    return res.redirect(`/summaries/${req.params.sid}?saved=${result.action === "created" ? "exported" : "export-updated"}`);
  } catch (err) {
    if (client && transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr) {
        console.error("[dashboard] Gagal rollback ekspor meeting summary:", rollbackErr);
      }
    }
    console.error("[dashboard] Gagal mengekspor meeting summary ke Insightly:", err);
    return res.redirect(`/summaries/${req.params.sid}?error=insightly-export`);
  } finally {
    client?.release();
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
// Manajemen akun Case Manager (Super Admin saja)
// ---------------------------------------------------------------------------
router.get("/users", async (req, res, next) => {
  if (!pool) {
    return res.status(503).render("error", {
      active: "users",
      title: "Database belum tersedia",
      message: "Manajemen user membutuhkan DATABASE_URL yang terhubung ke Supabase.",
    });
  }
  try {
    const result = await query(
      `SELECT id, username, display_name, email, email_language, case_manager_category, role, permissions, is_active, created_by, created_at, updated_at
       FROM dashboard_users
       ORDER BY is_active DESC, lower(display_name), id`
    );
    res.render("users", {
      active: "users",
      title: "Manajemen User",
      users: result.rows,
      permissions: PERMISSIONS,
      caseManagerCategories: CASE_MANAGER_CATEGORIES,
      saved: req.query.saved || null,
      error: req.query.error || null,
      superAdminUsername: process.env.DASHBOARD_USERNAME || "admin",
    });
  } catch (err) {
    next(err);
  }
});

router.post("/users", async (req, res, next) => {
  if (!pool) return res.status(503).redirect("/users?error=database");
  const username = String(req.body.username || "").trim().toLowerCase();
  const displayName = String(req.body.display_name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const emailLanguage = String(req.body.email_language || "id");
  const role = String(req.body.role || "");
  if (!["case_manager", "rma"].includes(role)) return res.redirect("/users?error=role");
  const caseManagerCategory = String(req.body.case_manager_category || "");
  const password = String(req.body.password || "");
  const permissions = role === "rma" ? RMA_PERMISSIONS : normalizePermissions(req.body.permissions);
  if (!/^[a-z0-9._-]{3,50}$/.test(username)) return res.redirect("/users?error=username");
  if (username.toLowerCase() === (process.env.DASHBOARD_USERNAME || "admin").toLowerCase()) {
    return res.redirect("/users?error=reserved");
  }
  if (!displayName || displayName.length > 100) return res.redirect("/users?error=display-name");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.redirect("/users?error=email");
  if (!["id", "en"].includes(emailLanguage)) return res.redirect("/users?error=email-language");
  if (role === "case_manager" && !CASE_MANAGER_CATEGORIES.some((category) => category.key === caseManagerCategory)) {
    return res.redirect("/users?error=category");
  }
  if (password.length < 12) return res.redirect("/users?error=password");

  try {
    const passwordHash = await hashPassword(password);
    await query(
      `INSERT INTO dashboard_users (username, display_name, email, email_language, case_manager_category, password_hash, role, permissions, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [username, displayName, email || null, emailLanguage, role === "case_manager" ? caseManagerCategory : null, passwordHash, role, JSON.stringify(permissions), req.auth.username]
    );
    res.redirect("/users?saved=created");
  } catch (err) {
    if (err.code === "23505") return res.redirect("/users?error=duplicate");
    next(err);
  }
});

router.post("/users/:id/permissions", async (req, res, next) => {
  if (!pool) return res.status(503).redirect("/users?error=database");
  try {
    const { rows: users } = await query("SELECT role FROM dashboard_users WHERE id = $1", [req.params.id]);
    if (!users.length) return res.status(404).redirect("/users?error=not-found");
    if (users[0].role === "rma") return res.redirect("/users?error=rma-permissions");
    const caseManagerCategory = String(req.body.case_manager_category || "");
    const email = String(req.body.email || "").trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.redirect("/users?error=email");
    if (!CASE_MANAGER_CATEGORIES.some((category) => category.key === caseManagerCategory)) {
      return res.redirect("/users?error=category");
    }
    const permissions = normalizePermissions(req.body.permissions);
    const result = await query(
      `UPDATE dashboard_users
       SET permissions = $1::jsonb, case_manager_category = $2, email = $3, updated_at = now()
       WHERE id = $4
       RETURNING id`,
      [JSON.stringify(permissions), caseManagerCategory, email || null, req.params.id]
    );
    if (!result.rowCount) return res.status(404).redirect("/users?error=not-found");
    res.redirect("/users?saved=settings");
  } catch (err) {
    next(err);
  }
});

router.post("/users/:id/identity", async (req, res, next) => {
  if (!pool) return res.status(503).redirect("/users?error=database");
  const username = String(req.body.username || "").trim().toLowerCase();
  const displayName = String(req.body.display_name || "").trim();
  if (!/^[a-z0-9._-]{3,50}$/.test(username)) return res.redirect("/users?error=username");
  if (username === (process.env.DASHBOARD_USERNAME || "admin").toLowerCase()) return res.redirect("/users?error=reserved");
  if (!displayName || displayName.length > 100) return res.redirect("/users?error=display-name");
  try {
    const result = await query(
      "UPDATE dashboard_users SET username = $1, display_name = $2, updated_at = now() WHERE id = $3 RETURNING id",
      [username, displayName, req.params.id]
    );
    if (!result.rowCount) return res.status(404).redirect("/users?error=not-found");
    res.redirect("/users?saved=identity");
  } catch (err) {
    if (err.code === "23505") return res.redirect("/users?error=duplicate");
    next(err);
  }
});

router.post("/users/:id/rma-email", async (req, res, next) => {
  if (!pool) return res.status(503).redirect("/users?error=database");
  const email = String(req.body.email || "").trim().toLowerCase();
  const emailLanguage = String(req.body.email_language || "id");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.redirect("/users?error=email");
  if (!["id", "en"].includes(emailLanguage)) return res.redirect("/users?error=email-language");
  try {
    const { rowCount } = await query(
      "UPDATE dashboard_users SET email = $1, email_language = $2, updated_at = now() WHERE id = $3 AND role = 'rma'",
      [email || null, emailLanguage, req.params.id]
    );
    if (!rowCount) return res.status(404).redirect("/users?error=not-found");
    res.redirect("/users?saved=settings");
  } catch (err) {
    next(err);
  }
});

router.post("/users/:id/toggle-active", async (req, res, next) => {
  if (!pool) return res.status(503).redirect("/users?error=database");
  try {
    const result = await query(
      `UPDATE dashboard_users
       SET is_active = NOT is_active,
           auth_version = auth_version + 1,
           updated_at = now()
       WHERE id = $1
       RETURNING id, is_active`,
      [req.params.id]
    );
    if (!result.rowCount) return res.status(404).redirect("/users?error=not-found");
    res.redirect(`/users?saved=${result.rows[0].is_active ? "enabled" : "disabled"}`);
  } catch (err) {
    next(err);
  }
});

router.post("/users/:id/reset-password", async (req, res, next) => {
  if (!pool) return res.status(503).redirect("/users?error=database");
  const password = String(req.body.password || "");
  const passwordConfirm = String(req.body.password_confirm || "");
  if (password.length < 12) return res.redirect("/users?error=password");
  if (password !== passwordConfirm) return res.redirect("/users?error=password-mismatch");

  try {
    const passwordHash = await hashPassword(password);
    const result = await query(
      `UPDATE dashboard_users
       SET password_hash = $1,
           auth_version = auth_version + 1,
           updated_at = now()
       WHERE id = $2
       RETURNING id`,
      [passwordHash, req.params.id]
    );
    if (!result.rowCount) return res.status(404).redirect("/users?error=not-found");
    res.redirect("/users?saved=password");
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

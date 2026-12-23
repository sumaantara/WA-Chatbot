import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { query } from "./db.js";
import { getLeadById } from "./insightly.js";
import { buildLoaStudioDocument } from "./loa-studio.js";
import { pdfAttachment, sendEmail } from "./email.js";
import { renderLoaPdf } from "./loa-pdf.js";

const APPROVAL_CC = process.env.LOA_APPROVAL_CC_EMAIL || "salsabila.onederland@gmail.com";
const APPROVAL_TTL_DAYS = 14;
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]));

export function hashApprovalToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function finalDocument(loaId) {
  const { rows } = await query(
    `SELECT d.*, s.case_manager_category
     FROM loa_documents AS d
     LEFT JOIN meeting_summaries AS s ON s.id = d.meeting_summary_id
     WHERE d.id = $1 AND d.status = 'final' AND d.case_data IS NOT NULL`,
    [loaId]
  );
  if (!rows[0]) throw new Error("LOA final tidak ditemukan.");
  const document = rows[0];
  let managerCategory = document.case_manager_category;
  if (!managerCategory) {
    const { rows: assessments } = await query(
      "SELECT category FROM initial_assessments WHERE lead_id = $1 LIMIT 1",
      [String(document.insightly_lead_id)]
    );
    managerCategory = assessments[0]?.category === "gsm_working_visa"
      ? "working_visa"
      : assessments[0]?.category === "family_visa"
        ? "family_visa"
        : null;
  }
  const teamCategory = document.case_data?.team === "FM"
    ? "family_visa"
    : document.case_data?.team === "WGSM"
      ? "working_visa"
      : null;
  managerCategory ||= teamCategory;
  if (!managerCategory) throw new Error("Kategori Case Manager tidak tersedia pada meeting summary atau pilihan team LOA.");

  const { rows: managers } = await query(
    `SELECT id, display_name, email FROM dashboard_users
     WHERE role = 'case_manager' AND is_active = true AND case_manager_category = $1
     ORDER BY id`,
    [managerCategory]
  );
  if (managers.length !== 1) {
    throw new Error(`Harus ada tepat satu Case Manager aktif untuk kategori ${managerCategory}; ditemukan ${managers.length}.`);
  }
  const manager = managers[0];
  if (!manager.email) throw new Error(`Email Case Manager ${manager.display_name} belum diisi di Manajemen User.`);

  const { rows: rmaRows } = await query(
    `SELECT u.id, u.display_name, u.email, u.email_language
     FROM lead_rma_assignments AS a
     JOIN dashboard_users AS u ON u.id = a.rma_user_id
     WHERE a.insightly_lead_id = $1 AND u.role = 'rma' AND u.is_active = true
     LIMIT 1`,
    [String(document.insightly_lead_id)]
  );
  const rma = rmaRows[0];
  rma.email_language = rma.email_language === "en" ? "en" : "id";
  if (!rma) throw new Error("RMA aktif belum ditugaskan pada Lead ini.");
  if (!rma.email) throw new Error(`Email RMA ${rma.display_name} belum diisi di Manajemen User.`);

  let clientEmail = String(document.lead_email || "").trim().toLowerCase();
  if (!clientEmail) {
    const lead = await getLeadById(document.insightly_lead_id);
    clientEmail = String(lead?.EMAIL || "").trim().toLowerCase();
  }
  if (!clientEmail) throw new Error("Email klien tidak tersedia pada Lead Insightly.");
  return { document, manager, rma, clientEmail };
}

async function renderFinalHtml(document) {
  const template = await readFile(new URL("../templates/loa-studio.html", import.meta.url), "utf8");
  return buildLoaStudioDocument(template, document, { caseData: document.case_data, finalized: true });
}

export async function sendApprovalRequest(loaId) {
  const { document, manager, rma, clientEmail } = await finalDocument(loaId);
  const { rows: existing } = await query("SELECT id, status FROM loa_email_approvals WHERE loa_document_id = $1", [loaId]);
  if (existing[0] && existing[0].status !== "send_failed") {
    return { action: "already_sent", status: existing[0].status };
  }
  const baseUrl = String(process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
  if (!baseUrl) throw new Error("APP_BASE_URL belum dikonfigurasi di environment.");
  const html = await renderFinalHtml(document);
  const safeName = String(document.lead_name || `Lead ${document.insightly_lead_id}`).replace(/[\\/:*?"<>|]/g, "-");
  const attachment = pdfAttachment(`LOA-${safeName}.pdf`, await renderLoaPdf(html));

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashApprovalToken(token);
  const expiresAt = new Date(Date.now() + APPROVAL_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const result = await query(
    `INSERT INTO loa_email_approvals
       (loa_document_id, case_manager_email, client_email, token_hash, status, expires_at, email_error, email_language)
     VALUES ($1,$2,$3,$4,'pending',$5,NULL,$6)
     ON CONFLICT (loa_document_id) DO UPDATE SET
       case_manager_email = EXCLUDED.case_manager_email,
       client_email = EXCLUDED.client_email,
       token_hash = EXCLUDED.token_hash,
       email_language = EXCLUDED.email_language,
       status = 'pending', expires_at = EXCLUDED.expires_at,
       decided_at = NULL, client_sent_at = NULL, email_error = NULL, updated_at = now()
     RETURNING id`,
    [loaId, manager.email, clientEmail, tokenHash, expiresAt, rma.email_language]
  );
  const approvalId = result.rows[0].id;
  const approveUrl = `${baseUrl}/loa-approval/${token}?choice=approve`;
  const rejectUrl = `${baseUrl}/loa-approval/${token}?choice=reject`;
  const intro = rma.email_language === "en"
    ? `<p>The final LOA for <strong>${escapeHtml(safeName)}</strong> is attached. Please review and choose:</p><p><a href="${approveUrl}">Approved</a> &nbsp; | &nbsp; <a href="${rejectUrl}">Not approved</a></p><p>This link is valid for ${APPROVAL_TTL_DAYS} days. If approved, the Case Manager will send the LOA to the client: ${escapeHtml(clientEmail)}.</p>`
    : `<p>LOA final untuk <strong>${escapeHtml(safeName)}</strong> terlampir. Mohon tinjau dan pilih:</p><p><a href="${approveUrl}">Setujui</a> &nbsp; | &nbsp; <a href="${rejectUrl}">Tidak disetujui</a></p><p>Tautan berlaku selama ${APPROVAL_TTL_DAYS} hari. Jika disetujui, Case Manager akan mengirim LOA ke klien: ${escapeHtml(clientEmail)}.</p>`;
  try {
    await sendEmail({
      to: rma.email,
      cc: [manager.email],
      subject: rma.email_language === "en" ? `LOA approval required — ${safeName}` : `LOA perlu persetujuan — ${safeName}`,
      html: intro,
      attachments: attachment,
      idempotencyKey: `loa-approval-${approvalId}`,
    });
  } catch (err) {
    await query("UPDATE loa_email_approvals SET status = 'send_failed', email_error = $1, updated_at = now() WHERE id = $2", [err.message, approvalId]);
    throw err;
  }
  return { action: "sent", status: "pending", rmaEmail: rma.email, managerEmail: manager.email, clientEmail };
}

export async function resendFinalLoaPdf(loaId) {
  const { document, manager } = await finalDocument(loaId);
  const html = await renderFinalHtml(document);
  const safeName = String(document.lead_name || `Lead ${document.insightly_lead_id}`).replace(/[\\/:*?"<>|]/g, "-");
  const pdf = await renderLoaPdf(html);
  await sendEmail({
    to: manager.email,
    cc: [APPROVAL_CC],
    subject: `LOA final (PDF) — ${safeName}`,
    html: `<p>LOA final untuk <strong>${escapeHtml(safeName)}</strong> terlampir kembali dalam format PDF untuk referensi.</p>`,
    attachments: pdfAttachment(`LOA-${safeName}.pdf`, pdf),
    idempotencyKey: `loa-pdf-copy-${loaId}-${crypto.randomUUID()}`,
  });
  return { managerEmail: manager.email };
}

export async function sendApprovedLoaToClient(approval) {
  const { rows } = await query(
    `SELECT d.* FROM loa_documents AS d
     WHERE d.id = $1 AND d.status = 'final' AND d.case_data IS NOT NULL`,
    [approval.loa_document_id]
  );
  if (!rows[0]) throw new Error("LOA final tidak ditemukan untuk dikirim.");
  const document = rows[0];
  const email = String(approval.client_email || document.lead_email || "").trim().toLowerCase();
  if (!email) throw new Error("Email klien kosong; LOA tidak dapat dikirim.");
  const html = await renderFinalHtml(document);
  const safeName = String(document.lead_name || `Lead ${document.insightly_lead_id}`).replace(/[\\/:*?"<>|]/g, "-");
  const pdf = await renderLoaPdf(html);
  await sendEmail({
    to: email,
    subject: `Letter of Advice — ${safeName}`,
    html: `<p>Dear ${escapeHtml(safeName)},</p><p>Your approved Letter of Advice is attached.</p><p>Kind regards,<br>ONEderland Consulting</p>`,
    attachments: pdfAttachment(`LOA-${safeName}.pdf`, pdf),
    idempotencyKey: `loa-client-${approval.id}`,
  });
}

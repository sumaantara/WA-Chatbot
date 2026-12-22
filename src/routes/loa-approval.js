import express from "express";
import { query } from "../lib/db.js";
import { hashApprovalToken, sendApprovedLoaToClient } from "../lib/loa-email.js";

const router = express.Router();
router.use((req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  next();
});
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[character]));

function page(title, body) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:16px/1.5 Arial,sans-serif;max-width:620px;margin:48px auto;padding:0 20px;color:#202124"><h1>${title}</h1>${body}</body></html>`;
}

async function getApproval(token) {
  if (!/^[a-f0-9]{64}$/.test(String(token || ""))) return null;
  const { rows } = await query(
    `SELECT id, loa_document_id, client_email, status, expires_at
     FROM loa_email_approvals WHERE token_hash = $1`,
    [hashApprovalToken(token)]
  );
  return rows[0] || null;
}

router.get("/:token", async (req, res, next) => {
  try {
    const approval = await getApproval(req.params.token);
    if (!approval) return res.status(404).send(page("Approval link tidak valid", "<p>Tautan tidak ditemukan.</p>"));
    if (new Date(approval.expires_at).getTime() < Date.now() && approval.status === "pending") {
      return res.status(410).send(page("Approval link kedaluwarsa", "<p>Minta Case Manager mengirim ulang permintaan persetujuan.</p>"));
    }
    if (approval.status === "sent_to_client") return res.send(page("LOA sudah dikirim", `<p>LOA sudah dikirim ke ${escapeHtml(approval.client_email)}.</p>`));
    if (approval.status === "not_approved") return res.send(page("LOA tidak disetujui", "<p>Keputusan Not approved sudah tercatat. LOA tidak dikirim ke klien.</p>"));
    const choice = approval.status !== "client_send_failed" && req.query.choice === "reject" ? "reject" : "approve";
    const label = choice === "approve" ? "Approved" : "Not approved";
    const action = approval.status === "client_send_failed"
      ? `<p>LOA sudah disetujui, tetapi pengiriman ke ${escapeHtml(approval.client_email)} gagal. Klik untuk mencoba lagi.</p>`
      : choice === "approve"
        ? `<p>Konfirmasi persetujuan LOA? Setelah disetujui, sistem akan mengirim dokumen ke ${escapeHtml(approval.client_email)}.</p>`
      : "<p>Konfirmasi bahwa LOA belum disetujui? Dokumen tidak akan dikirim ke klien.</p>";
    const button = choice === "approve" ? "Approve and send to client" : "Confirm not approved";
    return res.send(page("Review final LOA", `${action}<form method="post" action="/loa-approval/${req.params.token}"><input type="hidden" name="decision" value="${label}"><button style="padding:12px 18px;font-size:16px" type="submit">${button}</button></form>`));
  } catch (err) {
    next(err);
  }
});

router.post("/:token", express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const approval = await getApproval(req.params.token);
    if (!approval) return res.status(404).send(page("Approval link tidak valid", "<p>Tautan tidak ditemukan.</p>"));
    const decision = String(req.body.decision || "");
    if (!["Approved", "Not approved"].includes(decision)) return res.status(400).send(page("Pilihan tidak valid", "<p>Gunakan tombol dari email.</p>"));
    if (approval.status === "sent_to_client") return res.send(page("LOA sudah dikirim", `<p>LOA sudah dikirim ke ${escapeHtml(approval.client_email)}.</p>`));
    if (approval.status === "not_approved") return res.send(page("LOA tidak disetujui", "<p>Keputusan Not approved sudah tercatat. LOA tidak dikirim ke klien.</p>"));

    if (decision === "Not approved") {
      if (approval.status !== "pending") return res.status(409).send(page("Keputusan sudah tercatat", "<p>LOA sudah disetujui dan tidak dapat ditandai Not approved.</p>"));
      await query("UPDATE loa_email_approvals SET status = 'not_approved', decided_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending'", [approval.id]);
      return res.send(page("Not approved tercatat", "<p>LOA tidak akan dikirim ke klien.</p>"));
    }

    if (approval.status === "pending") {
      const { rowCount } = await query("UPDATE loa_email_approvals SET status = 'approved', decided_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending' AND expires_at > now()", [approval.id]);
      if (!rowCount) return res.status(410).send(page("Approval link kedaluwarsa", "<p>Minta Case Manager mengirim ulang permintaan persetujuan.</p>"));
    }
    const { rows } = await query("SELECT * FROM loa_email_approvals WHERE id = $1", [approval.id]);
    const current = rows[0];
    if (!current || !["approved", "send_failed", "client_send_failed"].includes(current.status)) return res.status(409).send(page("Keputusan sudah tercatat", "<p>LOA tidak dapat diproses lagi melalui tautan ini.</p>"));
    try {
      await sendApprovedLoaToClient(current);
      await query("UPDATE loa_email_approvals SET status = 'sent_to_client', client_sent_at = now(), email_error = NULL, updated_at = now() WHERE id = $1", [current.id]);
      return res.send(page("LOA disetujui dan dikirim", `<p>LOA sudah dikirim ke ${current.client_email}.</p>`));
    } catch (err) {
      await query("UPDATE loa_email_approvals SET status = 'client_send_failed', email_error = $1, updated_at = now() WHERE id = $2", [err.message, current.id]);
      return res.status(502).send(page("Disetujui, pengiriman gagal", `<p>Persetujuan tercatat, tetapi email LOA belum berhasil dikirim ke ${escapeHtml(current.client_email)}. Buka kembali tautan ini untuk mencoba pengiriman lagi.</p>`));
    }
  } catch (err) {
    next(err);
  }
});

export default router;

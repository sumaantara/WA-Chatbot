import express from "express";
import { query } from "../lib/db.js";
import { hashApprovalToken } from "../lib/loa-email.js";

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
    `SELECT id, loa_document_id, client_email, email_language, status, expires_at
     FROM loa_email_approvals WHERE token_hash = $1`,
    [hashApprovalToken(token)]
  );
  return rows[0] || null;
}

router.get("/:token", async (req, res, next) => {
  try {
    const approval = await getApproval(req.params.token);
    if (!approval) return res.status(404).send(page("Approval link tidak valid", "<p>Tautan tidak ditemukan.</p>"));
    const english = approval.email_language === "en";
    if (new Date(approval.expires_at).getTime() < Date.now() && approval.status === "pending") {
      return res.status(410).send(page(english ? "Approval link expired" : "Tautan persetujuan kedaluwarsa", `<p>${english ? "Ask the Case Manager to resend the approval request." : "Minta Case Manager mengirim ulang permintaan persetujuan."}</p>`));
    }
    if (approval.status === "sent_to_client") return res.send(page(english ? "LOA sent" : "LOA sudah dikirim", `<p>${english ? "The LOA was sent to" : "LOA sudah dikirim ke"} ${escapeHtml(approval.client_email)}.</p>`));
    if (approval.status === "not_approved") return res.send(page(english ? "LOA not approved" : "LOA tidak disetujui", `<p>${english ? "Your decision has been recorded. The LOA will not be sent to the client." : "Keputusan Anda sudah tercatat. LOA tidak akan dikirim ke klien."}</p>`));
    const choice = approval.status !== "client_send_failed" && req.query.choice === "reject" ? "reject" : "approve";
    const label = choice === "approve" ? "Approved" : "Not approved";
    const action = approval.status === "approved" || approval.status === "client_send_failed" || approval.status === "send_failed"
      ? `<p>${english ? "Your approval has been recorded. The Case Manager will send the LOA to the client." : "Persetujuan Anda sudah tercatat. Case Manager akan mengirim LOA ke klien."}</p>`
      : choice === "approve"
        ? `<p>${english ? "Confirm your approval of this LOA? The Case Manager will send it to the client after approval." : "Konfirmasi persetujuan LOA? Setelah disetujui, Case Manager akan mengirim dokumen ke klien."}</p>`
      : `<p>${english ? "Confirm that this LOA is not approved? It will not be sent to the client." : "Konfirmasi bahwa LOA belum disetujui? Dokumen tidak akan dikirim ke klien."}</p>`;
    if (["approved", "client_send_failed", "send_failed"].includes(approval.status)) {
      return res.send(page(english ? "LOA approved" : "LOA disetujui", action));
    }
    const button = english ? (choice === "approve" ? "Confirm Approved" : "Confirm Not approved") : (choice === "approve" ? "Konfirmasi Setujui" : "Konfirmasi Tidak disetujui");
    return res.send(page(english ? "Review final LOA" : "Tinjau LOA final", `${action}<form method="post" action="/loa-approval/${req.params.token}"><input type="hidden" name="decision" value="${label}"><button style="padding:12px 18px;font-size:16px" type="submit">${button}</button></form>`));
  } catch (err) {
    next(err);
  }
});

router.post("/:token", express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const approval = await getApproval(req.params.token);
    if (!approval) return res.status(404).send(page("Approval link tidak valid", "<p>Tautan tidak ditemukan.</p>"));
    const english = approval.email_language === "en";
    const decision = String(req.body.decision || "");
    if (!["Approved", "Not approved"].includes(decision)) return res.status(400).send(page("Pilihan tidak valid", "<p>Gunakan tombol dari email.</p>"));
    if (approval.status === "sent_to_client") return res.send(page(english ? "LOA sent" : "LOA sudah dikirim", `<p>${english ? "The LOA was sent to" : "LOA sudah dikirim ke"} ${escapeHtml(approval.client_email)}.</p>`));
    if (approval.status === "not_approved") return res.send(page("LOA tidak disetujui", "<p>Keputusan Not approved sudah tercatat. LOA tidak dikirim ke klien.</p>"));

    if (decision === "Not approved") {
      if (approval.status !== "pending") return res.status(409).send(page("Keputusan sudah tercatat", "<p>LOA sudah disetujui dan tidak dapat ditandai Not approved.</p>"));
      await query("UPDATE loa_email_approvals SET status = 'not_approved', decided_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending'", [approval.id]);
      return res.send(page(english ? "Not approved recorded" : "Tidak disetujui tercatat", `<p>${english ? "The LOA will not be sent to the client." : "LOA tidak akan dikirim ke klien."}</p>`));
    }

    const { rowCount } = await query("UPDATE loa_email_approvals SET status = 'approved', decided_at = now(), updated_at = now() WHERE id = $1 AND status = 'pending' AND expires_at > now()", [approval.id]);
    if (!rowCount) return res.status(410).send(page("Approval link kedaluwarsa", "<p>Minta Case Manager mengirim ulang permintaan persetujuan.</p>"));
    return res.send(page(english ? "LOA approved" : "LOA disetujui", `<p>${english ? "Your approval has been recorded. The Case Manager will send the LOA to the client." : "Persetujuan RMA sudah tercatat. Case Manager akan mengirim LOA ke klien."}</p>`));
  } catch (err) {
    next(err);
  }
});

export default router;

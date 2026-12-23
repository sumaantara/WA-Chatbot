export async function sendEmail({ to, cc = [], subject, html, attachments = [], idempotencyKey }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.LOA_EMAIL_FROM;
  if (!apiKey || !from) throw new Error("RESEND_API_KEY dan LOA_EMAIL_FROM harus diisi di environment.");
  const normalizedTo = String(to || "").trim().toLowerCase();
  const uniqueCc = [...new Set(cc.map((email) => String(email || "").trim()).filter((email) => email && email.toLowerCase() !== normalizedTo))];
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify({ from, to: [to], ...(uniqueCc.length ? { cc: uniqueCc } : {}), subject, html, attachments }),
  });
  if (!response.ok) {
    const details = await response.text().catch(() => "");
    throw new Error(`Resend gagal mengirim email (HTTP ${response.status}): ${details.slice(0, 300)}`);
  }
  return response.json();
}

export function htmlAttachment(filename, html) {
  return [{ filename, content: Buffer.from(html, "utf8").toString("base64") }];
}

export function pdfAttachment(filename, pdf) {
  return [{ filename, content: Buffer.from(pdf).toString("base64") }];
}

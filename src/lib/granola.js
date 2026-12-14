// Pure helpers for safe Granola normalization. No database or network access.
const SECTION_LABELS = {
  "client profile": "Client Profile",
  "client": "Client Profile",
  "visa strategy": "Visa Strategy",
  "strategy": "Visa Strategy",
  "risk compliance": "Risk/Compliance",
  "risk/compliance": "Risk/Compliance",
  "risks": "Risk/Compliance",
  "scope of advice": "Scope of Advice",
  "advice scope": "Scope of Advice",
};

export function classifyCaseManagerCategory(value) {
  const key = String(value || "").trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (["partner-family", "refusal-cancellation-overstay", "tribunal-ministerial", "visitor-tourist"].includes(key)) {
    return "family_visa";
  }
  if (["skilled-migration", "employer-sponsored"].includes(key)) return "working_visa";
  // Student and unknown categories intentionally remain unassigned.
  return null;
}

export function normalizeName(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function extractCaseTicketCodes(...values) {
  const codes = new Set();
  for (const value of values) {
    if (value == null) continue;
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    const pattern = /\bTKT-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/gi;
    let match;
    while ((match = pattern.exec(text))) codes.add(match[0].toLowerCase());
  }
  return [...codes];
}

export function resolveUniqueMatch(records) {
  const byId = new Map();
  for (const record of records || []) {
    if (!record?.id) continue;
    const id = String(record.id);
    const previous = byId.get(id);
    byId.set(id, previous ? { ...previous, ...record, id } : { ...record, id });
  }
  const candidates = [...byId.values()];
  if (candidates.length === 1) {
    return { status: "MATCHED", match: candidates[0], candidates, reason: null };
  }
  return {
    status: "NEEDS_REVIEW",
    match: null,
    candidates,
    reason: candidates.length ? "Lebih dari satu Lead cocok" : "Tidak ditemukan Lead yang cocok secara unik",
  };
}

export function buildGranolaTitle({ rmaName, clientName, meetingDate, fallbackTitle } = {}) {
  const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const rma = clean(rmaName) || "RMA";
  const client = clean(clientName) || clean(fallbackTitle) || "Client";
  const dateValue = meetingDate instanceof Date
    ? meetingDate.toISOString().slice(0, 10)
    : String(meetingDate || "").slice(0, 10);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateValue)
    ? dateValue
    : new Date().toISOString().slice(0, 10);
  return `${rma}_${client}_${date}`;
}

export function structureGranolaSummary(source) {
  const text = String(source || "").trim();
  const sections = {
    "Client Profile": [],
    "Visa Strategy": [],
    "Risk/Compliance": [],
    "Scope of Advice": [],
  };
  let current = null;
  let recognizedHeading = false;

  for (const line of text.split(/\r?\n/)) {
    const heading = line.trim().replace(/^#+\s*/, "").replace(/:$/, "").trim().toLowerCase();
    const normalizedHeading = heading.replace(/[^a-z/ ]/g, "").replace(/\s+/g, " ");
    if (SECTION_LABELS[normalizedHeading]) {
      current = SECTION_LABELS[normalizedHeading];
      recognizedHeading = true;
      continue;
    }
    if (current && line.trim()) sections[current].push(line.trim());
  }

  if (!recognizedHeading && text) return `## Source Notes\n${text}`;

  return Object.entries(sections)
    .map(([heading, lines]) => `## ${heading}\n${lines.length ? lines.join("\n") : "Belum tersedia dalam ringkasan sumber."}`)
    .join("\n\n");
}

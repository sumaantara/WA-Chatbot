const LOA_SECTIONS = [
  ["clientProfile", "Client profile"],
  ["visaStrategy", "Visa strategy discussed"],
  ["riskCompliance", "Risks and compliance discussed"],
  ["scopeOfAdvice", "Scope of advice discussed"],
];

function readSections(text) {
  const sections = Object.fromEntries(LOA_SECTIONS.map(([key]) => [key, []]));
  const headings = new Map([
    ["client profile", "clientProfile"],
    ["visa strategy", "visaStrategy"],
    ["risk/compliance", "riskCompliance"],
    ["scope of advice", "scopeOfAdvice"],
  ]);
  let current = null;

  for (const line of String(text || "").split(/\r?\n/)) {
    const heading = line.trim().replace(/^#+\s*/, "").replace(/:$/, "").trim().toLowerCase();
    if (headings.has(heading)) {
      current = headings.get(heading);
    } else if (current && line.trim()) {
      sections[current].push(line.trim());
    }
  }

  return Object.fromEntries(
    Object.entries(sections).map(([key, lines]) => {
      const content = lines.join("\n");
      return [key, content === "Belum tersedia dalam ringkasan sumber." ? "" : content];
    }),
  );
}

export function buildLoaPreview(summary = {}) {
  const sections = readSections(summary.structured_summary || summary.summary);
  const clientName = String(summary.lead_name || "").trim();
  const consultantName = String(summary.consultant_name || "").trim();
  const meetingDate = summary.meeting_date
    ? new Date(summary.meeting_date).toISOString().slice(0, 10)
    : "";
  const category = summary.case_manager_category === "family_visa"
    ? "Family visa"
    : summary.case_manager_category === "working_visa"
      ? "Working visa"
      : "";

  const missingItems = [];
  if (!clientName) missingItems.push("Nama klien belum tersedia atau belum dikonfirmasi.");
  if (!meetingDate) missingItems.push("Tanggal konsultasi belum tersedia.");
  if (!consultantName) missingItems.push("Nama RMA/konsultan belum tersedia.");
  if (!category) missingItems.push("Kategori visa belum diklasifikasikan.");
  if (!sections.clientProfile) missingItems.push("Client profile belum tersedia.");
  if (!sections.visaStrategy) missingItems.push("Visa strategy belum tersedia.");
  if (!sections.riskCompliance) missingItems.push("Risks and compliance belum tersedia.");
  if (!sections.scopeOfAdvice) missingItems.push("Scope of advice belum tersedia.");

  return {
    clientName: clientName || "Perlu dikonfirmasi",
    consultantName: consultantName || "Perlu dilengkapi",
    meetingDate: meetingDate || "Perlu dilengkapi",
    category: category || "Perlu diklasifikasikan",
    sections: LOA_SECTIONS.map(([key, title]) => ({
      title,
      content: sections[key] || "Belum tersedia dalam ringkasan sumber.",
    })),
    missingItems,
  };
}

function text(value) {
  return value == null ? "" : String(value).trim();
}

function formatMeetingDate(value) {
  if (!value) return "";
  const raw = value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return raw;

  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  ) {
    return raw;
  }
  return new Intl.DateTimeFormat("en-AU", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function buildLoaStudioDocument(template, summary = {}) {
  const closingBodyIndex = template.toLowerCase().lastIndexOf("</body");
  if (closingBodyIndex === -1) throw new Error("LOA studio template is missing its closing body tag.");

  const data = {
    clientName: text(summary.lead_name),
    clientEmail: text(summary.lead_email),
    meetingDate: formatMeetingDate(summary.meeting_date),
    consultantName: text(summary.consultant_name),
    sourceName: summary.source === "granola" ? "Granola" : "Meeting summary",
    meetingSummary: text(summary.structured_summary || summary.summary),
    teamCode: summary.case_manager_category === "family_visa"
      ? "FM"
      : summary.case_manager_category === "working_visa"
        ? "WGSM"
        : "",
  };
  const encodedData = JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (character) => ({
    "<": "\\u003c",
    ">": "\\u003e",
    "&": "\\u0026",
    "\u2028": "\\u2028",
    "\u2029": "\\u2029",
  })[character]);

  const prefillScript = `
<script>
(() => {
  const data = ${encodedData};
  const setField = (id, value) => {
    if (!value) return;
    const field = document.getElementById(id);
    if (!field) return;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const setApplicantField = (labelText, value) => {
    if (!value) return;
    const applicant = document.querySelector("#applicants .applicant");
    if (!applicant) return;
    for (const label of applicant.querySelectorAll("label")) {
      if (label.textContent.trim() !== labelText) continue;
      const field = label.nextElementSibling;
      if (!field) return;
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
  };
  if (data.teamCode && typeof window.setTeam === "function") window.setTeam(data.teamCode);
  setApplicantField("Full name", data.clientName);
  setApplicantField("Email (if any)", data.clientEmail);
  setField("loaMeet", data.meetingDate);
  setField("loaConsultRma", data.consultantName);
  setField("v8MeetingSource", [data.sourceName, data.consultantName, data.meetingDate].filter(Boolean).join(" · "));
  setField("v8RawNotes", data.meetingSummary);
})();
</script>
`;

  return `${template.slice(0, closingBodyIndex)}${prefillScript}${template.slice(closingBodyIndex)}`;
}

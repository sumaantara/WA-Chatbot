function text(value) {
  return value == null ? "" : String(value).trim();
}

function scriptJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (character) => ({
    "<": "\\u003c",
    ">": "\\u003e",
    "&": "\\u0026",
    "\u2028": "\\u2028",
    "\u2029": "\\u2029",
  })[character]);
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

export function buildLoaStudioDocument(template, summary = {}, integration = {}) {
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
  const encodedData = scriptJson(data);

  const prefillScript = integration.caseData ? "" : `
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

  const bridgeSettings = {
    caseData: integration.caseData || null,
    saveUrl: integration.saveUrl || null,
    finalizeUrl: integration.finalizeUrl || null,
    finalized: Boolean(integration.finalized),
    redirectAfterSave: Boolean(integration.redirectAfterSave),
  };
  const bridgeScript = integration.saveUrl || integration.finalized ? `
<script>
(() => {
  const settings = ${scriptJson(bridgeSettings)};
  const toolbar = document.querySelector(".adminbtns");
  if (!toolbar) return;

  const status = document.createElement("span");
  status.className = "small";
  status.setAttribute("role", "status");
  status.style.alignSelf = "center";
  toolbar.append(status);
  let finalized = false;

  const makeButton = (label, action, style) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn " + style + " sm";
    button.textContent = label;
    button.dataset.dashboardPersist = action;
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      if (action === "finalize" && !window.confirm("RMA sudah meninjau versi LOA ini dan menyetujui status final?")) return;
      button.disabled = true;
      status.textContent = "Menyimpan…";
      try {
        if (typeof window.captureCase !== "function") throw new Error("Data draft belum siap.");
        if (action === "finalize") {
          if (typeof window.setIssueMode !== "function" || typeof window.canExport !== "function") {
            throw new Error("Pemeriksaan final LOA belum siap.");
          }
          window.setIssueMode("final");
          if (!window.canExport("loa")) {
            status.textContent = "Lengkapi pemeriksaan LOA sebelum finalisasi.";
            return;
          }
        }
        const caseData = window.captureCase();
        const response = await fetch(action === "finalize" ? settings.finalizeUrl : settings.saveUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({ caseData }),
        });
        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("application/json")) {
          if (response.redirected && new URL(response.url).pathname === "/login") {
            throw new Error("Sesi dashboard berakhir. Login kembali lalu ulangi penyimpanan.");
          }
          throw new Error("Server memberi respons tidak terduga (HTTP " + response.status + "); draft belum tersimpan.");
        }
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Draft tidak dapat disimpan.");
        if (action === "finalize") {
          finalized = true;
          if (typeof window.downloadWord === "function") await window.downloadWord("loa");
          document.querySelectorAll("#formCol input, #formCol textarea, #formCol select, #formCol button")
            .forEach((field) => { field.disabled = true; });
          const issueModeButton = document.getElementById("hlBtn");
          if (issueModeButton) issueModeButton.disabled = true;
          toolbar.querySelectorAll("[data-dashboard-persist]").forEach((control) => { control.disabled = true; });
          status.textContent = result.approval_email_sent === false
            ? "LOA difinalkan, tetapi email persetujuan belum terkirim. Periksa konfigurasi dan coba lagi dari detail Lead."
            : "LOA difinalkan dan email persetujuan dikirim. Jika unduhan gagal, gunakan tombol Letter → Word.";
        } else {
          status.textContent = "Draft tersimpan.";
        }
        if (action === "save" && (result.redirectUrl || settings.redirectAfterSave)) {
          window.location.assign(result.redirectUrl || window.location.href);
        }
      } catch (error) {
        status.textContent = error.message || "Draft tidak dapat disimpan.";
      } finally {
        if (!finalized) button.disabled = false;
      }
    });
    toolbar.append(button);
  };

  if (settings.caseData && typeof window.restoreCase === "function") {
    try {
      window.restoreCase(settings.caseData);
      if (settings.finalized) {
        if (typeof window.setIssueMode !== "function" || typeof window.caseFingerprint !== "function") {
          throw new Error("Dokumen final belum siap ditampilkan.");
        }
        approvedFingerprint = window.caseFingerprint();
        window.setIssueMode("final");
        document.querySelectorAll("#formCol input, #formCol textarea, #formCol select, #formCol button, .teamtoggle button, #tabChk, #tabAgr")
          .forEach((control) => { control.disabled = true; });
        toolbar.querySelectorAll("button").forEach((control) => { control.disabled = true; });
        document.querySelectorAll(".toolbar > button").forEach((control) => {
          if (!control.textContent.includes("Letter") && !control.textContent.includes("Print / Save PDF")) {
            control.disabled = true;
          }
        });
        status.textContent = "LOA final tersimpan. Gunakan tombol Letter → Word atau Print / Save PDF.";
        return;
      }
    } catch (error) {
      status.textContent = (settings.finalized ? "LOA final gagal dimuat: " : "Draft gagal dimuat: ") + error.message;
      return;
    }
  }
  makeButton(settings.caseData ? "Simpan perubahan" : "Simpan draft ke dashboard", "save", "navy");
  if (settings.finalizeUrl) makeButton("Setujui & finalkan (unduh Word)", "finalize", "gold");
})();
</script>
` : "";

  return `${template.slice(0, closingBodyIndex)}${prefillScript}${bridgeScript}${template.slice(closingBodyIndex)}`;
}

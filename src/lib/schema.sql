-- Skema database dashboard ONEderland (Supabase project "Chatbot").
-- Dijalankan OTOMATIS setiap server start (lihat src/lib/migrate.js), jadi
-- aman dijalankan berkali-kali: semua statement idempotent.
--
-- Data Lead sendiri TETAP diambil langsung dari Insightly (tidak disalin).
-- Tabel di sini menyimpan data yang TIDAK ada di Insightly:
--   bot_contacts          -> statistik chat masuk dari bot WhatsApp (dikirim bot)
--   initial_assessments   -> jawaban assessment chatbot per Lead
--   consultation_bookings -> booking & status bayar konsultasi (Acuity via Zapier / manual)
--   meeting_summaries     -> meeting summary (Granola via Zapier / manual)
--   loa_documents         -> LOA per lead

-- ---------------------------------------------------------------------------
-- 0. Akun dashboard. Akun Super Admin tetap berasal dari environment
--    DASHBOARD_USERNAME / DASHBOARD_PASSWORD.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dashboard_users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  email TEXT,
  case_manager_category TEXT CHECK (
    case_manager_category IS NULL OR case_manager_category IN ('family_visa', 'working_visa')
  ),
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'case_manager' CHECK (role IN ('case_manager', 'rma')),
  permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  auth_version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE dashboard_users
  ADD COLUMN IF NOT EXISTS case_manager_category TEXT CHECK (
    case_manager_category IS NULL OR case_manager_category IN ('family_visa', 'working_visa')
  );
ALTER TABLE dashboard_users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE dashboard_users ADD COLUMN IF NOT EXISTS email_language TEXT NOT NULL DEFAULT 'id';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'dashboard_users_role_check'
      AND conrelid = 'dashboard_users'::regclass
      AND pg_get_constraintdef(oid) NOT LIKE '%rma%'
  ) THEN
    ALTER TABLE dashboard_users DROP CONSTRAINT dashboard_users_role_check;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'dashboard_users_role_check'
      AND conrelid = 'dashboard_users'::regclass
  ) THEN
    ALTER TABLE dashboard_users
      ADD CONSTRAINT dashboard_users_role_check CHECK (role IN ('case_manager', 'rma'));
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS idx_dashboard_users_username
  ON dashboard_users (lower(username));

CREATE TABLE IF NOT EXISTS lead_rma_assignments (
  insightly_lead_id BIGINT PRIMARY KEY,
  rma_user_id BIGINT NOT NULL REFERENCES dashboard_users(id) ON DELETE CASCADE,
  assigned_by TEXT,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lead_rma_assignments_user_id
  ON lead_rma_assignments (rma_user_id, insightly_lead_id);

-- ---------------------------------------------------------------------------
-- 1. Kontak bot WhatsApp. Ditulis oleh bot (wa-chatbot/src/dashboard-sync.js)
--    setiap kali data kontak berubah. Isi chat TIDAK dikirim, cuma statistik.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bot_contacts (
  jid TEXT PRIMARY KEY,
  name TEXT,
  email TEXT,
  phone TEXT,
  visa_category TEXT,
  first_seen_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  user_message_count INTEGER NOT NULL DEFAULT 0,
  cv_received_at TIMESTAMPTZ,
  cv_screening_eligible BOOLEAN,
  qualified_at TIMESTAMPTZ,
  qualified_reason TEXT,
  lead_generated_at TIMESTAMPTZ,
  insightly_lead_id BIGINT,
  uploaded_document_types TEXT[] NOT NULL DEFAULT '{}',
  conversation_mode TEXT NOT NULL DEFAULT 'BOT',
  active_ticket_id BIGINT,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bot_contacts_first_seen ON bot_contacts (first_seen_at);
CREATE INDEX IF NOT EXISTS idx_bot_contacts_qualified ON bot_contacts (qualified_at);
CREATE INDEX IF NOT EXISTS idx_bot_contacts_email ON bot_contacts (lower(email));
CREATE INDEX IF NOT EXISTS idx_bot_contacts_lead ON bot_contacts (insightly_lead_id);
ALTER TABLE bot_contacts ADD COLUMN IF NOT EXISTS conversation_mode TEXT NOT NULL DEFAULT 'BOT';
ALTER TABLE bot_contacts ADD COLUMN IF NOT EXISTS active_ticket_id BIGINT;

-- Sinkronisasi lead yang sudah teridentifikasi pada tiket ke kontak bot.
-- Jalankan hanya jika satu JID punya tepat satu Lead unik agar tidak menimpa
-- data yang masih ambigu.
WITH unique_ticket_links AS (
  SELECT ticket.contact_jid,
         min(ticket.insightly_lead_id) AS insightly_lead_id
  FROM case_tickets AS ticket
  WHERE ticket.deleted_at IS NULL
    AND ticket.contact_jid IS NOT NULL
    AND ticket.insightly_lead_id IS NOT NULL
  GROUP BY ticket.contact_jid
  HAVING count(DISTINCT ticket.insightly_lead_id) = 1
)
UPDATE bot_contacts AS contact
SET insightly_lead_id = unique_ticket_links.insightly_lead_id,
    synced_at = now()
FROM unique_ticket_links
WHERE contact.jid = unique_ticket_links.contact_jid;

-- Initial Assessment from the chatbot. This is separate from RMA meeting summaries.
CREATE TABLE IF NOT EXISTS initial_assessments (
  lead_id TEXT PRIMARY KEY CHECK (length(btrim(lead_id)) > 0),
  category TEXT NOT NULL CHECK (category IN ('family_visa', 'gsm_working_visa')),
  stage TEXT NOT NULL CHECK (stage IN ('pre_payment', 'payment', 'pre_consultation')),
  assessment_answers JSONB NOT NULL CHECK (jsonb_typeof(assessment_answers) = 'object'),
  missing_fields TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(missing_fields) = 0),
  collected_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE initial_assessments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE initial_assessments FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE initial_assessments FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE initial_assessments FROM authenticated';
  END IF;
END $$;

-- Internal ticket actions are queued for the WhatsApp bot to deliver privately.
CREATE TABLE IF NOT EXISTS case_ticket_closure_notifications (
  id BIGSERIAL PRIMARY KEY,
  ticket_id BIGINT NOT NULL,
  ticket_code TEXT NOT NULL,
  contact_jid TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_case_ticket_closure_notifications_pending
  ON case_ticket_closure_notifications (id)
  WHERE sent_at IS NULL AND cancelled_at IS NULL;

-- Klasifikasi kategori dan soft delete untuk case_tickets.
CREATE OR REPLACE FUNCTION public.classify_case_ticket_category(
  p_visa_category TEXT,
  p_complexity_reason TEXT,
  p_case_summary TEXT
)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
AS $$
WITH normalized AS (
    SELECT
      regexp_replace(lower(btrim(coalesce(p_visa_category, ''))), '[^a-z0-9]+', ' ', 'g') AS visa_category,
    regexp_replace(
      lower(coalesce(p_complexity_reason, '') || ' ' || coalesce(p_case_summary, '')),
      '[^a-z0-9]+',
      ' ',
      'g'
    ) AS case_text
),
signals AS (
  SELECT
    visa_category IN ('partner family', 'family', 'family visa', 'partner', 'spouse', 'parent') AS family_visa,
    visa_category IN (
      'employer sponsored', 'working holiday', 'skilled migration',
      'working visa', 'work visa', 'working', 'work', 'employment'
    ) AS working_visa,
    visa_category IN (
      'student', 'visitor tourist', 'citizenship',
      'refusal cancellation overstay', 'business talent', 'tribunal ministerial'
    ) AS other_known_visa,
    case_text ~ '\m(family|partner|spouse|parent)\M' AS family_text,
    case_text ~ '\m(work|working|employer|employment|skilled)\M' AS working_text
  FROM normalized
  )
  SELECT CASE
  WHEN family_visa THEN 'family_visa'
  WHEN working_visa THEN 'working_visa'
  WHEN other_known_visa THEN NULL
  WHEN family_text AND NOT working_text THEN 'family_visa'
  WHEN working_text AND NOT family_text THEN 'working_visa'
    ELSE NULL
  END
FROM signals;
$$;

CREATE OR REPLACE FUNCTION public.set_case_ticket_category_from_details()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.case_manager_category := public.classify_case_ticket_category(
    NEW.visa_category,
    NEW.complexity_reason,
    NEW.case_summary
  );
  RETURN NEW;
END;
$$;

-- Migrasi ini dijalankan otomatis saat dashboard menyala dan aman dijalankan berulang.
DO $$
BEGIN
  IF to_regclass('public.case_tickets') IS NOT NULL THEN
    ALTER TABLE case_tickets ADD COLUMN IF NOT EXISTS case_manager_category TEXT;
    ALTER TABLE case_tickets ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE case_tickets ADD COLUMN IF NOT EXISTS deleted_by TEXT;
    ALTER TABLE case_tickets ADD COLUMN IF NOT EXISTS insightly_lead_id BIGINT;
    CREATE INDEX IF NOT EXISTS idx_case_tickets_case_manager_category
      ON case_tickets (case_manager_category);
    CREATE INDEX IF NOT EXISTS idx_case_tickets_deleted_at
      ON case_tickets (deleted_at)
      WHERE deleted_at IS NOT NULL;

    IF (
      SELECT count(*)
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'case_tickets'
        AND column_name IN ('visa_category', 'complexity_reason', 'case_summary')
    ) = 3 THEN
      EXECUTE 'DROP TRIGGER IF EXISTS case_tickets_category_before_insert ON public.case_tickets';
      EXECUTE 'DROP TRIGGER IF EXISTS case_tickets_category_before_update ON public.case_tickets';
      EXECUTE 'CREATE TRIGGER case_tickets_category_before_insert
        BEFORE INSERT ON public.case_tickets
        FOR EACH ROW EXECUTE FUNCTION public.set_case_ticket_category_from_details()';
      EXECUTE 'CREATE TRIGGER case_tickets_category_before_update
        BEFORE UPDATE OF visa_category, complexity_reason, case_summary ON public.case_tickets
        FOR EACH ROW EXECUTE FUNCTION public.set_case_ticket_category_from_details()';

      WITH classified AS (
        SELECT
          id,
          public.classify_case_ticket_category(visa_category, complexity_reason, case_summary) AS category
        FROM public.case_tickets
      )
      UPDATE public.case_tickets AS ticket
      SET case_manager_category = classified.category
      FROM classified
      WHERE ticket.id = classified.id
        AND ticket.case_manager_category IS NULL
        AND classified.category IS NOT NULL;
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Booking konsultasi + status bayar.
--    source = 'acuity' : dikirim Zapier (trigger Acuity "New Appointment" /
--                        "Appointment Rescheduled" / "Appointment Canceled")
--    source = 'manual' : ditandai konsultan dari halaman detail lead
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS consultation_bookings (
  id SERIAL PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('acuity', 'manual')),
  acuity_appointment_id TEXT UNIQUE,
  insightly_lead_id BIGINT,
  client_name TEXT,
  email TEXT,
  phone TEXT,
  appointment_type TEXT,
  rma_name TEXT,
  appointment_at TIMESTAMPTZ,
  price NUMERIC(12, 2),
  amount_paid NUMERIC(12, 2),
  currency TEXT,
  paid BOOLEAN NOT NULL DEFAULT false,
  canceled BOOLEAN NOT NULL DEFAULT false,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bookings_email ON consultation_bookings (lower(email));
CREATE INDEX IF NOT EXISTS idx_bookings_lead ON consultation_bookings (insightly_lead_id);

-- ---------------------------------------------------------------------------
-- 3. Meeting summary. Versi lama cuma input manual & wajib terhubung ke lead.
--    Sekarang juga menerima kiriman Granola (via Zapier) yang BELUM tentu
--    langsung cocok ke lead -> insightly_lead_id boleh NULL (masuk inbox
--    "belum terhubung" sampai dihubungkan manual).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS meeting_summaries (
  id SERIAL PRIMARY KEY,
  insightly_lead_id BIGINT,
  lead_name TEXT,
  lead_email TEXT,
  meeting_date DATE,
  consultant_name TEXT,
  summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE meeting_summaries ALTER COLUMN insightly_lead_id DROP NOT NULL;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS attendees TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS personal_notes TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS transcript TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS external_url TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS external_id TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS source_account_email TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS workflow_status TEXT NOT NULL DEFAULT 'RECEIVED';
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS review_reason TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS case_manager_category TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS source_summary TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS structured_summary TEXT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS insightly_note_id BIGINT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS insightly_note_lead_id BIGINT;
ALTER TABLE meeting_summaries ADD COLUMN IF NOT EXISTS insightly_exported_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_meeting_summaries_workflow_status ON meeting_summaries (workflow_status);
CREATE INDEX IF NOT EXISTS idx_meeting_summaries_lead_id ON meeting_summaries (insightly_lead_id);
DROP INDEX IF EXISTS idx_meeting_summaries_external;
CREATE UNIQUE INDEX IF NOT EXISTS idx_meeting_summaries_external_account
  ON meeting_summaries (source, source_account_email, external_id) WHERE external_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. LOA (tidak berubah dari versi sebelumnya).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS loa_documents (
  id SERIAL PRIMARY KEY,
  insightly_lead_id BIGINT NOT NULL,
  lead_name TEXT,
  lead_email TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'link')),
  content TEXT,
  link_url TEXT,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'final',
  case_data JSONB,
  meeting_summary_id BIGINT REFERENCES meeting_summaries(id) ON DELETE SET NULL,
  finalized_by BIGINT REFERENCES dashboard_users(id) ON DELETE SET NULL,
  finalized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE loa_documents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'final';
ALTER TABLE loa_documents ADD COLUMN IF NOT EXISTS case_data JSONB;
ALTER TABLE loa_documents ADD COLUMN IF NOT EXISTS meeting_summary_id BIGINT REFERENCES meeting_summaries(id) ON DELETE SET NULL;
ALTER TABLE loa_documents ADD COLUMN IF NOT EXISTS finalized_by BIGINT REFERENCES dashboard_users(id) ON DELETE SET NULL;
ALTER TABLE loa_documents ADD COLUMN IF NOT EXISTS finalized_at TIMESTAMPTZ;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'loa_documents_status_check'
      AND conrelid = 'loa_documents'::regclass
  ) THEN
    ALTER TABLE loa_documents
      ADD CONSTRAINT loa_documents_status_check CHECK (status IN ('draft', 'final'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_loa_documents_lead_id ON loa_documents (insightly_lead_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_loa_documents_draft_summary
  ON loa_documents (meeting_summary_id)
  WHERE status = 'draft' AND meeting_summary_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS loa_email_approvals (
  id BIGSERIAL PRIMARY KEY,
  loa_document_id INTEGER NOT NULL UNIQUE REFERENCES loa_documents(id) ON DELETE CASCADE,
  case_manager_email TEXT NOT NULL,
  client_email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'not_approved', 'sent_to_client', 'send_failed', 'client_send_failed')),
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  client_sent_at TIMESTAMPTZ,
  email_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE loa_email_approvals ADD COLUMN IF NOT EXISTS email_language TEXT NOT NULL DEFAULT 'id';
CREATE INDEX IF NOT EXISTS idx_loa_email_approvals_status ON loa_email_approvals(status);

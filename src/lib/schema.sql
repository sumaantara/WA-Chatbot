-- Skema database dashboard ONEderland (Supabase project "Chatbot").
-- Dijalankan OTOMATIS setiap server start (lihat src/lib/migrate.js), jadi
-- aman dijalankan berkali-kali: semua statement idempotent.
--
-- Data Lead sendiri TETAP diambil langsung dari Insightly (tidak disalin).
-- Tabel di sini menyimpan data yang TIDAK ada di Insightly:
--   bot_contacts          -> statistik chat masuk dari bot WhatsApp (dikirim bot)
--   consultation_bookings -> booking & status bayar konsultasi (Acuity via Zapier / manual)
--   meeting_summaries     -> meeting summary (Granola via Zapier / manual)
--   loa_documents         -> LOA per lead

-- ---------------------------------------------------------------------------
-- 0. Akun Case Manager. Akun Super Admin tetap berasal dari environment
--    DASHBOARD_USERNAME / DASHBOARD_PASSWORD.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dashboard_users (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  case_manager_category TEXT CHECK (
    case_manager_category IS NULL OR case_manager_category IN ('family_visa', 'working_visa')
  ),
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'case_manager' CHECK (role = 'case_manager'),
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
CREATE UNIQUE INDEX IF NOT EXISTS idx_dashboard_users_username
  ON dashboard_users (lower(username));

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

-- Soft delete untuk tiket case_tickets. Migrasi ini dijalankan otomatis saat
-- dashboard menyala dan aman dijalankan berulang.
DO $$
BEGIN
  IF to_regclass('public.case_tickets') IS NOT NULL THEN
    ALTER TABLE case_tickets ADD COLUMN IF NOT EXISTS case_manager_category TEXT;
    ALTER TABLE case_tickets ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE case_tickets ADD COLUMN IF NOT EXISTS deleted_by TEXT;
    CREATE INDEX IF NOT EXISTS idx_case_tickets_case_manager_category
      ON case_tickets (case_manager_category);
    CREATE INDEX IF NOT EXISTS idx_case_tickets_deleted_at
      ON case_tickets (deleted_at)
      WHERE deleted_at IS NOT NULL;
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
CREATE INDEX IF NOT EXISTS idx_meeting_summaries_lead_id ON meeting_summaries (insightly_lead_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_meeting_summaries_external
  ON meeting_summaries (source, external_id) WHERE external_id IS NOT NULL;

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
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_loa_documents_lead_id ON loa_documents (insightly_lead_id);

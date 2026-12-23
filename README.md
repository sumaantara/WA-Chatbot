# ONEderland Leads Dashboard (v5)

Dashboard internal konsultan ONEderland Consulting:

- **Ringkasan**: funnel *Chat masuk → Qualified → Lead di CRM → Sudah bayar konsultasi* (pilih periode 7/30/90 hari/semua), grafik harian, kategori visa, konsultasi mendatang, summary terbaru.
- **Leads**: tab terpisah untuk Lead bot WA (langsung dari Insightly, bertag `wachatbot`) dan Lead Insightly yang tertaut ke tiket. Keduanya menampilkan status booking/bayar/summary; daftar tiket mendukung pencarian dan pagination.
- **Tiket**: record tiket dibaca langsung dari tabel `case_tickets` di Supabase project **Chatbot**. Kategori Family Visa/Working Visa diklasifikasikan dari `visa_category`, lalu dari `complexity_reason`/`case_summary` jika visa tidak dikenal; data ambigu dibiarkan tanpa kategori. Case Manager hanya melihat tiket sesuai kategori akunnya; Super Admin dapat melihat semua tiket, termasuk tiket yang belum terklasifikasi. Super Admin dan Case Manager yang memiliki akses tiket dapat mengirim data tiket ke Insightly. Identitas klien dicocokkan terlebih dahulu lewat `insightly_lead_id`, email, telepon, atau record yang sudah tertaut; satu Lead tidak boleh dibuat ganda untuk klien yang sama meskipun klien memiliki lebih dari satu tiket atau meeting summary. Data tiket disimpan sebagai **Note terpisah** pada Lead Insightly yang sesuai, sehingga ekspor/Impor ulang memperbarui Note tiket yang sama dan tidak mengubah field Lead atau membuat Lead baru hanya karena tiket berbeda. `insightly_lead_id` hasil pencocokan disimpan pada `case_tickets` dan `bot_contacts`. Menutup tiket dari halaman ini mengembalikan kontak ke mode bot dan mengantrekan satu pesan penutup untuk dikirim bot ke klien.
- **Booking & Pembayaran**: booking Acuity (via Zapier) + pembayaran yang dicatat manual, bisa dihubungkan ke lead. Untuk booking yang tidak berasal dari chatbot, dashboard mencari Lead Insightly lintas seluruh CRM melalui email atau nomor telepon. Jika satu Lead cocok, booking dihubungkan; jika tidak ada, Lead baru dibuat dari nama, email, dan telepon Acuity; jika beberapa Lead cocok, booking tetap belum terhubung untuk ditinjau manual agar tidak memilih atau membuat data yang salah.
- **Meeting Summary**: summary konsultasi dari **Granola** (via Zapier) masuk otomatis ke lead yang cocok; yang belum cocok masuk inbox "Belum terhubung". Meeting Summary hanya menjadi tahap valid setelah Lead memiliki pembayaran konsultasi yang lunas. Summary yang sudah masuk tetap dapat ditinjau meskipun status pembayaran belum lunas, tetapi tidak dihitung sebagai tahap Meeting Summary sampai pembayaran berhasil tercatat. Setelah summary ditinjau dan dihubungkan ke Lead yang benar, ekspor manual dari halaman detail menyimpannya sebagai Note pada Lead di Insightly. Ekspor ulang memperbarui Note yang sama. Setelah ekspor sukses, Case Manager dapat membuat dan menyimpan draft editable Letter of Advice ke lead. RMA yang ditugaskan dapat membuka draft, meninjau dan mengeditnya, lalu merekam persetujuan untuk menandai draft final. Data draft dan identitas/waktu persetujuan disimpan di dashboard; Word final diunduh oleh RMA dan dapat ditautkan manual jika disimpan di penyimpanan dokumen eksternal.
- **Akun RMA**: RMA memiliki akses dashboard terpisah yang hanya menampilkan lead yang ditugaskan kepadanya dan draft LOA terkait. Super Admin atau Case Manager dengan permission penugasan dapat menetapkan RMA dari detail lead.
- **Integrasi**: status & petunjuk setup Zapier (Granola, Acuity) dan sinkron bot.

## Update ke v5 (dari v4)

1. Upload semua file di folder ini ke repo GitHub `sumaantara/WA-Chatbot` (timpa yang lama). File yang dihapus di v5: `src/routes/leads.js` dan `src/views/leads-list.ejs`, jadi hapus juga dari repo.
2. Di Render → service WA-Chatbot → **Environment**, tambahkan:
   - `INTEGRATION_TOKEN`: string acak panjang (lihat `.env.example`)
   - `ASSESSMENT_DASHBOARD_TOKEN`: secret acak khusus untuk endpoint Initial Assessment; isi juga nilai yang sama di konfigurasi server chatbot
   - (opsional) `DASHBOARD_TIMEZONE`, `DEFAULT_CURRENCY`, `COMPANY_EMAIL_DOMAINS`, `PUBLIC_BASE_URL`
3. Render otomatis deploy ulang. Tabel database baru dibuat **otomatis saat server start**, jadi tidak perlu `npm run db:migrate`. Data Initial Assessment, Meeting Summary & LOA lama tetap aman.
4. Buka menu **Integrasi** di dashboard dan ikuti petunjuk untuk:
   - Zap **Granola → Dashboard** (meeting summary)
   - Zap **Acuity → Dashboard** (booking & status bayar)
   - **Bot WhatsApp → Dashboard** (pasang bot v14, isi `DASHBOARD_DATABASE_URL`, jalankan `npm run dashboard:sync`)

### Penutupan tiket

Case manager menutup tiket dari status di halaman **Tiket**. Dashboard memperbarui status menjadi `CLOSED`, mengembalikan `bot_contacts` ke mode `BOT`, lalu memasukkan pesan penutup ke antrean database. Bot mengirim pesan itu ke klien saat WhatsApp terhubung; perintah internal tidak dikirim ke chat klien. Pastikan `DATABASE_URL` dashboard dan `DASHBOARD_DATABASE_URL` bot menunjuk ke database Supabase Chatbot yang sama. Bot yang sedang offline akan mengirim pesan setelah tersambung kembali.

## Definisi angka funnel

| Tahap | Sumber | Arti |
|---|---|---|
| Chat masuk | `bot_contacts` (dikirim bot) | Kontak baru yang pertama kali chat dalam periode |
| Qualified | `bot_contacts.qualified_at` | Dinilai layak konsultasi: CV eligible, atau bot menawarkan link booking RMA (syarat yang sama dengan pembuatan Lead) |
| Lead di CRM | Insightly | Lead bertag `wachatbot` yang dibuat dalam periode |
| Sudah bayar | `consultation_bookings` | Lead yang punya booking lunas (Acuity `paid`/`amountPaid`, atau ditandai manual) |

Booking & summary dicocokkan ke lead lewat email (atau 9 digit terakhir nomor telepon untuk booking). Kalau tidak cocok, hubungkan manual dari halaman Booking / Meeting Summary. Di halaman detail summary, pastikan Lead yang ditampilkan benar lalu klik **Ekspor ke Insightly**. Status sukses dan waktu sinkron akan ditampilkan; tombol berubah menjadi **Perbarui di Insightly** untuk sinkronisasi berikutnya. Note berisi judul, tanggal, konsultan/peserta, tautan Granola, dan summary, bukan transkrip. Case Manager memerlukan permission **Lihat Meeting Summary** dan **Kelola Meeting Summary**. Alur LOA: CM/Team Leader meninjau draft, RMA yang ditugaskan memberi keputusan lewat tautan email **Approved / Not approved**, lalu CM/Team Leader mengirim PDF LOA ke klien dari detail lead setelah status Approved tercatat. Email keputusan dikirim ke email RMA dengan Case Manager sebagai CC dan mengikuti pilihan bahasa per akun RMA (Bahasa Indonesia atau English) di Manajemen User. Salinan PDF untuk Case Manager dapat dikirim ulang ke alamat CC yang diatur di `LOA_APPROVAL_CC_EMAIL`.

## Endpoint integrasi

Endpoint Granola dan Acuity menggunakan `Authorization: Bearer <INTEGRATION_TOKEN>` (atau `X-Api-Key`/`?token=`). Endpoint Initial Assessment memiliki token khusus dan hanya menerima header Bearer.

- `POST /api/granola`: field: `summary` (wajib), `title`, `attendees`, `creator_name`, `creator_email`, `source_account_email` (email akun Granola yang terhubung pada Zap; isi tetap per akun), `meeting_date`, `link`, `personal_notes`, `transcript`, opsional `lead_email`. Buat satu Zap per akun RMA dan arahkan ke endpoint pusat yang sama. Deduplikasi memakai identitas akun + ID catatan; retry dari akun yang sama memperbarui record, dan ID yang sama dari akun berbeda tidak bertubrukan.
- `POST /api/acuity`: field: `id` (wajib), `first_name`, `last_name`, `email`, `phone`, `type`, `calendar`, `datetime`, `price`, `paid`, `amount_paid`, opsional `status=canceled`. Booking dengan `id` sama = diperbarui.
- `POST /api/initial-assessments`: Initial Assessment chatbot terpisah dari Meeting Summary, Note Insightly, dan LOA. Wajib HTTPS saat production dan header `Authorization: Bearer <ASSESSMENT_DASHBOARD_TOKEN>`. Body JSON wajib berisi `lead_id`, `category` (`family_visa` atau `gsm_working_visa`), `stage` (`pre_payment`, `payment`, atau `pre_consultation`), `assessment_answers`, `missing_fields: []`, dan `collected_at` berupa timestamp ISO 8601 dengan zona waktu. Semua jawaban harus string tidak kosong; `N/A` diterima. Key `assessment_answers`: `full_name`, `date_of_birth_or_age`, `current_location`, `nationality_citizenship`, `marital_status`, `children`, `previous_relationship`, `health_issue`, `character_issue`, `family_whereabouts`, `relatives_partners_in_australia`, `australian_visa`, `arrival_date`, `breach_of_visa_conditions`, `visa_refusal`, `visa_cancellation`, `overstay`, `immigration_travel_history`, `current_occupation`, `occupation_preference`, `english_test`, `english_test_type`, `english_test_date`, `previous_australian_company_sponsorship`, `skills_assessment`, `education_history`, `work_experience`. Data di-upsert sebagai satu record terbaru per `lead_id`; transkrip chat tidak diterima atau disimpan. Respons sukses: `{ "ok": true, "lead_id": "<id>", "updated": true }`.
- `GET /api/health`: cek dashboard hidup.

Catatan: Render paket Free tidur kalau sepi (~50 detik untuk bangun). Kalau Zap sesekali gagal karena timeout, Zapier biasanya bisa "Replay" run tersebut dari Zap History.

---

## Catatan setup awal (dari v4)

## 1. Status setup kamu saat ini

- ✅ **Database (Supabase)** — SUDAH BERES. Project Supabase **"Chatbot"** (organisasi **"Wanderlen"**) dibuat KHUSUS untuk dashboard ini (terpisah total dari project lain seperti HRM) — tabel `meeting_summaries` & `loa_documents` sudah dibuat di schema `public` project itu. Kamu tinggal ambil connection string-nya (lihat langkah 2 di bawah).
- ✅ **GitHub** — repo `WA-Chatbot` di akun `sumaantara` sudah kamu buat, dan kode dashboard ini sudah kamu upload ke situ.
- 🔲 **Render** — belum dibuat, ini yang perlu kamu bikin (langkah 4).
- **Kredensial Insightly**: `INSIGHTLY_API_KEY` dan `INSIGHTLY_POD` — SAMA dengan yang dipakai bot WhatsApp (yang sudah kamu isi sebelumnya).

Kamu TIDAK perlu kartu kredit untuk paket gratis Render.

---

## 2. Ambil connection string database (Supabase project "Chatbot")

1. Buka https://supabase.com/dashboard → pilih organisasi **"Wanderlen"** → project **"Chatbot"**.
2. **Project Settings (ikon gerigi) → Database → Connection string → tab "URI"**, mode **"Session"** (bukan "Transaction").
3. Copy connection string-nya (bentuknya `postgresql://postgres.xxxxx:[YOUR-PASSWORD]@...supabase.com:5432/postgres`) — ganti `[YOUR-PASSWORD]` dengan password database project "Chatbot" (kalau lupa, bisa di-reset di halaman yang sama).
4. Ini nanti jadi nilai `DATABASE_URL` di langkah 4.

Catatan: project ini KHUSUS untuk dashboard, jadi tabelnya langsung di schema `public` (tidak perlu schema terpisah seperti percobaan awal yang sempat numpang di project Supabase "HRM" milik aplikasi lain -- itu sudah dibatalkan/dibersihkan, tidak dipakai lagi).

---

## 3. Upload kode ke GitHub — ✅ SUDAH KAMU LAKUKAN

Kode dashboard sudah kamu upload ke repo `https://github.com/sumaantara/WA-Chatbot`. Langkah ini sudah selesai, tinggal lanjut ke deploy Render di bawah.

(Catatan untuk update kode di kemudian hari: saya tidak punya akses push GitHub langsung dari sesi Claude manapun, jadi tiap ada perubahan kode baru dari saya, kamu perlu upload ulang manual -- lihat bagian 5 di bawah.)

---

## 4. Deploy ke Render

1. Buka https://render.com → Sign up (bisa pakai akun GitHub langsung, supaya repo otomatis terhubung — pilih akun `sumaantara`).
2. Dashboard Render → **New → Web Service**.
3. Pilih repo `WA-Chatbot`.
4. Isi konfigurasi:
   - **Name**: `oneland-leads-dashboard` (bebas)
   - **Region**: Singapore (atau terdekat)
   - **Branch**: `main`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free
5. Scroll ke **Environment Variables**, tambahkan semua ini (isi sesuai kredensial kamu, lihat `.env.example` untuk penjelasan tiap nilai):
   - `INSIGHTLY_API_KEY`
   - `INSIGHTLY_POD`
   - `DATABASE_URL` (dari Supabase project "Chatbot", langkah 2 di atas)
   - `DASHBOARD_USERNAME` (akun ini berperan sebagai Super Admin)
   - `DASHBOARD_PASSWORD` (pakai password yang KUAT)
   - `SESSION_SECRET` (string acak panjang — generate dengan menjalankan `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` di komputer manapun yang ada Node, lalu copy hasilnya)
   - `BUSINESS_NAME` = `ONEderland Consulting`
6. Klik **Create Web Service**. Render akan build & jalankan otomatis (±2-3 menit untuk pertama kali).
7. Setelah statusnya "Live", Render kasih URL publik (bentuknya `https://oneland-leads-dashboard.onrender.com`) — ini yang dibuka konsultan.

### Migrasi database

Migrasi dijalankan otomatis saat dashboard start. `npm run db:migrate` juga aman dijalankan manual kapan saja.

Tabel `public.dashboard_users` menyimpan akun Case Manager dan RMA: username, nama tampilan, kategori visa (Case Manager), password hash, role, permission JSONB, status aktif, versi autentikasi, dan audit waktu/pembuat. Kategori Case Manager dapat berupa Family Visa atau Working Visa. Chatbot menempatkan `partner-family` ke Family Visa serta kategori kerja yang eksplisit (`working-holiday`, `skilled-migration`, `employer-sponsored`, dan `working-visa-general`) ke Working Visa. Kategori yang ambigu atau belum didukung tetap tanpa kategori untuk ditinjau Super Admin. Akun `DASHBOARD_USERNAME` tidak disimpan di tabel ini dan selalu menjadi Super Admin. Setelah deploy, login sebagai Super Admin dan buka **Manajemen User** untuk membuat akun, mengatur kategori dan permission Case Manager, menugaskan lead ke RMA, menonaktifkan akun, atau mereset password. Role RMA dibatasi ke lead yang ditugaskan dan permission review LOA. Permission diperiksa di server; menonaktifkan akun atau mereset password akan mencabut sesi aktif user terkait.

### Catatan paket gratis Render
Paket Free Render akan "tidur" (sleep) kalau tidak ada yang akses selama ±15 menit, dan butuh beberapa detik untuk "bangun" lagi saat diakses pertama kali setelah tidur — wajar untuk alat internal, bukan bug. Kalau nanti dirasa mengganggu, tinggal upgrade ke paket berbayar termurah Render (~$7/bulan) supaya selalu online.

---

## 5. Update/redeploy di kemudian hari

Kalau saya (Claude) membuatkan perubahan kode lagi:
1. Saya kirim kamu file-file yang berubah / zip barunya (dan kalau ada perubahan skema database, saya terapkan langsung ke Supabase project "Chatbot" dari sisi saya, seperti yang sudah saya lakukan di langkah 2 di atas).
2. Upload ulang file yang berubah ke repo `https://github.com/sumaantara/WA-Chatbot` (lewat GitHub Desktop: replace file lokal → commit → push, atau upload ulang lewat browser di halaman repo).
3. Render otomatis mendeteksi push baru dan redeploy sendiri (±2-3 menit) — tidak perlu langkah manual lain.

---

## 6. Struktur proyek
```
oneland-dashboard/
├── src/
│   ├── server.js          # entry point Express, session login
│   ├── routes/leads.js    # semua route: daftar leads, detail, meeting summary, LOA
│   ├── lib/
│   │   ├── insightly.js   # fetch Leads dari Insightly API (filter by Lead Source "Chatbots" + tag "wachatbot")
│   │   ├── db.js          # koneksi Postgres (Supabase project "Chatbot", org "Wanderlen")
│   │   ├── schema.sql     # skema tabel di schema public (meeting_summaries & loa_documents)
│   │   ├── migrate.js     # jalankan schema.sql (npm run db:migrate)
│   │   └── auth.js        # autentikasi dan permission dashboard
│   ├── views/              # halaman EJS (login, leads-list, lead-detail, error)
│   └── public/style.css
├── .env.example
└── package.json
```

## 7. Rencana lanjutan
- Sambungkan tool LOA generator tim lain secara otomatis (begitu ada API/export dari tool itu) — saat ini LOA ditempel manual (teks/link).
- Bisa ditambah: filter/statistik (jumlah leads per kategori visa per bulan, dll) kalau dibutuhkan.

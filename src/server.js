import express from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

import { pool, query } from "./lib/db.js";
import { authenticateUser, defaultPathFor, loadAuthContext, requireLogin } from "./lib/auth.js";
import { runMigrations } from "./lib/migrate.js";
import { icon } from "./lib/icons.js";
import * as fmt from "./lib/format.js";
import pagesRouter from "./routes/pages.js";
import loaApprovalRouter from "./routes/loa-approval.js";
import apiRouter from "./routes/api.js";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set("trust proxy", 1);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));
app.use("/vendor/simple-datatables", express.static(path.join(__dirname, "../node_modules/simple-datatables/dist"), { maxAge: "1h" }));

// Endpoint integrasi (Zapier) -- pakai token sendiri, bukan login dashboard.
app.use("/api", apiRouter);
app.use("/loa-approval", loaApprovalRouter);

app.use(express.json({ limit: "14mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

const PgSession = connectPgSimple(session);
app.use(
  session({
    store: pool
      ? new PgSession({ pool, tableName: "dashboard_sessions", createTableIfMissing: true })
      : undefined, // MemoryStore kalau DATABASE_URL belum diisi (cuma untuk tes lokal cepat)
    secret: process.env.SESSION_SECRET || "ganti-session-secret-ini-di-env",
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 1000 * 60 * 60 * 24 * 7, // 7 hari
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
    },
  })
);

const businessName = process.env.BUSINESS_NAME || "ONEderland Consulting";
app.use((req, res, next) => {
  res.locals.businessName = businessName;
  res.locals.loggedIn = Boolean(req.session?.loggedIn);
  res.locals.username = req.session?.username || null;
  res.locals.displayName = req.session?.displayName || req.session?.username || null;
  res.locals.role = req.session?.role || null;
  res.locals.isRma = req.session?.role === "rma";
  res.locals.isSuperAdmin = req.session?.role === "super_admin";
  res.locals.permissions = req.session?.permissions || [];
  res.locals.can = (permission) => req.session?.role === "super_admin" || (req.session?.permissions || []).includes(permission);
  res.locals.icon = icon;
  res.locals.fmt = fmt;
  res.locals.currentUrl = req.originalUrl;
  res.locals.active = null;
  res.locals.inboxCount = 0;
  next();
});

app.get("/login", (req, res) => {
  if (req.session?.loggedIn) return res.redirect(defaultPathFor(req.session));
  res.render("login", { error: null });
});

app.post("/login", async (req, res, next) => {
  const { username, password } = req.body;
  try {
    const user = await authenticateUser(username, password);
    if (!user) {
      return res.status(401).render("login", { error: "Username atau password salah." });
    }

    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.loggedIn = true;
      req.session.username = user.username;
      req.session.displayName = user.displayName;
      req.session.role = user.role;
      req.session.userId = user.id;
      req.session.authVersion = user.authVersion;
      req.session.permissions = user.permissions;
      req.session.save((saveErr) => {
        if (saveErr) return next(saveErr);
        res.redirect(defaultPathFor(user));
      });
    });
  } catch (err) {
    next(err);
  }
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/login"));
});

// Jumlah meeting summary yang belum terhubung ke lead (badge di sidebar).
async function inboxBadge(req, res, next) {
  if (pool && (req.auth?.isSuperAdmin || req.auth?.permissions.includes("summaries.view"))) {
    try {
      const { rows } = await query("SELECT count(*)::int AS n FROM meeting_summaries WHERE insightly_lead_id IS NULL");
      res.locals.inboxCount = rows[0]?.n || 0;
    } catch {
      // tabel belum ada -- abaikan
    }
  }
  next();
}

app.use("/", requireLogin, loadAuthContext, inboxBadge, pagesRouter);

app.use((req, res) => {
  res.status(404).render("error", { title: "Tidak ditemukan", message: "Halaman tidak ditemukan." });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error("[dashboard] Error:", err);
  res.status(500).render("error", { title: "Terjadi kesalahan", message: err.message || "Terjadi kesalahan." });
});

const PORT = process.env.PORT || 3100;

async function start() {
  try {
    if (await runMigrations()) console.log("[dashboard] Skema database siap.");
  } catch (err) {
    console.error("[dashboard] Migrasi database GAGAL (dashboard tetap jalan):", err.message);
  }
  app.listen(PORT, () => {
    console.log(`[dashboard] ${businessName} Leads Dashboard jalan di http://localhost:${PORT}`);
    if (!process.env.DATABASE_URL) console.warn("[dashboard] DATABASE_URL belum diisi -- Initial Assessment, Meeting Summary, dan LOA tidak bisa disimpan.");
    if (!process.env.INTEGRATION_TOKEN) console.warn("[dashboard] INTEGRATION_TOKEN belum diisi -- endpoint Granola/Acuity menolak semua kiriman.");
    if (!process.env.ASSESSMENT_DASHBOARD_TOKEN) console.warn("[dashboard] ASSESSMENT_DASHBOARD_TOKEN belum diisi -- Initial Assessment dari chatbot akan ditolak.");
  });
}

start();

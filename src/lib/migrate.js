// Membuat/memperbarui tabel database. Dijalankan OTOMATIS setiap server
// start (lihat src/server.js), jadi deploy ulang di Render sudah cukup --
// tidak perlu menjalankan apa-apa manual. Bisa juga dijalankan manual:
//   npm run db:migrate
// Aman dijalankan berkali-kali (semua statement idempotent).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function runMigrations() {
  if (!pool) return false;
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf-8");
  await pool.query(sql);
  return true;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  if (!pool) {
    console.error("DATABASE_URL belum diisi di .env -- tidak bisa migrate. Lihat .env.example.");
    process.exit(1);
  }
  runMigrations()
    .then(async () => {
      console.log("Migrasi database selesai.");
      await pool.end();
    })
    .catch((err) => {
      console.error("Migrasi gagal:", err.message);
      process.exit(1);
    });
}

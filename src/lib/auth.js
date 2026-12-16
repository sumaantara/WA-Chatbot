import crypto from "node:crypto";
import { promisify } from "node:util";
import { pool, query } from "./db.js";

const scrypt = promisify(crypto.scrypt);

export const PERMISSIONS = [
  { key: "leads.view", label: "Lihat Leads", description: "Buka detail lead di Insightly melalui dashboard." },
  { key: "leads.assign_rma", label: "Tugaskan lead ke RMA", description: "Tetapkan RMA yang akan meninjau draft LOA." },
  { key: "summaries.view", label: "Lihat Meeting Summary", description: "Buka inbox dan detail meeting summary." },
  { key: "summaries.manage", label: "Kelola Meeting Summary", description: "Hubungkan dan ekspor summary ke Insightly, serta buat draft LOA." },
  { key: "tickets.view", label: "Lihat tiket", description: "Buka tabel tiket dan detailnya." },
  { key: "tickets.edit", label: "Edit detail tiket", description: "Mengubah kolom tiket yang dapat diedit." },
  { key: "tickets.change_status", label: "Ubah status tiket", description: "Buka/tutup tiket dan isi resolution note." },
  { key: "tickets.soft_delete", label: "Hapus tiket", description: "Memindahkan tiket ke riwayat hapus." },
  { key: "tickets.restore", label: "Pulihkan tiket", description: "Memulihkan tiket dari riwayat hapus." },
];

export const RMA_PERMISSIONS = ["loa.review"];

export const CASE_MANAGER_CATEGORIES = [
  { key: "family_visa", label: "Family Visa" },
  { key: "working_visa", label: "Working Visa" },
];

const permissionKeys = new Set(PERMISSIONS.map((permission) => permission.key));

export function normalizePermissions(value) {
  const permissions = Array.isArray(value) ? value : value ? [value] : [];
  const normalized = [...new Set(permissions.filter((permission) => permissionKeys.has(permission)))];
  if (
    !normalized.includes("tickets.view") &&
    normalized.some((permission) => permission.startsWith("tickets.") && permission !== "tickets.view")
  ) {
    normalized.unshift("tickets.view");
  }
  if (normalized.includes("leads.assign_rma") && !normalized.includes("leads.view")) {
    normalized.unshift("leads.view");
  }
  return normalized;
}

export function permissionsForRole(role, permissions) {
  return role === "rma" ? [...RMA_PERMISSIONS] : normalizePermissions(permissions);
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derivedKey = await scrypt(password, salt, 64);
  return `scrypt$${salt}$${derivedKey.toString("hex")}`;
}

async function passwordMatches(password, storedHash) {
  const [scheme, salt, hashHex] = String(storedHash || "").split("$");
  if (scheme !== "scrypt" || !salt || !/^[a-f0-9]{128}$/i.test(hashHex || "")) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

export async function authenticateUser(username, password) {
  const validUser = process.env.DASHBOARD_USERNAME || "admin";
  const validPass = process.env.DASHBOARD_PASSWORD;
  if (!validPass) {
    throw new Error(
      "DASHBOARD_PASSWORD belum diisi di .env -- wajib diisi supaya dashboard tidak bisa diakses sembarang orang."
    );
  }

  if (username === validUser && password === validPass) {
    return {
      id: null,
      username: validUser,
      displayName: validUser,
      role: "super_admin",
      permissions: PERMISSIONS.map((permission) => permission.key),
      authVersion: null,
    };
  }

  if (!pool || !username || !password) return null;
  const result = await query(
    `SELECT id, username, display_name, case_manager_category, password_hash, role, permissions, auth_version
     FROM dashboard_users
     WHERE lower(username) = lower($1)
       AND is_active = true
     LIMIT 1`,
    [username]
  );
  const user = result.rows[0];
  if (!user || !(await passwordMatches(password, user.password_hash))) return null;

  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    caseManagerCategory: user.case_manager_category,
    role: user.role,
    permissions: permissionsForRole(user.role, user.permissions),
    authVersion: user.auth_version,
  };
}

export function requireLogin(req, res, next) {
  if (req.session?.loggedIn) return next();
  return res.redirect("/login");
}

export async function loadAuthContext(req, res, next) {
  if (req.session?.role === "super_admin" ||
      (!req.session?.role && req.session?.username === (process.env.DASHBOARD_USERNAME || "admin"))) {
    req.auth = {
      id: null,
      username: req.session.username,
      displayName: req.session.displayName || req.session.username,
      role: "super_admin",
      permissions: PERMISSIONS.map((permission) => permission.key),
      isSuperAdmin: true,
    };
  } else if (["case_manager", "rma"].includes(req.session?.role) && req.session.userId && pool) {
    try {
      const result = await query(
        `SELECT username, display_name, case_manager_category, role, permissions, is_active, auth_version
         FROM dashboard_users
         WHERE id = $1`,
        [req.session.userId]
      );
      const user = result.rows[0];
      if (!user || !user.is_active || user.auth_version !== req.session.authVersion || user.role !== req.session.role) {
        return req.session.destroy((err) => {
          if (err) return next(err);
          res.redirect("/login");
        });
      }
      req.auth = {
        id: req.session.userId,
        username: user.username,
        displayName: user.display_name,
        caseManagerCategory: user.case_manager_category,
        role: user.role,
        permissions: permissionsForRole(user.role, user.permissions),
        isSuperAdmin: false,
      };
    } catch (err) {
      return next(err);
    }
  } else {
    return req.session.destroy((err) => {
      if (err) return next(err);
      res.redirect("/login");
    });
  }

  res.locals.username = req.auth.username;
  res.locals.displayName = req.auth.displayName;
  res.locals.caseManagerCategory = req.auth.caseManagerCategory || null;
  res.locals.role = req.auth.role;
  res.locals.isRma = req.auth.role === "rma";
  res.locals.isSuperAdmin = req.auth.isSuperAdmin;
  res.locals.permissions = req.auth.permissions;
  res.locals.can = (permission) => req.auth.isSuperAdmin || req.auth.permissions.includes(permission);
  next();
}

export function defaultPathFor(user) {
  if (user.role === "rma") return "/rma/loa";
  if (user.role === "super_admin" ||
      user.username === (process.env.DASHBOARD_USERNAME || "admin")) return "/";
  if (user.permissions.includes("tickets.view")) return "/tickets";
  return "/no-access";
}

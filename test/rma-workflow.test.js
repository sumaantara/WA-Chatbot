import test from "node:test";
import assert from "node:assert/strict";
import { defaultPathFor, normalizePermissions, permissionsForRole } from "../src/lib/auth.js";
import { permissionForRequest } from "../src/routes/pages.js";

test("RMA accounts receive only the LOA review permission", () => {
  assert.deepEqual(
    permissionsForRole("rma", ["leads.view", "summaries.manage", "tickets.view"]),
    ["loa.review"],
  );
  assert.equal(defaultPathFor({ role: "rma" }), "/rma/loa");
});

test("RMA routes require assignment-scoped review rather than manager permissions", () => {
  const request = (method, path) => ({ method, path, auth: { role: "rma" } });

  assert.equal(permissionForRequest(request("GET", "/rma/loa")), "loa.review");
  assert.equal(permissionForRequest(request("GET", "/leads/42")), "loa.review");
  assert.equal(permissionForRequest(request("GET", "/leads/42/loa/9/final")), "loa.review");
  assert.equal(permissionForRequest(request("GET", "/leads")), "leads.view");
  assert.equal(permissionForRequest(request("GET", "/summaries/7")), "loa.review");
  assert.equal(permissionForRequest(request("GET", "/summaries")), "summaries.view");
  assert.equal(permissionForRequest(request("POST", "/leads/42/loa/9/finalize")), "loa.review");
  assert.equal(permissionForRequest(request("POST", "/leads/42/rma-assignment")), "leads.view");
  assert.equal(permissionForRequest(request("POST", "/leads/42/loa/9/delete")), "leads.view");
  assert.equal(
    permissionForRequest({ method: "POST", path: "/leads/42/loa/9/delete", auth: { role: "case_manager" } }),
    "summaries.manage",
  );
  assert.equal(
    permissionForRequest({ method: "GET", path: "/leads/42/loa/9/final", auth: { role: "case_manager" } }),
    "summaries.manage",
  );
});

test("assigning RMA access to a lead also grants lead viewing to case managers", () => {
  assert.deepEqual(normalizePermissions(["leads.assign_rma"]), ["leads.view", "leads.assign_rma"]);
});

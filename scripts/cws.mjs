#!/usr/bin/env node
// Chrome Web Store v2 client for the release workflow. No dependencies.
//
//   node scripts/cws.mjs preflight            check credentials + item access, print item state
//   node scripts/cws.mjs upload <zip>         upload the zip as the item's draft; never submits.
//                                             Skipped while a revision is in review.
//   node scripts/cws.mjs publish <zip>        upload, then submit for review (owner opt-in only)
//
// The default release path is `upload`: submitting for review is the owner's call (owner
// decision 2026-12-19). A submit that Google refuses with INVALID_ITEM_METADATA means a
// Developer Dashboard field is missing; the error lists the fields Google checks.
//
// Auth, first match wins:
//   SERVICE_ACCOUNT_JSON                      service-account key (preferred; no expiring token).
//                                             The account's email must be added in the Developer
//                                             Dashboard → Account → Service account.
//   CLIENT_ID + CLIENT_SECRET + REFRESH_TOKEN OAuth user refresh token (legacy).
// Always required: PUBLISHER_ID, EXTENSION_ID. Only non-secret diagnostics are printed.
import { createSign } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";

const API = "https://chromewebstore.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const env = process.env;

// Revision states during which a new upload must not replace the draft under review.
const IN_REVIEW = new Set(["PENDING_REVIEW", "IN_REVIEW", "STAGED"]);

const METADATA_CHECKLIST =
  "Google refused the submission: a required Developer Dashboard field is missing " +
  "(INVALID_ITEM_METADATA). Fill these in the dashboard, then submit from there: " +
  "Privacy tab: single purpose, a justification for EVERY permission and for host permissions, " +
  "remote code = No, data usage disclosures and the three certifications, privacy policy URL; " +
  "Store listing tab: description, category, language, 128px icon, at least one 1280x800 screenshot; " +
  "Account tab: verified contact email. See release/CWS_SUBMISSION.md.";

async function summary(line) {
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `${line}\n`).catch(() => {});
}

function revisionLine(st) {
  const fmt = (rev) =>
    rev
      ? `${rev.state} ${(rev.distributionChannels || []).map((c) => c.crxVersion).filter(Boolean).join(",") || "-"}`
      : "none";
  return `published: ${fmt(st.publishedItemRevisionStatus)}; submitted: ${fmt(st.submittedItemRevisionStatus)}`;
}

function fail(msg) {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

async function token() {
  let body;
  if (env.SERVICE_ACCOUNT_JSON) {
    let sa;
    try {
      sa = JSON.parse(env.SERVICE_ACCOUNT_JSON);
    } catch {
      fail("CWS_SERVICE_ACCOUNT_JSON is not valid JSON.");
    }
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(
      JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: sa.token_uri || "https://oauth2.googleapis.com/token", iat: now, exp: now + 3000 }),
    );
    const sig = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(sa.private_key);
    body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${head}.${claims}.${b64url(sig)}`,
    });
    console.log(`Auth: service account ${sa.client_email}`);
  } else if (env.CLIENT_ID && env.CLIENT_SECRET && env.REFRESH_TOKEN) {
    body = new URLSearchParams({
      client_id: env.CLIENT_ID,
      client_secret: env.CLIENT_SECRET,
      refresh_token: env.REFRESH_TOKEN,
      grant_type: "refresh_token",
    });
    console.log("Auth: OAuth refresh token");
  } else {
    fail(
      "Chrome Web Store publish is not configured: set repo secret CWS_SERVICE_ACCOUNT_JSON " +
        "(preferred) or CWS_CLIENT_ID + CWS_CLIENT_SECRET + CWS_REFRESH_TOKEN.",
    );
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const out = await res.json().catch(() => ({}));
  if (!out.access_token) {
    fail(`Google refused the Chrome Web Store credentials (${out.error || res.status}: ${out.error_description || "no detail"}).`);
  }
  return out.access_token;
}

async function call(tok, method, path, { body, contentType, base = API, onError } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${tok}`, ...(contentType ? { "content-type": contentType } : {}) },
    body,
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok && onError) onError(res.status, text);
  if (!res.ok) {
    const hint =
      res.status === 403
        ? " The service account (or OAuth user) has no access to this publisher: add its email in the " +
          "Developer Dashboard → Account, and check PUBLISHER_ID / EXTENSION_ID."
        : "";
    fail(`Chrome Web Store ${method} ${path.split("?")[0]} failed (HTTP ${res.status}): ${text.slice(0, 500)}${hint}`);
  }
  return json;
}

const [cmd, zip] = process.argv.slice(2);
for (const k of ["PUBLISHER_ID", "EXTENSION_ID"]) if (!env[k]) fail(`missing ${k} (repo secret CWS_${k}).`);
const item = `/v2/publishers/${env.PUBLISHER_ID}/items/${env.EXTENSION_ID}`;
const tok = await token();

async function upload() {
  const up = await call(tok, "POST", `/upload${item}:upload`, {
    body: await readFile(zip),
    contentType: "application/zip",
  });
  let state = up.uploadState;
  console.log(`Upload state: ${state}`);
  for (let i = 0; state === "IN_PROGRESS" && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 10_000));
    const st = await call(tok, "GET", `${item}:fetchStatus`);
    state = st.lastAsyncUploadState || st.uploadState || state;
    console.log(`Upload state: ${state}`);
  }
  if (state !== "SUCCEEDED") fail(`Chrome Web Store upload did not succeed (state ${state}): ${JSON.stringify(up).slice(0, 500)}`);
}

const status = () => call(tok, "GET", `${item}:fetchStatus`);

if (cmd === "preflight") {
  const st = await status();
  console.log(`Chrome Web Store access OK. Item state: ${JSON.stringify({ ...st, publicKey: undefined })}`);
  await summary(`Chrome Web Store item ${revisionLine(st)}`);
} else if (cmd === "upload" || cmd === "publish") {
  if (!zip) fail(`usage: cws.mjs ${cmd} <zip>`);
  const before = await status();
  const inReview = before.submittedItemRevisionStatus?.state;
  if (IN_REVIEW.has(inReview)) {
    // Uploading now would replace the draft Google is reviewing; leave it alone.
    await summary(`Chrome Web Store: a revision is ${inReview}; upload skipped (${revisionLine(before)}).`);
    process.exit(0);
  }
  await upload();
  if (cmd === "upload") {
    await summary(
      "Chrome Web Store: package uploaded as the item's draft, NOT submitted. " +
        "The owner submits it for review from the Developer Dashboard (or reruns with cws_submit).",
    );
  } else {
    const pub = await call(tok, "POST", `${item}:publish`, {
      body: "{}",
      contentType: "application/json",
      onError: (code, text) => {
        if (text.includes("INVALID_ITEM_METADATA")) fail(METADATA_CHECKLIST);
      },
    });
    console.log(`Publish requested: ${JSON.stringify(pub).slice(0, 500)}`);
    await summary("Chrome Web Store: submitted for review (Google review follows).");
  }
} else {
  fail("usage: cws.mjs preflight | upload <zip> | publish <zip>");
}

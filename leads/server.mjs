// Mitingu leads service
//
// Receives demo requests from www.mitingu.com (the personality quiz and the
// main Book a Demo form), stores them in
// Postgres, emails the visitor a confirmation and Greg a notification (both via
// SendGrid), and serves a password-protected admin area at /admin.
//
// Environment variables
//   DATABASE_URL       Postgres connection string (required)
//   SENDGRID_API_KEY   SendGrid API key with "Mail Send" permission
//   ADMIN_EMAILS       Who can sign in to /admin, comma-separated
//                      (default: greg@mitingu.com,greg.wood@mitingu.com).
//                      Sign-in is by a 6-digit code emailed to that address.
//   SESSION_SECRET     Optional extra secret for hashing sign-in codes
//   FROM_EMAIL         Sender address (default: greg.wood@mitingu.com)
//   FROM_NAME          Sender name (default: Greg Wood, Mitingu)
//   NOTIFY_EMAIL       Where new-lead notifications go (default: greg@mitingu.com)
//   ALLOWED_ORIGINS    Comma-separated sites allowed to post (default: www.mitingu.com)
//   DATABASE_SSL       "true" to force SSL to Postgres (external connections)
//   ADMIN_HOST         Public host for the admin area, e.g. leads.mitingu.com. When set,
//                      admin pages on any other host redirect there.

import http from "node:http";
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import pg from "pg";

const env = process.env;
const PORT = Number(env.PORT || 10000);
const ADMIN_EMAILS = (env.ADMIN_EMAILS || "greg@mitingu.com,greg.wood@mitingu.com")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const CODE_MINUTES = 10;
const CODE_ATTEMPTS = 5;
const SESSION_HOURS = 12;
const REMEMBER_DAYS = 30;
const FROM_EMAIL = env.FROM_EMAIL || "greg.wood@mitingu.com";
const FROM_NAME = env.FROM_NAME || "Greg Wood, Mitingu";
const NOTIFY_EMAIL = env.NOTIFY_EMAIL || "greg@mitingu.com";
const ADMIN_HOST = (env.ADMIN_HOST || "").trim().toLowerCase();
import { TYPES as RP_TYPES, ORDER as RP_ORDER, SEGMENTS, BOOKING_URL } from "../src/personality.mjs";

const ALLOWED_ORIGINS = (env.ALLOWED_ORIGINS || "https://www.mitingu.com,https://mitingu.com")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const STATUSES = ["New", "Building demo", "Demo sent", "Follow-up booked", "Won", "Not now", "Result only", "Sales pitch"];

// ---------- Sales pitches ----------
// People selling to Mitingu through the demo form. They are kept (status "Sales pitch",
// hidden from "All") but get no emails, and the site doesn't count them in Analytics.
// The sender still sees the normal thank-you, so there's nothing to work around.
// Extra blocked domains or addresses: BLOCKED_SENDERS (comma-separated) in Render.
const BLOCKED_SENDERS = ["callsight.pro", ...String(env.BLOCKED_SENDERS || "").split(",")]
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
// Phrases that are almost never written by someone wanting to buy event software.
const PITCH_STRONG = [
  /\b(seo|backlinks?|guest posts?|domain authority|first page of google|rank(ing)? (higher|on google|#1))\b/i,
  /\b(web ?design|website redesign|app development|mobile app development|outsourcing|offshore|virtual assistants?) (services?|team|agency|company)\b/i,
  /\b(reply|respond) (with )?["']?(stop|no|unsubscribe)["']?\b/i,
  /\bunsubscribe\b/i,
  // B2B outreach that is almost always selling TO Mitingu
  /\b(appointment[- ]setting|cold[- ](calling|call|emailing|email|outreach)|outbound (sales|marketing|lead))\b/i,
  /\b(investor (leads|introductions|outreach|network)|connect you with investors|raise your (next )?round)\b/i,
  /\b(directory listing|media (pack|kit)|advertising (opportunit|package|spot))\b/i,
  /\b(save|saving|free up|give (you|your team) back)( you| your team| your)? \d+\+? ?(hours|hrs|days)\b/i,
  /\b(reseller (programme|program|opportunity)|become (our|a) (reseller|affiliate)|sell our (product|software|service|platform))\b/i,
];
const PITCH_WEAK = [
  /\b(should|shall) i send (it|this|them|that) (over|across)\b/i,
  /\bwant me to send (it|this|them) (over|across)\b/i,
  /\bi can (show|help|get|bring|drive|send|find|build) (you|your)\b/i,
  /\b(i|we) (noticed|came across|found|visited) your (website|site|company|business)\b/i,
  /\b(your|mitingu'?s) (best |ideal )?(customers|clients|traffic|leads|rankings?|visitors)\b/i,
  /\b(more|qualified) (leads|traffic|customers|sales|appointments)\b/i,
  /\b(put|spend|invest) more (money|budget)\b/i,
  /\bfree (audit|report|analysis)\b/i,
  /\b(partnership|collaboration|business) (opportunity|proposal)\b/i,
  // Softer cold-outreach signals (two or more are needed to flag)
  /\b(jump on|hop on|grab|book|schedule|set up) a (quick )?(call|chat|catch[- ]up|meeting)\b/i,
  /\b(15|fifteen|20|twenty|30|thirty) (minutes?|mins?)\b/i,
  /\bworth a (quick )?(chat|call|conversation|look)\b/i,
  /\b(calendly|my calendar|our calendar|book a (slot|time))\b/i,
  /\b(quick )?question for (you|greg|your team|the team)\b/i,
  /\b(reaching out|getting in touch) (to|about|regarding|because)\b/i,
  /\b(are you|is mitingu|would you be) the (right|best) (person|contact)\b/i,
  /\bhope (you'?re|this (email )?finds you) well\b/i,
];

export function pitchReason(lead) {
  const email = String(lead.email || "").toLowerCase();
  const domain = email.split("@").pop();
  if (BLOCKED_SENDERS.some((b) => email === b || domain === b || domain.endsWith("." + b))) return "blocked sender";
  const text = [lead.notes, lead.event].filter(Boolean).join(" ");
  if (!text) return "";
  if (PITCH_STRONG.some((re) => re.test(text))) return "sales phrase";
  const weak = PITCH_WEAK.filter((re) => re.test(text)).length;
  return weak >= 2 ? "sales phrases" : "";
}

export const EVENT_TYPES = [
  "Client dinner or reception",
  "Conference or summit",
  "Briefing or seminar",
  "Webinar or hybrid event",
  "Awards or gala",
  "Something else",
];
const EVENT_PHRASE = {
  "Client dinner or reception": "a sample client dinner",
  "Conference or summit": "a sample conference",
  "Briefing or seminar": "a sample briefing",
  "Webinar or hybrid event": "a sample webinar",
  "Awards or gala": "a sample awards evening",
  "Something else": "a sample event",
};

// ---------- Database ----------

const ssl =
  env.DATABASE_SSL === "true" || /\.render\.com/.test(env.DATABASE_URL || "")
    ? { rejectUnauthorized: false }
    : false;
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, ssl, max: 5 });

export async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      organisation TEXT NOT NULL,
      website TEXT NOT NULL,
      event_type TEXT,
      event TEXT,
      notes TEXT,
      personality TEXT,
      source TEXT,
      status TEXT NOT NULL DEFAULT 'New',
      internal_note TEXT,
      confirmation_sent_at TIMESTAMPTZ,
      confirmation_error TEXT,
      notified_at TIMESTAMPTZ,
      notify_error TEXT
    );
    CREATE INDEX IF NOT EXISTS leads_created_at_idx ON leads (created_at DESC);
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS symptoms TEXT;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS segment TEXT;
    CREATE TABLE IF NOT EXISTS quiz_events (
      id BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      event TEXT NOT NULL,
      type TEXT,
      segment TEXT,
      utm_source TEXT,
      utm_medium TEXT,
      utm_campaign TEXT,
      utm_content TEXT
    );
    CREATE INDEX IF NOT EXISTS quiz_events_created_at_idx ON quiz_events (created_at DESC);
    CREATE TABLE IF NOT EXISTS admin_codes (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      used_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS admin_codes_email_idx ON admin_codes (email, created_at DESC);
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);
}

// ---------- Helpers ----------

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const firstName = (name) => String(name).trim().split(/\s+/)[0] || "there";

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    ...headers,
  });
  res.end(body);
}

function sendJson(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), { "Content-Type": "application/json; charset=utf-8", ...headers });
}

function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("Body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseBody(raw, contentType = "") {
  if (contentType.includes("application/json")) return JSON.parse(raw || "{}");
  return Object.fromEntries(new URLSearchParams(raw));
}

function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "")
    .split(",")[0]
    .trim();
}

// Simple in-memory rate limit: 8 requests per IP per hour.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 8;
}

// ---------- Validation ----------

// The main Book a Demo form (/book-a-demo) sends source "book-a-demo <page>".
export const isBookADemo = (lead) => String(lead?.source || "").startsWith("book-a-demo");

export function validateLead(input) {
  const clean = (v, max) => String(v ?? "").trim().slice(0, max);
  if (String(input.source || "").startsWith("book-a-demo")) return validateBookADemo(input, clean);
  const lead = {
    name: clean(input.name, 200),
    email: clean(input.email, 254),
    organisation: clean(input.organisation, 200),
    website: clean(input.website, 300),
    event_type: clean(input.event_type, 60),
    event: clean(input.event, 200),
    notes: clean(input.notes, 4000),
    personality: clean(input.personality, 60),
    source: clean(input.source, 200) || "personality",
    symptoms: cleanSymptoms(input.symptoms),
    segment: cleanSegment(input.segment),
  };
  if (!lead.email || !lead.website) {
    return { error: "Please add your work email and website so we can build your demo." };
  }
  if (!/^[^\s]+\.[^\s]{2,}$/.test(lead.website)) {
    return { error: "Please check your website address, for example yourcompany.co.uk." };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) {
    return { error: "That email address doesn't look quite right. Please check it." };
  }
  if (!EVENT_TYPES.includes(lead.event_type)) lead.event_type = "Something else";
  if (!lead.organisation) lead.organisation = domainOf(lead.website);
  return { lead };
}

// Book a Demo asks for name, work email, company, event scale and a message (no website).
const EVENT_SCALES = ["1-10 events a year", "10-100 events a year", "100+ events a year", "Agency or client delivery"];

function validateBookADemo(input, clean) {
  const scale = clean(input.event_scale, 60);
  const message = clean(input.notes ?? input.message, 3800);
  const lead = {
    name: clean(input.name, 200),
    email: clean(input.email, 254),
    organisation: clean(input.organisation ?? input.company, 200),
    website: clean(input.website, 300),
    event_type: "",
    event: "",
    notes: [EVENT_SCALES.includes(scale) ? `Event scale: ${scale}` : "", message].filter(Boolean).join("\n\n"),
    personality: "",
    source: clean(input.source, 200),
    symptoms: "",
    segment: null,
  };
  if (!lead.name || !lead.email || !lead.organisation) {
    return { error: "Please add your name, work email and company." };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) {
    return { error: "That email address doesn't look quite right. Please check it." };
  }
  if (!lead.website) lead.website = domainOf(lead.email);
  return { lead };
}

// Who they organise events for, from the quiz's 7th question.
export const SEGMENT_LABELS = { inhouse: "Their own organisation", agency: "Clients", both: "Both" };
export function cleanSegment(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return SEGMENTS.includes(s) ? s : null;
}

export function cleanSymptoms(v) {
  const list = Array.isArray(v) ? v : String(v ?? "").split("\n");
  return list
    .map((x) => String(x).trim().slice(0, 300))
    .filter(Boolean)
    .slice(0, 10)
    .join("\n");
}

export function domainOf(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .split(/[\/?#]/)[0]
    .split("@")
    .pop()
    .replace(/^www\./, "") || "";
}

// Signed lead reference, so the thank-you screen can add optional details to its own lead only.
export function leadToken(id) {
  return createHmac("sha256", env.SESSION_SECRET || env.SENDGRID_API_KEY || "mitingu-leads").update(`lead:${id}`).digest("hex").slice(0, 32);
}

// ---------- Email ----------

export function confirmationEmail(lead) {
  if (isBookADemo(lead)) return bookADemoConfirmation(lead);
  const first = firstName(lead.name);
  const sample = EVENT_PHRASE[lead.event_type] || "a sample event";
  const personality = lead.personality ? lead.personality : "";
  const text = [
    `Hi ${first},`,
    "",
    `Thanks for asking for a demo event site. We'll build it in your organisation's branding, with ${sample} already set up, and email you the link within one working day.`,
    "",
    "You'll be able to click through it the way your guests and your team would. There's nothing to install and no obligation.",
    ...(personality ? ["", `Your registration personality, for the record: ${personality}.`] : []),
    "",
    "If there's anything we should know before we build it, just reply to this email.",
    "",
    "Greg Wood",
    "Mitingu",
    "https://www.mitingu.com",
  ].join("\n");
  const html = `<!doctype html><html lang="en-GB"><body style="margin:0;padding:24px;background:#f5f7f2;font-family:Arial,Helvetica,sans-serif;color:#151716">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;line-height:1.6;font-size:16px">
<img src="https://www.mitingu.com/assets/email-logo.png" width="120" height="37" alt="Mitingu" style="display:block;border:0;outline:none;width:120px;height:auto;margin:0 0 28px;font-size:20px;font-weight:bold;color:#151716">
<p style="margin:0 0 16px">Hi ${esc(first)},</p>
<p style="margin:0 0 16px">Thanks for asking for a demo event site. We'll build it in your organisation's branding, with ${esc(sample)} already set up, and email you the link within one working day.</p>
<p style="margin:0 0 16px">You'll be able to click through it the way your guests and your team would. There's nothing to install and no obligation.</p>
${personality ? `<p style="margin:0 0 16px">Your registration personality, for the record: <strong>${esc(personality)}</strong>.</p>` : ""}
<p style="margin:0 0 24px">If there's anything we should know before we build it, just reply to this email.</p>
<p style="margin:0">Greg Wood<br>Mitingu<br><a href="https://www.mitingu.com" style="color:#087b83">www.mitingu.com</a></p>
</div></body></html>`;
  return { subject: "Your Mitingu demo site is on its way", text, html };
}

function bookADemoConfirmation(lead) {
  const first = firstName(lead.name);
  const text = [
    `Hi ${first},`,
    "",
    "Thanks for asking for a Mitingu demo. We'll be in touch within one working day to find a time that suits you.",
    "",
    "If there's anything we should know first, such as the events you're planning or what isn't working today, just reply to this email.",
    "",
    "Greg Wood",
    "Mitingu",
    "https://www.mitingu.com",
  ].join("\n");
  const html = `<!doctype html><html lang="en-GB"><body style="margin:0;padding:24px;background:#f5f7f2;font-family:Arial,Helvetica,sans-serif;color:#151716">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;line-height:1.6;font-size:16px">
<img src="https://www.mitingu.com/assets/email-logo.png" width="120" height="37" alt="Mitingu" style="display:block;border:0;outline:none;width:120px;height:auto;margin:0 0 28px;font-size:20px;font-weight:bold;color:#151716">
<p style="margin:0 0 16px">Hi ${esc(first)},</p>
<p style="margin:0 0 16px">Thanks for asking for a Mitingu demo. We'll be in touch within one working day to find a time that suits you.</p>
<p style="margin:0 0 24px">If there's anything we should know first, such as the events you're planning or what isn't working today, just reply to this email.</p>
<p style="margin:0">Greg Wood<br>Mitingu<br><a href="https://www.mitingu.com" style="color:#087b83">www.mitingu.com</a></p>
</div></body></html>`;
  return { subject: "Thanks for your Mitingu demo request", text, html };
}

export function notificationEmail(lead, adminUrl) {
  if (isBookADemo(lead)) {
    const page = String(lead.source).replace(/^book-a-demo ?/, "") || "/book-a-demo";
    const rows = [
      ["Name", lead.name],
      ["Work email", lead.email],
      ["Company", lead.organisation],
      ["Message", lead.notes],
      ["Sent from", `Book a Demo form on www.mitingu.com${page}`],
    ];
    const text = rows.map(([k, v]) => `${k}: ${v || "-"}`).join("\n") + `\n\nAll leads: ${adminUrl}`;
    const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#151716">
<table style="border-collapse:collapse">${rows
      .map(
        ([k, v]) =>
          `<tr><td style="padding:6px 16px 6px 0;color:#5d6562;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;white-space:pre-line">${esc(v || "-")}</td></tr>`,
      )
      .join("")}</table>
<p><a href="${esc(adminUrl)}">Open all leads</a></p></body></html>`;
    return { subject: `New Mitingu demo request: ${lead.organisation}`, text, html };
  }
  const rows = [
    ["Name", lead.name],
    ["Work email", lead.email],
    ["Organisation", lead.organisation],
    ["Website", lead.website],
    ["Event type", lead.event_type],
    ["Event name or date", lead.event],
    ["Anything we should know?", lead.notes],
    ["Personality", lead.personality],
    ["Organises events for", SEGMENT_LABELS[lead.segment] || ""],
    ["Ticked as their week", lead.symptoms],
  ];
  const text = rows.map(([k, v]) => `${k}: ${v || "-"}`).join("\n") + `\n\nAll leads: ${adminUrl}`;
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#151716">
<table style="border-collapse:collapse">${rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 16px 6px 0;color:#5d6562;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;white-space:pre-line">${esc(v || "-")}</td></tr>`,
    )
    .join("")}</table>
<p><a href="${esc(adminUrl)}">Open all leads</a></p></body></html>`;
  return {
    subject: `Demo site request: ${lead.organisation} (${(lead.personality || "no type").replace(/^The /, "")})`,
    text,
    html,
  };
}

export async function sendEmail({ to, subject, text, html, replyTo }) {
  if (!env.SENDGRID_API_KEY) throw new Error("SendGrid isn't set up yet (no SENDGRID_API_KEY)");
  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.SENDGRID_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: to }] }],
      from: { email: FROM_EMAIL, name: FROM_NAME },
      reply_to: { email: replyTo || FROM_EMAIL },
      subject,
      content: [
        { type: "text/plain", value: text },
        { type: "text/html", value: html },
      ],
      tracking_settings: { click_tracking: { enable: false }, open_tracking: { enable: false } },
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`SendGrid ${response.status}: ${detail.slice(0, 300)}`);
  }
}

async function sendConfirmation(lead) {
  try {
    await sendEmail({ to: lead.email, replyTo: FROM_EMAIL, ...confirmationEmail(lead) });
    await pool.query("UPDATE leads SET confirmation_sent_at = now(), confirmation_error = NULL WHERE id = $1", [lead.id]);
    return true;
  } catch (e) {
    console.error(`Confirmation email failed for lead ${lead.id}: ${e.message}`);
    await pool.query("UPDATE leads SET confirmation_error = $2 WHERE id = $1", [lead.id, e.message.slice(0, 500)]);
    return false;
  }
}

async function sendNotification(lead, adminUrl) {
  try {
    await sendEmail({ to: NOTIFY_EMAIL, replyTo: lead.email, ...notificationEmail(lead, adminUrl) });
    await pool.query("UPDATE leads SET notified_at = now(), notify_error = NULL WHERE id = $1", [lead.id]);
  } catch (e) {
    console.error(`Notification email failed for lead ${lead.id}: ${e.message}`);
    await pool.query("UPDATE leads SET notify_error = $2 WHERE id = $1", [lead.id, e.message.slice(0, 500)]);
  }
}

// ---------- Public API ----------

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    };
  }
  return { Vary: "Origin" };
}

async function handleDemoRequest(req, res) {
  const cors = corsHeaders(req);
  if (req.method === "OPTIONS") return send(res, 204, "", cors);
  if (req.method !== "POST") return sendJson(res, 405, { success: false, message: "Method not allowed" }, cors);
  if (req.headers.origin && !ALLOWED_ORIGINS.includes(req.headers.origin)) {
    return sendJson(res, 403, { success: false, message: "Not allowed" }, cors);
  }
  if (rateLimited(clientIp(req))) {
    return sendJson(res, 429, { success: false, message: "Too many requests. Please try again in a little while." }, cors);
  }
  let input;
  try {
    input = parseBody(await readBody(req), req.headers["content-type"]);
  } catch (e) {
    return sendJson(res, e.status || 400, { success: false, message: "We couldn't read that request." }, cors);
  }
  // Honeypot: real people never tick this hidden box. Pretend it worked.
  if (input.botcheck) return sendJson(res, 200, { success: true }, cors);

  const { lead, error } = validateLead(input);
  if (error) return sendJson(res, 400, { success: false, message: error }, cors);

  const pitch = pitchReason(lead);
  if (pitch) {
    const { rows } = await pool.query(
      `INSERT INTO leads (name, email, organisation, website, event_type, event, notes, personality, source, symptoms, status, internal_note, segment)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Sales pitch',$11,$12) RETURNING id`,
      [lead.name, lead.email, lead.organisation, lead.website, lead.event_type, lead.event, lead.notes, lead.personality, lead.source, lead.symptoms, `Filtered automatically (${pitch}). No emails sent.`, lead.segment],
    );
    return sendJson(res, 200, { success: true, id: rows[0].id, token: leadToken(rows[0].id), counted: false }, cors);
  }

  const { rows } = await pool.query(
    `INSERT INTO leads (name, email, organisation, website, event_type, event, notes, personality, source, symptoms, segment)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [lead.name, lead.email, lead.organisation, lead.website, lead.event_type, lead.event, lead.notes, lead.personality, lead.source, lead.symptoms, lead.segment],
  );
  const saved = rows[0];
  const adminUrl = `https://${ADMIN_HOST || req.headers.host}/admin`;
  // Respond as soon as the lead is safely stored; emails follow.
  sendJson(res, 200, { success: true, id: saved.id, token: leadToken(saved.id) }, cors);
  await Promise.all([sendConfirmation(saved), sendNotification(saved, adminUrl)]);
}

async function publicPost(req, res) {
  const cors = corsHeaders(req);
  if (req.method === "OPTIONS") { send(res, 204, "", cors); return null; }
  if (req.method !== "POST") { sendJson(res, 405, { success: false, message: "Method not allowed" }, cors); return null; }
  if (req.headers.origin && !ALLOWED_ORIGINS.includes(req.headers.origin)) {
    sendJson(res, 403, { success: false, message: "Not allowed" }, cors);
    return null;
  }
  if (rateLimited(clientIp(req))) {
    sendJson(res, 429, { success: false, message: "Too many requests. Please try again in a little while." }, cors);
    return null;
  }
  try {
    return { cors, input: parseBody(await readBody(req), req.headers["content-type"]) };
  } catch (e) {
    sendJson(res, e.status || 400, { success: false, message: "We couldn't read that request." }, cors);
    return null;
  }
}

// Optional details added from the thank-you screen, for the lead just created.
async function handleLeadDetails(req, res) {
  const got = await publicPost(req, res);
  if (!got) return;
  const { cors, input } = got;
  const id = Number(input.id);
  if (!Number.isInteger(id) || id < 1 || String(input.token || "") !== leadToken(id)) {
    return sendJson(res, 403, { success: false, message: "Not allowed" }, cors);
  }
  const clean = (v, max) => String(v ?? "").trim().slice(0, max);
  const name = clean(input.name, 200);
  const organisation = clean(input.organisation, 200);
  const event = clean(input.event, 200);
  const notes = clean(input.notes, 4000);
  await pool.query(
    `UPDATE leads SET
       name = CASE WHEN $2 <> '' THEN $2 ELSE name END,
       organisation = CASE WHEN $3 <> '' THEN $3 ELSE organisation END,
       event = CASE WHEN $4 <> '' THEN $4 ELSE event END,
       notes = CASE WHEN $5 <> '' THEN $5 ELSE notes END,
       updated_at = now()
     WHERE id = $1`,
    [id, name, organisation, event, notes],
  );
  sendJson(res, 200, { success: true }, cors);
}

export function resultEmail(type, key, name = "") {
  const link = `https://www.mitingu.com/personality#${key}`;
  const hello = name ? `Hi ${name.split(" ")[0]},` : "Hi,";
  const text = [
    hello,
    "",
    `Here's your registration personality: ${type.name}.`,
    type.tag,
    "",
    `Your superpower: ${type.superpower}`,
    `Where your time goes: ${type.time}`,
    `One quick win: ${type.win}`,
    "",
    `${type.cta} Tell us about the event on your mind and we'll show you how we'd set up its registration, in 15 minutes, no hard sell.`,
    `Book a 15-minute chat: ${BOOKING_URL}`,
    "",
    `Your result: ${link}`,
    "",
    "Greg Wood",
    "Mitingu",
  ].join("\n");
  const card = (label, colour, body) =>
    `<div style="border:3px solid #160B2E;border-radius:16px;padding:16px 18px;margin:0 0 12px"><div style="font-size:12px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:${colour};margin:0 0 6px">${label}</div><div>${esc(body)}</div></div>`;
  const html = `<!doctype html><html lang="en-GB"><body style="margin:0;padding:24px;background:#FFF7E6;font-family:Arial,Helvetica,sans-serif;color:#160B2E">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;line-height:1.6;font-size:16px">
<div style="background:#160B2E;color:#ffffff;padding:28px 32px;text-align:center">
<img src="https://www.mitingu.com/assets/mitingu-logo-white.png" width="110" alt="Mitingu" style="display:block;border:0;width:110px;height:auto;margin:0 auto 22px">
<div style="color:#FFD23F;font-size:13px;font-weight:bold;letter-spacing:1px;text-transform:uppercase">Your registration personality</div>
<div style="display:inline-block;margin:14px 0 10px;padding:6px 16px;border-radius:999px;background:${type.colour};color:#160B2E;font-weight:bold">${esc(type.code)}</div>
<div style="font-size:34px;font-weight:bold;line-height:1.1">${esc(type.name)}</div>
<div style="color:#D9D2EC;margin-top:8px">${esc(type.tag)}</div>
</div>
<div style="padding:28px 32px">
<p style="margin:0 0 18px">${esc(hello)}</p>
${card("Your superpower", "#0B7A75", type.superpower)}
${card("Where your time goes", "#B0005D", type.time)}
${card("One quick win", "#6B2BD9", type.win)}
<div style="background:#D1006E;color:#ffffff;border-radius:16px;padding:20px 22px;margin:20px 0 24px">
<div style="font-size:20px;font-weight:bold;margin:0 0 6px">${esc(type.cta)}</div>
<div style="margin:0 0 14px">Tell us about the event on your mind. We'll show you how we'd set up its registration, in 15 minutes, no hard sell.</div>
<a href="${esc(BOOKING_URL)}" style="display:inline-block;background:#FFD23F;color:#160B2E;font-weight:bold;text-decoration:none;padding:12px 22px;border-radius:999px">Book a 15-minute chat</a>
</div>
<p style="margin:0 0 20px"><a href="${esc(link)}" style="color:#D1006E">See your result again</a></p>
<p style="margin:0">Greg Wood<br>Mitingu<br><a href="https://www.mitingu.com" style="color:#160B2E">www.mitingu.com</a></p>
</div></div></body></html>`;
  return { subject: `Your registration personality: ${type.name}`, text, html };
}

// "Email me my result": a lighter lead with just an email address.
async function handleResultEmail(req, res) {
  const got = await publicPost(req, res);
  if (!got) return;
  const { cors, input } = got;
  if (input.botcheck) return sendJson(res, 200, { success: true }, cors);
  const email = String(input.email || "").trim().slice(0, 254);
  const key = String(input.personality || "").trim();
  const type = RP_TYPES[key];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return sendJson(res, 400, { success: false, message: "That email address doesn't look quite right. Please check it." }, cors);
  }
  if (!type) return sendJson(res, 400, { success: false, message: "Please pick a personality first." }, cors);
  const symptoms = cleanSymptoms(input.symptoms);
  const name = String(input.name || "").trim().slice(0, 200);
  const source = ("result-email " + String(input.source || "")).trim().slice(0, 200);
  const domain = email.split("@")[1].toLowerCase();
  const { rows } = await pool.query(
    `INSERT INTO leads (name, email, organisation, website, event_type, personality, source, status, symptoms, segment)
     VALUES ($5, $1, $2, $2, NULL, $3, $6, 'Result only', $4, $7) RETURNING *`,
    [email, domain, type.name, symptoms, name, source, cleanSegment(input.segment)],
  );
  const saved = rows[0];
  sendJson(res, 200, { success: true }, cors);
  const adminUrl = `https://${ADMIN_HOST || req.headers.host}/admin`;
  try {
    await sendEmail({ to: email, replyTo: FROM_EMAIL, ...resultEmail(type, key, name) });
    await pool.query("UPDATE leads SET confirmation_sent_at = now(), confirmation_error = NULL WHERE id = $1", [saved.id]);
  } catch (e) {
    console.error(`Result email failed for lead ${saved.id}: ${e.message}`);
    await pool.query("UPDATE leads SET confirmation_error = $2 WHERE id = $1", [saved.id, e.message.slice(0, 500)]);
  }
  try {
    const lines = [`${name ? name + " (" + email + ")" : email} asked for their full profile by email.`, `Personality: ${type.name}`, `Came from: ${source}`, "", `All leads: ${adminUrl}`];
    await sendEmail({
      to: NOTIFY_EMAIL,
      replyTo: email,
      subject: `Result emailed: ${domain} (${type.name.replace(/^The /, "")})`,
      text: lines.join("\n"),
      html: `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#151716;white-space:pre-line">${esc(lines.slice(0, 3).join("\n"))}\n\n<a href="${esc(adminUrl)}">Open all leads</a></body></html>`,
    });
    await pool.query("UPDATE leads SET notified_at = now() WHERE id = $1", [saved.id]);
  } catch (e) {
    await pool.query("UPDATE leads SET notify_error = $2 WHERE id = $1", [saved.id, e.message.slice(0, 500)]);
  }
}

// ---------- Anonymous quiz counter ----------
// The quiz page posts one small record per event with navigator.sendBeacon, whether or
// not the visitor accepted cookies (Google Analytics only runs after they do, so it
// undercounts). Stored: event name, type key, segment, utm_ codes and the time. No IP
// address, user agent, cookie or any other identifier is stored. The network address is
// only used in memory, for a rate limit, and is never written anywhere.

export const QUIZ_EVENTS = ["quiz_start", "quiz_complete", "result_view", "book_chat_click", "example_click", "demo_account_click", "generate_lead"];
export const CTA_EVENTS = ["book_chat_click", "example_click", "demo_account_click", "generate_lead"];
const QUIZ_ORIGINS = ["https://www.mitingu.com", "https://mitingu.com"];
const QUIZ_BODY_LIMIT = 2048;
const QUIZ_HOURLY_LIMIT = 300;

const quizHits = new Map();
function quizRateLimited(req) {
  const key = clientIp(req);
  const now = Date.now();
  const recent = (quizHits.get(key) || []).filter((t) => now - t < 3600_000);
  recent.push(now);
  quizHits.set(key, recent);
  if (quizHits.size > 5000) quizHits.clear();
  return recent.length > QUIZ_HOURLY_LIMIT;
}

function quizCors(req) {
  const origin = req.headers.origin;
  if (origin && QUIZ_ORIGINS.includes(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
      "Cache-Control": "no-store",
    };
  }
  return { Vary: "Origin", "Cache-Control": "no-store" };
}

export function cleanQuizEvent(input) {
  const event = String(input?.event ?? "").trim();
  if (!QUIZ_EVENTS.includes(event)) return null;
  const type = String(input.type ?? "").trim();
  const utm = (v) => {
    const s = String(v ?? "").trim().slice(0, 100);
    return s || null;
  };
  return {
    event,
    type: Object.hasOwn(RP_TYPES, type) ? type : null,
    segment: cleanSegment(input.segment),
    utm_source: utm(input.utm_source),
    utm_medium: utm(input.utm_medium),
    utm_campaign: utm(input.utm_campaign),
    utm_content: utm(input.utm_content),
  };
}

async function handleQuizEvent(req, res) {
  const cors = quizCors(req);
  if (req.method === "OPTIONS") return send(res, 204, "", cors);
  if (req.method !== "POST") return send(res, 405, "Method not allowed", cors);
  if (!QUIZ_ORIGINS.includes(req.headers.origin)) return send(res, 403, "Not allowed", cors);
  if (quizRateLimited(req)) return send(res, 429, "Too many requests", cors);
  if (Number(req.headers["content-length"] || 0) > QUIZ_BODY_LIMIT) return send(res, 413, "Too large", { ...cors, Connection: "close" });
  let input;
  try {
    // sendBeacon posts the JSON as text/plain, so parse it whatever the content type.
    input = JSON.parse((await readBody(req, QUIZ_BODY_LIMIT)) || "{}");
  } catch (e) {
    return send(res, e.status || 400, e.status === 413 ? "Too large" : "Bad request", cors);
  }
  const ev = cleanQuizEvent(input);
  if (!ev) return send(res, 204, "", cors); // unknown event names are ignored
  await pool.query(
    `INSERT INTO quiz_events (event, type, segment, utm_source, utm_medium, utm_campaign, utm_content)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [ev.event, ev.type, ev.segment, ev.utm_source, ev.utm_medium, ev.utm_campaign, ev.utm_content],
  );
  return send(res, 204, "", cors);
}

// ---------- Admin ----------

const sha = (s) => createHash("sha256").update(String(s)).digest();
const tokenHash = (t) => createHash("sha256").update(String(t)).digest("hex");
const codeHash = (email, code) =>
  createHmac("sha256", env.SESSION_SECRET || env.SENDGRID_API_KEY || "mitingu-leads")
    .update(`${email}:${code}`)
    .digest("hex");

const SESSION_COOKIE = "mitingu_admin";
const PENDING_COOKIE = "mitingu_admin_pending";

function cookies(req) {
  return Object.fromEntries(
    String(req.headers.cookie || "")
      .split(";")
      .map((c) => c.trim().split("="))
      .filter(([k]) => k)
      .map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]),
  );
}

function cookie(name, value, { maxAge, path = "/admin" } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, "HttpOnly", "SameSite=Lax"];
  if (env.NODE_ENV !== "test") parts.push("Secure");
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join("; ");
}

async function currentSession(req) {
  const token = cookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const { rows } = await pool.query("SELECT email FROM admin_sessions WHERE token_hash = $1 AND expires_at > now()", [tokenHash(token)]);
  return rows[0] || null;
}

// Sign-in attempts: at most 5 code emails per address and 10 per network address an hour.
const codeRequests = new Map();
function tooManyCodes(key, limit) {
  const now = Date.now();
  const recent = (codeRequests.get(key) || []).filter((t) => now - t < 3600_000);
  recent.push(now);
  codeRequests.set(key, recent);
  if (codeRequests.size > 5000) codeRequests.clear();
  return recent.length > limit;
}

function signInEmail(code) {
  const text = [
    `Your sign-in code for Mitingu leads is ${code}.`,
    "",
    `It works once and expires in ${CODE_MINUTES} minutes.`,
    "",
    "If you didn't try to sign in, you can ignore this email: nobody can get in without the code.",
  ].join("\n");
  const html = `<!doctype html><html lang="en-GB"><body style="margin:0;padding:24px;background:#f5f7f2;font-family:Arial,Helvetica,sans-serif;color:#151716">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;line-height:1.6;font-size:16px">
<img src="https://www.mitingu.com/assets/email-logo.png" width="120" height="37" alt="Mitingu" style="display:block;border:0;width:120px;height:auto;margin:0 0 24px;font-weight:bold">
<p style="margin:0 0 12px">Your sign-in code for Mitingu leads is:</p>
<p style="margin:0 0 20px;font-size:32px;font-weight:bold;letter-spacing:6px">${code}</p>
<p style="margin:0 0 12px">It works once and expires in ${CODE_MINUTES} minutes.</p>
<p style="margin:0;color:#5d6562;font-size:14px">If you didn't try to sign in, you can ignore this email: nobody can get in without the code.</p>
</div></body></html>`;
  return { subject: `${code} is your Mitingu leads sign-in code`, text, html };
}

function sameOrigin(req) {
  const host = req.headers.host;
  const origin = req.headers.origin || req.headers.referer || "";
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const adminHeaders = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https://www.mitingu.com; form-action 'self'; frame-ancestors 'none'",
};

const fmtDate = (d) =>
  d
    ? new Date(d).toLocaleString("en-GB", {
        timeZone: "Europe/London",
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";

function websiteLink(site) {
  const href = /^https?:\/\//i.test(site) ? site : `https://${site}`;
  return `<a href="${esc(href)}" rel="noopener noreferrer" target="_blank">${esc(site)}</a>`;
}

function adminPage(leads, counts, filter, flash, signedInAs) {
  const total = Object.entries(counts).reduce((a, [s, n]) => (s === "Sales pitch" ? a : a + n), 0);
  const tabs = [["All", total], ...STATUSES.map((s) => [s, counts[s] || 0])]
    .map(([label, n]) => {
      const href = label === "All" ? "/admin" : `/admin?status=${encodeURIComponent(label)}`;
      const on = (label === "All" && !filter) || label === filter;
      return `<a class="tab${on ? " on" : ""}" href="${href}"${on ? ' aria-current="page"' : ""}>${esc(label)}<span>${n}</span></a>`;
    })
    .join("");
  const statusClass = (s) => `s-${String(s).toLowerCase().replace(/[^a-z]+/g, "-")}`;
  const shortDate = (d) =>
    new Date(d).toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  const ago = (d) => {
    const mins = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 60000));
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.round(mins / 60);
    return hrs < 48 ? `${hrs} hr${hrs === 1 ? "" : "s"} ago` : `${Math.round(hrs / 24)} days ago`;
  };
  const rows = leads.length
    ? leads
        .map((l) => {
          const conf = l.confirmation_sent_at
            ? `<span class="ok">Confirmation sent ${esc(fmtDate(l.confirmation_sent_at))}</span>`
            : `<span class="warn">Confirmation not sent${l.confirmation_error ? ` (${esc(l.confirmation_error)})` : ""}</span>`;
          const meta = [isBookADemo(l) ? "Book a Demo" : (l.personality || "").replace(/^The /, ""), l.event_type, shortDate(l.created_at)].filter(Boolean).join(" · ");
          return `<details class="row">
  <summary data-meta="${esc(meta)}">
    <span class="c-who"><strong>${esc(l.organisation)}</strong><span>${esc(l.name)}</span></span>
    <span class="c-type">${esc(isBookADemo(l) ? "Book a Demo" : (l.personality || "-").replace(/^The /, ""))}</span>
    <span class="c-event">${esc(l.event_type || "-")}</span>
    <span class="c-date">${esc(shortDate(l.created_at))}${l.status === "New" ? `<span class="ago">${esc(ago(l.created_at))}</span>` : ""}</span>
    <span class="c-status"><span class="pill ${statusClass(l.status)}">${esc(l.status)}</span></span>
    <span class="chev" aria-hidden="true"></span>
  </summary>
  <div class="detail">
    <div class="facts">
      <dl>
        <dt>Email</dt><dd><a href="mailto:${esc(l.email)}">${esc(l.email)}</a></dd>
        <dt>Website</dt><dd>${websiteLink(l.website)}</dd>
        <dt>Event name or date</dt><dd>${esc(l.event || "-")}</dd>
        <dt>Received</dt><dd>${esc(fmtDate(l.created_at))}</dd>
        ${l.notes ? `<dt>Their notes</dt><dd style="white-space:pre-line">${esc(l.notes)}</dd>` : ""}
        ${l.segment ? `<dt>Organises events for</dt><dd>${esc(SEGMENT_LABELS[l.segment] || l.segment)}</dd>` : ""}
        ${l.symptoms ? `<dt>Ticked as their week</dt><dd style="white-space:pre-line">${esc(l.symptoms)}</dd>` : ""}
        ${isBookADemo(l) ? `<dt>How they came in</dt><dd>Book a Demo form (${esc(l.source.replace(/^book-a-demo ?/, "") || "/book-a-demo")})</dd>` : ""}
        ${String(l.source || "").startsWith("result-email") ? `<dt>How they came in</dt><dd>Took the quiz and asked for their full profile by email (${esc(l.source.replace(/^result-email ?/, "") || "personality")})</dd>` : ""}
      </dl>
      <div class="mail">${conf}
        <form method="post" action="/admin/leads/${l.id}/resend"><button type="submit" class="link">${l.confirmation_sent_at ? "Resend" : "Send"}</button></form>
      </div>
    </div>
    <form method="post" action="/admin/leads/${l.id}" class="follow">
      <label>Status
        <select name="status">${STATUSES.map((s) => `<option${s === l.status ? " selected" : ""}>${esc(s)}</option>`).join("")}</select>
      </label>
      <label>Internal note
        <textarea name="internal_note" rows="3" maxlength="2000" placeholder="e.g. Demo link sent 12 Nov">${esc(l.internal_note || "")}</textarea>
      </label>
      <button type="submit">Save</button>
    </form>
  </div>
</details>`;
        })
        .join("")
    : `<p class="empty">No demo requests${filter ? ` marked "${esc(filter)}"` : " yet"}.</p>`;

  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Demo requests | Mitingu leads</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f5f7f2;color:#151716;font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:#087b83}
.bar{background:#fff;border-bottom:1px solid #e3e8e5}
.bar-in,.wrap{width:min(1120px,calc(100% - 32px));margin:0 auto}
.bar-in{display:flex;align-items:center;justify-content:space-between;gap:16px;height:60px}
.brand{display:flex;align-items:center;gap:10px;color:#151716;text-decoration:none;font-weight:700}
.brand img{height:22px;width:auto;display:block}.brand span{padding-left:10px;border-left:1px solid #d9e1dc;color:#5d6562;font-weight:600}
.who-am-i{display:flex;align-items:center;gap:12px;font-size:.85rem;color:#5d6562}.who-am-i form{margin:0}
.wrap{padding:28px 0 64px}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}
h1{margin:0;font-size:1.5rem;letter-spacing:-.01em}
.csv{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border:1px solid #d9e1dc;border-radius:8px;background:#fff;color:#151716;text-decoration:none;font-weight:600;font-size:.85rem}
.csv:hover{border-color:#087b83;color:#087b83}
.tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px}
.tab{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;color:#3d4542;text-decoration:none;font-size:.85rem;font-weight:600}
.tab span{color:#8a938f;font-weight:500}.newcount{margin-right:auto;padding:3px 10px;border-radius:999px;background:#f2b233;color:#151716;font-size:.78rem;font-weight:700;text-decoration:none}.bar{border-top:4px solid #f2b233}.tab:hover{background:#eaefec}.tab.on{background:#151716;color:#fff}.tab.on span{color:#b8c2bd}
.flash{margin:0 0 14px;padding:9px 12px;border-radius:8px;background:#e6f1f0;color:#065f65;font-size:.9rem}
.list{background:#fff;border:1px solid #e3e8e5;border-radius:12px;overflow:hidden}
.cols,.row summary{display:grid;grid-template-columns:minmax(0,2.2fr) minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,1fr) 140px 20px;gap:16px;align-items:center;padding:0 18px}
.cols{height:38px;border-bottom:1px solid #e3e8e5;color:#7a837f;font-size:.72rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase}
.row{border-bottom:1px solid #eef1ef}.row:last-child{border-bottom:0}
.row summary{min-height:60px;cursor:pointer;list-style:none}.row summary::-webkit-details-marker{display:none}
.row summary:hover{background:#fafbf9}.row[open] summary{background:#fafbf9}
.c-who{display:flex;flex-direction:column;min-width:0}.c-who strong,.c-who span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.c-who span{color:#5d6562;font-size:.85rem}
.c-type,.c-event,.c-date{color:#3d4542;font-size:.88rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.c-date{color:#5d6562}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:.75rem;font-weight:700;white-space:nowrap}
.s-new{background:#f2b233;color:#151716}.s-building-demo{background:#fdf1d6;color:#6b4500}.s-demo-sent{background:#e6f1f0;color:#065f65}
.s-follow-up-booked{background:#ece3fb;color:#4b2a85}.s-won{background:#087b83;color:#fff}.s-not-now{background:#eef1ef;color:#5d6562}.s-result-only{background:#f5f7f2;color:#5d6562;box-shadow:inset 0 0 0 1px #d9e1dc}.s-sales-pitch{background:#f3e4e1;color:#8a2f1f}.ago{display:block;color:#8a5d00;font-size:.75rem;font-weight:700}
.chev{width:8px;height:8px;border-right:2px solid #8a938f;border-bottom:2px solid #8a938f;transform:rotate(-45deg);justify-self:end}
.row[open] .chev{transform:rotate(45deg)}
.detail{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:28px;padding:6px 18px 22px;background:#fafbf9}
dl{display:grid;grid-template-columns:140px minmax(0,1fr);gap:8px 14px;margin:0;font-size:.9rem}
dt{color:#7a837f;font-weight:600}dd{margin:0;word-break:break-word}
.mail{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:14px;font-size:.85rem}.mail form{margin:0}
.ok{color:#1e5b2c}.warn{color:#9a3412}
.follow{display:flex;flex-direction:column;gap:10px}
.follow label{display:flex;flex-direction:column;gap:5px;font-size:.78rem;font-weight:700;color:#5d6562}
select,textarea{font:inherit;font-size:.9rem;padding:8px 10px;border:1px solid #d9e1dc;border-radius:8px;background:#fff;color:#151716;width:100%}
textarea{resize:vertical}select:focus,textarea:focus{outline:3px solid rgba(8,123,131,.2);border-color:#087b83}
button{font:inherit;font-weight:700;font-size:.88rem;padding:8px 16px;border:0;border-radius:8px;background:#087b83;color:#fff;cursor:pointer;align-self:flex-start}
button:hover{background:#066a71}
button.link{background:none;color:#087b83;padding:0;text-decoration:underline;font-weight:600;font-size:inherit}
.empty{margin:0;padding:32px 18px;color:#5d6562;text-align:center}
@media (max-width:760px){
  .cols{display:none}
  .row summary{grid-template-columns:minmax(0,1fr) auto 14px;grid-template-areas:"who status chev" "meta meta meta";gap:4px 12px;padding:12px 16px}
  .c-who{grid-area:who}.c-status{grid-area:status}.chev{grid-area:chev}
  .c-type,.c-event,.c-date{grid-area:meta;display:none}
  .row summary::after{content:attr(data-meta);grid-area:meta;color:#5d6562;font-size:.82rem}
  .detail{grid-template-columns:1fr;gap:18px;padding:6px 16px 20px}
  dl{grid-template-columns:110px minmax(0,1fr)}
  .who-am-i span{display:none}.brand span{display:none}
}
</style></head><body>
<header class="bar"><div class="bar-in">
  <a class="brand" href="/admin"><img src="https://www.mitingu.com/assets/mitingu-logo.png" alt="Mitingu" width="72" height="22"><span>Leads</span></a>${counts.New ? `<a class="newcount" href="/admin?status=New">${counts.New} new</a>` : ""}
  <div class="who-am-i"><span>${esc(signedInAs)}</span><form method="post" action="/admin/logout"><button type="submit" class="link">Sign out</button></form></div>
</div></header>
<main class="wrap">
  <div class="head"><h1>Demo requests</h1><span><a class="csv" href="/admin/quiz">Quiz stats</a> <a class="csv" href="/admin/leads.csv${filter ? `?status=${encodeURIComponent(filter)}` : ""}">Download CSV</a></span></div>
  ${flash ? `<p class="flash" role="status">${esc(flash)}</p>` : ""}
  <nav class="tabs" aria-label="Filter by status">${tabs}</nav>
  <div class="list">
    ${leads.length ? `<div class="cols" aria-hidden="true"><span>Organisation</span><span>Personality</span><span>Event type</span><span>Received</span><span>Status</span><span></span></div>` : ""}
    ${rows}
  </div>
</main>
</body></html>`;
}

const QUIZ_RANGES = { "7": "Last 7 days", "30": "Last 30 days", all: "All time" };
const QUIZ_COLS = [
  ["quiz_start", "Started"],
  ["quiz_complete", "Completed"],
  ["result_view", "Results viewed"],
  ["book_chat_click", "Chat clicks"],
  ["example_click", "Example clicks"],
  ["demo_account_click", "Demo account clicks"],
  ["generate_lead", "Demo site requests"],
];

export async function quizStats(range) {
  const where = range === "all" ? "" : `WHERE created_at > now() - interval '${range === "7" ? 7 : 30} days'`;
  const q = (dim) =>
    pool.query(`SELECT COALESCE(${dim}, '') AS d, event, count(*)::int AS n FROM quiz_events ${where} GROUP BY 1, 2`).then((r) => r.rows);
  const [byEvent, byType, bySegment, byCampaign] = await Promise.all([
    pool.query(`SELECT event, count(*)::int AS n FROM quiz_events ${where} GROUP BY 1`).then((r) => r.rows),
    q("type"),
    q("segment"),
    q("utm_campaign"),
  ]);
  const events = Object.fromEntries(QUIZ_EVENTS.map((e) => [e, 0]));
  for (const r of byEvent) events[r.event] = r.n;
  const pivot = (rows) => {
    const out = {};
    for (const r of rows) {
      out[r.d] ||= Object.fromEntries(QUIZ_EVENTS.map((e) => [e, 0]));
      out[r.d][r.event] = r.n;
    }
    return out;
  };
  const cta = CTA_EVENTS.reduce((a, e) => a + events[e], 0);
  return { events, cta, byType: pivot(byType), bySegment: pivot(bySegment), byCampaign: pivot(byCampaign) };
}

function quizPage(stats, range, signedInAs) {
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "-");
  const ctaOf = (row) => CTA_EVENTS.reduce((a, e) => a + (row[e] || 0), 0);
  const table = (title, pivot, label, order = []) => {
    const keys = [...order.filter((k) => pivot[k]), ...Object.keys(pivot).filter((k) => !order.includes(k)).sort()];
    const rows = keys.length
      ? keys
          .map(
            (k) =>
              `<tr><th scope="row">${esc(label(k))}</th>${QUIZ_COLS.map(([e]) => `<td>${pivot[k][e] || 0}</td>`).join("")}<td><strong>${ctaOf(pivot[k])}</strong></td></tr>`,
          )
          .join("")
      : `<tr><td colspan="${QUIZ_COLS.length + 2}" class="empty">Nothing yet.</td></tr>`;
    return `<section><h2>${esc(title)}</h2><div class="scroll"><table><thead><tr><th></th>${QUIZ_COLS.map(([, l]) => `<th>${esc(l)}</th>`).join("")}<th>All CTA clicks</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  };
  const e = stats.events;
  const tabs = Object.entries(QUIZ_RANGES)
    .map(([k, l]) => `<a class="tab${k === range ? " on" : ""}" href="/admin/quiz?range=${k}"${k === range ? ' aria-current="page"' : ""}>${esc(l)}</a>`)
    .join("");
  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Quiz stats | Mitingu leads</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f5f7f2;color:#151716;font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:#087b83}
.bar{background:#fff;border-bottom:1px solid #e3e8e5;border-top:4px solid #f2b233}
.bar-in,.wrap{width:min(1120px,calc(100% - 32px));margin:0 auto}
.bar-in{display:flex;align-items:center;justify-content:space-between;gap:16px;height:60px}
.brand{display:flex;align-items:center;gap:10px;color:#151716;text-decoration:none;font-weight:700}
.brand img{height:22px;width:auto;display:block}.brand span{padding-left:10px;border-left:1px solid #d9e1dc;color:#5d6562;font-weight:600}
.who-am-i{display:flex;align-items:center;gap:12px;font-size:.85rem;color:#5d6562}.who-am-i form{margin:0}
button.link{font:inherit;background:none;border:0;color:#087b83;padding:0;text-decoration:underline;font-weight:600;cursor:pointer}
.wrap{padding:28px 0 64px}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px}
h1{margin:0;font-size:1.5rem;letter-spacing:-.01em}h2{margin:28px 0 10px;font-size:1.05rem}
.note{margin:0 0 16px;color:#5d6562;font-size:.88rem;max-width:760px}
.tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:18px}
.tab{display:inline-flex;padding:5px 11px;border-radius:999px;color:#3d4542;text-decoration:none;font-size:.85rem;font-weight:600}.tab:hover{background:#eaefec}.tab.on{background:#151716;color:#fff}
.funnel{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.step{background:#fff;border:1px solid #e3e8e5;border-radius:12px;padding:16px 18px}
.step b{display:block;font-size:1.8rem;line-height:1.1}.step span{color:#5d6562;font-size:.85rem}.step em{display:block;margin-top:4px;font-style:normal;color:#087b83;font-weight:700;font-size:.85rem}
.scroll{overflow-x:auto;background:#fff;border:1px solid #e3e8e5;border-radius:12px}
table{border-collapse:collapse;width:100%;font-size:.88rem}
th,td{padding:9px 12px;text-align:right;border-bottom:1px solid #eef1ef;white-space:nowrap}
th:first-child,td:first-child{text-align:left}thead th{color:#7a837f;font-size:.72rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase}
tbody tr:last-child th,tbody tr:last-child td{border-bottom:0}.empty{text-align:center;color:#5d6562}
@media (max-width:760px){.funnel{grid-template-columns:1fr}.who-am-i span,.brand span{display:none}}
</style></head><body>
<header class="bar"><div class="bar-in">
  <a class="brand" href="/admin"><img src="https://www.mitingu.com/assets/mitingu-logo.png" alt="Mitingu" width="72" height="22"><span>Leads</span></a>
  <div class="who-am-i"><a href="/admin">Demo requests</a><span>${esc(signedInAs)}</span><form method="post" action="/admin/logout"><button type="submit" class="link">Sign out</button></form></div>
</div></header>
<main class="wrap">
  <div class="head"><h1>Quiz stats</h1></div>
  <p class="note">Anonymous counts from the registration personality quiz, recorded whether or not visitors accept cookies. No names, addresses or identifiers, so these are counts of events, not of people: someone who clicks twice counts twice.</p>
  <nav class="tabs" aria-label="Date range">${tabs}</nav>
  <section><h2>Funnel</h2><div class="funnel">
    <div class="step"><b>${e.quiz_start}</b><span>Started the quiz</span></div>
    <div class="step"><b>${e.quiz_complete}</b><span>Completed it</span><em>${pct(e.quiz_complete, e.quiz_start)} of starts</em></div>
    <div class="step"><b>${stats.cta}</b><span>Clicked a call to action</span><em>${pct(stats.cta, e.quiz_complete)} of completions</em></div>
  </div></section>
  ${table("By event", { "All events": e }, (k) => k)}
  ${table("By type", stats.byType, (k) => (k ? RP_TYPES[k]?.name || k : "No type (quiz start)"), RP_ORDER)}
  ${table("By who they organise for", stats.bySegment, (k) => (k ? SEGMENT_LABELS[k] || k : "Not answered (quiz start or a shared link)"), SEGMENTS)}
  ${table("By campaign (utm_campaign)", stats.byCampaign, (k) => k || "No campaign")}
</main>
</body></html>`;
}

function loginPage({ step = "email", message = "", error = "", email = "" } = {}) {
  const body =
    step === "code"
      ? `<h1>Check your email</h1>
<p class="lede">We've sent a 6-digit code to <strong>${esc(email)}</strong> if it's allowed to sign in. It expires in ${CODE_MINUTES} minutes.</p>
<form method="post" action="/admin/verify">
  <label for="code">Sign-in code</label>
  <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus>
  <label class="check"><input type="checkbox" name="remember" value="1"> Keep me signed in on this device for ${REMEMBER_DAYS} days</label>
  ${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
  <button type="submit">Sign in</button>
</form>
<form method="post" action="/admin/login" class="again"><input type="hidden" name="email" value="${esc(email)}"><button type="submit" class="link">Send a new code</button> · <a href="/admin/login">Use a different email</a></form>`
      : `<h1>Sign in to Mitingu leads</h1>
<p class="lede">Enter your email and we'll send you a one-time code.</p>
${message ? `<p class="note">${esc(message)}</p>` : ""}
<form method="post" action="/admin/login">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" value="${esc(email)}" required autofocus>
  ${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
  <button type="submit">Email me a code</button>
</form>`;
  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Sign in | Mitingu leads</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f7f2;color:#151716;font:16px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px}
.card{width:min(420px,100%);min-width:0;background:#fff;border:1px solid #d9e1dc;border-radius:14px;padding:32px}
h1{margin:0 0 6px;font-size:1.45rem;letter-spacing:-.01em}.lede{margin:0 0 20px;color:#5d6562}
form{display:flex;flex-direction:column;gap:10px}label{font-weight:700;font-size:.9rem}
input{font:inherit;padding:11px 12px;border:1px solid #d9e1dc;border-radius:8px;width:100%;min-width:0}input:focus{outline:3px solid rgba(8,123,131,.25);border-color:#087b83}
#code{font-size:1.5rem;letter-spacing:.3em;text-align:center}
.check{display:flex;gap:8px;align-items:center;font-weight:400;color:#5d6562}.check input{width:18px;height:18px;flex:none}
button{font:inherit;font-weight:700;padding:12px 16px;border:0;border-radius:8px;background:#087b83;color:#fff;cursor:pointer;margin-top:6px}
.again{display:block;margin-top:18px;font-size:.9rem;color:#5d6562}.again button{display:inline;margin:0}
button.link{background:none;color:#087b83;padding:0;text-decoration:underline;font-weight:600}a{color:#087b83}
.error{margin:0;color:#b42318;font-size:.92rem}.note{margin:0 0 14px;background:#e6f1f0;border-radius:8px;padding:10px 12px}
.logo{display:block;height:24px;width:auto;margin:0 0 22px}
</style></head><body><main class="card"><img class="logo" src="https://www.mitingu.com/assets/mitingu-logo.png" alt="Mitingu" width="78" height="24">${body}</main></body></html>`;
}

async function handleLogin(req, res, url) {
  const path = url.pathname;
  const html = (status, page, headers = {}) => send(res, status, page, { ...adminHeaders, ...headers });

  if (path === "/admin/login" && req.method === "GET") {
    const pending = cookies(req)[PENDING_COOKIE];
    if (url.searchParams.get("step") === "code" && pending) return html(200, loginPage({ step: "code", email: pending }));
    const message = url.searchParams.get("signed_out") ? "You've signed out." : url.searchParams.get("expired") ? "Please sign in again." : "";
    return html(200, loginPage({ message }));
  }
  if (req.method !== "POST") return send(res, 405, "Method not allowed");
  if (!sameOrigin(req)) return send(res, 403, "Blocked: this form must be sent from the sign-in page.");
  const form = parseBody(await readBody(req), req.headers["content-type"]);

  if (path === "/admin/login") {
    const email = String(form.email || "").trim().toLowerCase().slice(0, 254);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return html(400, loginPage({ error: "Please enter a valid email address.", email }));
    if (tooManyCodes(`ip:${clientIp(req)}`, 10) || tooManyCodes(`email:${email}`, 5)) {
      return html(429, loginPage({ error: "Too many codes requested. Please wait a while and try again.", email }));
    }
    if (ADMIN_EMAILS.includes(email)) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      await pool.query("UPDATE admin_codes SET used_at = now() WHERE email = $1 AND used_at IS NULL", [email]);
      await pool.query(
        `INSERT INTO admin_codes (email, code_hash, expires_at) VALUES ($1, $2, now() + interval '${CODE_MINUTES} minutes')`,
        [email, codeHash(email, code)],
      );
      try {
        await sendEmail({ to: email, ...signInEmail(code) });
      } catch (e) {
        console.error(`Sign-in code email failed: ${e.message}`);
        return html(502, loginPage({ error: "We couldn't send the code just now. Please try again in a minute.", email }));
      }
    }
    // Same answer whether or not the address is allowed, so nobody can probe for valid emails.
    return send(res, 303, "", {
      Location: "/admin/login?step=code",
      "Set-Cookie": cookie(PENDING_COOKIE, email, { maxAge: CODE_MINUTES * 60 }),
    });
  }

  if (path === "/admin/verify") {
    const email = cookies(req)[PENDING_COOKIE];
    if (!email) return send(res, 303, "", { Location: "/admin/login?expired=1" });
    const code = String(form.code || "").replace(/\s+/g, "");
    const { rows } = await pool.query(
      "SELECT * FROM admin_codes WHERE email = $1 AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1",
      [email],
    );
    const record = rows[0];
    const wrong = (msg) => html(401, loginPage({ step: "code", email, error: msg }));
    if (!record) return wrong("That code has expired. Send a new code and try again.");
    if (record.attempts >= CODE_ATTEMPTS) return wrong("Too many wrong attempts. Send a new code and try again.");
    const ok = /^\d{6}$/.test(code) && timingSafeEqual(Buffer.from(codeHash(email, code)), Buffer.from(record.code_hash));
    if (!ok) {
      await pool.query("UPDATE admin_codes SET attempts = attempts + 1 WHERE id = $1", [record.id]);
      const left = CODE_ATTEMPTS - record.attempts - 1;
      return wrong(left > 0 ? `That code isn't right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong attempts. Send a new code and try again.");
    }
    await pool.query("UPDATE admin_codes SET used_at = now() WHERE id = $1", [record.id]);
    const token = randomBytes(32).toString("base64url");
    const remember = form.remember === "1";
    const seconds = remember ? REMEMBER_DAYS * 86400 : SESSION_HOURS * 3600;
    await pool.query(
      `INSERT INTO admin_sessions (token_hash, email, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))`,
      [tokenHash(token), email, seconds],
    );
    await pool.query("DELETE FROM admin_sessions WHERE expires_at < now()");
    await pool.query("DELETE FROM admin_codes WHERE created_at < now() - interval '1 day'");
    return send(res, 303, "", {
      Location: "/admin",
      "Set-Cookie": [
        cookie(SESSION_COOKIE, token, remember ? { maxAge: seconds } : {}),
        cookie(PENDING_COOKIE, "", { maxAge: 0 }),
      ],
    });
  }

  if (path === "/admin/logout") {
    const token = cookies(req)[SESSION_COOKIE];
    if (token) await pool.query("DELETE FROM admin_sessions WHERE token_hash = $1", [tokenHash(token)]);
    return send(res, 303, "", { Location: "/admin/login?signed_out=1", "Set-Cookie": cookie(SESSION_COOKIE, "", { maxAge: 0 }) });
  }
  return send(res, 404, "Not found");
}

function csvCell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
  return `"${s.replace(/"/g, '""')}"`;
}

async function handleAdmin(req, res, url) {
  const path = url.pathname;
  if (["/admin/login", "/admin/verify", "/admin/logout"].includes(path)) return handleLogin(req, res, url);
  const session = await currentSession(req);
  if (!session) {
    if (req.method !== "GET") return send(res, 401, "Please sign in again.");
    return send(res, 303, "", { Location: "/admin/login" });
  }

  if (req.method === "POST") {
    if (!sameOrigin(req)) return send(res, 403, "Blocked: this form must be sent from the admin page.");
    const m = path.match(/^\/admin\/leads\/(\d+)(\/resend)?$/);
    if (!m) return send(res, 404, "Not found");
    const id = Number(m[1]);
    const back = (msg) => send(res, 303, "", { Location: `/admin?flash=${encodeURIComponent(msg)}` });
    if (m[2]) {
      const { rows } = await pool.query("SELECT * FROM leads WHERE id = $1", [id]);
      if (!rows[0]) return send(res, 404, "Not found");
      const ok = await sendConfirmation(rows[0]);
      return back(ok ? `Confirmation sent to ${rows[0].email}.` : "The confirmation email couldn't be sent. See the note on the lead.");
    }
    const form = parseBody(await readBody(req), req.headers["content-type"]);
    const status = STATUSES.includes(form.status) ? form.status : "New";
    const note = String(form.internal_note || "").slice(0, 2000);
    await pool.query("UPDATE leads SET status = $2, internal_note = $3, updated_at = now() WHERE id = $1", [id, status, note]);
    return back("Saved.");
  }

  const filter = STATUSES.includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "";
  const where = filter ? "WHERE status = $1" : "WHERE status <> 'Sales pitch'";
  const params = filter ? [filter] : [];

  if (path === "/admin/leads.csv") {
    const { rows } = await pool.query(`SELECT * FROM leads ${where} ORDER BY created_at DESC`, params);
    const cols = ["id", "created_at", "status", "name", "email", "organisation", "website", "event_type", "event", "notes", "personality", "segment", "internal_note", "confirmation_sent_at"];
    const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c] instanceof Date ? r[c].toISOString() : r[c])).join(","))].join("\r\n");
    return send(res, 200, "﻿" + csv, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="mitingu-leads-${new Date().toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "no-store",
    });
  }

  if (path === "/admin/quiz") {
    const range = Object.hasOwn(QUIZ_RANGES, url.searchParams.get("range")) ? url.searchParams.get("range") : "30";
    return send(res, 200, quizPage(await quizStats(range), range, session.email), adminHeaders);
  }

  if (path === "/admin" || path === "/admin/") {
    const [{ rows }, countRes] = await Promise.all([
      pool.query(`SELECT * FROM leads ${where} ORDER BY created_at DESC LIMIT 500`, params),
      pool.query("SELECT status, count(*)::int AS n FROM leads GROUP BY status"),
    ]);
    const counts = Object.fromEntries(countRes.rows.map((r) => [r.status, r.n]));
    return send(res, 200, adminPage(rows, counts, filter, url.searchParams.get("flash"), session.email), adminHeaders);
  }
  return send(res, 404, "Not found");
}

// ---------- Server ----------

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (url.pathname === "/healthz") {
      await pool.query("SELECT 1");
      return send(res, 200, "ok");
    }
    if (url.pathname === "/api/demo-requests") return await handleDemoRequest(req, res);
    if (url.pathname === "/api/demo-requests/details") return await handleLeadDetails(req, res);
    if (url.pathname === "/api/result-email") return await handleResultEmail(req, res);
    if (url.pathname === "/api/quiz-events") return await handleQuizEvent(req, res);
    const isAdminPath = url.pathname === "/" || url.pathname === "/admin" || url.pathname.startsWith("/admin/");
    const host = String(req.headers.host || "").toLowerCase();
    if (isAdminPath && ADMIN_HOST && host !== ADMIN_HOST && req.method === "GET") {
      const target = url.pathname === "/" ? "/admin" : url.pathname + url.search;
      return send(res, 301, "", { Location: `https://${ADMIN_HOST}${target}` });
    }
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return await handleAdmin(req, res, url);
    if (url.pathname === "/") return send(res, 302, "", { Location: "/admin" });
    if (url.pathname === "/robots.txt") return send(res, 200, "User-agent: *\nDisallow: /\n");
    return send(res, 404, "Not found");
  } catch (e) {
    console.error(e);
    if (!res.headersSent) {
      if (url.pathname.startsWith("/api/")) return sendJson(res, 500, { success: false, message: "Something went wrong." }, corsHeaders(req));
      return send(res, 500, "Something went wrong.");
    }
  }
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  await migrate();
  server.listen(PORT, () => console.log(`Mitingu leads service listening on ${PORT}`));
}

export { pool };

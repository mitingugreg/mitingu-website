// Tests for the leads service. Needs a throwaway Postgres in TEST_DATABASE_URL.
// SendGrid is faked: no real email is sent.
//   TEST_DATABASE_URL=postgres://postgres@localhost:5433/leads_test node test.mjs

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.NODE_ENV = "test";
process.env.SENDGRID_API_KEY = "SG.fake";

const sent = [];
let sendgridFails = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith("https://api.sendgrid.com/")) {
    sent.push(JSON.parse(opts.body));
    return sendgridFails ? new Response("bad key", { status: 401 }) : new Response("", { status: 202 });
  }
  return realFetch(url, opts);
};

const { server, migrate, pool } = await import("./server.mjs");
await pool.query("DROP TABLE IF EXISTS leads");
await pool.query("DROP TABLE IF EXISTS quiz_events");
await migrate();
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, extra = "") => results.push(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);

const good = {
  name: "Sam Rivers",
  email: "sam@example.co.uk",
  organisation: "Kestrel Park",
  website: "kestrelpark.co.uk",
  event_type: "Awards or gala",
  event: "Spring dinner, March",
  notes: "80 guests, free",
  personality: "The Fast Mover",
};
const post = (body, headers = {}) =>
  realFetch(`${base}/api/demo-requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://www.mitingu.com", "X-Forwarded-For": headers.ip || "1.1.1.1", ...headers },
    body: JSON.stringify(body),
  });
const auth = (u, p) => ({ Authorization: "Basic " + Buffer.from(`${u}:${p}`).toString("base64") });

// Preflight
let r = await realFetch(`${base}/api/demo-requests`, { method: "OPTIONS", headers: { Origin: "https://www.mitingu.com" } });
check("CORS preflight allows www.mitingu.com", r.status === 204 && r.headers.get("access-control-allow-origin") === "https://www.mitingu.com");
r = await realFetch(`${base}/api/demo-requests`, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
check("CORS preflight refuses other sites", !r.headers.get("access-control-allow-origin"));

// Valid lead
r = await post(good);
let j = await r.json();
check("Valid request accepted", r.status === 200 && j.success === true && j.id > 0);
await wait(200);
let { rows } = await pool.query("SELECT * FROM leads");
check("Lead stored with every field", rows.length === 1 && Object.keys(good).every((k) => rows[0][k] === good[k]));
check("No symptoms ticked stores an empty list", rows[0].symptoms === "");
check("Status starts as New", rows[0].status === "New");
const conf = sent.find((m) => m.personalizations[0].to[0].email === good.email);
const note = sent.find((m) => m.personalizations[0].to[0].email === "greg@mitingu.com");
check("Confirmation email sent to visitor", !!conf && conf.subject === "Your Mitingu demo site is on its way");
check("Confirmation from greg.wood@mitingu.com", conf?.from.email === "greg.wood@mitingu.com");
check("Confirmation names the sample event and the one-working-day promise", conf?.content[0].value.includes("your organisation's branding, with a sample awards evening") && conf?.content[0].value.includes("within one working day"));
check("Confirmation greets by first name", conf?.content[0].value.startsWith("Hi Sam,"));
check("Notification email to Greg with subject", note?.subject === "Demo site request: Kestrel Park (Fast Mover)");
check("Notification reply-to is the visitor", note?.reply_to.email === good.email);
check("Notification lists every field", ["Spring dinner, March", "80 guests, free", "kestrelpark.co.uk", "Awards or gala"].every((s) => note?.content[0].value.includes(s)));
check("Send times recorded", !!rows[0].confirmation_sent_at && !!rows[0].notified_at);

// Validation
r = await post({ ...good, email: "sam@nowhere" });
j = await r.json();
check("Bad email rejected with message", r.status === 400 && j.message.includes("doesn't look quite right"));
r = await post({ ...good, website: "kestrelpark" });
j = await r.json();
check("Website without a dot rejected", r.status === 400 && j.message.includes("website"));
r = await post({ ...good, website: "" }, { ip: "4.4.4.1" });
check("Blank website rejected", r.status === 400);
r = await post({ ...good, email: "" }, { ip: "4.4.4.1" });
check("Blank email rejected", r.status === 400);

// Short form: just email, website and event type, plus ticked symptoms
r = await post(
  { email: "alex@harbour.example", website: "https://www.harbour-events.co.uk/about", event_type: "Conference or summit", personality: "The Eagle Eye", symptoms: ["Half your inbox is guests asking whether they're actually booked on.", "  ", "The list on the door was printed the night before, and it's already wrong."] },
  { ip: "4.4.4.2" },
);
j = await r.json();
await wait(150);
let short = (await pool.query("SELECT * FROM leads WHERE email = 'alex@harbour.example'")).rows[0];
check("Short form accepted with only email, website and event type", r.status === 200 && j.success && !!short);
check("Organisation filled in from the website", short?.organisation === "harbour-events.co.uk");
check("Ticked symptoms stored, blanks dropped", short?.symptoms === "Half your inbox is guests asking whether they're actually booked on.\nThe list on the door was printed the night before, and it's already wrong.");
const shortNote = sent.find((m) => m.subject === "Demo site request: harbour-events.co.uk (Eagle Eye)");
check("Notification includes the ticked symptoms", !!shortNote && shortNote.content[0].value.includes("printed the night before"));
const shortConf = sent.find((m) => m.personalizations[0].to[0].email === "alex@harbour.example");
check("Confirmation greets 'Hi there' when no name given", shortConf?.content[0].value.startsWith("Hi there,"));

// Who they organise events for (quiz question 7), saved with the lead
r = await post({ email: "kim@agency.example", website: "agency.example", personality: "The Ringmaster", segment: "agency", source: "personality-quiz" }, { ip: "4.4.5.1" });
await wait(150);
let segLead = (await pool.query("SELECT * FROM leads WHERE email = 'kim@agency.example'")).rows[0];
check("Segment: saved with a quiz lead", r.status === 200 && segLead?.segment === "agency");
check("Segment: Greg's notification says who they organise for", sent.some((m) => m.subject === "Demo site request: agency.example (Ringmaster)" && m.content[0].value.includes("Organises events for: Clients")));
await post({ email: "lee@odd.example", website: "odd.example", segment: "hacker" }, { ip: "4.4.5.2" });
await wait(100);
segLead = (await pool.query("SELECT * FROM leads WHERE email = 'lee@odd.example'")).rows[0];
check("Segment: unknown value stored as empty", !!segLead && segLead.segment === null);
check("Segment: lead without one (older quiz page) still accepted", short?.segment === null);

// Optional details from the thank-you screen
const details = (body, ip = "4.4.4.3") =>
  realFetch(`${base}/api/demo-requests/details`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://www.mitingu.com", "X-Forwarded-For": ip },
    body: JSON.stringify(body),
  });
check("Response carries a token for adding details", typeof j.token === "string" && j.token.length === 32);
r = await details({ id: j.id, token: "0".repeat(32), name: "Hacker" });
check("Details refused with the wrong token", r.status === 403);
r = await details({ id: j.id, token: j.token, name: "Alex Moore", organisation: "Harbour Events", event: "Autumn summit", notes: "300 guests" });
short = (await pool.query("SELECT * FROM leads WHERE id = $1", [j.id])).rows[0];
check("Details added to the right lead", r.status === 200 && short.name === "Alex Moore" && short.organisation === "Harbour Events" && short.event === "Autumn summit" && short.notes === "300 guests");
r = await details({ id: j.id, token: j.token, name: "", organisation: "" });
short = (await pool.query("SELECT * FROM leads WHERE id = $1", [j.id])).rows[0];
check("Blank details don't wipe what's there", short.name === "Alex Moore" && short.organisation === "Harbour Events");

// Email me my result
const resultPost = (body, ip = "4.4.4.4") =>
  realFetch(`${base}/api/result-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://www.mitingu.com", "X-Forwarded-For": ip },
    body: JSON.stringify(body),
  });
r = await resultPost({ email: "jo@acme.example", name: "Jo Bloggs", personality: "builder", source: "personality utm_source=email&utm_campaign=nov" });
await wait(150);
const resLead = (await pool.query("SELECT * FROM leads WHERE email = 'jo@acme.example'")).rows[0];
check("Result email: light lead stored as Result only, with name and campaign", r.status === 200 && resLead?.status === "Result only" && resLead.source === "result-email personality utm_source=email&utm_campaign=nov" && resLead.personality === "The Showrunner" && resLead.name === "Jo Bloggs");
const resMail = sent.find((m) => m.personalizations[0].to[0].email === "jo@acme.example");
check("Profile email has superpower, time, quick win and the booking link", !!resMail && resMail.subject === "Your registration personality: The Showrunner" && resMail.content[0].value.startsWith("Hi Jo,") && ["You care how it looks", "Waiting for the one person", "anyone on your team can update", "calendar.app.google"].every((x) => resMail.content[0].value.includes(x)));
check("Greg told about the result request", sent.some((m) => m.subject === "Result emailed: acme.example (Showrunner)"));
r = await resultPost({ email: "jo@acme.example", personality: "nonsense" });
check("Result email refuses an unknown personality", r.status === 400);
r = await resultPost({ email: "not-an-email", personality: "builder" });
check("Result email refuses a bad address", r.status === 400);
r = await post({ ...good, event_type: "Hacked" });
await wait(100);
({ rows } = await pool.query("SELECT event_type FROM leads ORDER BY id DESC LIMIT 1"));
check("Unknown event type stored as Something else", r.status === 200 && rows[0].event_type === "Something else");

// Main Book a Demo form (no website field, its own wording)
const bad = { name: "Priya Shah", email: "priya@northgate-events.example", organisation: "Northgate Events", event_scale: "10-100 events a year", notes: "We run 30 client events a year.", source: "book-a-demo /book-a-demo" };
r = await post(bad, { ip: "5.5.5.1" });
j = await r.json();
await wait(150);
const bLead = (await pool.query("SELECT * FROM leads WHERE email = 'priya@northgate-events.example'")).rows[0];
check("Book a Demo: accepted without a website", r.status === 200 && j.success && !!bLead);
check("Book a Demo: website taken from the email domain", bLead?.website === "northgate-events.example");
check("Book a Demo: event scale and message stored in notes", bLead?.notes === "Event scale: 10-100 events a year\n\nWe run 30 client events a year.");
check("Book a Demo: no event type or personality invented", bLead?.event_type === "" && bLead?.personality === "");
const bConf = sent.find((m) => m.personalizations[0].to[0].email === bad.email);
check("Book a Demo: confirmation has its own wording", bConf?.subject === "Thanks for your Mitingu demo request" && bConf.content[0].value.startsWith("Hi Priya,") && !bConf.content[0].value.includes("demo site"));
const bNote = sent.find((m) => m.subject === "New Mitingu demo request: Northgate Events");
check("Book a Demo: Greg notified with message and page", !!bNote && bNote.reply_to.email === bad.email && ["We run 30 client events", "10-100 events a year", "/book-a-demo"].every((x) => bNote.content[0].value.includes(x)));
r = await post({ ...bad, name: "" }, { ip: "5.5.5.2" });
check("Book a Demo: name required", r.status === 400);
r = await post({ ...bad, email: "priya@nowhere" }, { ip: "5.5.5.2" });
check("Book a Demo: bad email rejected", r.status === 400);
r = await post({ ...bad, email: "bot@spam.example", botcheck: "on" }, { ip: "5.5.5.3" });
({ rows } = await pool.query("SELECT 1 FROM leads WHERE email = 'bot@spam.example'"));
check("Book a Demo: honeypot pretends success but stores nothing", r.status === 200 && rows.length === 0);

// Sales pitches: kept quietly, no emails, not counted
const { pitchReason } = await import("./server.mjs");
const elliott = "Hi, I can show you where Mitingu's best customers are finding you, so you can put more money behind it. Should I send it over? Thanks, Elliott";
let sentBefore = sent.length;
r = await post({ ...bad, name: "Elliott Lee", email: "elliott@callsight.pro", organisation: "Callsight", notes: elliott }, { ip: "6.6.6.1" });
j = await r.json();
await wait(150);
let pitchLead = (await pool.query("SELECT * FROM leads WHERE email = 'elliott@callsight.pro'")).rows[0];
check("Pitch: blocked sender gets a normal-looking success", r.status === 200 && j.success === true && j.counted === false);
check("Pitch: stored as Sales pitch with a note", pitchLead?.status === "Sales pitch" && /Filtered automatically \(blocked sender\)/.test(pitchLead.internal_note));
check("Pitch: no emails sent", sent.length === sentBefore);
r = await post({ ...bad, name: "Elliott", email: "elliott@another-tool.example", organisation: "Another", notes: elliott }, { ip: "6.6.6.2" });
j = await r.json();
check("Pitch: same wording from a new domain is caught by its phrases", j.counted === false);
check("Pitch: SEO offer caught", pitchReason({ email: "a@b.example", notes: "We can get you on the first page of Google with our SEO package." }) === "sales phrase");
const buyers = [
  "We run about 30 client events a year and want one platform for registration and check-in. Can I send you our brief?",
  "We're an agency running conferences for our clients. We have a brief for a 600-person summit in March, should I send it over?",
  "Looking for a white-label app and badge printing for our sales kick-off. We want more qualified leads from our exhibitors too.",
  "Do you offer a free trial? We noticed your website mentions multilingual events, which we need for Germany and France.",
  "",
];
check("Pitch: genuine buyer messages are not flagged", buyers.every((n) => pitchReason({ email: "jo@buyer.example", notes: n }) === ""), buyers.map((n) => pitchReason({ email: "jo@buyer.example", notes: n })).join("|"));

// Honeypot and origin
const before = (await pool.query("SELECT count(*)::int n FROM leads")).rows[0].n;
r = await post({ ...good, botcheck: "on" });
const after = (await pool.query("SELECT count(*)::int n FROM leads")).rows[0].n;
check("Honeypot: looks successful, nothing stored", r.status === 200 && after === before);
r = await post(good, { Origin: "https://evil.example", ip: "2.2.2.2" });
check("Other websites can't post", r.status === 403);

// Rate limit
let last;
for (let i = 0; i < 9; i++) last = await post(good, { ip: "9.9.9.9" });
check("Rate limit after 8 an hour", last.status === 429);

// Email failure is recorded, lead still stored
sendgridFails = true;
r = await post({ ...good, name: "Fail Test", email: "fail@example.com" }, { ip: "3.3.3.3" });
await wait(200);
({ rows } = await pool.query("SELECT * FROM leads WHERE email = 'fail@example.com'"));
check("SendGrid failure: lead still saved and accepted", r.status === 200 && rows.length === 1);
check("SendGrid failure recorded on the lead", (rows[0].confirmation_error || "").includes("401") && !rows[0].confirmation_sent_at);
sendgridFails = false;

// Admin: sign in with an emailed code
const form = (o) => new URLSearchParams(o).toString();
const formPost = (path, body, cookie = "", origin = base) =>
  realFetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: form(body),
  });
const setCookies = (r) => r.headers.getSetCookie();
const cookieFrom = (r, name) => (setCookies(r).find((c) => c.startsWith(name + "=")) || "").split(";")[0];
const lastCode = () => {
  const m = [...sent].reverse().find((x) => /sign-in code/.test(x.subject));
  return m ? m.subject.slice(0, 6) : null;
};

r = await realFetch(`${base}/admin`, { redirect: "manual" });
check("Admin sends signed-out visitors to the sign-in page", r.status === 303 && r.headers.get("location") === "/admin/login");
r = await realFetch(`${base}/admin/leads.csv`, { redirect: "manual" });
check("CSV needs sign-in", r.status === 303);
r = await realFetch(`${base}/admin/login`);
let html = await r.text();
check("Sign-in page shows and isn't indexable", r.status === 200 && html.includes("Email me a code") && (r.headers.get("x-robots-tag") || "").includes("noindex"));

// Address that isn't allowed: same response, no email sent
sent.length = 0;
r = await formPost("/admin/login", { email: "intruder@example.com" });
check("Unknown email: same response as a real one", r.status === 303 && r.headers.get("location") === "/admin/login?step=code");
check("Unknown email: no code sent", sent.length === 0);

// Real admin address
sent.length = 0;
r = await formPost("/admin/login", { email: "Greg@Mitingu.com" });
let pending = cookieFrom(r, "mitingu_admin_pending");
let code = lastCode();
check("Allowed email gets a 6-digit code", r.status === 303 && /^\d{6}$/.test(code || "") && sent[0]?.personalizations[0].to[0].email === "greg@mitingu.com");
check("Code email comes from Mitingu", sent[0]?.from.email === "greg.wood@mitingu.com");
r = await realFetch(`${base}/admin/login?step=code`, { headers: { Cookie: pending } });
html = await r.text();
check("Code page shows", html.includes("Check your email") && html.includes("greg@mitingu.com"));

r = await formPost("/admin/login", { email: "greg@mitingu.com" }, "", "https://evil.example");
check("Sign-in form from another site blocked", r.status === 403);

const wrongCode = code === "000000" ? "111111" : "000000";
r = await formPost("/admin/verify", { code: wrongCode }, pending);
html = await r.text();
check("Wrong code refused with tries left", r.status === 401 && html.includes("4 tries left"));
r = await formPost("/admin/verify", { code }, "");
check("Code without the pending cookie is refused", r.status === 303 && r.headers.get("location").includes("expired"));
r = await formPost("/admin/verify", { code }, pending);
let session = cookieFrom(r, "mitingu_admin");
const sessionCookieFlags = setCookies(r).find((c) => c.startsWith("mitingu_admin="));
check("Right code signs in", r.status === 303 && r.headers.get("location") === "/admin" && session.length > 40);
check("Session cookie is HttpOnly and SameSite", /HttpOnly/.test(sessionCookieFlags) && /SameSite=Lax/.test(sessionCookieFlags));
check("Session lasts for the browser session unless remembered", !/Max-Age/.test(sessionCookieFlags));
r = await formPost("/admin/verify", { code }, pending);
check("A code only works once", r.status === 401);

await post({ ...good, name: "<script>alert(1)</script> Smith", email: "xss@example.com" }, { ip: "4.4.4.4" });
await wait(150);
r = await realFetch(`${base}/admin`, { headers: { Cookie: session } });
html = await r.text();
check("Admin opens when signed in", r.status === 200 && html.includes("Demo requests") && html.includes("Kestrel Park"));
check("Admin shows who is signed in and a sign-out button", html.includes(">greg@mitingu.com<") && html.includes("Sign out"));
check("Admin escapes what visitors typed", !html.includes("<script>alert(1)") && html.includes("&lt;script&gt;"));
check("Admin shows failed confirmation", html.includes("Confirmation not sent"));
check("Admin is not indexable", (r.headers.get("x-robots-tag") || "").includes("noindex"));

const id = (await pool.query("SELECT id FROM leads WHERE email = $1 ORDER BY id LIMIT 1", [good.email])).rows[0].id;
r = await formPost(`/admin/leads/${id}`, { status: "Demo sent", internal_note: "x" }, session, "https://evil.example");
check("Admin change from another site blocked", r.status === 403);
r = await formPost(`/admin/leads/${id}`, { status: "Demo sent", internal_note: "Link sent 12 Nov" }, "");
check("Admin change without signing in refused", r.status === 401);
r = await formPost(`/admin/leads/${id}`, { status: "Demo sent", internal_note: "Link sent 12 Nov" }, session);
({ rows } = await pool.query("SELECT status, internal_note FROM leads WHERE id = $1", [id]));
check("Status and note saved", r.status === 303 && rows[0].status === "Demo sent" && rows[0].internal_note === "Link sent 12 Nov");
r = await realFetch(`${base}/admin?status=Demo%20sent`, { headers: { Cookie: session } });
html = await r.text();
check("Status filter works", html.includes("Kestrel Park") && !html.includes("xss@example.com"));
r = await realFetch(`${base}/admin`, { headers: { Cookie: session } });
html = await r.text();
check("Sales pitches hidden from All", !html.includes("elliott@callsight.pro") && html.includes("Sales pitch"));
r = await realFetch(`${base}/admin?status=Sales%20pitch`, { headers: { Cookie: session } });
html = await r.text();
check("Sales pitch tab shows them", html.includes("elliott@callsight.pro"));

const failId = (await pool.query("SELECT id FROM leads WHERE email = 'fail@example.com'")).rows[0].id;
sent.length = 0;
r = await formPost(`/admin/leads/${failId}/resend`, {}, session);
({ rows } = await pool.query("SELECT confirmation_sent_at FROM leads WHERE id = $1", [failId]));
check("Resend confirmation works", r.status === 303 && sent.length === 1 && !!rows[0].confirmation_sent_at);

await post({ ...good, name: '=HYPERLINK("http://x")', email: "csv@example.com" }, { ip: "5.5.5.5" });
await wait(100);
r = await realFetch(`${base}/admin/leads.csv`, { headers: { Cookie: session } });
const csv = await r.text();
check("CSV export downloads", r.status === 200 && (r.headers.get("content-type") || "").includes("text/csv") && csv.includes("Kestrel Park"));
check("CSV blocks spreadsheet formulas", csv.includes(`"'=HYPERLINK`));

// Anonymous quiz counter (/api/quiz-events)
const beacon = (body, { origin = "https://www.mitingu.com", ip = "7.7.7.1", type = "text/plain;charset=UTF-8", method = "POST", raw } = {}) =>
  realFetch(`${base}/api/quiz-events`, {
    method,
    headers: { "Content-Type": type, ...(origin ? { Origin: origin } : {}), "X-Forwarded-For": ip, "User-Agent": "Mozilla/5.0 TestBrowser" },
    ...(method === "POST" ? { body: raw ?? JSON.stringify(body) } : {}),
  });
const quizCount = async () => (await pool.query("SELECT count(*)::int n FROM quiz_events")).rows[0].n;
r = await realFetch(`${base}/api/quiz-events`, { method: "OPTIONS", headers: { Origin: "https://www.mitingu.com" } });
check("Quiz events: preflight allows www.mitingu.com", r.status === 204 && r.headers.get("access-control-allow-origin") === "https://www.mitingu.com");
r = await realFetch(`${base}/api/quiz-events`, { method: "OPTIONS", headers: { Origin: "https://mitingu.com" } });
check("Quiz events: preflight allows mitingu.com", r.headers.get("access-control-allow-origin") === "https://mitingu.com");
r = await realFetch(`${base}/api/quiz-events`, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
check("Quiz events: preflight refuses other sites", !r.headers.get("access-control-allow-origin"));
r = await beacon({ event: "quiz_complete", type: "builder", segment: "agency", utm_source: "linkedin", utm_medium: "social", utm_campaign: "dec-quiz", utm_content: "post-1" });
let qe = (await pool.query("SELECT * FROM quiz_events ORDER BY id DESC LIMIT 1")).rows[0];
check("Quiz events: sendBeacon-style text/plain JSON stored", r.status === 204 && qe?.event === "quiz_complete" && qe.type === "builder" && qe.segment === "agency" && qe.utm_source === "linkedin" && qe.utm_medium === "social" && qe.utm_campaign === "dec-quiz" && qe.utm_content === "post-1" && !!qe.created_at);
check("Quiz events: no cookie set", !r.headers.get("set-cookie"));
const qcols = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'quiz_events' ORDER BY ordinal_position")).rows.map((x) => x.column_name).join(",");
check("Quiz events: table holds no IP, user agent or identifier", qcols === "id,created_at,event,type,segment,utm_source,utm_medium,utm_campaign,utm_content", qcols);
let n0 = await quizCount();
r = await beacon({ event: "page_view", type: "builder" });
check("Quiz events: unknown event names ignored", r.status === 204 && (await quizCount()) === n0);
r = await beacon({ event: "result_view", type: "<script>", segment: "hacker", utm_campaign: "x".repeat(300) });
qe = (await pool.query("SELECT * FROM quiz_events ORDER BY id DESC LIMIT 1")).rows[0];
check("Quiz events: unknown type and segment stored as empty, long codes cut to 100", qe.event === "result_view" && qe.type === null && qe.segment === null && qe.utm_campaign.length === 100);
r = await beacon({ event: "quiz_start" }, { type: "application/json" });
check("Quiz events: JSON content type also accepted", r.status === 204 && (await quizCount()) === n0 + 2);
n0 = await quizCount();
r = await beacon({ event: "quiz_start" }, { origin: "https://evil.example" });
check("Quiz events: other sites refused", r.status === 403 && !r.headers.get("access-control-allow-origin") && (await quizCount()) === n0);
r = await beacon({ event: "quiz_start" }, { origin: "" });
check("Quiz events: requests without an Origin refused", r.status === 403 && (await quizCount()) === n0);
r = await beacon(null, { raw: JSON.stringify({ event: "quiz_start", pad: "x".repeat(3000) }) });
check("Quiz events: oversized body refused", r.status === 413 && (await quizCount()) === n0);
r = await beacon(null, { raw: "{not json" });
check("Quiz events: bad JSON refused", r.status === 400 && (await quizCount()) === n0);
r = await beacon(null, { method: "GET" });
check("Quiz events: GET not allowed", r.status === 405);
for (let i = 0; i < 301; i++) last = await beacon({ event: "not_counted" }, { ip: "7.7.7.99" });
check("Quiz events: rate limited after 300 an hour from one network", last.status === 429);

// Admin quiz stats page
await pool.query("DELETE FROM quiz_events");
await pool.query(`INSERT INTO quiz_events (event, type, segment, utm_campaign, created_at) VALUES
  ('quiz_start', NULL, NULL, 'dec-quiz', now()), ('quiz_start', NULL, NULL, 'dec-quiz', now()), ('quiz_start', NULL, NULL, NULL, now()), ('quiz_start', NULL, NULL, NULL, now()),
  ('quiz_complete', 'builder', 'agency', 'dec-quiz', now()), ('quiz_complete', 'juggler', 'inhouse', NULL, now()),
  ('result_view', 'builder', 'agency', 'dec-quiz', now()), ('result_view', 'juggler', 'inhouse', NULL, now()), ('result_view', 'stickler', NULL, NULL, now()),
  ('demo_account_click', 'builder', 'agency', 'dec-quiz', now()),
  ('quiz_start', NULL, NULL, 'old-campaign', now() - interval '10 days')`);
r = await realFetch(`${base}/admin/quiz`, { redirect: "manual" });
check("Quiz stats need sign-in", r.status === 303 && r.headers.get("location") === "/admin/login");
r = await realFetch(`${base}/admin`, { headers: { Cookie: session } });
check("Admin links to quiz stats", (await r.text()).includes('href="/admin/quiz"'));
r = await realFetch(`${base}/admin/quiz?range=7`, { headers: { Cookie: session } });
html = await r.text();
check("Quiz stats: funnel for the last 7 days", r.status === 200 && html.includes("<b>4</b><span>Started the quiz") && html.includes("<b>2</b><span>Completed it</span><em>50% of starts") && html.includes("<b>1</b><span>Clicked a call to action</span><em>50% of completions"));
check("Quiz stats: by type uses the new names", html.includes("The Showrunner") && html.includes("The Ringmaster") && html.includes("The Steady Hand"));
check("Quiz stats: by segment and campaign", html.includes(">Clients<") && html.includes(">Their own organisation<") && html.includes(">dec-quiz<") && !html.includes("old-campaign"));
check("Quiz stats: not indexable or cacheable", (r.headers.get("x-robots-tag") || "").includes("noindex") && r.headers.get("cache-control") === "no-store");
r = await realFetch(`${base}/admin/quiz?range=all`, { headers: { Cookie: session } });
html = await r.text();
check("Quiz stats: all time includes older events", html.includes("<b>5</b><span>Started the quiz") && html.includes(">old-campaign<"));
r = await realFetch(`${base}/admin/leads.csv`, { headers: { Cookie: session } });
check("CSV includes the segment column", (await r.text()).split("\r\n")[0].split(",").includes("segment"));

// Sign out
r = await formPost("/admin/logout", {}, session);
check("Sign out goes back to the sign-in page", r.status === 303 && r.headers.get("location") === "/admin/login?signed_out=1");
r = await realFetch(`${base}/admin`, { redirect: "manual", headers: { Cookie: session } });
check("Old session no longer works after signing out", r.status === 303);

// Remember me
sent.length = 0;
r = await formPost("/admin/login", { email: "greg.wood@mitingu.com" });
pending = cookieFrom(r, "mitingu_admin_pending");
r = await formPost("/admin/verify", { code: lastCode(), remember: "1" }, pending);
check("'Keep me signed in' sets a 30-day cookie", /Max-Age=2592000/.test(setCookies(r).find((c) => c.startsWith("mitingu_admin=")) || ""));

// Too many wrong codes
sent.length = 0;
r = await formPost("/admin/login", { email: "greg@mitingu.com" });
pending = cookieFrom(r, "mitingu_admin_pending");
const good6 = lastCode();
const bad6 = good6 === "123456" ? "654321" : "123456";
for (let i = 0; i < 5; i++) r = await formPost("/admin/verify", { code: bad6 }, pending);
r = await formPost("/admin/verify", { code: good6 }, pending);
check("After 5 wrong tries even the right code is refused", r.status === 401);

// Expired code
sent.length = 0;
r = await formPost("/admin/login", { email: "greg@mitingu.com" });
pending = cookieFrom(r, "mitingu_admin_pending");
await pool.query("UPDATE admin_codes SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL");
r = await formPost("/admin/verify", { code: lastCode() }, pending);
check("Expired code refused", r.status === 401 && (await r.text()).includes("expired"));

// Code requests are rate limited per email
for (let i = 0; i < 6; i++) r = await formPost("/admin/login", { email: "greg.wood@mitingu.com" });
check("Too many code requests are refused", r.status === 429);

r = await realFetch(`${base}/healthz`);
check("Health check", r.status === 200);

console.log(results.join("\n"));
const failed = results.filter((l) => l.startsWith("FAIL")).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
server.close();
await pool.end();
process.exit(failed ? 1 : 0);

// Runs the real webhook handler with a signed Resend event. Only the network and the `sent` collection are faked.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { beforeEach, test } from "node:test";

const SECRET = Buffer.from("test-secret-test-secret").toString("base64");
Object.assign(process.env, {
  RESEND_API_KEY: "re_test", RESEND_WEBHOOK_SECRET: `whsec_${SECRET}`, GROQ_API_KEY: "g",
  FROM_EMAIL: "me@own.com", REPLY_TO: "me@in.own.com", OWNER_EMAIL: "owner@own.com", SENDER_NAME: "Me",
});

let thread: any;
let mails: any[];
let verdict: string;
let incoming: any;
let sendFails: boolean;
let launch: any;

const sent = {
  findOne: async (q: any) => (q.email === thread.email || q.key === thread.key ? structuredClone(thread) : null),
  updateOne: async (q: any, u: any) => {
    if ("stage" in q) {
      const stageOk = typeof q.stage === "object" ? thread.stage === undefined : q.stage === thread.stage;
      if (!stageOk || thread.seen?.includes(q.seen.$ne)) return { modifiedCount: 0 };
    }
    Object.assign(thread, u.$set ?? {});
    for (const k of Object.keys(u.$unset ?? {})) delete thread[k];
    if (u.$push) (thread.seen ??= []).push(u.$push.seen);
    if (u.$pull) thread.seen = thread.seen.filter((x: string) => x !== u.$pull.seen);
    return { modifiedCount: 1 };
  },
};
Object.assign(globalThis, { _mongo: Promise.resolve({ db: () => ({ collection: (n: string) => (n === "launches" ? { findOne: async () => launch } : sent) }) }), _indexes: Promise.resolve() });

globalThis.fetch = (async (url: any, init: any) => {
  const u = String(url);
  if (u.includes("groq")) return Response.json({ choices: [{ message: { content: verdict } }] });
  if (u.includes("/emails/receiving/")) return Response.json(incoming);
  if (sendFails) return Response.json({ name: "application_error", message: "down", statusCode: 500 }, { status: 500 });
  mails.push(JSON.parse(init.body));
  return Response.json({ id: "sent" });
}) as typeof fetch;

const { POST } = require("../api/inbound");

async function reply(id: string, text: string, answer: string, from = "Jo <jo@acme.com>") {
  verdict = answer;
  incoming = { id, from, subject: "Re: Acme inquiry", message_id: `<${id}@acme>`, text, html: null, headers: {} };
  const payload = JSON.stringify({ type: "email.received", data: { email_id: id } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", Buffer.from(SECRET, "base64")).update(`${id}.${ts}.${payload}`).digest("base64");
  const res = await POST(new Request("http://x/api/inbound", { method: "POST", body: payload, headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` } }));
  return { status: res.status, result: (await res.json()).result };
}

const FOLLOWUP = (name: string) =>
  `Thanks for getting back to me! I do security testing for newly launched startups. Would you be open to me taking a look at ${name}, and do you offer a bug bounty for verified issues?\n\nAksel`;

beforeEach(() => {
  thread = { _id: 1, key: "domain:acme.com", email: "hello@acme.com", launchId: "1" };
  mails = [];
  sendFails = false;
  launch = { _id: "1", name: "Acme" };
  delete process.env.FOLLOWUP_TEMPLATE;
});

test("a yes gets the predefined email once, in the same thread", async () => {
  assert.deepEqual(await reply("a", "Yep, that's me", "yes"), { status: 200, result: "followed_up" });
  assert.equal(mails.length, 1);
  const m = mails[0];
  assert.deepEqual([m.to, m.subject, m.text, m.headers["In-Reply-To"]], ["jo@acme.com", "Re: Acme inquiry", FOLLOWUP("Acme"), "<a@acme>"]);
  assert.equal((await reply("a", "Yep, that's me", "yes")).result, "duplicate");
  assert.equal(mails.length, 1);
});

test("the name survives an emptied launch list, and FOLLOWUP_TEMPLATE overrides the text", async () => {
  launch = null;
  await reply("a", "yes", "yes");
  assert.equal(mails[0].text, FOLLOWUP("Acme"));
  thread = { _id: 1, key: "domain:acme.com", email: "hello@acme.com", launchId: "1" };
  process.env.FOLLOWUP_TEMPLATE = "Hi {name}!\\nBye";
  await reply("b", "yes", "yes");
  assert.equal(mails[1].text, "Hi Acme!\nBye");
});

test("any other answer goes to the owner, and a later yes still gets the email", async () => {
  assert.equal((await reply("a", "I am the CEO, not technical", "other")).result, "other");
  assert.deepEqual(mails.map((m) => m.to), ["owner@own.com"]);
  assert.equal((await reply("b", "Actually yes, go ahead", "yes")).result, "followed_up");
  assert.deepEqual(mails.map((m) => m.to), ["owner@own.com", "jo@acme.com"]);
});

test("an opt-out gets nothing, then or later", async () => {
  assert.equal((await reply("a", "Stop emailing me", "optout")).result, "optout");
  assert.equal((await reply("b", "yes", "yes")).result, "ignored");
  assert.equal(mails.length, 0);
});

test("a failed send is undone so Resend's retry sends it", async () => {
  sendFails = true;
  assert.equal((await reply("a", "yes", "yes")).status, 500);
  assert.equal(thread.stage, undefined);
  sendFails = false;
  assert.equal((await reply("a", "yes", "yes")).result, "followed_up");
  assert.equal(mails.length, 1);
});

test("a yes to the follow-up tells the owner", async () => {
  await reply("a", "yes", "yes");
  assert.equal((await reply("b", "sure, send it", "yes")).result, "yes");
  assert.match(mails[1].subject, /^\[PROSPECT\]/);
});

test("strangers and bad signatures get nothing", async () => {
  assert.equal((await reply("a", "yes", "yes", "x@other.com")).result, "unmatched");
  const res = await POST(new Request("http://x", { method: "POST", body: "{}" }));
  assert.equal(res.status, 401);
  assert.equal(mails.length, 0);
});

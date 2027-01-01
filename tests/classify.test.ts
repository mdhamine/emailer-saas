import assert from "node:assert/strict";
import { test } from "node:test";
import { newText, quickAnswer } from "../lib/classify";
import { looksLikePitchReply, repliedSubject } from "../lib/pitch";

const PITCH = "Heyy, are you the technical founder of Acme ?";

test("obvious yeses", () => {
  for (const t of ["Yes", "yes!", "Yep, that's me", "Yeah I am. What's up?", "Sure, what's this about?", "I am.", "That’s me :)", "Sí", "Oui"])
    assert.equal(quickAnswer(t), "yes", t);
});

test("noes and opt-outs, even when they start with yes", () => {
  for (const t of ["No", "Nope, sorry", "no thanks", "STOP", "Unsubscribe", "Please remove me from your list", "Yes, but I'm not interested", "Yes. Don't email me again"])
    assert.equal(quickAnswer(t), "no", t);
});

test("anything less obvious is not decided by the word rules", () => {
  for (const t of ["Yes but I left last month", "I am on vacation until Monday", "No worries, yes I am!", "I'm the CTO, what do you need?", "Who is asking?", "Yesterday we launched", "I am not the founder"])
    assert.equal(quickAnswer(t), null, t);
  assert.equal(quickAnswer(""), "unclear");
});

test("quoted pitch is removed", () => {
  assert.equal(newText(`Yes\n\nOn Thu, 1 Jan 2027 at 14:00, Sam <sam@x.com> wrote:\n> ${PITCH}`, "Acme"), "Yes");
  assert.equal(newText(`Yes\n\nOn Thu, 1 Jan 2027 at 14:00, Sam Longname\n<sam@x.com>\nwrote:\n\n> ${PITCH}`, "Acme"), "Yes");
  assert.equal(newText(`Nope\n\n-----Original Message-----\nFrom: Sam\n${PITCH}`, "Acme"), "Nope");
  assert.equal(newText(`Yep\n-- \nJo\nCEO`, "Acme"), "Yep");
  assert.equal(newText(`On Thu, 1 Jan 2027, Sam wrote:\n> ${PITCH}\n\nYes I am`, "Acme"), "Yes I am");
});

test("only replies to the pitch subject are considered", () => {
  assert.equal(repliedSubject("Re: RE: Acme inquiry"), "Acme inquiry");
  assert.ok(looksLikePitchReply("AW: Acme inquiry"));
  assert.ok(!looksLikePitchReply("Acme inquiry"));
  assert.ok(!looksLikePitchReply("Re: Your invoice"));
});

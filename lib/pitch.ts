import type { Launch } from "./producthunt";

export type Pitch = {
  fit_score: number;
  subject: string;
  body: string;
  reason: string;
};

// Replies are matched to launches by this subject (see lib/replies.ts), so build it only here.
export const pitchSubject = (name: string) => `${name} inquiry`;
export const pitchBody = (name: string) => `Heyy, are you the technical founder of ${name} ?`;

export async function writePitch(
  launch: Launch,
  _siteText: string,
): Promise<Pitch> {
  return {
    fit_score: 10, // no AI scoring, so every launch with an email passes the filter
    subject: pitchSubject(launch.name),
    body: pitchBody(launch.name),
    reason: "fixed template",
  };
}

const REPLY_PREFIX = /^\s*(re|aw|sv|antw|rv|res|ref)\s*(\[\d+\])?\s*:\s*/i;
// "Re: RE: Acme inquiry" -> "Acme inquiry". null when the subject isn't a reply at all.
export function repliedSubject(subject: string): string | null {
  let s = subject;
  while (REPLY_PREFIX.test(s)) s = s.replace(REPLY_PREFIX, "");
  return s === subject ? null : s.replace(/\s+/g, " ").trim();
}

const SUBJECT_END = pitchSubject("").trim().toLowerCase(); // "inquiry"
export const looksLikePitchReply = (subject: string) => !!repliedSubject(subject)?.toLowerCase().endsWith(SUBJECT_END);

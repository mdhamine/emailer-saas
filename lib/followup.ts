// The predefined email sent to someone who answers the first pitch with a yes.
// {name} is replaced with the name of their launch. Nothing is sent while this is empty:
// replies are still read and reported to OWNER_EMAIL, so you can check the yes/no decisions first.
export const FOLLOWUP_BODY = ``;

export function followupText(launchName: string): string {
  return FOLLOWUP_BODY.trim().replaceAll("{name}", () => launchName);
}

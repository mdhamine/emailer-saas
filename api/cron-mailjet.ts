import { runOutreach } from "../lib/run";

export async function GET(req: Request): Promise<Response> {
  return runOutreach(req, "mailjet");
}

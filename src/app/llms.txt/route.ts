import { agentGuideText } from "@/lib/agentGuide";
import { SITE_NAME, siteUrl } from "@/lib/site";

export const dynamic = "force-static";

export function GET() {
  return new Response(agentGuideText(SITE_NAME, siteUrl().origin), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

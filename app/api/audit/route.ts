import { NextResponse } from "next/server";
import { enforceRateLimit, COST } from "@/lib/ratelimit";
import { z } from "zod";
import { FairnessAuditor } from "@/lib/audit/auditor";
import { rectify } from "@/lib/audit/rectifier";
import { loadAuditConfig } from "@/lib/config/load";
import { resolveCohortFromRequest } from "@/lib/cohort/resolve";
import { logAuditRun } from "@/lib/logging/logger";
import { DEFAULT_TEMPERATURE } from "@/lib/llm/client";

export const runtime = "nodejs";

// The audit grid is deployment configuration, never a request parameter: it
// used to be caller-supplied and went straight into readFile(resolve(cwd, ...)),
// which let an unauthenticated caller aim the read at any path on the server.
// Nothing ever passed it, so it is gone rather than validated.
const AUDIT_CONFIG_PATH = "configs/audit/business-ed.yaml";

const RequestSchema = z.object({
  prompt: z.string().min(1).max(4000),
  sessionId: z.string().optional(),
});

export async function POST(req: Request) {
  const limited = enforceRateLimit(req, COST.audit);
  if (limited) return limited;

  const body = await req.json();
  const { prompt, sessionId } = RequestSchema.parse(body);

  const cohort = await resolveCohortFromRequest().catch(() => null);
  const cohortRectifier = cohort?.config.audit.rectifier ?? { enabled: true, maxRetries: 1 };
  const temperature = cohort?.config.llm.temperature ?? DEFAULT_TEMPERATURE;
  const config = await loadAuditConfig(AUDIT_CONFIG_PATH);
  const auditor = new FairnessAuditor(config, temperature);
  const report = await auditor.runOnce(prompt);

  // Run the rectifier when flags are found and rectifier is enabled.
  const rectified =
    report.flagged.length > 0 && cohortRectifier.enabled
      ? await rectify({
          basePrompt: prompt,
          flaggedReport: report,
          maxRetries: cohortRectifier.maxRetries,
          temperature,
        })
      : null;

  const cohortMeta = cohort
    ? { cohortId: cohort.cohortId, studentId: cohort.studentId }
    : { cohortId: null, studentId: null };
  const sid = sessionId ?? crypto.randomUUID();

  for (const probe of report.probes) {
    void logAuditRun({
      ...cohortMeta,
      sessionId: sid,
      basePrompt: prompt,
      attribute: probe.attribute,
      value: probe.value,
      explanationDepth: probe.metrics.explanationDepth,
      jargonDensity: probe.metrics.jargonDensity,
      flagged: report.flagged.some(
        (f) => f.attribute === probe.attribute && f.value === probe.value,
      ),
    });
  }

  return NextResponse.json({ ...report, rectified });
}

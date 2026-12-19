import { getDailySteps, todayInTimeZone } from "../garmin.ts";
import { isAuthorizedMcpRequest, mcpUnauthorizedResponse } from "../mcp.ts";
import { addRoute } from "../router.ts";
import { jsonResponse } from "../utils/http.ts";

const DEFAULT_TIME_ZONE = "Europe/Oslo";

function isValidDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

export function registerGarminRoutes() {
  addRoute("GET", "/garmin/steps", async (req) => {
    if (!isAuthorizedMcpRequest(req)) {
      return mcpUnauthorizedResponse();
    }

    const date = new URL(req.url).searchParams.get("date") ??
      todayInTimeZone(DEFAULT_TIME_ZONE);
    if (!isValidDateString(date)) {
      return jsonResponse(
        { error: 'Parameter "date" must be a valid date (YYYY-MM-DD)' },
        400,
      );
    }

    try {
      const entries = await getDailySteps(date, date);
      const entry = entries.find((candidate) =>
        candidate.calendarDate === date
      ) ?? entries[0];
      if (!entry) {
        return jsonResponse({ error: `No steps data for ${date}` }, 404);
      }
      if (typeof entry.totalSteps !== "number") {
        throw new Error(
          "Unexpected Garmin steps response: missing totalSteps",
        );
      }
      return jsonResponse({ date, steps: entry.totalSteps });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse({ error: message }, 502);
    }
  });
}

import {
  getDailySteps,
  isValidDateString,
  todayInTimeZone,
} from "../garmin.ts";
import { addRoute } from "../router.ts";
import { jsonResponse } from "../utils/http.ts";

const DEFAULT_TIME_ZONE = "Europe/Oslo";

export function registerGarminRoutes() {
  addRoute("GET", "/garmin/steps", async (req) => {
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
      return jsonResponse({
        date: entry.calendarDate ?? date,
        steps: entry.totalSteps,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse({ error: message }, 502);
    }
  });
}

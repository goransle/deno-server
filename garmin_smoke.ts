import { config } from "https://deno.land/x/dotenv@v3.2.2/mod.ts";
import {
  garminFetch,
  getGarminAccessToken,
  parseJwtExpiryMs,
} from "./garmin.ts";

// Smoke test for the Garmin Personal API auth helper.
// Usage:
//   GARMIN_API_KEY=<key> deno run -A garmin_smoke.ts [path]
// or put GARMIN_API_KEY in a local .env file (gitignored), then:
//   deno run -A garmin_smoke.ts [path]
// [path] is an optional API path from the Personal API Swagger docs,
// e.g. deno run -A garmin_smoke.ts /usersummary-service/stats/steps/daily/2026-12-19/2026-12-19
// Never prints the API key or access token.

try {
  config({ export: true });
} catch {
  console.log("No .env support");
}

const path = Deno.args[0];

try {
  const token = await getGarminAccessToken(true);
  const expiresAt = parseJwtExpiryMs(token);
  console.log("Token exchange: OK");
  console.log(`Token length: ${token.length} characters`);
  console.log(
    expiresAt !== null
      ? `Token expires: ${new Date(expiresAt).toISOString()}`
      : "Token expiry: could not parse JWT exp claim",
  );

  if (path) {
    const result = await garminFetch(path);
    const text = typeof result === "string"
      ? result
      : JSON.stringify(result, null, 2);
    console.log(`\nGET ${path}: OK`);
    console.log(
      text.length > 4000 ? `${text.slice(0, 4000)}\n... (truncated)` : text,
    );
  } else {
    console.log(
      "\nPass an API path as the first argument to test a data call, e.g.:",
    );
    console.log(
      "  deno run -A garmin_smoke.ts /usersummary-service/stats/steps/daily/2026-12-19/2026-12-19",
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  Deno.exit(1);
}

import { h } from "npm:preact@10.25.3";
import { render } from "npm:preact-render-to-string@6.5.12";
import { assertStringIncludes } from "https://deno.land/std@0.213.0/testing/asserts.ts";
import { Ferjetider } from "./ferjetider.tsx";

function futureTime(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

Deno.test("Ferjetider: renders the next departure, countdown, and adjusted time", () => {
  const startTime = futureTime(60);
  const scheduledTime = futureTime(55);
  const html = render(
    <Ferjetider
      from="vangsnes"
      to="hella"
      ferries={[{
        startTime,
        scheduledTime,
        notices: [{ text: " Extra departure " }],
      }]}
      driftsmeldinger={[]}
    />,
  );

  assertStringIncludes(html, "Next departure");
  assertStringIncludes(html, 'class="countdown"');
  assertStringIncludes(html, `data-start-time="${startTime}"`);
  assertStringIncludes(html, 'class="scheduled-time"');
  assertStringIncludes(html, 'class="next"');
  assertStringIncludes(html, "Extra departure");
});

Deno.test("Ferjetider: renders driftsmeldinger with descriptions and links", () => {
  const html = render(
    <Ferjetider
      from="vangsnes"
      to="hella"
      ferries={[]}
      driftsmeldinger={[{
        id: "situation-1",
        summary: "Road works",
        description: "Expect delays",
        infoLinks: [{ uri: "https://example.com/status", label: "Details" }],
        affectedStops: [],
        affectedLines: [],
      }]}
    />,
  );

  assertStringIncludes(html, "Driftsmeldingar");
  assertStringIncludes(html, "Road works");
  assertStringIncludes(html, "Expect delays");
  assertStringIncludes(html, 'href="https://example.com/status"');
  assertStringIncludes(html, "Details");
});

Deno.test("Ferjetider: renders the empty state without ferry data", () => {
  const html = render(
    <Ferjetider
      from="vangsnes"
      to="hella"
      ferries={[]}
      driftsmeldinger={[]}
    />,
  );

  assertStringIncludes(html, "No upcoming departures found");
});

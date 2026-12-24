import { expect, it, vi } from "vitest";
import { API_REQUESTS_PER_SECOND, createApi, pacedFetch } from "../src/api.ts";

it("posts an explicit retirement request and returns the audit result", async () => {
  const seen: { path: string; body: unknown }[] = [];
  const fakeFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = input instanceof Request ? await input.json() : JSON.parse(String(init?.body));
    seen.push({ path: url.pathname, body });
    return Response.json({
      sources: ["greenhouse:old"],
      jobs: 3,
      orphanJdHashes: ["a".repeat(64)],
      dryRun: true,
    });
  });
  const result = await createApi("https://api.test", "t", fakeFetch).retireSources(
    ["greenhouse:old"],
    true,
  );
  expect(seen).toEqual([
    {
      path: "/v1/admin/sources/retire",
      body: { sources: ["greenhouse:old"], dryRun: true },
    },
  ]);
  expect(result).toEqual({
    sources: ["greenhouse:old"],
    jobs: 3,
    orphanJdHashes: ["a".repeat(64)],
    dryRun: true,
  });
});

it("paces API requests under the zone's cost backstop (120 in 10 s per IP)", async () => {
  vi.useFakeTimers();
  try {
    const sent: number[] = [];
    const base = vi.fn<typeof fetch>(async () => {
      sent.push(Date.now());
      return new Response("ok");
    });
    const paced = pacedFetch(base);
    const all = Promise.all(Array.from({ length: 150 }, () => paced("https://api.test/x")));
    await vi.advanceTimersByTimeAsync(0);
    expect(base).toHaveBeenCalledTimes(API_REQUESTS_PER_SECOND);
    await vi.advanceTimersByTimeAsync(20_000);
    await all;
    expect(base).toHaveBeenCalledTimes(150);
    // No 10-second window holds 120 requests.
    const busiest = Math.max(
      ...sent.map((t) => sent.filter((u) => u >= t && u < t + 10_000).length),
    );
    expect(busiest).toBeLessThan(120);
  } finally {
    vi.useRealTimers();
  }
});

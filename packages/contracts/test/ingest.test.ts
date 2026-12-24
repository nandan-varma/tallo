import { describe, expect, it } from "vitest";
import { finalizeSchema } from "../src/ingest.ts";

describe("finalize schema compatibility", () => {
  it("strips progressed on the deployed API schema instead of rejecting it", () => {
    const deployed = finalizeSchema.omit({ progressed: true });
    const body = {
      seenIds: [],
      listingComplete: false,
      detailsComplete: false,
      emptyIsAuthoritative: false,
      requests: 1,
      finishedAt: 1,
      issues: [],
    };
    const parsed = deployed.parse({ ...body, progressed: true });
    expect(parsed).toMatchObject(body);
    expect("progressed" in parsed).toBe(false);
  });
});

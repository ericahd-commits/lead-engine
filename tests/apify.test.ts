import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/adapters/octoparse.js";
import { startEnrichment } from "../src/adapters/apify.js";

const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as FetchLike;
const start = (fetchImpl: FetchLike) => startEnrichment(fetchImpl, "t", { placeIds: ["ChIJabcdefghijk"], searches: [] }, 1);

describe("starting an Apify run", () => {
  it("tells a full memory apart from a spending limit", async () => {
    const error = (type: string) => ({ error: { type, message: "no" } });
    await expect(start(answer(402, error("actor-memory-limit-exceeded")))).rejects.toThrow("no memory left for another run");
    await expect(start(answer(402, error("not-enough-usage-to-run-paid-actor")))).rejects.toThrow("spending limit or balance");
  });
});

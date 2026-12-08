import { beforeEach, describe, expect, it, vi } from "vitest";
import { setTokenProvider } from "./auth";
import { apiGet, clearResponseCache } from "./client";

describe("api client response cache", () => {
  beforeEach(() => {
    clearResponseCache();
    setTokenProvider(() => Promise.resolve(null));
    vi.restoreAllMocks();
  });

  it("does not reuse cached GET responses across bearer tokens", async () => {
    let token = "user-a-token";
    setTokenProvider(() => Promise.resolve(token));
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ plan: "premium" }))
        .mockResolvedValueOnce(jsonResponse({ plan: "basic" })),
    );

    const first = await apiGet<{ plan: string }>("/api/billing/subscription", {
      cacheKey: "billing-subscription",
      retry: false,
    });
    token = "user-b-token";
    const second = await apiGet<{ plan: string }>("/api/billing/subscription", {
      cacheKey: "billing-subscription",
      retry: false,
    });

    expect(first.data?.plan).toBe("premium");
    expect(second.data?.plan).toBe("basic");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reuses cached GET responses for the same bearer token", async () => {
    setTokenProvider(() => Promise.resolve("same-user-token"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ plan: "premium" })));

    const first = await apiGet<{ plan: string }>("/api/billing/subscription", {
      cacheKey: "billing-subscription",
      retry: false,
    });
    const second = await apiGet<{ plan: string }>("/api/billing/subscription", {
      cacheKey: "billing-subscription",
      retry: false,
    });

    expect(first.data?.plan).toBe("premium");
    expect(second.data?.plan).toBe("premium");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

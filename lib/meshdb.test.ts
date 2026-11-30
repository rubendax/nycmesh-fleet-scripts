import { describe, expect, it } from "vitest";

import { type MeshDBConfig, collectPages, getAllInstalls, meshdbConfigFromEnv } from "./meshdb.ts";

const fakeMeshdb = (total: number, seen: string[]): MeshDBConfig => ({
  baseUrl: "https://db.example",
  token: "t0ken",
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${url.pathname}?${url.searchParams}`);
    expect((init?.headers as Record<string, string>).Authorization).toBe("Token t0ken");
    const page = Number(url.searchParams.get("page"));
    const size = Number(url.searchParams.get("page_size"));
    const start = (page - 1) * size;
    const results = Array.from({ length: Math.max(0, Math.min(size, total - start)) }, (_, i) => ({
      install_number: start + i,
      status: "Active",
    }));
    return new Response(
      JSON.stringify({ count: total, next: start + size < total ? "more" : null, results }),
    );
  }) as typeof fetch,
});

describe("MeshDB client", () => {
  it("collects every page, in order", async () => {
    const seen: string[] = [];
    const items = await collectPages<{ install_number: number }>(
      fakeMeshdb(1234, seen),
      "/api/v1/installs/",
      {},
      500,
    );
    expect(items.map((i) => i.install_number)).toEqual(Array.from({ length: 1234 }, (_, i) => i));
    expect(seen).toHaveLength(3);
  });

  it("filters installs by status through the lookup endpoint", async () => {
    const seen: string[] = [];
    await getAllInstalls({ status: "Active" }, fakeMeshdb(1, seen));
    expect(seen[0]).toBe("/api/v1/installs/lookup/?status=Active&page=1&page_size=500");
  });

  it("reports HTTP errors with the endpoint", async () => {
    const config: MeshDBConfig = {
      baseUrl: "https://db.example",
      token: "x",
      fetch: (async () => new Response("Invalid token.", { status: 401 })) as typeof fetch,
    };
    await expect(collectPages(config, "/api/v1/nodes/")).rejects.toThrow(
      /\/api\/v1\/nodes\/ page 1: HTTP 401 Invalid token\./,
    );
  });

  it("needs a token", () => {
    expect(() => meshdbConfigFromEnv({})).toThrow(/MESHDB_API_TOKEN/);
    expect(meshdbConfigFromEnv({ MESHDB_API_TOKEN: "a", MESHDB_BASE_URL: "https://x/" })).toEqual({
      baseUrl: "https://x",
      token: "a",
    });
  });
});

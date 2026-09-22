import { describe, expect, it, vi } from "vitest";
import { createClient } from "redis";
import { RedisStore } from "../store.js";

function createStubClient() {
  const client = createClient();
  vi.spyOn(client.ft, "search").mockResolvedValue({ total: 0, documents: [] });
  return client;
}

function doc(prefix: string, key: string, id = `store:${prefix}:${key}`) {
  return {
    id,
    value: { prefix, key, value: {}, created_at: 1, updated_at: 1 },
  };
}

describe("RedisStore namespace isolation", () => {
  it("sanitizes caller-controlled namespace queries", async () => {
    const client = createStubClient();
    await new RedisStore(client).search(["tenant", "a) | @prefix:(victim"]);
    expect(vi.mocked(client.ft.search).mock.calls[0][1]).toBe(
      "@prefix:(tenant a prefix victim)"
    );
  });

  it("returns no result for a namespace that aliases another namespace", async () => {
    const client = createStubClient();
    const store = new RedisStore(client);
    expect(await store.get(["a.b"], "k")).toBeNull();
    expect(await store.search(["a.b"])).toEqual([]);
    expect(client.ft.search).not.toHaveBeenCalled();
  });

  it("finds an exact document after colliding candidates", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search)
      .mockResolvedValueOnce({ total: 150, documents: [doc("tenant.b", "k")] })
      .mockResolvedValueOnce({ total: 150, documents: [doc("tenant.a", "k")] });
    const item = await new RedisStore(client).get(["tenant", "a"], "k");
    expect(item?.namespace).toEqual(["tenant", "a"]);
    expect(vi.mocked(client.ft.search).mock.calls[1][2]).toMatchObject({
      LIMIT: { from: 100, size: 100 },
    });
  });

  it("widens an empty token query without trusting the wider results", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search)
      .mockResolvedValueOnce({ total: 0, documents: [] })
      .mockResolvedValueOnce({
        total: 2,
        documents: [doc("other.ns", "k"), doc("tenant.a", "k")],
      });
    const items = await new RedisStore(client).search(["tenant", "a"]);
    expect(items.map((item) => item.namespace)).toEqual([["tenant", "a"]]);
    expect(vi.mocked(client.ft.search).mock.calls[1][1]).toBe("*");
  });

  it("propagates unexpected lookup failures", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockRejectedValue(new Error("connection lost"));
    const store = new RedisStore(client);
    await expect(store.get(["tenant", "a"], "k")).rejects.toThrow(
      "connection lost"
    );
    await expect(store.search(["tenant", "a"])).rejects.toThrow(
      "connection lost"
    );
    await expect(store.put(["tenant", "a"], "k", {})).rejects.toThrow(
      "connection lost"
    );
  });
});

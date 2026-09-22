import { describe, expect, it, vi } from "vitest";
import { createClient } from "redis";
import { isWithinNamespace, RedisStore } from "../store.js";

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

const VECTOR_CONFIG = {
  index: { dims: 3, embed: { embedDocuments: async () => [[1, 2, 3]] } },
} as any;

/** A client whose vector index returns `k` neighbours in the given namespace. */
function vectorClient(namespaceOf: (i: number) => string) {
  const client = createClient();
  vi.spyOn(client.ft, "search").mockImplementation((async (
    index: string,
    query: string
  ) => {
    if (index !== "store_vectors") return { total: 0, documents: [] };
    const k = Number(/KNN (\d+)/.exec(query)?.[1] ?? 10);
    return {
      total: k,
      documents: Array.from({ length: k }, (_, i) => ({
        id: `store_vectors:u${i}`,
        value: {
          prefix: namespaceOf(i),
          key: `k${i}`,
          __embedding_score: "0.1",
        },
      })),
    };
  }) as any);
  vi.spyOn(client.json, "get").mockImplementation((async (key: string) => {
    const i = Number(key.split("u")[1]);
    return {
      prefix: namespaceOf(i),
      key: `k${i}`,
      value: {},
      created_at: 1,
      updated_at: 1,
    };
  }) as any);
  return client;
}

describe("namespace boundaries", () => {
  // Every isolation guarantee in this package reduces to this predicate, and
  // the indexed query only chooses which documents it runs over. Weakening it
  // reopens the vulnerability without failing any test that goes through a
  // query, so it is pinned directly.
  it.each<[found: string, prefix: string, within: boolean]>([
    ["tenant.a", "tenant.a", true],
    ["tenant.a.notes", "tenant.a", true],
    ["tenant.a.notes.2026", "tenant.a", true],
    // A shared string prefix is not a shared namespace. This is the bug.
    ["tenant.ab", "tenant.a", false],
    ["tenant.a2", "tenant.a", false],
    // The same labels in another order, which a TEXT index cannot tell apart
    // because it stores an unordered bag of terms.
    ["a.tenant", "tenant.a", false],
    ["notes-tenant.alice", "tenant-alice.notes", false],
    // A separator that is not "." must never act as a segment boundary.
    ["tenant-a", "tenant.a", false],
    ["tenant.a-b", "tenant.a", false],
    // Matching stays case-sensitive even though the index folds case.
    ["Tenant.A", "tenant.a", false],
    // A parent is not contained by its own child.
    ["tenant", "tenant.a", false],
    // The empty prefix is the whole store.
    ["tenant.a", "", true],
    ["", "", true],
  ])("%s within %s is %s", (found, prefix, within) => {
    expect(isWithinNamespace(found, prefix)).toBe(within);
  });
});

describe("RedisStore namespace isolation", () => {
  it.each([
    // A label is taken apart only where RediSearch is known to split, so a
    // hyphen or a space still narrows -- that is what keeps a search over a
    // "tenant-<uuid>" namespace from scanning the store.
    [["tenant", "a-b"], "@prefix:(tenant a b)"],
    [["tenant", "a b"], "@prefix:(tenant a b)"],
    [["tenant", "acme_1"], "@prefix:(tenant acme_1)"],
    [["tenant", "caf\u00e9"], "@prefix:(tenant caf\u00e9)"],
    // Punctuation is query syntax and never survives into a term.
    [["tenant", "a) | @prefix:(victim"], "@prefix:(tenant a prefix victim)"],
    // A backslash escapes its neighbour, so RediSearch indexes "a\\b" as the
    // single token "ab". Neither "a" nor "b" exists to be matched, and both
    // would match a different namespace, so the label is skipped whole.
    [["tenant", "a\u005cb"], "@prefix:(tenant)"],
    [["tenant", "a\u000ab"], "@prefix:(tenant)"],
    // Nothing nameable at all still has to be a legal query.
    [["a\u005cb", "c\u005cd"], "*"],
  ])("narrows %s to %s", async (namespace, query) => {
    const client = createStubClient();
    await new RedisStore(client).search(namespace);
    expect(vi.mocked(client.ft.search).mock.calls[0][1]).toBe(query);
  });

  it("never lets a label reach the query grammar", async () => {
    // The shape is the guarantee, not any one expected string: every term is
    // drawn from characters that cannot close a clause or start a new one.
    const SAFE = /^(\*|@prefix:\([0-9A-Za-z_\u0080-\uffff]+( [0-9A-Za-z_\u0080-\uffff]+)*\))$/;
    for (const label of [
      "a) | @prefix:(x",
      "*",
      "{a}",
      'a"b',
      "a|b",
      "~a",
      "(((",
      "a\u005cb",
      " ",
      "\u00e9|\u65e5",
    ]) {
      const client = createStubClient();
      await new RedisStore(client).search(["tenant", label]);
      const query = String(vi.mocked(client.ft.search).mock.calls[0][1]);
      expect(query, `label ${JSON.stringify(label)}`).toMatch(SAFE);
    }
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
    // A lookup asks for the one document it wants, then doubles: it resumes
    // from what was actually read, not from what it asked for.
    expect(vi.mocked(client.ft.search).mock.calls[0][2]).toMatchObject({
      LIMIT: { from: 0, size: 1 },
    });
    expect(vi.mocked(client.ft.search).mock.calls[1][2]).toMatchObject({
      LIMIT: { from: 1, size: 2 },
    });
  });

  it("does not widen when the narrowing matched but nothing was ours", async () => {
    // A narrowing that matched documents cannot have skipped others, so an
    // empty namespace is answered without a second pass over the store.
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 2,
      documents: [doc("other.ns", "a"), doc("other.ns", "b")],
    });
    expect(await new RedisStore(client).search(["tenant", "missing"])).toEqual(
      []
    );
    expect(client.ft.search).toHaveBeenCalledTimes(1);
  });

  it("grows the page rather than reading a large store 100 at a time", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockImplementation((async (
      _index: string,
      _query: string,
      options: any
    ) => {
      const from = options?.LIMIT?.from ?? 0;
      const size = options?.LIMIT?.size ?? 10;
      const total = 100_000;
      return {
        total,
        documents: Array.from(
          { length: Math.max(0, Math.min(size, total - from)) },
          (_, i) => doc("other.ns", `k${from + i}`)
        ),
      };
    }) as any);
    expect(await new RedisStore(client).search(["tenant", "missing"])).toEqual(
      []
    );
    expect(
      vi.mocked(client.ft.search).mock.calls.length
    ).toBeLessThanOrEqual(110);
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

  it("refreshes the TTL of the page it returns, not of the offset", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 110,
      documents: Array.from({ length: 110 }, (_, i) =>
        doc("tenant.a", `k${i}`)
      ),
    });
    const expire = vi.spyOn(client, "expire").mockResolvedValue(true as any);
    vi.spyOn(client.json, "get").mockResolvedValue({ ttl: 60 } as any);
    const store = new RedisStore(client, {
      ttl: { defaultTTL: 60, refreshOnRead: true },
    });
    const items = await store.search(["tenant", "a"], {
      offset: 100,
      limit: 10,
      refreshTTL: true,
    });
    expect(items).toHaveLength(10);
    // Exactly the 10 returned, not the 110 that had to be read to reach
    // them. (Each refresh expires the item key and its vector key.)
    const refreshed = expire.mock.calls
      .map(([id]) => String(id))
      .filter((id) => id.startsWith("store:"));
    expect([...new Set(refreshed)]).toEqual(
      Array.from({ length: 10 }, (_, i) => `store:tenant.a:k${100 + i}`)
    );
  });

  it("never fetches a document behind a foreign neighbour", async () => {
    // The vector index carries the namespace, so a neighbour that is not
    // the caller's costs nothing: rejecting it after a json.get is what
    // turned one search into a thousand round trips.
    const client = vectorClient(() => "other.ns");
    const items = await new RedisStore(client, VECTOR_CONFIG).search(
      ["tenant", "a"],
      { query: "hello", limit: 10 }
    );
    expect(items).toEqual([]);
    expect(client.json.get).not.toHaveBeenCalled();
  });

  it("fetches only as many documents as the caller asked for", async () => {
    const client = vectorClient(() => "tenant.a");
    const items = await new RedisStore(client, VECTOR_CONFIG).search(
      ["tenant", "a"],
      { query: "hello", limit: 10 }
    );
    expect(items).toHaveLength(10);
    expect(vi.mocked(client.json.get).mock.calls.length).toBe(10);
  });

  it("looks past a neighbour's vectors rather than stopping at a round number", async () => {
    // A caller's one document can sit behind any number of a neighbour's
    // nearer ones. A retry that asks for a fixed thousand reports it absent;
    // the ceiling is whatever the server will serve.
    const client = vectorClient((i) => (i < 500 ? "other.ns" : "tenant.a"));
    const items = await new RedisStore(client, VECTOR_CONFIG).search(
      ["tenant", "a"],
      { query: "hello", limit: 1 }
    );
    const ks = vi
      .mocked(client.ft.search)
      .mock.calls.map(([, query]) => Number(/KNN (\d+)/.exec(String(query))?.[1]));
    expect(items).toHaveLength(1);
    expect(Math.max(...ks)).toBe(10000);
  });

  it("propagates unexpected failures from reads", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockRejectedValue(new Error("connection lost"));
    const store = new RedisStore(client);
    await expect(store.get(["tenant", "a"], "k")).rejects.toThrow(
      "connection lost"
    );
    await expect(store.search(["tenant", "a"])).rejects.toThrow(
      "connection lost"
    );
  });

  it("leaves put's swallowed lookup failure exactly as it was", async () => {
    // `put` has always ignored a failure while choosing which document to
    // replace, writing the new one beside the old instead. Both are the
    // caller's own namespace, so it costs integrity and not isolation, and
    // changing it is not this fix's to make.
    const client = createStubClient();
    vi.mocked(client.ft.search).mockRejectedValue(new Error("connection lost"));
    const set = vi.spyOn(client.json, "set").mockResolvedValue("OK");
    const del = vi.spyOn(client, "del").mockResolvedValue(1);

    await expect(
      new RedisStore(client).put(["tenant", "a"], "k", { v: 1 })
    ).resolves.toBeUndefined();
    expect(set).toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });
});

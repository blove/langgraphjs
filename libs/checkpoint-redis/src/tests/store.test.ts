import { describe, expect, it, vi } from "vitest";
import { createClient } from "redis";
import { isWithinNamespace, RedisStore } from "../store.js";

function createStubClient() {
  const client = createClient();
  vi.spyOn(client.ft, "search").mockResolvedValue({ total: 0, documents: [] });
  return client;
}

/** A stored document, as RediSearch returns it. */
function doc(prefix: string, key: string, id = `store:${prefix}:${key}`) {
  return {
    id,
    value: { prefix, key, value: {}, created_at: 1, updated_at: 1 },
  };
}

describe("namespace boundaries", () => {
  // Every isolation guarantee in this package reduces to this predicate. The
  // indexed query only chooses which documents it runs over; an over-broad
  // candidate set is harmless so long as these hold.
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

describe("namespace queries", () => {
  it("scopes a lookup by the prefix tokens and the exact key", async () => {
    const client = createStubClient();
    await new RedisStore(client).get(["tenant", "acme"], "k");
    expect(client.ft.search).toHaveBeenCalledWith(
      "store",
      "(@prefix:(tenant acme)) (@key:{k})",
      { LIMIT: { from: 0, size: 100 } }
    );
  });

  it("searches every namespace for an empty prefix", async () => {
    const client = createStubClient();
    await new RedisStore(client).search([]);
    expect(vi.mocked(client.ft.search).mock.calls[0][1]).toBe("*");
  });

  it("cannot be rewritten by a crafted label", async () => {
    const client = createStubClient();
    await new RedisStore(client).search(["tenant", "a) | @prefix:(victim"]);
    // Punctuation is query syntax, so it never survives into a term: the
    // label contributes words and cannot close the clause around them.
    expect(vi.mocked(client.ft.search).mock.calls[0][1]).toBe(
      "@prefix:(tenant a prefix victim)"
    );
  });

  it("reads nothing for a namespace this store could not have written", async () => {
    const client = createStubClient();
    const store = new RedisStore(client);
    // ["a.b"] flattens to what ["a","b"] holds, so resolving it is itself
    // the cross-namespace read. It finds nothing rather than raising.
    expect(await store.get(["a.b"], "k")).toBeNull();
    expect(await store.search(["a.b"])).toEqual([]);
    expect(client.ft.search).not.toHaveBeenCalled();
  });
});

describe("namespace isolation", () => {
  it("rejects a document that only shares prefix tokens", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 1,
      documents: [doc("tenant.A", "k")],
    });
    expect(await new RedisStore(client).get(["tenant", "a"], "k")).toBeNull();
  });

  it("returns the exact document rather than the first candidate", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 2,
      documents: [doc("a.tenant", "k"), doc("tenant.a", "k")],
    });
    const item = await new RedisStore(client).get(["tenant", "a"], "k");
    expect(item?.namespace).toEqual(["tenant", "a"]);
  });

  it("pages past colliding candidates to reach the exact document", async () => {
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

  it("does not delete a document from a colliding namespace", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 1,
      documents: [doc("tenant.A", "k", "store:sibling")],
    });
    const del = vi.spyOn(client, "del").mockResolvedValue(1);
    vi.spyOn(client.json, "set").mockResolvedValue("OK");
    await new RedisStore(client).put(["tenant", "a"], "k", {});
    expect(del).not.toHaveBeenCalledWith("store:sibling");
  });

  it("drops search results that only share prefix tokens", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 4,
      documents: [
        doc("tenant.acme", "a"),
        doc("tenant.acme.notes", "b"),
        doc("tenant.acme2", "c"),
        doc("acme.tenant", "d"),
      ],
    });
    const items = await new RedisStore(client).search(["tenant", "acme"]);
    expect(items.map((item) => item.namespace.join("."))).toEqual([
      "tenant.acme",
      "tenant.acme.notes",
    ]);
  });
});

describe("candidate collection", () => {
  // One helper backs both the point lookup and the non-vector search, so
  // these pin its contract rather than either caller's.

  it("stops at the first page once the caller's page is filled", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 500,
      documents: Array.from({ length: 100 }, (_, i) =>
        doc("tenant.a", `k${i}`)
      ),
    });
    const items = await new RedisStore(client).search(["tenant", "a"], {
      limit: 3,
    });
    expect(items).toHaveLength(3);
    expect(client.ft.search).toHaveBeenCalledTimes(1);
  });

  it("does not widen when the narrowed query already answered", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search).mockResolvedValue({
      total: 1,
      documents: [doc("tenant.a", "k")],
    });
    await new RedisStore(client).get(["tenant", "a"], "k");
    expect(client.ft.search).toHaveBeenCalledTimes(1);
  });

  it("asks again without the narrowing when a lookup finds nothing", async () => {
    // A term derived from a label may never have been indexed under that
    // spelling, which is indistinguishable from the document being absent.
    const client = createStubClient();
    vi.mocked(client.ft.search)
      .mockResolvedValueOnce({ total: 0, documents: [] })
      .mockResolvedValueOnce({ total: 1, documents: [doc("tenant.a", "k")] });
    const item = await new RedisStore(client).get(["tenant", "a"], "k");
    expect(item?.namespace).toEqual(["tenant", "a"]);
    expect(vi.mocked(client.ft.search).mock.calls[0][1]).toBe(
      "(@prefix:(tenant a)) (@key:{k})"
    );
    expect(vi.mocked(client.ft.search).mock.calls[1][1]).toBe("@key:{k}");
  });

  it("asks again without the narrowing when a search finds nothing", async () => {
    const client = createStubClient();
    vi.mocked(client.ft.search)
      .mockResolvedValueOnce({ total: 0, documents: [] })
      .mockResolvedValueOnce({ total: 1, documents: [doc("tenant.a", "k")] });
    const items = await new RedisStore(client).search(["tenant", "a"]);
    expect(items.map((item) => item.key)).toEqual(["k"]);
    expect(vi.mocked(client.ft.search).mock.calls[1][1]).toBe("*");
  });

  it("widening still confirms the namespace", async () => {
    // Dropping the narrowing must not drop the check it exists alongside.
    const client = createStubClient();
    vi.mocked(client.ft.search)
      .mockResolvedValueOnce({ total: 0, documents: [] })
      .mockResolvedValueOnce({
        total: 2,
        documents: [doc("other.ns", "k"), doc("tenant.a", "k")],
      });
    const items = await new RedisStore(client).search(["tenant", "a"]);
    expect(items.map((item) => item.namespace.join("."))).toEqual(["tenant.a"]);
  });
});

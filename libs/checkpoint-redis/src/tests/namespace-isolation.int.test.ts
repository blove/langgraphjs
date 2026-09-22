import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SchemaFieldTypes, VectorAlgorithms } from "redis";
import { RedisStore } from "../store.js";
import { createRedisContainer } from "./redis-container.js";

let container: Awaited<ReturnType<typeof createRedisContainer>>;
let store: RedisStore;

const namespaces = [
  ["tenant", "a"],
  ["tenant", "a", "notes"],
  ["tenant", "ab"],
  ["a", "tenant"],
  ["tenant", "A"],
  ["tenant", "a-b"],
  ["tenant", "a) | @prefix:(victim"],
];

beforeAll(async () => {
  container = await createRedisContainer();
  store = new RedisStore(container.client, {
    index: {
      dims: 2,
      embed: {
        embedDocuments: async (texts: string[]) =>
          texts.map((text) => [1, Number(text) / 1000 || 0]),
        embedQuery: async () => [1, 0],
      },
    },
  });

  await container.client.ft.create(
    "store",
    {
      "$.prefix": { type: SchemaFieldTypes.TEXT, AS: "prefix" },
      "$.key": { type: SchemaFieldTypes.TAG, AS: "key" },
      "$.created_at": { type: SchemaFieldTypes.NUMERIC, AS: "created_at" },
      "$.updated_at": { type: SchemaFieldTypes.NUMERIC, AS: "updated_at" },
    },
    { ON: "JSON", PREFIX: "store:" }
  );
  await container.client.ft.create(
    "store_vectors",
    {
      "$.prefix": { type: SchemaFieldTypes.TEXT, AS: "prefix" },
      "$.key": { type: SchemaFieldTypes.TAG, AS: "key" },
      "$.embedding": {
        type: SchemaFieldTypes.VECTOR,
        AS: "embedding",
        ALGORITHM: VectorAlgorithms.FLAT,
        TYPE: "FLOAT32",
        DIM: 2,
        DISTANCE_METRIC: "COSINE",
      },
    },
    { ON: "JSON", PREFIX: "store_vectors:" }
  );
  await container.client.json.set("store:legacy", "$", {
    prefix: "upgrade.legacy",
    key: "legacy",
    value: {},
    created_at: 1,
    updated_at: 1,
  });
  await store.setup();

  await vi.waitFor(
    async () => {
      const info = await container.client.sendCommand(["FT.INFO", "store"]);
      expect(
        Array.isArray(info) && Number(info[info.indexOf("indexing") + 1])
      ).toBe(0);
    },
    { timeout: 30000 }
  );

  for (let i = 0; i < namespaces.length; i++) {
    await store.put(namespaces[i], `key${i}`, { text: "hello" });
  }
});

afterAll(async () => {
  await container?.cleanup();
});

it.each([false, true])("isolates namespace segments with vector=%s", async (vector) => {
  for (let i = 0; i < namespaces.length; i++) {
    const namespace = namespaces[i];
    const key = `key${i}`;
    expect((await store.get(namespace, key))?.key).toBe(key);
    const items = await store.search(namespace, {
      limit: 100,
      query: vector ? "hello" : undefined,
    });
    expect(items.length).toBeGreaterThan(0);
    expect(
      items.every((item) =>
        namespace.every((part, index) => item.namespace[index] === part)
      )
    ).toBe(true);
  }

  expect(
    await store.search(["tenant", "a"], {
      limit: 100,
      query: vector ? "hello" : undefined,
    })
  ).toHaveLength(2);
});

it("isolates exact updates and deletes with colliding keys", async () => {
  for (const namespace of [
    ["scope", "one"],
    ["one", "scope"],
    ["scope", "one", "child"],
  ]) {
    await store.put(namespace, "same", { namespace });
  }
  await store.put(["scope", "one"], "same", { updated: true });
  expect((await store.get(["one", "scope"], "same"))?.value).toEqual({
    namespace: ["one", "scope"],
  });
  await store.delete(["scope", "one"], "same");
  expect(await store.get(["scope", "one"], "same")).toBeNull();
  expect(await store.get(["one", "scope"], "same")).not.toBeNull();
  expect(await store.get(["scope", "one", "child"], "same")).not.toBeNull();
});

it("reads documents written by an older client without rewriting them", async () => {
  expect((await store.get(["upgrade", "legacy"], "legacy"))?.namespace).toEqual([
    "upgrade",
    "legacy",
  ]);
  expect(await container.client.json.get("store:legacy")).toEqual({
    prefix: "upgrade.legacy",
    key: "legacy",
    value: {},
    created_at: 1,
    updated_at: 1,
  });
});

it("finds a namespace whose every label is a RediSearch stopword", async () => {
  // "a" and "is" are default stopwords, so the narrowed query matches
  // nothing at all. An empty result must not be read as an empty namespace.
  await store.put(["a", "is"], "stop", { v: 1 });
  expect((await store.get(["a", "is"], "stop"))?.value).toEqual({ v: 1 });
  expect((await store.search(["a", "is"])).map((i) => i.key)).toEqual(["stop"]);
});

it("does not fetch the document behind a foreign neighbour", async () => {
  // Against real Redis: every vector belongs to another namespace, so the
  // search must answer from the neighbours' own metadata without reading a
  // single document. Fetching first and rejecting after is what turned one
  // search into a thousand round trips.
  const reads = vi.spyOn(container.client.json, "get");
  const items = await store.search(["absent", "namespace"], {
    query: "hello",
    limit: 10,
  });
  const fetched = reads.mock.calls.filter(([key]) =>
    String(key).startsWith("store:")
  );
  reads.mockRestore();

  expect(items).toEqual([]);
  expect(fetched).toEqual([]);
});

it("fetches no more documents than the caller asked for", async () => {
  const reads = vi.spyOn(container.client.json, "get");
  const items = await store.search(["tenant", "a"], {
    query: "hello",
    limit: 1,
  });
  const fetched = reads.mock.calls.filter(([key]) =>
    String(key).startsWith("store:")
  );
  reads.mockRestore();

  expect(items).toHaveLength(1);
  expect(items[0].namespace[0]).toBe("tenant");
  expect(fetched.length).toBeLessThanOrEqual(2);
});

it("confirms an empty namespace without a second pass over the store", async () => {
  // Both terms are indexed -- "tenant.a.notes" carries them -- so the
  // narrowing matches, yet nothing lives under "tenant.notes" itself. That
  // is a final answer, not a miss, and must not be re-asked against "*".
  const searches = vi.spyOn(container.client.ft, "search");
  const items = await store.search(["tenant", "notes"], { limit: 10 });
  const queries = searches.mock.calls.map(([, query]) => String(query));
  searches.mockRestore();

  expect(items).toEqual([]);
  expect(queries).toContain("@prefix:(tenant notes)");
  expect(queries).not.toContain("*");
});

it("refreshes the TTL of the page returned, not of the offset", async () => {
  const ttlStore = new RedisStore(container.client, {
    ttl: { defaultTTL: 10, refreshOnRead: true },
  });
  for (let i = 0; i < 6; i++)
    await ttlStore.put(["ttl", "scope"], `k${i}`, { i });
  // Clear every expiry, then read past an offset.
  const keys = await container.client.keys("store:*");
  for (const key of keys) await container.client.persist(key);

  const page = await ttlStore.search(["ttl", "scope"], {
    offset: 4,
    limit: 2,
    refreshTTL: true,
  });
  expect(page).toHaveLength(2);

  let withTTL = 0;
  for (const key of await container.client.keys("store:*"))
    if ((await container.client.ttl(key)) > 0) withTTL += 1;
  // Exactly the two handed back, not the four skipped to reach them.
  expect(withTTL).toBe(2);
});

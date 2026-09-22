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

it("adds the exact namespace field without rewriting existing documents", async () => {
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

it("falls back safely when setup cannot alter an existing index", async () => {
  const alter = vi
    .spyOn(container.client.ft, "alter")
    .mockRejectedValue(new Error("NOPERM cannot run FT.ALTER"));
  const fallbackStore = new RedisStore(container.client);
  await fallbackStore.setup();
  alter.mockRestore();

  expect((await fallbackStore.get(["tenant", "a"], "key0"))?.namespace).toEqual([
    "tenant",
    "a",
  ]);
  expect(await fallbackStore.get(["tenant", "a"], "key2")).toBeNull();
});

it("propagates unexpected setup failures", async () => {
  const alter = vi
    .spyOn(container.client.ft, "alter")
    .mockRejectedValue(new Error("connection lost"));
  await expect(new RedisStore(container.client).setup()).rejects.toThrow(
    "connection lost"
  );
  alter.mockRestore();
});

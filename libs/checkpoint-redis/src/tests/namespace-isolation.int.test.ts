import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SchemaFieldTypes, VectorAlgorithms } from "redis";
import {
  RedisStore,
  SPLITS_A_TOKEN,
  termsAreKnowable,
} from "../store.js";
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

// Labels a caller can legitimately write that also happen to be RediSearch
// syntax, whitespace, or tokenizer edge cases. Most reduce to the same terms
// -- "a b", "a|b", "a\\b", "a(b)" and "a\nb" all tokenize to a and b -- so
// the narrowed query cannot tell them apart and only verification can.
const hostileLabels = [
  "a b",
  " a",
  "a\t",
  "a\\b",
  "a|b",
  "{a}",
  "a\nb",
  "a(b)",
  '"a"',
  "*",
  "café",
  "~a",
];

it("keeps namespaces apart when their labels collide on every term", async () => {
  for (const [i, label] of hostileLabels.entries())
    await store.put(["hostile", label], `k${i}`, { label });

  for (const [i, label] of hostileLabels.entries()) {
    const namespace = ["hostile", label];
    expect((await store.get(namespace, `k${i}`))?.value).toEqual({ label });
    // Every other hostile label is a candidate for this query; exactly one
    // document may come back, and it must be this one.
    const items = await store.search(namespace, { limit: 100 });
    expect(items.map((item) => item.value)).toEqual([{ label }]);
    expect(items[0].namespace).toEqual(namespace);
  }

  // "*" is a label, not a wildcard.
  expect(await store.search(["hostile", "*"], { limit: 100 })).toHaveLength(1);
});

it("treats the empty key as a key, not as a missing one", async () => {
  await store.put(["emptykey", "scope"], "", { which: "empty" });
  await store.put(["emptykey", "other"], "", { which: "other" });

  expect((await store.get(["emptykey", "scope"], ""))?.value).toEqual({
    which: "empty",
  });
  expect((await store.get(["emptykey", "other"], ""))?.value).toEqual({
    which: "other",
  });
  expect(await store.get(["emptykey", "absent"], "")).toBeNull();
});

it("verifies every page when candidates outnumber one page", async () => {
  // Same two labels in both orders: the narrowed query is an unordered AND,
  // so all 300 match it and only verification separates them. 150 exceeds a
  // single page, so this also exercises resuming across page boundaries.
  const plain = new RedisStore(container.client);
  for (let i = 0; i < 150; i++) {
    await plain.put(["big", "ns"], `mine${i}`, { i });
    await plain.put(["ns", "big"], `theirs${i}`, { i });
  }
  await vi.waitFor(
    async () => {
      const info = await container.client.sendCommand(["FT.INFO", "store"]);
      expect(
        Array.isArray(info) && Number(info[info.indexOf("indexing") + 1])
      ).toBe(0);
    },
    { timeout: 30000 }
  );

  const items = await plain.search(["big", "ns"], { limit: 500 });
  expect(items).toHaveLength(150);
  expect(items.every((item) => item.key.startsWith("mine"))).toBe(true);

  // And the page boundary itself: reading in slices must not drop or repeat.
  const keys = new Set<string>();
  for (let offset = 0; offset < 150; offset += 40)
    for (const item of await plain.search(["big", "ns"], { offset, limit: 40 }))
      keys.add(item.key);
  expect(keys.size).toBe(150);
});

it("agrees with a plain string comparison on random hostile namespaces", async () => {
  // Hand-picked edge cases only cover what was thought of. This generates
  // namespaces from a pool built to break the tokenizer, then checks every
  // read against the definition of containment rather than against a fixture.
  //
  // It does not reach the widening retry: every namespace here is scoped
  // under "fz" so the generated set is a closed world to compare against,
  // and that label alone keeps the narrowed query matching something. The
  // all-stopword case that needs widening has its own test above.
  // mulberry32: a linear congruential generator's low bits cycle far too
  // fast for `% n`, which collapsed an earlier draft to 33 distinct
  // namespaces out of 400 draws.
  let seed = 0x5eed;
  const rnd = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n) | 0;
  };
  const pool = [
    ..."abzAZ09_",
    "a",
    "is",
    "the",
    " ",
    "\t",
    "\\",
    "|",
    "{",
    "}",
    "(",
    ")",
    '"',
    "'",
    "*",
    "~",
    "-",
    ":",
    "\n",
    "é",
    "日",
    "@",
    "%",
    "$",
  ];
  const label = () =>
    Array.from({ length: 1 + rnd(4) }, () => pool[rnd(pool.length)]).join("");

  const fuzz = new RedisStore(container.client);
  const made = new Set<string>();
  const namespaces: string[][] = [];
  for (let i = 0; i < 400; i++) {
    const ns = ["fz", ...Array.from({ length: 1 + rnd(2) }, label)];
    // `put` rejects a label containing "." or one that is empty, and the
    // flattened prefix must stay unique for the comparison to be meaningful.
    if (ns.some((l) => l.includes(".") || l === "")) continue;
    const flat = ns.join(".");
    if (made.has(flat)) continue;
    made.add(flat);
    namespaces.push(ns);
    await fuzz.put(ns, "k", { flat });
  }
  expect(namespaces.length).toBeGreaterThan(80);

  for (const ns of namespaces) {
    const flat = ns.join(".");
    // The definition, written out: equal, or nested one segment deeper.
    const expected = namespaces
      .map((n) => n.join("."))
      .filter((n) => n === flat || n.startsWith(`${flat}.`))
      .sort();

    expect((await fuzz.get(ns, "k"))?.value).toEqual({ flat });
    const got = (await fuzz.search(ns, { limit: 200 }))
      .map((item) => item.namespace.join("."))
      .sort();
    expect(got, `search(${JSON.stringify(ns)})`).toEqual(expected);
  }
});

it("derives terms only for characters RediSearch actually splits on", async () => {
  // The narrowing assumes it can predict what the index stored for a label.
  // That assumption is only as good as this classification, so measure it
  // against the engine rather than trusting a documented list: a character
  // that neither stays inside a token nor splits one -- a backslash escapes
  // its neighbour, a newline is swallowed -- would silently break it.
  const chars: string[] = [];
  for (let c = 32; c < 127; c += 1) chars.push(String.fromCharCode(c));
  chars.push("\t", "\n", "\r", "é", "日");

  await container.client.sendCommand([
    "FT.CREATE",
    "charprobe",
    "ON",
    "JSON",
    "PREFIX",
    "1",
    "cp:",
    "SCHEMA",
    "$.s",
    "AS",
    "s",
    "TEXT",
  ]);
  const keyOf = new Map<string, string>();
  for (const [i, ch] of chars.entries()) {
    const key = `cp:${i}`;
    keyOf.set(ch, key);
    await container.client.json.set(key, "$", { s: `zaa${ch}bbz` });
  }
  await vi.waitFor(
    async () => {
      const info = await container.client.sendCommand([
        "FT.INFO",
        "charprobe",
      ]);
      expect(
        Array.isArray(info) && Number(info[info.indexOf("indexing") + 1])
      ).toBe(0);
    },
    { timeout: 30000 }
  );

  const found = await container.client.ft.search("charprobe", "@s:(zaa bbz)", {
    LIMIT: { from: 0, size: 300 },
  });
  const splits = new Set(found.documents.map((d) => d.id));

  for (const ch of chars) {
    const reallySplits = splits.has(keyOf.get(ch)!);
    const label = JSON.stringify(ch);
    // Checked against what the store actually believes, not a second copy
    // of it: a character it treats as a separator has to split, and one it
    // refuses to reason about has to be a character that does not.
    if (SPLITS_A_TOKEN.includes(ch)) {
      expect(reallySplits, `${label} is relied on to split`).toBe(true);
    } else {
      expect(reallySplits, `${label} is assumed not to split`).toBe(false);
      expect(
        termsAreKnowable(`aa${ch}bb`),
        `${label} inside a label is ${
          termsAreKnowable(`aa${ch}bb`) ? "used" : "skipped"
        }`
      ).toBe(/[0-9A-Za-z_\u0080-\uffff]/.test(ch));
    }
  }
});

it("does not scan the store when a real term simply matched nothing", async () => {
  // The narrowed query names a term the index has never seen, so it matches
  // nothing -- but it was a real query, not one stopwords emptied out, and
  // the engine says so. Widening here would scan every document to confirm
  // an answer already known.
  const searches = vi.spyOn(container.client.ft, "search");
  const items = await store.search(["tenant", "zzznosuchlabel"], { limit: 10 });
  const queries = searches.mock.calls.map(([, query]) => String(query));
  searches.mockRestore();

  expect(items).toEqual([]);
  expect(queries).toContain("@prefix:(tenant zzznosuchlabel)");
  expect(queries).not.toContain("*");
});

it("does not let a listing filter alias a namespace it is not", async () => {
  // The filter is compared segment by segment. Flattening it first would let
  // ["tenant.a"] resolve what ["tenant","a"] holds -- the same collision the
  // reads were fixed for.
  const plain = new RedisStore(container.client);
  await plain.put(["alias", "one"], "k", {});
  const listed = async (o: Parameters<typeof plain.listNamespaces>[0]) =>
    (await plain.listNamespaces({ ...o, limit: 500 }))
      .map((n) => n.join("."))
      .filter((n) => n.startsWith("alias"));

  expect(await listed({ prefix: ["alias", "one"] })).toEqual(["alias.one"]);
  expect(await listed({ prefix: ["alias.one"] })).toEqual([]);
  expect(await listed({ prefix: [""] })).toEqual([]);
  expect(await listed({ suffix: ["one.alias"] })).toEqual([]);
  expect(await listed({ suffix: ["one"] })).toEqual(["alias.one"]);
});

it("finds a namespace whose label escapes the separator after it", async () => {
  // A label that is a lone backslash escapes the "." joining it to the next
  // label, so "fz.\\.Z" is indexed as the tokens "fz" and ".Z" -- the term
  // "Z" is never stored. Skipping only that label is not enough: the damage
  // is to the labels after it, so term derivation has to stop there.
  const escaping = [
    ["esc", "BS", "Z"],
    ["esc", "aBS", "tail"],
    ["esc", "BS"],
    ["esc", "keep", "BS", "gone"],
  ].map((labels) => labels.map((l) => l.replace(/BS/g, "\\")));

  for (const [i, namespace] of escaping.entries())
    await store.put(namespace, `esc${i}`, { at: i });

  for (const [i, namespace] of escaping.entries()) {
    expect(
      (await store.get(namespace, `esc${i}`))?.value,
      `get ${JSON.stringify(namespace)}`
    ).toEqual({ at: i });
    // Descendants count: "esc.\\.Z" really is nested under "esc.\\".
    const flat = namespace.join(".");
    const expected = escaping
      .map((n, at) => ({ flat: n.join("."), at }))
      .filter((n) => n.flat === flat || n.flat.startsWith(`${flat}.`))
      .map((n) => ({ at: n.at }));
    expect(
      (await store.search(namespace, { limit: 50 })).map((item) => item.value),
      `search ${JSON.stringify(namespace)}`
    ).toEqual(expect.arrayContaining(expected));
    expect(
      (await store.search(namespace, { limit: 50 })).length,
      `search ${JSON.stringify(namespace)} returned extras`
    ).toBe(expected.length);
  }
});

it("uses the exact namespace tag once setup has added it", async () => {
  // Without this the whole path could be dead code and every other test
  // would still pass, because the fallback answers correctly.
  const searches = vi.spyOn(container.client.ft, "search");
  await store.get(["tenant", "a"], "key0");
  const queries = searches.mock.calls.map(([, query]) => String(query));
  searches.mockRestore();

  expect(queries[0]).toContain("@prefix_exact:{");
  expect(queries[0]).not.toContain("@prefix:(");
  // One lookup, not a lookup plus a fallback.
  expect(queries).toHaveLength(1);
});

it("reads through the older query path when setup was never called", async () => {
  // A consumer that upgrades without pinning, and never calls setup(), must
  // behave exactly as it did before: the flag starts false and stays false.
  const neverSetUp = new RedisStore(container.client);
  const searches = vi.spyOn(container.client.ft, "search");
  const item = await neverSetUp.get(["tenant", "a"], "key0");
  const queries = searches.mock.calls.map(([, query]) => String(query));
  searches.mockRestore();

  expect(item?.key).toBe("key0");
  expect(queries.every((q) => !q.includes("@prefix_exact:{"))).toBe(true);
});

it("keeps working when the field disappears after setup found it", async () => {
  // RediSearch answers an unknown field by dropping that clause, not by
  // erroring, so "(@prefix_exact:{ns}) (@key:{k})" quietly becomes
  // "@key:{k}" and verification still picks the right document. With no key
  // to carry it, though, the query reduces to nothing at all and returns no
  // results -- so an empty answer from the exact tag is never conclusive,
  // and this is the case that proves the fallback is load-bearing.
  const store2 = new RedisStore(container.client);
  await store2.setup();
  await store2.put(["vanish", "scope"], "", { v: 1 });
  await store2.put(["vanish", "scope"], "withkey", { v: 2 });

  await container.client.sendCommand(["FT.DROPINDEX", "store"]);
  await container.client.sendCommand([
    "FT.CREATE", "store", "ON", "JSON", "PREFIX", "1", "store:",
    "SCHEMA",
    "$.prefix", "AS", "prefix", "TEXT",
    "$.key", "AS", "key", "TAG",
    "$.created_at", "AS", "created_at", "NUMERIC",
    "$.updated_at", "AS", "updated_at", "NUMERIC",
  ]);
  await vi.waitFor(
    async () => {
      const info = await container.client.sendCommand(["FT.INFO", "store"]);
      expect(JSON.stringify(info).includes("prefix_exact")).toBe(false);
      expect(
        Array.isArray(info) && Number(info[info.indexOf("indexing") + 1])
      ).toBe(0);
    },
    { timeout: 30000 }
  );

  // store2 still believes the tag is queryable. The answer must not depend
  // on that being true -- for either shape of key.
  expect((await store2.get(["vanish", "scope"], ""))?.value).toEqual({ v: 1 });
  expect((await store2.get(["vanish", "scope"], "withkey"))?.value).toEqual({
    v: 2,
  });

  await store2.setup();
});

it("falls back when the server refuses FT.ALTER", async () => {
  const alter = vi
    .spyOn(container.client.ft, "alter")
    .mockRejectedValue(new Error("NOPERM this user has no permissions"));
  const refused = new RedisStore(container.client);
  await expect(refused.setup()).resolves.toBeUndefined();
  alter.mockRestore();

  await refused.put(["noperm", "scope"], "k", { v: 2 });
  const searches = vi.spyOn(container.client.ft, "search");
  expect((await refused.get(["noperm", "scope"], "k"))?.value).toEqual({ v: 2 });
  const queries = searches.mock.calls.map(([, query]) => String(query));
  searches.mockRestore();
  // A refused ALTER must leave the store on the older path, not merely
  // produce right answers by way of a query it should not be making.
  expect(queries.every((q) => !q.includes("@prefix_exact:{"))).toBe(true);
});

import { createClient, createCluster } from "redis";

/** A conventional Redis connection. */
export type RedisClientConnection = ReturnType<typeof createClient>;

/** A clustered Redis connection. */
export type RedisClusterConnection = ReturnType<typeof createCluster>;

/** A Redis connection, clustered or conventional. */
export type RedisConnection = RedisClientConnection | RedisClusterConnection;
import { v4 as uuidv4 } from "@langchain/core/utils/uuid";
import {
  type GetOperation,
  InvalidNamespaceError,
  type ListNamespacesOperation,
  type Operation,
  type PutOperation,
  type SearchOperation,
} from "@langchain/langgraph-checkpoint";

import { escapeRediSearchTagValue } from "./utils.js";

// Type guard functions for operations
export function isPutOperation(op: Operation): op is PutOperation {
  return "value" in op && "namespace" in op && "key" in op;
}

export function isGetOperation(op: Operation): op is GetOperation {
  return (
    "namespace" in op &&
    "key" in op &&
    !("value" in op) &&
    !("namespacePrefix" in op) &&
    !("matchConditions" in op)
  );
}

export function isSearchOperation(op: Operation): op is SearchOperation {
  return "namespacePrefix" in op;
}

export function isListNamespacesOperation(
  op: Operation
): op is ListNamespacesOperation {
  return "matchConditions" in op;
}

// Filter types for advanced search operations
export interface FilterOperators {
  $eq?: any;
  $ne?: any;
  $gt?: number;
  $gte?: number;
  $lt?: number;
  $lte?: number;
  $in?: any[];
  $nin?: any[];
  $exists?: boolean;
}

export type FilterValue = any | FilterOperators;
export type Filter = Record<string, FilterValue>;

/**
 * Internal class for evaluating filters against documents.
 * Supports MongoDB-style query operators.
 */
class FilterBuilder {
  /**
   * Evaluates if a document matches the given filter criteria.
   * Supports advanced operators like $gt, $lt, $in, etc.
   */
  static matchesFilter(doc: Record<string, any>, filter: Filter): boolean {
    for (const [key, filterValue] of Object.entries(filter)) {
      if (!this.matchesFieldFilter(doc, key, filterValue)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Builds a Redis Search query string from filter criteria.
   * Note: This is limited by RediSearch capabilities and may not support all operators.
   */
  static buildRedisSearchQuery(
    filter: Filter,
    prefix?: string
  ): { query: string; useClientFilter: boolean } {
    const queryParts: string[] = [];
    let useClientFilter = false;

    // Add prefix filter if provided
    if (prefix) {
      const tokens = prefix.split(/[.-]/).filter((t) => t.length > 0);
      if (tokens.length > 0) {
        queryParts.push(`@prefix:(${tokens.join(" ")})`);
      }
    }

    // Check if we have complex operators that require client-side filtering
    for (const [_key, value] of Object.entries(filter)) {
      if (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).some((k) => k.startsWith("$"))
      ) {
        // Complex operators require client-side filtering
        useClientFilter = true;
        break;
      }
    }

    // If no prefix, at least search all documents
    if (queryParts.length === 0) {
      queryParts.push("*");
    }

    return {
      query: queryParts.join(" "),
      useClientFilter,
    };
  }

  private static matchesFieldFilter(
    doc: Record<string, any>,
    key: string,
    filterValue: FilterValue
  ): boolean {
    // Handle nested keys (e.g., "user.name")
    const actualValue = this.getNestedValue(doc, key);

    // Check if it's an operator object
    if (
      typeof filterValue === "object" &&
      filterValue !== null &&
      !Array.isArray(filterValue) &&
      Object.keys(filterValue).some((k) => k.startsWith("$"))
    ) {
      // Handle operator object
      return this.matchesOperators(actualValue, filterValue as FilterOperators);
    } else {
      // Simple equality check
      return this.isEqual(actualValue, filterValue);
    }
  }

  private static matchesOperators(
    actualValue: any,
    operators: FilterOperators
  ): boolean {
    for (const [operator, operatorValue] of Object.entries(operators)) {
      if (!this.matchesOperator(actualValue, operator, operatorValue)) {
        return false;
      }
    }
    return true;
  }

  private static matchesOperator(
    actualValue: any,
    operator: string,
    operatorValue: any
  ): boolean {
    switch (operator) {
      case "$eq":
        return this.isEqual(actualValue, operatorValue);

      case "$ne":
        return !this.isEqual(actualValue, operatorValue);

      case "$gt":
        return (
          actualValue !== undefined &&
          actualValue !== null &&
          Number(actualValue) > Number(operatorValue)
        );

      case "$gte":
        return (
          actualValue !== undefined &&
          actualValue !== null &&
          Number(actualValue) >= Number(operatorValue)
        );

      case "$lt":
        return (
          actualValue !== undefined &&
          actualValue !== null &&
          Number(actualValue) < Number(operatorValue)
        );

      case "$lte":
        return (
          actualValue !== undefined &&
          actualValue !== null &&
          Number(actualValue) <= Number(operatorValue)
        );

      case "$in":
        if (!Array.isArray(operatorValue)) return false;
        return operatorValue.some((val) => this.isEqual(actualValue, val));

      case "$nin":
        if (!Array.isArray(operatorValue)) return false;
        return !operatorValue.some((val) => this.isEqual(actualValue, val));

      case "$exists": {
        const exists = actualValue !== undefined;
        return operatorValue ? exists : !exists;
      }

      default:
        // Unknown operator, return false for safety
        return false;
    }
  }

  private static isEqual(a: any, b: any): boolean {
    // Handle null and undefined
    if (a === b) return true;
    if (a === null || b === null) return false;
    if (a === undefined || b === undefined) return false;

    // Handle arrays
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      return a.every((val, idx) => this.isEqual(val, b[idx]));
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      // Check if non-array value exists in array
      const arr = Array.isArray(a) ? a : b;
      const val = Array.isArray(a) ? b : a;
      return arr.includes(val);
    }

    // Handle objects
    if (typeof a === "object" && typeof b === "object") {
      const aKeys = Object.keys(a);
      const bKeys = Object.keys(b);
      if (aKeys.length !== bKeys.length) return false;
      return aKeys.every((key) => this.isEqual(a[key], b[key]));
    }

    // Primitive comparison (with type coercion for numbers)
    return a == b;
  }

  private static getNestedValue(obj: any, path: string): any {
    const keys = path.split(".");
    let current = obj;

    for (const key of keys) {
      if (current === null || current === undefined) {
        return undefined;
      }
      current = current[key];
    }

    return current;
  }
}

export interface Item {
  value: any;
  key: string;
  namespace: string[];
  created_at: Date;
  updated_at: Date;
}

export interface SearchItem extends Item {
  score?: number;
}

interface StoreDocument {
  key: string;
  prefix: string;
  value: any;
  created_at: number;
  updated_at: number;
}

interface VectorDocument {
  prefix: string;
  key: string;
  field_name: string;
  embedding: number[];
  created_at: number;
  updated_at: number;
}

export interface IndexConfig {
  dims: number;
  embed?: any;
  distanceType?: "cosine" | "l2" | "ip"; // cosine, L2 (Euclidean), inner product
  fields?: string[];
  vectorStorageType?: string;
  similarityThreshold?: number; // Minimum similarity score for results
}

export interface TTLConfig {
  defaultTTL?: number;
  refreshOnRead?: boolean;
}

export interface StoreConfig {
  index?: IndexConfig;
  ttl?: TTLConfig;
}

const REDIS_KEY_SEPARATOR = ":";
const STORE_PREFIX = "store";
const STORE_VECTOR_PREFIX = "store_vectors";

/**
 * A case-sensitive TAG view of the namespace, added to the index by
 * `setup()`. It names a namespace outright, so a point lookup does not have
 * to guess at how RediSearch tokenised it.
 */
const EXACT_NAMESPACE_FIELD = "prefix_exact";

const SCHEMAS = [
  {
    index: "store",
    prefix: STORE_PREFIX + REDIS_KEY_SEPARATOR,
    schema: {
      "$.prefix": { type: "TEXT", AS: "prefix" },
      "$.key": { type: "TAG", AS: "key" },
      "$.created_at": { type: "NUMERIC", AS: "created_at" },
      "$.updated_at": { type: "NUMERIC", AS: "updated_at" },
    },
  },
  {
    index: "store_vectors",
    prefix: STORE_VECTOR_PREFIX + REDIS_KEY_SEPARATOR,
    schema: {
      "$.prefix": { type: "TEXT", AS: "prefix" },
      "$.key": { type: "TAG", AS: "key" },
      "$.field_name": { type: "TAG", AS: "field_name" },
      "$.embedding": { type: "VECTOR", AS: "embedding" },
      "$.created_at": { type: "NUMERIC", AS: "created_at" },
      "$.updated_at": { type: "NUMERIC", AS: "updated_at" },
    },
  },
];

/**
 * Most documents read in one page while looking for the caller's namespace.
 *
 * A page starts at what the caller asked for and doubles up to this, so a
 * namespace the query narrows well is answered in a single small read, while
 * one it narrows poorly costs a round trip per thousand documents rather
 * than per ten.
 */
const CANDIDATE_PAGE_MAX = 1000;

/**
 * Neighbours a vector search asks for when it has to look past the ones that
 * turned out to belong to somebody else. RediSearch refuses a `k` above
 * `MAXSEARCHRESULTS`, whose default this matches; a smaller ceiling is what
 * lets a thousand of a neighbour's vectors hide one of the caller's.
 */
const KNN_CEILING = 10000;

/**
 * How RediSearch breaks a stored value into the tokens it indexes: it keeps
 * letters, digits, `_` and everything non-ASCII inside a token, and splits on
 * the punctuation and whitespace listed here.
 *
 * Measured against the engine, not taken from documentation -- the
 * integration test "derives terms only for characters RediSearch actually
 * splits on" re-derives all three groups on every run.
 */
const STAYS_INSIDE_A_TOKEN = /[0-9A-Za-z_\u0080-\uffff]/;
const BETWEEN_TOKENS = /[^0-9A-Za-z_\u0080-\uffff]+/;
export const SPLITS_A_TOKEN = " \t!\"#$%&'()*+,-./:;<=>?@[]^`{|}~";

/**
 * Whether the terms a label contributes can be worked out at all.
 *
 * A character that neither stays inside a token nor splits one leaves the
 * index holding something this cannot predict: a backslash escapes its
 * neighbour, so `a\\b` is stored as the single token `ab`, and the other
 * control characters are swallowed. Guessing there does not merely fail to
 * match -- it names tokens that do not exist, while still matching some
 * other namespace that happens to have them.
 */
export function termsAreKnowable(label: string): boolean {
  return [...label].every(
    (character) =>
      STAYS_INSIDE_A_TOKEN.test(character) || SPLITS_A_TOKEN.includes(character)
  );
}

/** A stored document and the Redis key it lives under. */
interface StoreCandidate {
  id: string;
  value: StoreDocument;
}

export function isWithinNamespace(found: string, prefix: string): boolean {
  return prefix === "" || found === prefix || found.startsWith(`${prefix}.`);
}

export class RedisStore {
  private readonly client: RedisConnection;
  private readonly indexConfig?: IndexConfig;
  private readonly ttlConfig?: TTLConfig;
  private readonly embeddings?: any;

  private exactNamespaceAvailable = false;

  constructor(client: RedisConnection, config?: StoreConfig) {
    this.client = client;
    this.indexConfig = config?.index;
    this.ttlConfig = config?.ttl;

    if (this.indexConfig?.embed) {
      this.embeddings = this.indexConfig.embed;
    }
  }

  static async fromConnString(
    connString: string,
    config?: StoreConfig
  ): Promise<RedisStore> {
    const client = createClient({ url: connString });
    await client.connect();
    const store = new RedisStore(client, config);
    await store.setup();
    return store;
  }

  static async fromCluster(
    rootNodes: Array<{ url: string }>,
    config?: StoreConfig
  ): Promise<RedisStore> {
    const client = createCluster({ rootNodes });
    await client.connect();
    const store = new RedisStore(client, config);
    await store.setup();
    return store;
  }

  async setup(): Promise<void> {
    // Create store index
    try {
      await this.client.ft.create(SCHEMAS[0].index, SCHEMAS[0].schema as any, {
        ON: "JSON",
        PREFIX: SCHEMAS[0].prefix,
      });
    } catch (error: any) {
      if (!error.message?.includes("Index already exists")) {
        console.error("Failed to create store index:", error.message);
      }
    }

    // Create vector index if configured
    if (this.indexConfig) {
      const dims = this.indexConfig.dims;
      const distanceMetric =
        this.indexConfig.distanceType === "cosine"
          ? "COSINE"
          : this.indexConfig.distanceType === "l2"
            ? "L2"
            : this.indexConfig.distanceType === "ip"
              ? "IP"
              : "COSINE";

      // Build schema with correct vector syntax
      const vectorSchema: Record<string, any> = {
        "$.prefix": { type: "TEXT", AS: "prefix" },
        "$.key": { type: "TAG", AS: "key" },
        "$.field_name": { type: "TAG", AS: "field_name" },
        "$.created_at": { type: "NUMERIC", AS: "created_at" },
        "$.updated_at": { type: "NUMERIC", AS: "updated_at" },
      };

      // Add vector field with correct syntax
      vectorSchema["$.embedding"] = {
        type: "VECTOR",
        ALGORITHM: "FLAT",
        TYPE: "FLOAT32",
        DIM: dims,
        DISTANCE_METRIC: distanceMetric,
        AS: "embedding",
      };

      try {
        await this.client.ft.create(SCHEMAS[1].index, vectorSchema as any, {
          ON: "JSON",
          PREFIX: SCHEMAS[1].prefix,
        });
      } catch (error: any) {
        if (!error.message?.includes("Index already exists")) {
          console.error("Failed to create vector index:", error.message);
        }
      }
    }

    // A TAG view of the namespace already stored on every document, so
    // FT.ALTER backfills it and nothing is rewritten. Failing is not an
    // error: a server too old for it, or an ACL that refuses it, leaves
    // lookups on the query path every earlier version used.
    try {
      await this.client.ft.alter(SCHEMAS[0].index, {
        "$.prefix": {
          type: "TAG",
          AS: EXACT_NAMESPACE_FIELD,
          CASESENSITIVE: true,
        },
      } as any);
      this.exactNamespaceAvailable = true;
    } catch (error: any) {
      this.exactNamespaceAvailable = !!error.message
        ?.toLowerCase()
        .includes("duplicate field");
    }
  }

  /**
   * A query that matches at least every document in `prefix` and below.
   *
   * RediSearch splits a stored value on punctuation and whitespace and keeps
   * everything else inside a token, so the terms a label contributes can be
   * derived -- except where a character does neither. A backslash escapes
   * its neighbour (`a\b` is indexed as the single token `ab`) and a newline
   * is swallowed, so a label carrying one is indexed as something this
   * cannot predict. Guessing there does not merely fail to match: it names
   * tokens the index never stored while still matching some *other*
   * namespace that does have them.
   *
   * Such a label is skipped whole. That only widens the candidate set, which
   * the namespace check then narrows, so it costs time and never an answer.
   *
   * It is also what keeps a caller's label out of the query grammar: a term
   * that survives this cannot contain `(`, `)` or `|`.
   *
   * `namespace-isolation.int.test.ts` pins both halves against a container.
   */
  private namespaceTerms(prefix: string): string {
    const terms: string[] = [];
    for (const label of prefix.split(".")) {
      // Stop, rather than skip: a backslash escapes whatever follows it,
      // including the "." that joins this label to the next, so everything
      // after one is indexed as something this cannot predict. Labels before
      // it are still safe to name, and naming fewer only widens the search.
      if (!termsAreKnowable(label)) break;
      // Every character here that is not part of a token is one of the
      // separators above, so cutting on them recovers what the index stored.
      for (const term of label.split(BETWEEN_TOKENS))
        if (term !== "") terms.push(term);
    }
    return terms.length > 0 ? `@prefix:(${terms.join(" ")})` : "*";
  }

  /**
   * Page through the documents `narrowed` selects, keeping the ones `accept`
   * accepts until `wanted` of them are found.
   *
   * `accept` only answers whether a document is one the caller asked for;
   * what to do with it is the caller's business, after this returns.
   *
   * Finding nothing is not proof that nothing is there: every label may be a
   * RediSearch stopword, leaving a query that matches nothing at all, so a
   * query that matched nothing is retried once against `widened`. A query
   * that matched *something* is not retried, and that shortcut is only sound
   * because `namespaceTerms` names whole labels and never fragments: every
   * document at or below the requested namespace carries each named label as
   * a token, so the query cannot match some of them and miss the rest. Guess
   * at a fragment and it can -- see that method for the case that proved it.
   */
  private async collectCandidates(
    narrowed: string,
    widened: string,
    wanted: number,
    accept: (value: StoreDocument) => boolean,
    searchOptions: Record<string, unknown> = {}
  ): Promise<StoreCandidate[]> {
    const run = async (query: string) => {
      const kept: StoreCandidate[] = [];
      let matched = 0;
      let from = 0;
      // Ask for what the caller wants, then widen: a namespace the query
      // narrows well is answered in one small read. The ceiling keeps the
      // request inside what RediSearch will serve, which rejects a page
      // larger than MAXSEARCHRESULTS outright.
      let size = Math.min(Math.max(wanted, 1), CANDIDATE_PAGE_MAX);
      // Fixed by the first page, so this walks the result set as it stood
      // when it started. `from` only ever grows, and it is what ends the
      // loop -- otherwise a writer could keep it running indefinitely.
      let inTheResultSet = Number.POSITIVE_INFINITY;

      while (from < inTheResultSet) {
        const results = await this.client.ft.search("store", query, {
          ...searchOptions,
          LIMIT: { from, size },
        });
        matched = results.total;
        if (inTheResultSet === Number.POSITIVE_INFINITY)
          inTheResultSet = results.total;

        for (const doc of results.documents) {
          const value = doc.value as unknown as StoreDocument;
          if (accept(value)) kept.push({ id: doc.id, value });
          if (kept.length >= wanted) return { kept, matched };
        }

        // A short page means the server stopped early -- past the end, or at
        // its own result ceiling -- and asking again only repeats it.
        if (results.documents.length === 0) break;
        from += results.documents.length;
        size = Math.min(size * 2, CANDIDATE_PAGE_MAX);
      }
      return { kept, matched };
    };

    const first = await run(narrowed);
    // Keeping nothing is not the same as matching nothing: a query that
    // matched documents named every label the caller's own documents carry,
    // so "none of them were yours" is the final answer.
    if (first.kept.length > 0 || first.matched > 0 || narrowed === widened)
      return first.kept;
    // It matched nothing, which is only ambiguous if the query itself had
    // nothing left to match with. Asking costs one cheap round trip; being
    // wrong costs a scan of the whole store.
    if (!(await this.matchesNothingByConstruction(narrowed))) return first.kept;
    return (await run(widened)).kept;
  }

  /**
   * Whether RediSearch reduced `query` to nothing before running it, so that
   * its empty result says nothing about what the store holds.
   *
   * Every term a label yields may be a stopword -- `["a", "is"]` is two of
   * them -- leaving a query that cannot match however many documents are
   * there. The engine reports its own parse, which beats keeping a copy of
   * the list: `STOPWORDS` is per-index, and `FT.INFO` omits the field
   * entirely for an index that never customised it.
   *
   * Anything unreadable counts as degenerate, which only costs the wider
   * query that would otherwise have run unconditionally.
   */
  private async matchesNothingByConstruction(query: string): Promise<boolean> {
    try {
      const plan = await (this.client as RedisClientConnection).sendCommand([
        "FT.EXPLAIN",
        "store",
        query,
      ]);
      return String(plan).trim() === "<empty>";
    } catch {
      return true;
    }
  }

  private async findDocument(
    prefix: string,
    key: string
  ): Promise<StoreCandidate | undefined> {
    const keyFilter =
      key === "" ? undefined : `@key:{${this.escapeTagValue(key)}}`;
    const isTheOne = (value: StoreDocument) =>
      value.prefix === prefix && value.key === key;
    const withKey = (query: string) =>
      keyFilter === undefined ? query : `(${query}) (${keyFilter})`;

    // The exact tag names the namespace outright, so this path never has to
    // reason about how RediSearch tokenised it.
    if (this.exactNamespaceAvailable) {
      const exact = withKey(
        `@${EXACT_NAMESPACE_FIELD}:{${this.escapeTagValue(prefix)}}`
      );
      const [hit] = await this.collectCandidates(exact, exact, 1, isTheOne);
      if (hit) return hit;
      // Nothing came back, and on an index without the field that is what
      // comes back: RediSearch answers an unknown field with no results
      // rather than an error, so an empty answer here is never conclusive.
      // Falling through costs a second lookup and cannot be wrong.
    }

    const [found] = await this.collectCandidates(
      withKey(this.namespaceTerms(prefix)),
      keyFilter ?? "*",
      1,
      isTheOne
    );
    return found;
  }

  async get(
    namespace: string[],
    key: string,
    options?: { refreshTTL?: boolean }
  ): Promise<Item | null> {
    if (this.namespaceProblem(namespace)) return null;
    const prefix = namespace.join(".");

    try {
      const found = await this.findDocument(prefix, key);
      if (!found) return null;

      if (options?.refreshTTL) {
        await this.refreshItemTTL(found.id);
      }

      const jsonDoc = found.value;
      return {
        value: jsonDoc.value,
        key: jsonDoc.key,
        namespace: jsonDoc.prefix.split("."),
        created_at: new Date(jsonDoc.created_at / 1000000),
        updated_at: new Date(jsonDoc.updated_at / 1000000),
      };
    } catch (error: any) {
      if (error.message?.includes("no such index")) {
        return null;
      }
      throw error;
    }
  }

  async put(
    namespace: string[],
    key: string,
    value: any,
    options?: { ttl?: number; index?: boolean | string[] }
  ): Promise<void> {
    // Validate namespace for put operations
    this.validateNamespace(namespace);
    const prefix = namespace.join(".");
    const docId = uuidv4();
    // Use high-resolution time for better timestamp precision
    const now = Date.now() * 1000000 + Math.floor(performance.now() * 1000); // Microseconds + nanoseconds component
    let createdAt = now; // Will be overridden if document exists

    try {
      const existing = await this.findDocument(prefix, key);
      if (existing) {
        const oldDocId = existing.id;
        const existingDoc = await this.client.json.get(oldDocId);
        if (
          existingDoc &&
          typeof existingDoc === "object" &&
          "created_at" in existingDoc
        ) {
          createdAt = (existingDoc as any).created_at;
        }
        await this.client.del(oldDocId);

        // Also delete associated vector if it exists
        if (this.indexConfig) {
          const oldUuid = oldDocId.split(":").pop();
          const oldVectorKey = `${STORE_VECTOR_PREFIX}${REDIS_KEY_SEPARATOR}${oldUuid}`;
          try {
            await this.client.del(oldVectorKey);
          } catch {
            // Vector might not exist
          }
        }
      }
    } catch {
      // Index might not exist yet. Swallowing any other failure here is this
      // method's existing behaviour: it leaves the old document in place and
      // writes the new one beside it. Both are the caller's own, so it costs
      // integrity rather than isolation, and changing it is not this fix's
      // to make.
    }

    // Handle delete operation
    if (value === null) {
      return;
    }

    // Store the document
    const storeKey = `${STORE_PREFIX}${REDIS_KEY_SEPARATOR}${docId}`;
    const doc = {
      prefix,
      key,
      value,
      created_at: createdAt,
      updated_at: now,
    };

    await this.client.json.set(storeKey, "$", doc);

    // Handle embeddings if configured
    if (this.indexConfig && this.embeddings && options?.index !== false) {
      const fieldsToIndex =
        options && Array.isArray(options.index)
          ? options.index
          : this.indexConfig.fields || ["text"];
      const textsToEmbed = [];
      const fieldNames = [];

      for (const field of fieldsToIndex) {
        if (value[field]) {
          textsToEmbed.push(value[field]);
          fieldNames.push(field);
        }
      }

      if (textsToEmbed.length > 0) {
        const embeddings = await this.embeddings.embedDocuments(textsToEmbed);

        for (let i = 0; i < embeddings.length; i++) {
          const vectorKey = `${STORE_VECTOR_PREFIX}${REDIS_KEY_SEPARATOR}${docId}`;
          const vectorDoc: VectorDocument = {
            prefix,
            key,
            field_name: fieldNames[i],
            embedding: embeddings[i],
            created_at: now,
            updated_at: now,
          };

          await this.client.json.set(vectorKey, "$", vectorDoc as any);

          // Apply TTL to vector key if configured
          const ttlMinutes = options?.ttl || this.ttlConfig?.defaultTTL;
          if (ttlMinutes) {
            const ttlSeconds = Math.floor(ttlMinutes * 60);
            await this.client.expire(vectorKey, ttlSeconds);
          }
        }
      }
    }

    // Apply TTL if configured
    const ttlMinutes = options?.ttl || this.ttlConfig?.defaultTTL;
    if (ttlMinutes) {
      const ttlSeconds = Math.floor(ttlMinutes * 60);
      await this.client.expire(storeKey, ttlSeconds);
    }
  }

  async delete(namespace: string[], key: string): Promise<void> {
    await this.put(namespace, key, null);
  }

  async search(
    namespacePrefix: string[],
    options?: {
      filter?: Filter;
      query?: string;
      limit?: number;
      offset?: number;
      refreshTTL?: boolean;
      similarityThreshold?: number;
    }
  ): Promise<SearchItem[]> {
    if (namespacePrefix.length > 0 && this.namespaceProblem(namespacePrefix))
      return [];
    const prefix = namespacePrefix.join(".");
    const limit = options?.limit || 10;
    const offset = options?.offset || 0;

    // Handle vector search if query is provided
    if (options?.query && this.indexConfig && this.embeddings) {
      const [embedding] = await this.embeddings.embedDocuments([options.query]);

      const queryStr = this.namespaceTerms(prefix);
      const vectorBytes = Buffer.from(new Float32Array(embedding).buffer);
      const threshold =
        options.similarityThreshold ?? this.indexConfig?.similarityThreshold;
      const wanted = offset + limit;

      try {
        // The vector index carries the namespace and the score, so a
        // neighbour that is not the caller's, or not similar enough, is
        // rejected here -- before anything fetches the document it points
        // at. Only survivors cost a round trip.
        const nearest = async (query: string, k: number) => {
          const results = await this.client.ft.search(
            "store_vectors",
            `(${query})=>[KNN ${k} @embedding $BLOB]`,
            {
              PARAMS: { BLOB: vectorBytes },
              DIALECT: 2,
              LIMIT: { from: 0, size: k },
              RETURN: ["prefix", "key", "__embedding_score"],
            }
          );
          return results.documents
            .map((doc) => {
              const raw = (doc.value as any)?.__embedding_score;
              return {
                id: doc.id,
                prefix: String((doc.value as any)?.prefix ?? ""),
                score: raw
                  ? this.calculateSimilarityScore(parseFloat(raw as string))
                  : 0,
              };
            })
            .filter(
              (hit) =>
                isWithinNamespace(hit.prefix, prefix) &&
                (threshold === undefined || hit.score >= threshold)
            );
        };

        let hits = await nearest(queryStr, Math.max(wanted, 1));
        // Too few of the nearest belonged to the caller: either the namespace
        // is sparse among the vectors, or the narrowing missed it. Looking
        // further out with no narrowing at all covers both.
        //
        // KNN cannot page, so the only way to see further is a larger `k`,
        // and how much further is needed depends on how many nearer vectors
        // belong to somebody else. This asks for as many as the server will
        // serve, because asking for fewer is how a caller's one document
        // hides behind a thousand of a neighbour's.
        if (hits.length < wanted) hits = await nearest("*", KNN_CEILING);

        const found: { hit: (typeof hits)[number]; value: StoreDocument }[] =
          [];
        for (const hit of hits) {
          const storeKey = `${STORE_PREFIX}${REDIS_KEY_SEPARATOR}${hit.id
            .split(":")
            .pop()}`;
          const value = (await this.client.json.get(
            storeKey
          )) as StoreDocument | null;
          // The document, not its vector, is the record of what namespace it
          // belongs to; a stale vector must not speak for it.
          if (!value || !isWithinNamespace(value.prefix, prefix)) continue;
          if (
            options.filter &&
            !FilterBuilder.matchesFilter(value.value || {}, options.filter)
          )
            continue;
          found.push({ hit, value });
          if (found.length >= wanted) break;
        }

        const page = found.slice(offset, offset + limit);
        if (options.refreshTTL)
          for (const { hit } of page) {
            await this.refreshItemTTL(
              `${STORE_PREFIX}${REDIS_KEY_SEPARATOR}${hit.id.split(":").pop()}`
            );
            await this.refreshItemTTL(hit.id);
          }
        return page.map(({ hit, value }) => ({
          value: value.value,
          key: value.key,
          namespace: value.prefix.split("."),
          created_at: new Date(value.created_at / 1000000),
          updated_at: new Date(value.updated_at / 1000000),
          score: hit.score,
        }));
      } catch (error: any) {
        if (error.message?.includes("no such index")) {
          return [];
        }
        throw error;
      }
    }

    // Regular search without vectors. Confirming the namespace has to happen
    // before the page is cut, or a foreign namespace consumes a slot the
    // caller never sees refilled.
    const queryStr = this.namespaceTerms(prefix);
    try {
      const found = await this.collectCandidates(
        queryStr,
        "*",
        offset + limit,
        (jsonDoc) =>
          isWithinNamespace(jsonDoc.prefix, prefix) &&
          (!options?.filter ||
            FilterBuilder.matchesFilter(jsonDoc.value || {}, options.filter)),
        { SORTBY: { BY: "created_at", DIRECTION: "DESC" } }
      );

      // Only the page the caller receives; documents skipped by `offset` were
      // never read by anyone and must not have their expiry extended.
      const page = found.slice(offset, offset + limit);
      if (options?.refreshTTL)
        for (const { id } of page) await this.refreshItemTTL(id);
      return page.map(({ value }) => ({
        value: value.value,
        key: value.key,
        namespace: value.prefix.split("."),
        created_at: new Date(value.created_at / 1000000),
        updated_at: new Date(value.updated_at / 1000000),
      }));
    } catch (error: any) {
      if (error.message?.includes("no such index")) {
        return [];
      }
      throw error;
    }
  }

  async listNamespaces(options?: {
    prefix?: string[];
    suffix?: string[];
    maxDepth?: number;
    limit?: number;
    offset?: number;
  }): Promise<string[][]> {
    const query = "*";

    try {
      const results = await this.client.ft.search("store", query, {
        LIMIT: { from: 0, size: 1000 }, // Get many to deduplicate
        RETURN: ["prefix"],
      });

      // Extract unique namespaces and filter
      const namespaceSet = new Set<string>();
      for (const doc of results.documents) {
        const prefix = (doc.value as unknown as StoreDocument).prefix;
        const parts = prefix.split(".");

        // Apply prefix filter if specified
        if (options?.prefix) {
          // Check if this namespace starts with the specified prefix
          if (parts.length < options.prefix.length) continue;

          let matches = true;
          for (let i = 0; i < options.prefix.length; i++) {
            if (parts[i] !== options.prefix[i]) {
              matches = false;
              break;
            }
          }
          if (!matches) continue;
        }

        // Apply suffix filter if specified
        if (options?.suffix) {
          // Check if this namespace ends with the specified suffix
          if (parts.length < options.suffix.length) continue;

          let matches = true;
          const startIdx = parts.length - options.suffix.length;
          for (let i = 0; i < options.suffix.length; i++) {
            if (parts[startIdx + i] !== options.suffix[i]) {
              matches = false;
              break;
            }
          }
          if (!matches) continue;
        }

        // Apply max depth
        if (options?.maxDepth) {
          const truncated = parts.slice(0, options.maxDepth);
          namespaceSet.add(truncated.join("."));
        } else {
          namespaceSet.add(prefix);
        }
      }

      // Convert to array of arrays and sort
      let namespaces = Array.from(namespaceSet)
        .map((ns) => ns.split("."))
        .sort((a, b) => a.join(".").localeCompare(b.join(".")));

      // Apply pagination
      if (options?.offset || options?.limit) {
        const offset = options.offset || 0;
        const limit = options.limit || 10;
        namespaces = namespaces.slice(offset, offset + limit);
      }

      return namespaces;
    } catch (error: any) {
      if (error.message?.includes("no such index")) {
        return [];
      }
      throw error;
    }
  }

  async batch(ops: Operation[]): Promise<any[]> {
    const results: any[] = new Array(ops.length).fill(null);

    // Process operations in order to maintain dependencies
    for (let idx = 0; idx < ops.length; idx++) {
      const op = ops[idx];

      // Execute operation based on type guards
      if (isPutOperation(op)) {
        // TypeScript now knows op is PutOperation
        await this.put(op.namespace, op.key, op.value);
        results[idx] = null;
      } else if (isSearchOperation(op)) {
        // TypeScript now knows op is SearchOperation
        results[idx] = await this.search(op.namespacePrefix, {
          filter: op.filter,
          query: op.query,
          limit: op.limit,
          offset: op.offset,
        });
      } else if (isListNamespacesOperation(op)) {
        // TypeScript now knows op is ListNamespacesOperation
        let prefix: string[] | undefined = undefined;
        let suffix: string[] | undefined = undefined;

        if (op.matchConditions) {
          for (const condition of op.matchConditions) {
            if (condition.matchType === "prefix") {
              prefix = condition.path;
            } else if (condition.matchType === "suffix") {
              suffix = condition.path;
            }
          }
        }

        results[idx] = await this.listNamespaces({
          prefix,
          suffix,
          maxDepth: op.maxDepth,
          limit: op.limit,
          offset: op.offset,
        });
      } else if (isGetOperation(op)) {
        // TypeScript now knows op is GetOperation
        results[idx] = await this.get(op.namespace, op.key);
      } else {
        // This should never happen with proper Operation type
        throw new Error(`Unknown operation type: ${JSON.stringify(op)}`);
      }
    }

    return results;
  }

  async close(): Promise<void> {
    await this.client.quit();
  }

  /**
   * Get statistics about the store.
   * Returns document counts and other metrics.
   */
  async getStatistics(): Promise<{
    totalDocuments: number;
    namespaceCount: number;
    vectorDocuments?: number;
    indexInfo?: Record<string, any>;
  }> {
    const stats: {
      totalDocuments: number;
      namespaceCount: number;
      vectorDocuments?: number;
      indexInfo?: Record<string, any>;
    } = {
      totalDocuments: 0,
      namespaceCount: 0,
    };

    try {
      // Get total document count
      const countResult = await this.client.ft.search("store", "*", {
        LIMIT: { from: 0, size: 0 },
      });
      stats.totalDocuments = countResult.total || 0;

      // Get unique namespace count
      const namespaces = await this.listNamespaces({ limit: 1000 });
      stats.namespaceCount = namespaces.length;

      // Get vector document count if index is configured
      if (this.indexConfig) {
        try {
          const vectorResult = await this.client.ft.search(
            "store_vectors",
            "*",
            {
              LIMIT: { from: 0, size: 0 },
            }
          );
          stats.vectorDocuments = vectorResult.total || 0;
        } catch {
          // Vector index might not exist
          stats.vectorDocuments = 0;
        }

        // Get index info
        try {
          stats.indexInfo = await this.client.ft.info("store");
        } catch {
          // Index info might not be available
        }
      }
    } catch (error: any) {
      if (!error.message?.includes("no such index")) {
        throw error;
      }
    }

    return stats;
  }

  private namespaceProblem(namespace: string[]): string | undefined {
    if (namespace.length === 0) return "Namespace cannot be empty.";
    for (const label of namespace) {
      // Runtime check for JavaScript users (TypeScript already ensures this)
      // noinspection SuspiciousTypeOfGuard
      if (typeof label !== "string")
        return `Invalid namespace label '${String(
          label
        )}' found in ${namespace}. Namespace labels must be strings.`;
      if (label.includes("."))
        return `Invalid namespace label '${label}' found in ${namespace}. Namespace labels cannot contain periods ('.').`;
      if (label === "")
        return `Namespace labels cannot be empty strings. Got ${label} in ${namespace}`;
    }
    if (namespace[0] === "langgraph")
      return `Root label for namespace cannot be "langgraph". Got: ${namespace}`;
    return undefined;
  }

  private validateNamespace(namespace: string[]): void {
    const problem = this.namespaceProblem(namespace);
    if (problem !== undefined) throw new InvalidNamespaceError(problem);
  }

  private async refreshItemTTL(docId: string): Promise<void> {
    if (this.ttlConfig?.defaultTTL) {
      const ttlSeconds = Math.floor(this.ttlConfig.defaultTTL * 60);
      await this.client.expire(docId, ttlSeconds);

      // Also refresh vector key if it exists
      const docUuid = docId.split(":").pop();
      const vectorKey = `${STORE_VECTOR_PREFIX}${REDIS_KEY_SEPARATOR}${docUuid}`;
      try {
        await this.client.expire(vectorKey, ttlSeconds);
      } catch {
        // Vector key might not exist
      }
    }
  }

  private escapeTagValue(value: string): string {
    // Delegate to shared utility for RediSearch TAG field escaping
    return escapeRediSearchTagValue(value);
  }

  /**
   * Calculate similarity score based on the distance metric.
   * Converts raw distance to a normalized similarity score [0,1].
   */
  private calculateSimilarityScore(distance: number): number {
    const metric = this.indexConfig?.distanceType || "cosine";

    switch (metric) {
      case "cosine":
        // Cosine distance is in range [0,2], convert to similarity [0,1]
        return Math.max(0, 1 - distance / 2);

      case "l2":
        // L2 (Euclidean) distance, use exponential decay
        // Similarity = e^(-distance)
        return Math.exp(-distance);

      case "ip":
        // Inner product can be negative, use sigmoid function
        // Similarity = 1 / (1 + e^(-distance))
        return 1 / (1 + Math.exp(-distance));

      default:
        // Default to cosine similarity
        return Math.max(0, 1 - distance / 2);
    }
  }
}

// Export FilterBuilder for testing purposes
export { FilterBuilder };

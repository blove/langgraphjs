---
"@langchain/langgraph-checkpoint-redis": patch
---

Match Redis store namespaces at segment boundaries. Scoped reads, writes and deletes previously accepted any namespace RediSearch considered similar, so `tenant.a` could resolve a document under `tenant.A`, `a.tenant` or `tenant.a-b` — and because `put()` used that same lookup to choose what to replace, a write to one namespace could delete another's document outright. Namespace labels were also interpolated into the query unescaped, so a crafted label could rewrite it.

**Upgrading the package is the whole fix; no index change is required.** Isolation comes from confirming the namespace on each document after it is read, which no longer depends on what the query matched. A deployment whose Redis user cannot alter the index keeps working and is still isolated — verified against a Redis ACL that denies `FT.ALTER`.

`setup()` additionally adds an exact, case-sensitive `prefix_exact` field to the index with `FT.ALTER`, which reindexes existing documents, so there is nothing to migrate and no coordination window. Where that field is present, point lookups match on it directly instead of relying on how RediSearch tokenises, folds case, or applies the stopword list a given index happens to define. Where it is absent, the store says so once and narrows the old way; the result is the same, the query is just less selective.

One behaviour change to be aware of: `get()` and `search()` now reject namespace labels containing `.`, where before they would silently resolve a different namespace's document — `["a.b"]` and `["a","b"]` both flatten to the same prefix. `put()` has rejected those labels for several releases, so no document written by this library can have that shape.

`setup()` no longer decides whether an `FT.CREATE` failure is fatal by matching the server's error text; it accepts any failure the index survives and reports the original error as `cause` when the index really is unusable. `get()` and `search()` now throw on a missing index instead of returning `null` and `[]`, and `put()` aborts rather than writing past a failed lookup of the document it was replacing. `FilterBuilder.buildRedisSearchQuery`, which was exported for tests and built queries with the unanchored matching this release fixes, has been removed.

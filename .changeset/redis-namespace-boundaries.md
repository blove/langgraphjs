---
"@langchain/langgraph-checkpoint-redis": patch
---

Match Redis store namespaces at segment boundaries. Scoped reads, writes and deletes previously accepted any namespace RediSearch considered similar, so `tenant.a` could resolve a document under `tenant.A`, `a.tenant` or `tenant.a-b`. Because `put()` used that same lookup to choose which document to replace, a write to one namespace could delete another's outright. Namespace labels were also interpolated into the query unescaped, so a crafted label could rewrite it.

RediSearch now only narrows the set of documents to consider; the namespace is confirmed on each one before it is returned, overwritten or deleted, and that check is applied before pagination and before vector selection so nothing leaks in at a page boundary or as a nearest neighbour.

Upgrading the package is the whole fix. There is no index migration, no schema change, no document rewrite, no new Redis permissions, and `setup()` is unchanged. Nothing that returned a value now raises: reads of a namespace this store could not have written — one whose label contains `.` — return `null` and `[]` rather than resolving a different namespace's document, which is what they did before.

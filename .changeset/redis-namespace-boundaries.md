---
"@langchain/langgraph-checkpoint-redis": patch
---

Match Redis store namespaces at segment boundaries. Scoped reads, writes and deletes previously accepted any namespace RediSearch considered similar, so `tenant.a` could resolve a document under `tenant.A`, `a.tenant` or `tenant.a-b`. Because `put()` used that same lookup to choose which document to replace, a write to one namespace could delete another's outright. Namespace labels were also interpolated into the query unescaped, so a crafted label could rewrite it.

`setup()` adds a case-sensitive TAG view of the existing namespace field, and exact reads, updates, and deletes use it when available. `FT.ALTER` reindexes existing documents without rewriting them. If the field cannot be added, the store falls back to its previous lookup query while still confirming every returned namespace before reading, overwriting, or deleting it.

Search continues to confirm namespaces before pagination and vector selection. Nothing that returned a value now raises: reads of a namespace this store could not have written — one whose label contains `.` — return `null` and `[]` rather than resolving a different namespace's document, which is what they did before.

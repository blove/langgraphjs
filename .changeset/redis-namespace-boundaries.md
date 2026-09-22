---
"@langchain/langgraph-checkpoint-redis": patch
---

Match Redis store namespaces at segment boundaries. Exact reads, writes, and deletes no longer accept case, order, or punctuation collisions such as `tenant.A`, `a.tenant`, or `tenant.a-b`, and caller-controlled labels cannot rewrite RediSearch queries.

`setup()` adds a case-sensitive TAG view of the existing namespace field without rewriting documents. Installations that cannot run `FT.ALTER` fall back to the legacy query while validating every result; unexpected Redis failures still propagate. Search validates namespaces before pagination and vector selection.

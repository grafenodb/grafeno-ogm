# Changes to @grafenodb/ogm

The TypeScript OGM has its own versions, tagged `typescript-v<version>` in
this repository; a version's section here is its release's notes, and the
publish workflow refuses a tag whose version has no section. It builds on
`@grafenodb/client` 0.5.1 or later and needs an engine with entity lookups
(`POST /v1/{ns}/nodes/find`), batches and transactions: 0.6.0 or later.

## 0.1.0

The first version.

- **Models** in one schema (`defineSchema`), as plain objects or classes:
  labels, typed properties (`string`, `integer`, `number`, `boolean`,
  `datetime`, `enum`, `list`, `json`) with `optional`, `nullable`,
  `default` and checks, and the entity types inferred from them.
- **Relations** (`rel.one`, `rel.many`) by model name, so models may refer
  to each other and themselves: edge label, direction (`out`, `in`,
  `both`), typed edge properties (links, `{ node, props }`), `required`,
  and `onUnlink: "invalidate"` to end edges and keep their history.
- **Sessions**: an identity map and a unit of work; `flush` writes new,
  changed and removed entities and their relations in one batch, after
  validating them all.
- **Transactions**: `ogm.transaction(work)` runs a session in an explicit
  engine transaction, reads included.
- **Repositories**: `get`, `getMany`, `find`/`findAll`/`findOne` (the
  engine's entity lookups, with cursor pages), `list` and `count` (GQ:
  several sort keys, offsets, conditions on related nodes), `match` (GQ of
  your own), `create`, `insert`, `save`, `update`, `delete`, `ref`.
- **Loading**: `include` for eager loading at any depth, one statement per
  relation and level; `session.load` for lazy loading.
- **Schema rules**: `ogm.schema.plan()` and `apply()` declare property
  indexes and unique, key, not-null and type constraints, named `ogm_…`,
  and drop the obsolete ones on request; `ogm.migrate` runs data
  migrations once each.

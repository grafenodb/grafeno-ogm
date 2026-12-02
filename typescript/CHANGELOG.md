# Changes to @grafenodb/ogm

The TypeScript OGM has its own versions, tagged `typescript-v<version>` in
this repository; a version's section here is its release's notes, and the
publish workflow refuses a tag whose version has no section. It builds on
`@grafenodb/client` 0.5.1 or later and needs an engine with entity lookups
(`POST /v1/{ns}/nodes/find`), batches and transactions: 0.6.0 or later.

## 0.2.0

Queries of every shape: conditions combined, operations on many nodes at
once, the graph walked, a typed builder over several models, and GQ written
by hand. Nothing changes for code written for 0.1.0, except that
`SchemaPlan` has a new field, `covered`.

- **Added**: `$or`, `$and` and `$not` in conditions, and `$edge` for a
  relation's edge properties (`{ employer: { $edge: { since: { gte: 2020 } } } }`),
  in `list`, `count`, the bulk operations, `include` and the builder.
- **Added**: `include` options per relation, `{ where, edge, orderBy, limit,
  include }`. A relation loaded in part changes only the edges it holds when
  saved.
- **Added**: bulk operations on the repository. `upsert(data, { on })` runs
  one `MERGE` on a key, so two writers never make two nodes. `findOrCreate`,
  `updateMany` and `deleteMany` run one statement each. `increment` adds in
  the engine, so no update is lost. The session's objects follow these writes.
- **Added**: the graph. `repository.traverse(start, relation, { depth })`
  goes one step or several, each node once, with conditions, order and
  pages. `repository.countRelated` counts. `ogm.path(from, to, { via,
  maxDepth })` finds the shortest path over edges that hold now.
- **Added**: the query builder, `ogm.match("p", "Person").related("p",
  "employer", "c").optional("c", "staff", "s").where(…).orderBy(…).all()`.
  Rows are typed by name, optional parts are `null` when they do not match,
  and `pluck`, `first`, `count`, `distinct` and `toGQ` are available. It
  runs inside transactions too.
- **Added**: GQ written by hand. `ogm.query(statement, params)` returns rows
  as objects, with nodes of the models as entities and edges as records. The
  `gq` template makes interpolated values parameters, never text (`ident`
  for identifiers). `ogm.script(text, params)` runs several statements in
  one transaction.
- **Changed**: `ogm.schema.apply()` replaces an index the engine made on its
  own (`auto_…`) with the declared one of the same shape. An index made by
  hand that already covers a declared one is left alone and listed in the
  plan's `covered`.
- **Fixed** (unreleased in 0.1.0): a relation that keeps its history
  (`onUnlink: "invalidate"`) can link nodes inside a transaction: the edge
  gets `valid_from` in its `CREATE`.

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

# Design of the Grafeno OGM

An object-graph mapper (OGM) maps application objects to the nodes and
edges of a [Grafeno](https://github.com/grafenodb/grafeno) namespace: a
model is a label with typed properties, an object is a node, and a field
that points at other objects is a relation stored as edges. This document
describes the design every language follows; the TypeScript package is the
first (`typescript/`), Python comes next (`python/`), and each language
adapts the names to its own conventions.

The OGM is built on the language's Grafeno SDK (`@grafenodb/client` in
TypeScript) and speaks only the engine's public HTTP API, version 1: node
and edge writes, batches, explicit transactions, entity lookups
(`POST /v1/{ns}/nodes/find`), reads by id (`read-many`) and GQ.

## Goals and limits

- **Typed models, checked twice.** Values are validated in the client
  before anything is sent, and the same rules can be declared in the
  engine (types, required properties, unique values, keys), so other
  writers (GQ, the shell, other services) keep them too.
- **Native to the graph.** Relations are edges with a label, a direction
  and their own typed properties; unlinking can invalidate an edge (its
  history is kept) instead of deleting it.
- **One round trip per save.** Saving a graph of new and changed objects
  is one batch: all of it is written or none.
- **No hidden reads.** Related nodes are loaded when asked for, eagerly
  (`include`) or later (`load`); a field that was never loaded is
  `undefined`, never a query on property access.
- **Not in scope (yet):** hyperedges, vectors and full-text fields as model
  features (reachable through the SDK and raw GQ), schema inheritance,
  multi-namespace sessions.

## Models

All models of an application are declared together in one **schema**, so
relations name their target model by name and models may refer to each
other (and to themselves) without import cycles or circular types:

```ts
const schema = defineSchema({
  Person: {
    properties: {
      name: p.string().index(),
      email: p.string().unique(),
      age: p.integer().min(0).optional(),
      joined: p.datetime().default(() => new Date()),
    },
    relations: {
      employer: rel.one("Company", { label: "works_at", properties: { since: p.integer() } }),
      friends: rel.many("Person", { label: "knows", direction: "both" }),
    },
  },
  Company: {
    properties: { name: p.string().key() },
    relations: { staff: rel.many("Person", { label: "works_at", direction: "in" }) },
  },
});
type Person = EntityOf<typeof schema, "Person">;
```

- **Labels.** A model's label is its name, or `label`; `labels` adds more
  labels written on every node of the model. A node is read as a model
  when it has the model's label.
- **Ids.** Every entity has `id`, the engine's node id. New entities get
  one when they are saved (from the engine); an entity created with an
  `id` of its own is upserted with it (idempotent imports and syncs).
- **Classes.** A model may name a `class`: entities are then instances of
  it (so they can have methods), and the entity type is the class's
  instance type. Plain objects are the default.
- **Property types**: `string`, `integer`, `number`, `boolean`,
  `datetime` (a `Date` in the application, an ISO 8601 string in the
  engine), `enum` (one of some strings), `list` (of another type) and
  `json` (any JSON object). Modifiers: `optional()` (may be absent),
  `nullable()` (may be `null`, stored as `null`), `default(value | fn)`,
  checks (`min`, `max`, `length`, `pattern`, `check(fn, message)`).
- **Engine rules**: `index()` (a property index), `unique()`, `key()`
  (unique and always present); at model level `indexes`, `unique` and
  `key` take several properties. A required property (neither optional
  nor nullable) becomes an `IS NOT NULL` constraint, and typed properties
  an `IS :: TYPE` constraint (`number` has none: JSON cannot tell `1.0`
  from `1`).

## Relations

`rel.one(target, options)` and `rel.many(target, options)`:

- `label`: the edge label; `direction`: `out` (default; this node is the
  edge's source), `in` (the target is) or `both` (either; new edges go
  out). Two models may describe the same edges from both ends
  (`employer` out and `staff` in on `works_at`); a change should be made
  on one end only.
- `properties`: the edge's own typed properties. A relation without them
  holds entities (`person.employer = acme`); a relation with them holds
  links, `{ node, props }` (`person.employer = { node: acme, props: {
  since: 2020 } }`).
- `onUnlink`: `delete` (default) removes the edge; `invalidate` ends it
  (`valid_to` now), so `VALID AT` queries still see it.
- `required` (one only): a new entity must have it.

A relation's value is `undefined` when not loaded, `null` (one) or `[]`
(many) when loaded and empty. Assigning a value to a relation that was not
loaded replaces the edges in the store: the session reads them first (the
only read a flush makes) and writes the difference.

## Sessions and the unit of work

A **session** keeps an identity map (one object per node id while it is
referenced) and a snapshot of what each entity was when it was read or
saved. `flush()` compares and writes, in one engine batch:

1. new entities, added with `add` or reached through a relation of an
   entity the session tracks (saving cascades to new related objects);
2. changed properties of tracked entities (`update_node`, with removed
   ones in `remove_props`);
3. relation changes: edges created, deleted or invalidated, edge
   properties changed (the edge is replaced);
4. entities removed with `remove` (the node and its edges).

Every new or changed entity is validated first; nothing is sent when one
is invalid (`ValidationError`, with every issue and its path). If the
engine refuses the batch (a unique value taken, a constraint), nothing was
written and the session is unchanged.

**Transactions.** `ogm.transaction(async (session) => …)` runs a session
inside an explicit engine transaction: reads see the transaction's own
writes, `flush` writes GQ statements into it, and everything is committed
when the function returns (rolled back when it throws). Use it when a
write depends on what was read (serializable); use a plain session and its
batch otherwise (shorter, and no writer held open).

## Repositories and queries

`session.repository("Person")` (or `ogm.repository("Person")`, on a
session of its own) reads and writes one model:

| Method | Engine |
| --- | --- |
| `get(id)`, `getMany(ids)` | `GET /nodes/{id}`, `read-many` (512 per request) |
| `find({ where, orderBy, descending, limit, after })` | `nodes/find`: one sort key, a page and its cursor |
| `findAll(…)`, `findOne(where)` | `nodes/find`, following pages |
| `list({ where, orderBy, skip, limit })`, `count(where)` | GQ: several sort keys, offsets, counts, relation filters |
| `match(gq, params)` | GQ written by hand; nodes of the first column |
| `create(data)` | none: validates and returns a new entity |
| `insert(data)`, `save(entity)`, `delete(entity)` | `add`/`remove` and `flush` |
| `update(id, changes)` | one `update_node`, validated |
| `upsert(data, { on })` | one `MERGE` on a key: never two nodes |
| `findOrCreate(where, data)` | `list`, then `insert` |
| `updateMany(where, changes)`, `deleteMany(where)` | one GQ statement each |
| `increment(id or where, amounts)` | `SET n.x = coalesce(n.x, 0) + $d`: no lost updates |
| `traverse(start, relation, { depth })` | a pattern, variable length for a relation to the same model |
| `countRelated(entity, relation)` | `count(DISTINCT m)` |

`where` holds a value (equal) or conditions per property: `eq`, `ne`,
`lt`, `lte`, `gt`, `gte`, `in`, `prefix`, `exists` (the engine's own
lookup conditions, so `find` passes them unchanged). Everything that runs
GQ also takes a relation's name with conditions on the related nodes
(`{ employer: { name: "Acme" } }`, an `EXISTS` pattern), `$edge` for the
edge's own properties, and `$or`, `$and` and `$not`. Values are encoded
as stored (a `Date` as its ISO string). Relations are read as they hold
now: an edge whose `valid_to` has passed (by the client's clock, as the
OGM's own invalidations) is history.

**Beyond one model.** Three ways, from the most to the least structured:

- The **query builder**: `match(alias, model)`, `related` and `optional`
  (a relation from a bound name to a new one, with conditions on its
  nodes and edges, and steps for a relation to the same model), `where`,
  `orderBy`, `skip`, `limit`, `distinct`; `all`, `first`, `pluck`,
  `count` and `toGQ`. Each name's type comes from the schema, so rows are
  typed, and an optional part is `null` where it does not match. It
  compiles to `MATCH`/`OPTIONAL MATCH` clauses, each with the conditions
  of the name it binds.
- **`query(statement, params)`**: any GQ. Its results are mapped back:
  nodes with a model's label become that model's entities (the
  session's own objects), edges stay edge records, and lists and maps
  are walked. The `gq` template makes every interpolated value a
  parameter, never text; `ident` puts an identifier.
- **`script(text, params)`**: statements separated by `;`, run in one
  transaction (or each on its own, for index and constraint statements).

`path(from, to, { via, maxDepth, direction })` gives the shortest path
over edges that hold now, its nodes as entities.

**Loading related nodes.** `include: ["employer", { friends: ["employer"] }]`
on any read loads relations eagerly: one GQ statement per relation and
level (`UNWIND $ids … MATCH (n {@id: id})-[r:label]-(m:Target)`), whatever
the number of entities. `session.load(entity, "friends")` loads one later.

## Schema and migrations

- `ogm.schema.plan()` reads `SHOW INDEXES` and `SHOW CONSTRAINTS` and
  says what `apply` would create, and which indexes and constraints the
  OGM made earlier are no longer declared. Everything the OGM creates is
  named `ogm_<label>_<properties>_<kind>`, so it can tell its own from
  others'. An index the engine made under an automatic indexing policy
  (`auto_…`) is replaced by the declared one of the same shape; one made
  by hand that covers a declared index is kept (`covered`).
- `ogm.schema.apply({ drop })` creates what is missing (`IF NOT EXISTS`)
  and, with `drop`, drops the OGM's obsolete ones. The engine checks the
  data already there; a rule the data breaks is refused with the records
  that break it, and nothing is declared.
- `ogm.migrate([{ id, up }])` runs data migrations once each, in order,
  recording each in a node (`OgmMigration`, by `id`) when it succeeds.

## Errors

`ValidationError` (client-side rules, every issue), `NotFoundError`
(`getOrThrow`, `update` of a missing node), and the SDK's `GrafenoError`
for what the engine refuses (status, code, message).

## Packages and releases

Each language is a folder with its own version, `CHANGELOG.md`, tests
against a real engine (`grafeno serve --memory`), CI workflow and release
tag (`<folder>-v<version>`, published by `.github/workflows/publish.yml`
only when the version has a changelog section).

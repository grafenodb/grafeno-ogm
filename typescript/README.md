# @grafenodb/ogm

An object-graph mapper for [Grafeno](https://github.com/grafenodb/grafeno):
typed models over labels and properties, relations over edges, sessions
that save a whole graph of objects in one batch, and the engine's indexes
and constraints declared from the models. Built on
[`@grafenodb/client`](https://www.npmjs.com/package/@grafenodb/client).

```bash
npm install @grafenodb/ogm @grafenodb/client
```

It needs Node.js 22.18 or later and a Grafeno engine 0.6.0 or later. The
design is described in [docs/design.md](../docs/design.md).

## Models

Every model of an application goes in one schema. Relations name their
target model, so models can point at each other and at themselves:

```ts
import { Grafeno } from "@grafenodb/client";
import { defineSchema, type EntityOf, Ogm, p, rel } from "@grafenodb/ogm";

export const schema = defineSchema({
  Person: {
    properties: {
      name: p.string().index(),
      email: p.string().unique(),
      age: p.integer().min(0).optional(),
      role: p.enum(["engineer", "designer", "manager"]).default("engineer"),
      joined: p.datetime().default(() => new Date()),
      tags: p.list(p.string()).default(() => []),
    },
    relations: {
      employer: rel.one("Company", { label: "works_at", properties: { since: p.integer() } }),
      friends: rel.many("Person", { label: "knows", direction: "both" }),
      projects: rel.many("Project", { label: "works_on", onUnlink: "invalidate" }),
    },
  },
  Company: {
    properties: { name: p.string().key(), founded: p.integer().optional() },
    relations: { staff: rel.many("Person", { label: "works_at", direction: "in", properties: { since: p.integer() } }) },
  },
  Project: {
    properties: { code: p.string().pattern(/^[A-Z]{3}-\d+$/), title: p.string() },
  },
});

export type Person = EntityOf<typeof schema, "Person">;
// { id: string; name: string; email: string; age?: number; role: "engineer" | …;
//   joined: Date; tags: string[]; employer?: Link<Company, { since: number }> | null;
//   friends?: Person[]; projects?: Project[] }

const client = new Grafeno({ url: "http://127.0.0.1:7810", token: process.env.GRAFENO_TOKEN });
const ogm = new Ogm(client.namespace("app"), schema);
```

- A model's label is its name (or `label`); `labels` adds more.
- `id` is the node id. New entities get one when saved; an entity created
  with an `id` of its own is upserted with it.
- Property types: `string`, `integer`, `number`, `boolean`, `datetime` (a
  `Date`, stored as ISO 8601), `enum`, `list`, `json`. Modifiers:
  `optional()`, `nullable()`, `default(value | fn)`, `min`, `max`,
  `pattern`, `check(fn, message)`; engine rules: `index()`, `unique()`,
  `key()`, and at model level `indexes`, `unique` and `key` over several
  properties.
- A relation without edge properties holds entities; with them it holds
  links, `{ node, props }`. Its value is `undefined` until loaded.

### Classes

A model can name a class; entities are then its instances, with its
methods, and the class is the entity type:

```ts
class Account {
  declare id: string;
  declare owner: string;
  declare balance: number;
  deposit(amount: number) {
    this.balance += amount;
  }
}

const bank = defineSchema({
  Account: { class: Account, properties: { owner: p.string().unique(), balance: p.integer().min(0).default(0) } },
});
```

## Reading

```ts
const people = ogm.repository("Person");

const ada = await people.get(id);                    // or getOrThrow, getMany
const page = await people.find({                     // the engine's entity lookups
  where: { age: { gte: 18 }, role: "designer" },
  orderBy: "age",
  descending: true,
  limit: 20,
});
const next = await people.find({ where: { age: { gte: 18 } }, orderBy: "age", after: page.next! });
for await (const person of people.findAll({ where: { tags: { exists: true } } })) {
  // every page, followed
}

// GQ: several sort keys, offsets, conditions on related nodes, counts.
const atAcme = await people.list({
  where: { employer: { name: "Acme" }, name: { prefix: "A" } },
  orderBy: { role: "asc", age: "desc" },
  skip: 20,
  limit: 10,
});
const designers = await people.count({ role: "designer" });
const seniors = await people.match("MATCH (n:Person)-[:works_on]->(:Project) WHERE n.age > $age RETURN DISTINCT n", { age: 50 });
```

Conditions are a value (equal), `null` (not set) or `{ eq, ne, lt, lte,
gt, gte, in, prefix, exists }`; dates are compared as stored. In `list`,
`count`, the bulk operations and the query builder they also combine and
reach related nodes and their edges:

```ts
await people.list({
  where: {
    $or: [{ age: { lt: 25 } }, { role: "manager" }],
    $not: { tags: { exists: false } },
    employer: { name: "Acme", $edge: { since: { gte: 2020 } } }, // some employer meets it
  },
});
await people.count({ $not: { employer: {} } }); // people with no employer
```

### Related nodes

```ts
// Eager: one statement per relation and level, however many entities.
const person = await people.getOrThrow(id, { include: ["employer", { friends: ["employer"] }] });
person.employer?.node.name;   // "Acme"
person.employer?.props.since; // 2020

// Only some of them, sorted, at most a few per entity.
const company = await ogm.repository("Company").getOrThrow(acmeId, {
  include: [{ staff: { where: { role: "designer" }, edge: { since: { gte: 2020 } }, orderBy: { age: "desc" }, limit: 5 } }],
});

// Lazy: load later, on demand.
const session = ogm.session();
const bob = await session.repository("Person").getOrThrow(bobId);
await session.load(bob, ["projects"]);
```

A relation loaded with conditions or a limit holds only those nodes, and
saving it changes only the edges it holds.

## Writing

```ts
const session = ogm.session();
const repo = session.repository("Person");
const acme = session.repository("Company").create({ name: "Acme" });
const grace = repo.create({ name: "Grace", email: "grace@example.com" });
const ada = repo.create({
  name: "Ada",
  email: "ada@example.com",
  employer: { node: acme, props: { since: 2020 } },
  friends: [grace],
});
await repo.save(ada); // Ada, Grace, Acme and their two edges: one batch

ada.age = 37;
ada.friends = [];                                       // the knows edge is deleted
ada.employer = { node: acme, props: { since: 2021 } };  // the edge is replaced
await repo.save(ada);

await repo.update(ada.id, { age: 38 });                 // one patch, validated
await repo.delete(grace);                               // the node and its edges
```

- **One batch.** `save` (and `session.flush()`, which writes everything the
  session knows) writes new, changed and removed entities and their edges
  in one engine batch: all of it or nothing. New objects reached through
  relations are created too.
- **Validated first.** Every entity is checked before anything is sent; a
  `ValidationError` lists each issue with its path (`Person.age must be at
  least 0`).
- **Ending instead of deleting.** A relation with `onUnlink: "invalidate"`
  ends its edges (`valid_to`) instead of deleting them, and new ones get a
  `valid_from`, so `VALID AT` queries see its history.
- **References.** `repo.ref(id)` relates a node without reading it.
- One object per node in a session (`get` twice gives the same object);
  give each request or task its own `ogm.session()`.

### Many at once

Each of these is one statement in the engine. The session's objects for
the nodes they touch follow them.

```ts
// Create, or update the node with the same key: one MERGE, never two nodes.
const acme = await ogm.repository("Company").upsert({ name: "Acme", founded: 1999 }); // on its key
await people.upsert({ name: "Ada", email: "ada@example.com" }, { on: ["email"] });   // defaults only when created

const { entity, created } = await people.findOrCreate({ email: "bob@example.com" }, { name: "Bob" });

await people.updateMany({ role: "designer", age: { lt: 30 } }, { tags: ["junior"], bio: undefined }); // undefined removes
await people.deleteMany({ $not: { employer: {} } });
await people.increment(ada.id, { age: 1 });                 // added in the engine: no lost updates
await people.increment({ role: "manager" }, { age: -1 });
```

### Transactions

When a write depends on what was read, run the session in an explicit
engine transaction: its reads see its own writes, and everything commits
when the function returns (or rolls back when it throws).

```ts
await ogm.transaction(async (session) => {
  const accounts = session.repository("Account");
  const from = await accounts.getOrThrow(fromId);
  const to = await accounts.getOrThrow(toId);
  from.balance -= 100; // validation refuses a negative balance
  to.balance += 100;
}); // flushed and committed
```

## The graph

```ts
// Through a relation: one step, or several of a relation from a model to itself.
const friends = await people.traverse(ada, "friends");
const circle = await people.traverse(ada, "friends", { depth: [1, 3], where: { role: "designer" }, orderBy: "name", limit: 20 });
const employers = await people.traverse(ada, "employer");          // typed: Company[]
const recent = await ogm.repository("Company").traverse(acme, "staff", { edge: { since: { gte: 2020 } } });

const howMany = await ogm.repository("Company").countRelated(acme, "staff", { where: { age: { gt: 30 } } });

// The shortest path between two nodes, over edges that hold now.
const path = await ogm.path(ada, dee, { via: ["knows", "works_at"], maxDepth: 6 });
path?.nodes;  // entities (nodes of no model stay as nodes)
path?.edges;  // edge records
path?.length; // steps
```

Traversals and loaded relations see the edges that hold now: an edge
ended with `onUnlink: "invalidate"` is history, not a relation.

## The query builder

For questions that join several models, a builder typed from the schema:
each name binds the nodes of one model, and rows hold their entities.

```ts
const rows = await ogm
  .match("p", "Person")
  .related("p", "employer", "c", { edge: { since: { gte: 2020 } } })
  .optional("c", "staff", "colleague", { where: { role: "manager" } })
  .where("p", { age: { gte: 18 } })
  .where("c", { name: { prefix: "Ac" } })
  .orderBy("p", "age", "desc")
  .skip(0)
  .limit(20)
  .all();
rows[0].p;         // Person
rows[0].c;         // Company
rows[0].colleague; // Person | null: optional parts are null when they do not match

await ogm.match("p", "Person").related("p", "friends", "f", { depth: [1, 2] }).pluck("f"); // each once
await ogm.match("c", "Company").related("c", "staff", "p").distinct().count();
await ogm.match("p", "Person").where("p", { name: "Ada" }).first();
ogm.match("p", "Person").where("p", { age: { gt: 30 } }).toGQ(); // { statement, params }
```

`session.match(…)` runs on a session, and inside `ogm.transaction` it sees
the transaction's writes.

## GQ by hand

Anything GQ can say, with results mapped back: nodes of the models become
entities (the session's own objects), edges stay edge records, and other
values stay as they are.

```ts
import { gq, ident } from "@grafenodb/ogm";

// Interpolated values become parameters, never text; ident() puts an identifier.
const { rows } = await ogm.query(
  gq`MATCH (p:${ident("Person")})-[r:works_at]->(c:Company)
     WHERE r.since < ${2020} AND p.joined > ${new Date("2025-01-01")}
     RETURN p, r, c.name AS company ORDER BY p.name`,
);
rows[0].p;       // a Person entity
rows[0].r;       // an edge: { id, label, from, to, props, valid_from, … }
rows[0].company; // "Acme"

// Or a string and parameters, typed as you say.
const counts = await ogm.query<{ role: string; n: number }>(
  "MATCH (p:Person) RETURN p.role AS role, count(p) AS n ORDER BY n DESC",
);

// A script: statements separated by ;, all in one transaction (all or nothing).
await ogm.script(
  `
  // Comments and strings with ; are understood.
  MERGE (c:Company {name: $company});
  MATCH (p:Person {email: $email}), (c:Company {name: $company}) CREATE (p)-[:works_at {since: 2026}]->(c);
  MATCH (p:Person)-[:works_at]->(:Company {name: $company}) RETURN count(p) AS staff
  `,
  { company: "Initech", email: "ada@example.com" },
);
await ogm.script("CREATE INDEX people_by_nickname IF NOT EXISTS FOR (p:Person) ON (p.nickname)", {}, { transaction: false });
```

`session.query` does the same on a session, inside a transaction too. The
SDK's namespace (`ogm.namespace`) is always there for everything else.

## Indexes, constraints and migrations

```ts
const plan = await ogm.schema.plan();   // what is missing, present and obsolete
await ogm.schema.apply();               // CREATE INDEX / CREATE CONSTRAINT … IF NOT EXISTS
await ogm.schema.apply({ drop: true }); // and drop the OGM's rules no longer declared
```

The schema declares, named `ogm_<label>_<properties>_<kind>`: property
indexes (`index()`, `indexes`), unique and key constraints, `IS NOT NULL`
for required properties and `IS :: TYPE` for typed ones (turn these two
off with `{ notNull: false, types: false }`). The engine then enforces them
for every writer, not only the OGM. Indexes and constraints the OGM did not
make are left alone. An index the engine made on its own (`auto_…`, under an
automatic indexing policy) is replaced by the declared one of the same
shape. One made by hand that already covers a declared index is kept and
listed in the plan's `covered`.

Data migrations run once each, in order, recorded in `OgmMigration` nodes:

```ts
await ogm.migrate([
  {
    id: "2026-12-01-lowercase-emails",
    async up({ session }) {
      for await (const person of session.repository("Person").findAll()) person.email = person.email.toLowerCase();
      await session.flush();
    },
  },
]);
```

## Errors

- `ValidationError`: the model's rules, with `issues` (`path`, `message`).
- `NotFoundError`: `getOrThrow`, or `update` of a node that is not there.
- `GrafenoError` (from `@grafenodb/client`): what the engine refused, such
  as a unique value already taken.
- `OgmError`: a schema that does not hold together, an unknown property or
  relation, an entity the session does not know.

## Development

```bash
npm install
npm run typecheck   # TypeScript 7: sources, tests and type-level checks
npm run build
npm test            # against a real engine
```

The tests start `grafeno serve --memory` from `GRAFENO_BIN`, a debug build
of the engine checked out next to this repository (`../grafeno`), or
`grafeno` on the PATH; or they use an engine already running at
`GRAFENO_URL` (with `GRAFENO_TOKEN`). Each test uses namespaces of its own.

## License

MIT or Apache-2.0, at your choice.

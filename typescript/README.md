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
gt, gte, in, prefix, exists }`; dates are compared as stored.

### Related nodes

```ts
// Eager: one statement per relation and level, however many entities.
const person = await people.getOrThrow(id, { include: ["employer", { friends: ["employer"] }] });
person.employer?.node.name;   // "Acme"
person.employer?.props.since; // 2020

// Lazy: load later, on demand.
const session = ogm.session();
const bob = await session.repository("Person").getOrThrow(bobId);
await session.load(bob, ["projects"]);
```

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
make are left alone.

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

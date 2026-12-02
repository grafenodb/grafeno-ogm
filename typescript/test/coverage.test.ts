// End to end, the paths the main suite leaves out: writes inside
// transactions (edges ended, replaced and deleted, nodes removed),
// every property kind, references, large reads, rules on several
// properties and on edges, and read-only transactions.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { GrafenoError } from "@grafenodb/client";

import { defineSchema, Ogm, OgmError, p, rel, ValidationError } from "../src/index.ts";
import { type Engine, startEngine } from "./engine.ts";
import { schema } from "./model.ts";

let engine: Engine;

before(async () => {
  engine = await startEngine();
});

after(async () => {
  await engine?.stop();
});

const kinds = defineSchema({
  Doc: {
    properties: {
      title: p.string(),
      meta: p.json<{ pages: number; tags?: string[] }>().optional(),
      seen: p.list(p.datetime()).default(() => []),
      score: p.number().optional(),
      draft: p.boolean().default(true),
      note: p.string().nullable(),
    },
    relations: {
      author: rel.one("Writer", { label: "written_by", required: true }),
      cites: rel.many("Doc", { label: "cites", properties: { page: p.integer().optional(), at: p.datetime() } }),
    },
  },
  Writer: {
    properties: { name: p.string(), born: p.datetime().optional() },
    key: ["name"],
    relations: { docs: rel.many("Doc", { label: "written_by", direction: "in" }) },
  },
  Book: {
    properties: { isbn: p.string(), edition: p.integer(), title: p.string() },
    unique: [["isbn", "edition"]],
  },
});

test("every property kind round-trips, and required relations are checked", async () => {
  const app = new Ogm(engine.namespace(), kinds);
  const session = app.session();
  const docs = session.repository("Doc");
  const writer = session.repository("Writer").create({ name: "Ada", born: new Date("1815-12-10T00:00:00.000Z") });
  assert.throws(() => docs.create({ title: "No author", note: null }), /Doc.author is required/);
  assert.throws(() => docs.create({ title: "x", note: undefined as never, author: writer }), /Doc.note is required/);

  const seen = [new Date("2026-01-02T03:04:05.006Z"), new Date("2026-02-03T04:05:06.007Z")];
  const first = docs.create({ title: "Notes", meta: { pages: 3, tags: ["a"] }, seen, score: 0.5, note: null, author: writer });
  const second = docs.create({
    title: "Sketch",
    note: "draft",
    author: writer,
    cites: [{ node: first, props: { page: 2, at: new Date("2026-03-01T00:00:00.000Z") } }],
  });
  await docs.save(second);
  assert.ok(first.id && writer.id, "the cited doc and the writer were saved with it");

  const read = await app.session().repository("Doc").getOrThrow(first.id, { include: ["author"] });
  assert.deepEqual(read.meta, { pages: 3, tags: ["a"] });
  assert.deepEqual(read.seen, seen);
  assert.ok(read.seen[0] instanceof Date);
  assert.equal(read.score, 0.5);
  assert.equal(read.draft, true);
  assert.equal(read.note, null);
  assert.equal(read.author?.name, "Ada");
  assert.deepEqual(read.author?.born, new Date("1815-12-10T00:00:00.000Z"));
  const sketch = await app.session().repository("Doc").getOrThrow(second.id, { include: ["cites"] });
  assert.equal(sketch.cites?.[0].node.title, "Notes");
  assert.deepEqual(sketch.cites?.[0].props, { page: 2, at: new Date("2026-03-01T00:00:00.000Z") });

  // Edge properties are validated too.
  const bad = app.session();
  const again = await bad.repository("Doc").getOrThrow(second.id, { include: ["cites"] });
  again.cites = [{ node: again.cites![0].node, props: { page: 1.5, at: new Date() } }];
  await assert.rejects(bad.repository("Doc").save(again), (error: unknown) => {
    assert.ok(error instanceof ValidationError);
    assert.deepEqual(error.issues.map((issue) => issue.path), ["Doc.cites[0].props.page"]);
    return true;
  });
  again.cites = [first as never];
  await assert.rejects(bad.repository("Doc").save(again), /must be a link/);

  // Filters on lists, JSON-less properties, null and existence.
  const all = app.repository("Doc");
  assert.equal(await all.count({ note: null }), 1);
  assert.equal(await all.count({ score: { exists: true } }), 1);
  assert.equal((await all.find({ where: { score: { exists: false } } })).items.length, 1);
  assert.equal(await all.count({ author: { name: "Ada" }, title: { prefix: "Sk" } }), 1);
  assert.equal(await app.repository("Writer").count({ docs: { cites: { title: "Notes" } } }), 1, "two levels deep");
});

test("a transaction ends, replaces and deletes edges and removes nodes, all in GQ", async () => {
  const app = new Ogm(engine.namespace(), schema);
  const [acme, globex] = await app.repository("Company").insert([{ name: "Acme" }, { name: "Globex" }]);
  const [p1, p2] = await app.repository("Project").insert([
    { code: "ABC-1", title: "One" },
    { code: "ABC-2", title: "Two" },
  ]);
  const [ada, bob, cy] = await app.repository("Person").insert([
    { name: "Ada", email: "ada@example.com", age: 30, employer: { node: acme, props: { since: 2020 } }, projects: [p1, p2] },
    { name: "Bob", email: "bob@example.com" },
    { name: "Cy", email: "cy@example.com" },
  ]);
  ada.friends = [bob, cy];
  await app.repository("Person").save(ada);

  const result = await app.transaction(async (session) => {
    const people = session.repository("Person");
    const person = await people.getOrThrow(ada.id, { include: ["friends", "projects"] });
    assert.equal(person.friends?.length, 2);
    person.age = undefined; // removed
    person.projects = person.projects!.filter((project) => project.code === "ABC-2"); // ended
    person.friends = person.friends!.filter((friend) => friend.name === "Bob"); // deleted
    // Never loaded: the transaction reads the stored edge first, then replaces it.
    person.employer = { node: await session.repository("Company").getOrThrow(globex.id), props: { since: 2025 } };
    const flushed = await session.flush();
    // The transaction sees its own writes.
    const inside = await session.repository("Person").list({ where: { employer: { name: "Globex" } } });
    assert.deepEqual(inside.map((p) => p.name), ["Ada"]);
    await people.delete(await people.getOrThrow(cy.id));
    assert.equal(await people.count(), 2);
    // findAll pages with offsets inside a transaction.
    const names: string[] = [];
    for await (const p of people.findAll({ orderBy: "name", limit: 1 })) names.push(p.name);
    assert.deepEqual(names, ["Ada", "Bob"]);
    assert.deepEqual((await people.getMany([ada.id, cy.id])).map((p) => p?.name ?? null), ["Ada", null]);
    return flushed;
  });
  assert.deepEqual(result, { created: 0, updated: 1, deleted: 0, edgesCreated: 1, edgesRemoved: 3 });

  const read = await app.session().repository("Person").getOrThrow(ada.id, { include: ["friends", "projects", "employer"] });
  assert.equal(read.age, undefined);
  assert.deepEqual(read.friends?.map((p) => p.name), ["Bob"]);
  assert.deepEqual(read.projects?.map((p) => p.code), ["ABC-2"]);
  assert.equal(read.employer?.node.name, "Globex");
  assert.deepEqual(read.employer?.props, { since: 2025 });
  assert.equal(await app.repository("Person").count(), 2, "Cy was deleted");
  const ended = await app.namespace.query(
    "MATCH (:Person)-[r:works_on]->(w:Work) WHERE r.@valid_to IS NOT NULL RETURN w.code",
  );
  assert.deepEqual(ended.rows, [["ABC-1"]], "the project edge was ended, not deleted");
  const edges = await app.namespace.query("MATCH (:Person)-[r:works_at]->(c) RETURN c.name");
  assert.deepEqual(edges.rows, [["Globex"]]);
});

test("new edges in a transaction carry valid_from on relations that keep history", async () => {
  const app = new Ogm(engine.namespace(), schema);
  const project = await app.repository("Project").insert({ code: "XYZ-9", title: "Nine" });
  const ada = await app.repository("Person").insert({ name: "Ada", email: "ada@example.com" });
  await app.transaction(async (session) => {
    const person = await session.repository("Person").getOrThrow(ada.id);
    person.projects = [await session.repository("Project").getOrThrow(project.id)];
  });
  const rows = await app.namespace.query("MATCH (:Person)-[r:works_on]->() RETURN r.@valid_from IS NOT NULL");
  assert.deepEqual(rows.rows, [[true]]);
  const past = await app.namespace.query("MATCH (:Person)-[r:works_on]->() VALID AT '2000-01-01' RETURN count(r)");
  assert.deepEqual(past.rows, [[0]]);
});

test("a read-only transaction reads one snapshot and refuses writes", async () => {
  const app = new Ogm(engine.namespace(), schema);
  await app.repository("Person").insert({ name: "Ada", email: "ada@example.com" });
  const count = await app.transaction(async (session) => session.repository("Person").count(), { readOnly: true });
  assert.equal(count, 1);
  await assert.rejects(
    app.transaction(async (session) => session.repository("Person").insert({ name: "Bob", email: "bob@example.com" }), { readOnly: true }),
    GrafenoError,
  );
  assert.equal(await app.repository("Person").count(), 1);
});

test("references: relate by id, set properties without reading, plain objects with ids", async () => {
  const app = new Ogm(engine.namespace(), schema);
  const acme = await app.repository("Company").insert({ name: "Acme", founded: 1999 });
  const ada = await app.repository("Person").insert({ name: "Ada", email: "ada@example.com", age: 30 });

  const session = app.session();
  const ref = session.repository("Person").ref(ada.id);
  ref.age = 31;
  const saved = await session.repository("Person").save(ref);
  assert.equal(saved.updated, 1);
  const read = await app.session().repository("Person").getOrThrow(ada.id);
  assert.deepEqual([read.name, read.email, read.age], ["Ada", "ada@example.com", 31], "only what was set changed");

  // Reading the node fills the reference in place.
  assert.equal(await session.repository("Person").get(ada.id), ref);
  assert.equal(ref.name, "Ada");

  // A plain object with an id, met in a relation, is a reference to that node.
  const other = app.session();
  const person = await other.repository("Person").getOrThrow(ada.id);
  person.employer = { node: { id: acme.id } as never, props: { since: 2001 } };
  await other.repository("Person").save(person);
  const company = await app.session().repository("Company").getOrThrow(acme.id, { include: ["staff"] });
  assert.equal(company.founded, 1999, "the company was not overwritten");
  assert.deepEqual(company.staff?.map((link) => [link.node.name, link.props.since]), [["Ada", 2001]]);

  // Session bookkeeping.
  const fresh = app.session();
  const created = fresh.repository("Person").create({ name: "New", email: "new@example.com" });
  assert.equal(fresh.isPersisted(created), false);
  assert.equal(fresh.isLoaded(created, "friends"), true, "a new entity has nothing stored to load");
  fresh.add(created);
  fresh.detach(created);
  assert.equal((await fresh.flush()).created, 0, "a detached entity is left alone");
  assert.throws(() => fresh.add({ name: "stranger" }), OgmError);
});

test("large reads go in pieces of 512 ids", async () => {
  const app = new Ogm(engine.namespace(), schema);
  const many = Array.from({ length: 600 }, (_, at) => ({ name: `P${at}`, email: `p${at}@example.com`, age: at }));
  const people = await app.repository("Person").insert(many);
  assert.equal(people.length, 600);
  const read = await app.session().repository("Person").getMany(people.map((person) => person.id));
  assert.equal(read.length, 600);
  assert.deepEqual(read.map((person) => person?.age), many.map((person) => person.age));
  const total = await app.repository("Person").count({ age: { gte: 100 } });
  assert.equal(total, 500);
  let seen = 0;
  for await (const _ of app.session().repository("Person").findAll({ where: { age: { lt: 250 } }, limit: 100 })) seen++;
  assert.equal(seen, 250);
});

test("rules on several properties and on edges are enforced by the engine", async () => {
  const app = new Ogm(engine.namespace(), kinds);
  await app.schema.apply();
  const names = (await app.schema.plan()).present;
  for (const name of ["ogm_Writer_name_key", "ogm_Book_isbn_edition_unique", "ogm_rel_cites_at_not_null", "ogm_rel_cites_page_type"]) {
    assert.ok(names.includes(name), `${name} in ${names.join(", ")}`);
  }
  const books = app.repository("Book");
  await books.insert([
    { isbn: "1", edition: 1, title: "First" },
    { isbn: "1", edition: 2, title: "Second" },
  ]);
  await assert.rejects(books.insert({ isbn: "1", edition: 1, title: "Again" }), /unique/);
  assert.equal(await books.count(), 2);
  await assert.rejects(app.namespace.query("CREATE (:Writer {born: '2000-01-01T00:00:00Z'})"), /name/);
  const writer = await app.repository("Writer").insert({ name: "Ada" });
  await assert.rejects(app.repository("Writer").insert({ name: "Ada" }), /unique|key/i);
  const [doc] = await app.repository("Doc").insert([{ title: "D", note: null, author: writer }]);
  await assert.rejects(
    app.namespace.query("MATCH (d:Doc {@id: $id}) CREATE (d)-[:cites {page: 1}]->(d)", { id: doc.id }),
    /at/,
    "an edge without its required property is refused",
  );
});

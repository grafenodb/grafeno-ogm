// End to end, the queries of 0.2.0: combined conditions, edge filters,
// bulk operations, traversals and paths, the query builder, and GQ written
// by hand (gq templates and scripts).

import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import type { Edge } from "@grafenodb/client";

import { gq, ident, Ogm, OgmError, splitStatements, ValidationError } from "../src/index.ts";
import { type Engine, startEngine } from "./engine.ts";
import { type Company, type Person, schema } from "./model.ts";

let engine: Engine;

before(async () => {
  engine = await startEngine();
});

after(async () => {
  await engine?.stop();
});

/** Ada, Bob, Cy, Dee and Eve; Acme and Globex; Ada knows Bob, Bob knows Cy, Cy knows Dee. */
async function world() {
  const app = new Ogm(engine.namespace(), schema);
  const companies = app.repository("Company");
  const [acme, globex] = await companies.insert([{ name: "Acme", founded: 1999 }, { name: "Globex" }]);
  const people = app.repository("Person");
  const [ada, bob, cy, dee, eve] = await people.insert([
    { name: "Ada", email: "ada@example.com", age: 36, role: "manager", employer: { node: acme, props: { since: 2015 } } },
    { name: "Bob", email: "bob@example.com", age: 25, employer: { node: acme, props: { since: 2022 } } },
    { name: "Cy", email: "cy@example.com", age: 41, role: "designer", employer: { node: globex, props: { since: 2019 } } },
    { name: "Dee", email: "dee@example.com", age: 29, role: "designer" },
    { name: "Eve", email: "eve@example.com" },
  ]);
  ada.friends = [bob];
  bob.friends = [cy];
  cy.friends = [dee];
  await people.save(ada, bob, cy);
  return { app, acme, globex, ada, bob, cy, dee, eve };
}

test("conditions combine with $or, $and and $not, and filter on edge properties", async () => {
  const { app } = await world();
  const people = app.repository("Person");
  const names = async (where: Parameters<typeof people.list>[0]) => (await people.list({ ...where, orderBy: "name" })).map((p) => p.name);

  assert.deepEqual(await names({ where: { $or: [{ age: { lt: 26 } }, { role: "manager" }] } }), ["Ada", "Bob"]);
  assert.deepEqual(await names({ where: { $not: { role: "engineer" } } }), ["Ada", "Cy", "Dee"]);
  assert.deepEqual(await names({ where: { $and: [{ age: { gte: 25 } }, { age: { lte: 30 } }] } }), ["Bob", "Dee"]);
  assert.deepEqual(await names({ where: { $or: [] } }), [], "no alternative: nothing");
  assert.deepEqual(await names({ where: { employer: { $edge: { since: { lt: 2020 } } } } }), ["Ada", "Cy"]);
  assert.deepEqual(await names({ where: { employer: { name: "Acme", $edge: { since: { gte: 2020 } } } } }), ["Bob"]);
  assert.deepEqual(await names({ where: { $not: { employer: {} } } }), ["Dee", "Eve"], "people with no employer");
  assert.deepEqual(await names({ where: { friends: { friends: { name: "Dee" } } } }), ["Bob", "Dee"], "a friend of a friend is Dee");
  assert.equal(await people.count({ $or: [{ employer: { name: "Globex" } }, { age: null }] }), 2);
  assert.equal(await app.repository("Company").count({ staff: { $edge: { since: 2022 } } }), 1);
  await assert.rejects(people.find({ where: { $or: [] } as never }), /list\(\) or count\(\)/);
});

test("include takes conditions, an order and a limit per relation", async () => {
  const { app, acme } = await world();
  const company = await app.session().repository("Company").getOrThrow(acme.id, {
    include: [{ staff: { orderBy: { age: "desc" }, include: ["friends"] } }],
  });
  assert.deepEqual(company.staff?.map((link) => link.node.name), ["Ada", "Bob"]);
  assert.deepEqual(company.staff?.[0].node.friends?.map((friend) => friend.name), ["Bob"]);

  const recent = await app.session().repository("Company").getOrThrow(acme.id, {
    include: [{ staff: { edge: { since: { gte: 2020 } } } }],
  });
  assert.deepEqual(recent.staff?.map((link) => [link.node.name, link.props.since]), [["Bob", 2022]]);

  const people = await app.session().repository("Person").list({
    orderBy: "name",
    include: [{ friends: { where: { age: { gt: 30 } }, orderBy: "name" } }],
  });
  assert.deepEqual(
    people.map((p) => [p.name, p.friends?.map((f) => f.name)]),
    [["Ada", []], ["Bob", ["Ada", "Cy"]], ["Cy", []], ["Dee", ["Cy"]], ["Eve", []]],
  );
  const oldest = await app.session().repository("Company").list({ orderBy: "name", include: [{ staff: { orderBy: { age: "desc" }, limit: 1 } }] });
  assert.deepEqual(oldest.map((c) => [c.name, c.staff?.map((link) => link.node.name)]), [["Acme", ["Ada"]], ["Globex", ["Cy"]]]);

  // Saving a relation loaded in part changes only the edges it holds.
  const session = app.session();
  const partial = await session.repository("Company").getOrThrow(acme.id, { include: [{ staff: { where: { name: "Bob" } } }] });
  partial.staff = [];
  await session.repository("Company").save(partial);
  const after = await app.session().repository("Company").getOrThrow(acme.id, { include: ["staff"] });
  assert.deepEqual(after.staff?.map((link) => link.node.name), ["Ada"], "Ada's edge was not loaded, so it is kept");
});

test("upsert finds by key or creates, in one MERGE", async () => {
  const app = new Ogm(engine.namespace(), schema);
  const companies = app.repository("Company");
  const acme = await companies.upsert({ name: "Acme", founded: 1999 });
  assert.equal(acme.founded, 1999);
  const again = await companies.upsert({ name: "Acme", founded: 2000 });
  assert.equal(again, acme, "the same node, the same object");
  assert.equal(acme.founded, 2000, "the object was brought up to date");
  assert.equal(await companies.count(), 1);

  const people = app.session().repository("Person");
  const ada = await people.upsert({ name: "Ada", email: "ada@example.com", role: "manager" }, { on: ["email"] });
  assert.equal(ada.role, "manager");
  const renamed = await people.upsert({ name: "Ada L.", email: "ada@example.com" }, { on: ["email"] });
  assert.equal(renamed.id, ada.id);
  assert.equal(renamed.role, "manager", "defaults apply only when it is created");
  assert.equal(renamed.name, "Ada L.");

  // Several at once never make two nodes.
  await Promise.all(Array.from({ length: 5 }, () => app.session().repository("Company").upsert({ name: "Globex" })));
  assert.equal(await companies.count({ name: "Globex" }), 1);

  // Relations given are saved after it.
  const bob = await app.session().repository("Person").upsert(
    { name: "Bob", email: "bob@example.com", employer: { node: acme, props: { since: 2024 } } },
    { on: ["email"] },
  );
  assert.equal(await app.repository("Person").count({ employer: { name: "Acme" } }), 1);
  assert.ok(bob.id);

  // Multi-label models keep every label.
  const project = await app.repository("Project").upsert({ code: "ABC-1", title: "One" }, { on: ["code"] });
  const labels = await app.query("MATCH (n {@id: $id}) RETURN labels(n) AS labels", { id: project.id });
  assert.deepEqual(labels.rows[0].labels, ["Project", "Work"]);

  await assert.rejects(people.upsert({ name: "x", email: "x@example.com" }), /identify/);
  await assert.rejects(people.upsert({ name: "x", email: "x", age: -1 }, { on: ["email"] }), ValidationError);
});

test("findOrCreate, updateMany, deleteMany and increment", async () => {
  const { app, ada, eve } = await world();
  const people = app.repository("Person");

  const found = await people.findOrCreate({ email: "ada@example.com" });
  assert.equal(found.created, false);
  assert.equal(found.entity, ada);
  const made = await people.findOrCreate({ email: "fay@example.com", age: { gte: 10 } }, { name: "Fay", age: 30 });
  assert.equal(made.created, true);
  assert.deepEqual([made.entity.name, made.entity.email, made.entity.age], ["Fay", "fay@example.com", 30]);

  const changed = await people.updateMany({ role: "designer" }, { tags: ["design"], bio: null });
  assert.equal(changed, 2);
  const cy = await people.findOne({ name: "Cy" });
  assert.deepEqual(cy?.tags, ["design"]);
  assert.equal(await people.updateMany({ name: "Cy" }, { age: undefined }), 1);
  assert.equal(cy?.age, undefined, "the session's object was brought up to date");
  await assert.rejects(people.updateMany({}, { age: -1 }), ValidationError);
  assert.equal(await people.updateMany({ name: "Nobody" }, { age: 1 }), 0);

  // Ten writers at once: no update is lost.
  await Promise.all(Array.from({ length: 10 }, () => app.session().repository("Person").increment(eve.id, { age: 1 })));
  assert.equal((await app.session().repository("Person").getOrThrow(eve.id)).age, 10);
  assert.equal(await people.increment({ role: "designer" }, { age: 2 }), 2);
  await assert.rejects(people.increment(eve.id, { name: 1 } as never), /not a numeric property/);
  await assert.rejects(people.increment(eve.id, { age: 0.5 }), /cannot grow/);

  const session = app.session();
  const loaded = await session.repository("Person").getOrThrow(ada.id, { include: ["friends"] });
  const bob = loaded.friends![0];
  assert.equal(await session.repository("Person").deleteMany({ name: { in: ["Bob", "Dee"] } }), 2);
  assert.deepEqual(loaded.friends, [], "deleted nodes leave the loaded relations");
  await assert.rejects(session.repository("Person").save(bob), /removed/);
  assert.equal(await people.count(), 4);
});

test("traverse follows a relation one or several steps; countRelated counts", async () => {
  const { app, ada, bob, acme } = await world();
  const people = app.repository("Person");
  const names = (list: Person[]) => list.map((p) => p.name);

  assert.deepEqual(names(await people.traverse(ada, "friends")), ["Bob"]);
  assert.deepEqual(names(await people.traverse(ada, "friends", { depth: 3, orderBy: "name" })), ["Bob", "Cy", "Dee"]);
  assert.deepEqual(names(await people.traverse(ada, "friends", { depth: [2, 3], orderBy: "name" })), ["Cy", "Dee"]);
  assert.deepEqual(names(await people.traverse(ada.id, "friends", { depth: 3, where: { role: "designer" }, orderBy: { age: "desc" }, limit: 1 })), ["Cy"]);
  assert.deepEqual(names(await people.traverse(bob, "friends", { orderBy: "name" })), ["Ada", "Cy"], "both directions");
  const employers: Company[] = await people.traverse(ada, "employer", { include: ["staff"] });
  assert.deepEqual(employers.map((c) => c.name), ["Acme"]);
  assert.equal(employers[0].staff?.length, 2);
  assert.deepEqual(names(await app.repository("Company").traverse(acme, "staff", { edge: { since: { gt: 2020 } } })), ["Bob"]);
  await assert.rejects(people.traverse(ada, "employer", { depth: 2 }), /same model/);
  await assert.rejects(people.traverse(ada, "friends", { depth: 0 }), /1 to 32/);

  assert.equal(await app.repository("Company").countRelated(acme, "staff"), 2);
  assert.equal(await app.repository("Company").countRelated(acme.id, "staff", { where: { age: { gt: 30 } } }), 1);
  assert.equal(await app.repository("Company").countRelated(acme, "staff", { edge: { since: 2022 } }), 1);
  assert.equal(await people.countRelated(bob, "friends"), 2);
});

test("path finds the shortest path over edges that hold now", async () => {
  const { app, ada, dee, eve, cy } = await world();
  const path = await app.path(ada, dee, { via: ["knows"] });
  assert.ok(path);
  assert.equal(path.length, 3);
  assert.deepEqual((path.nodes as Person[]).map((p) => p.name), ["Ada", "Bob", "Cy", "Dee"]);
  assert.equal(path.edges.length, 3);
  assert.ok(path.edges.every((edge: Edge) => edge.label === "knows"));
  assert.equal(path.nodes[0], app.repository("Person").ref(ada.id), "the OGM's own objects");

  const viaWork = await app.path(ada, cy, { maxDepth: 4 });
  assert.equal(viaWork?.length, 2, "through any label: Ada knows Bob, Bob knows Cy");
  assert.equal(await app.path(ada, eve), null);
  assert.equal(await app.path(ada, dee, { via: ["knows"], maxDepth: 2 }), null);
  assert.equal(await app.path(dee, ada, { via: ["knows"], direction: "out" }), null, "edges point from Ada toward Dee");
  await assert.rejects(app.path(ada, dee, { via: ["no good"] }), OgmError);
});

test("the query builder joins models, typed, with optional parts", async () => {
  const { app } = await world();

  const rows = await app
    .match("p", "Person")
    .related("p", "employer", "c")
    .where("c", { name: "Acme" })
    .orderBy("p", "age", "desc")
    .all();
  assert.deepEqual(rows.map((row) => [row.p.name, row.c.name]), [["Ada", "Acme"], ["Bob", "Acme"]]);
  assert.equal(rows[0].c, rows[1].c, "one object per node");

  const everyone = await app.match("p", "Person").optional("p", "employer", "c").orderBy("p", "name").all();
  assert.deepEqual(everyone.map((row) => [row.p.name, row.c?.name ?? null]), [
    ["Ada", "Acme"],
    ["Bob", "Acme"],
    ["Cy", "Globex"],
    ["Dee", null],
    ["Eve", null],
  ]);

  const colleagues = app
    .match("me", "Person")
    .where("me", { name: "Bob" })
    .related("me", "employer", "c")
    .related("c", "staff", "other", { where: { $not: { name: "Bob" } } });
  assert.deepEqual((await colleagues.pluck("other")).map((p) => p.name), ["Ada"]);

  const reach = app.match("a", "Person").where("a", { name: "Ada" }).related("a", "friends", "f", { depth: [1, 3] }).orderBy("f", "name");
  assert.deepEqual((await reach.pluck("f")).map((p) => p.name), ["Bob", "Cy", "Dee"]);
  assert.equal(await reach.count(), 3);

  const recent = await app.match("c", "Company").related("c", "staff", "p", { edge: { since: { gte: 2020 } } }).all();
  assert.deepEqual(recent.map((row) => row.p.name), ["Bob"]);

  const companies = app.match("c", "Company").related("c", "staff", "p").distinct();
  assert.equal(await companies.count(), 3);
  const paged = await app.match("p", "Person").orderBy("p", "name").skip(1).limit(2).all();
  assert.deepEqual(paged.map((row) => row.p.name), ["Bob", "Cy"]);
  assert.equal((await app.match("p", "Person").where("p", { name: "Nobody" }).first()), null);
  assert.equal((await app.match("p", "Person").where("p", { age: { exists: true } }).orderBy("p", "age", "desc").first())?.p.name, "Cy");

  const { statement, params } = app.match("p", "Person").where("p", { age: { gt: 30 } }).toGQ();
  assert.equal(statement, "MATCH (p:`Person`) WHERE p.`age` > $p0 RETURN p");
  assert.deepEqual(params, { p0: 30 });

  assert.throws(() => app.match("p", "Person").related("p", "nope" as never, "x"), /no relation/);
  assert.throws(() => app.match("p", "Person").related("p", "friends", "p" as never), /already bound/);
  assert.throws(() => app.match("my_p", "Person"), /letters and digits/);

  // In a transaction, the builder sees the transaction's writes.
  await app.transaction(async (session) => {
    await session.repository("Person").insert({ name: "Zed", email: "zed@example.com", employer: { node: session.repository("Company").ref((await session.repository("Company").findOne({ name: "Globex" }))!.id), props: { since: 2026 } } });
    const inside = await session.match("p", "Person").related("p", "employer", "c").where("c", { name: "Globex" }).orderBy("p", "name").pluck("p");
    assert.deepEqual(inside.map((p) => p.name), ["Cy", "Zed"]);
  });
});

test("GQ by hand: gq templates, rows of entities and edges", async () => {
  const { app, ada, acme } = await world();
  const since = 2020;
  const result = await app.query(
    gq`MATCH (p:${ident("Person")})-[r:works_at]->(c:Company) WHERE r.since < ${since} RETURN p, r, c.name AS company, {who: p, n: 1} AS map ORDER BY p.name`,
  );
  assert.deepEqual(result.columns, ["p", "r", "company", "map"]);
  assert.equal(result.rows.length, 2);
  const first = result.rows[0] as { p: Person; r: Edge; company: string; map: { who: Person; n: number } };
  assert.equal(first.p, app.repository("Person").ref(ada.id), "nodes of a model are the OGM's entities");
  assert.equal(first.p.name, "Ada");
  assert.equal(first.r.label, "works_at");
  assert.equal(first.r.props.since, 2015);
  assert.equal(first.company, "Acme");
  assert.equal(first.map.who, first.p);

  const when = new Date("2026-01-01T00:00:00.000Z");
  const nested = gq`WHERE c.name = ${"Acme"}`;
  const typed = await app.query<{ name: string; when: string }>(gq`MATCH (c:Company) ${nested} RETURN c.name AS name, ${when} AS when`);
  assert.deepEqual(typed.rows, [{ name: "Acme", when: "2026-01-01T00:00:00.000Z" }]);
  const plain = await app.query("MATCH (c:Company {@id: $id}) RETURN c", { id: acme.id });
  assert.equal((plain.rows[0].c as Company).name, "Acme");
  const raw = await app.query("CREATE (n:Unmodeled {x: 1}) RETURN n");
  assert.deepEqual((raw.rows[0].n as { labels: string[] }).labels, ["Unmodeled"], "nodes of no model stay as nodes");
  assert.throws(() => ident("not ok"), OgmError);
  assert.equal(raw.stats.nodes_created, 1);
});

test("scripts run several statements in one transaction", async () => {
  const app = new Ogm(engine.namespace(), schema);
  assert.deepEqual(
    splitStatements("CREATE (:A {s: 'a;b'}); // one; two\n/* three; */ MATCH (n) RETURN `x;y`;;  RETURN \"q;\""),
    ["CREATE (:A {s: 'a;b'})", "MATCH (n) RETURN `x;y`", 'RETURN "q;"'],
  );

  const results = await app.script(
    `
    // Two companies and their founder.
    CREATE (:Company {name: $first, founded: 1999});
    CREATE (:Company {name: 'Globex'});
    MATCH (c:Company {name: $first}) CREATE (:Person {name: 'Ada', email: 'ada@example.com'})-[:works_at {since: 2000}]->(c);
    MATCH (p:Person)-[:works_at]->(c:Company) RETURN p, c.name AS company
    `,
    { first: "Acme" },
  );
  assert.equal(results.length, 4);
  const last = results[3].rows[0] as { p: Person; company: string };
  assert.equal(last.p.name, "Ada");
  assert.equal(last.company, "Acme");

  await assert.rejects(app.script("CREATE (:Company {name: 'Initech'}); RETURN 1 +"), /./);
  assert.equal(await app.repository("Company").count({ name: "Initech" }), 0, "a failing script writes nothing");
  await assert.rejects(app.script("BEGIN; CREATE (:A)"), /leave out BEGIN/);

  await app.script("CREATE INDEX people_by_nickname IF NOT EXISTS FOR (p:Person) ON (p.nickname)", {}, { transaction: false });
  assert.ok((await app.namespace.indexes()).some((index) => index.name === "people_by_nickname"));
});

test("schema.apply takes over the indexes the engine made on its own, and leaves others' alone", async () => {
  const app = new Ogm(engine.namespace(), schema);
  await app.repository("Person").insert({ name: "Ada", email: "ada@example.com" });
  await app.namespace.query("CREATE INDEX projects_by_code_title FOR (w:Project) ON (w.code, w.title)");
  const before = await app.namespace.indexes();
  const auto = before.find((index) => index.label === "Person" && index.property === "name");
  if (auto?.origin === "auto") {
    const plan = await app.schema.plan();
    const rule = plan.create.find((item) => item.name === "ogm_Person_name_index");
    assert.ok(rule && !rule.statement.includes("IF NOT EXISTS"), "it replaces the automatic index");
  }
  const applied = await app.schema.apply();
  assert.deepEqual(applied.covered, [{ name: "ogm_Project_code_title_index", by: "projects_by_code_title" }]);
  const names = (await app.namespace.indexes()).map((index) => index.name);
  assert.ok(names.includes("ogm_Person_name_index"));
  assert.ok(names.includes("projects_by_code_title"));
  const again = await app.schema.plan();
  assert.deepEqual(again.create, [], "nothing left to create");
});

// End to end: the OGM against a real engine (see engine.ts).

import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { GrafenoError } from "@grafenodb/client";

import { defineSchema, NotFoundError, Ogm, p, rel, ValidationError } from "../src/index.ts";
import { type Engine, startEngine } from "./engine.ts";
import { schema } from "./model.ts";

let engine: Engine;

before(async () => {
  engine = await startEngine();
});

after(async () => {
  await engine?.stop();
});

function ogm(): Ogm<typeof schema.__defs> {
  return new Ogm(engine.namespace(), schema);
}

test("insert, get, update and delete one entity", async () => {
  const app = ogm();
  const people = app.repository("Person");
  const ada = await people.insert({ name: "Ada", email: "ada@example.com", age: 36, tags: ["math"] });
  assert.match(ada.id, /^[0-9a-f-]{36}$/);
  assert.equal(ada.role, "engineer");
  assert.deepEqual(ada.joined, new Date("2026-01-01T00:00:00.000Z"));

  const read = await app.session().repository("Person").getOrThrow(ada.id);
  assert.notEqual(read, ada, "another session has another object");
  assert.equal(read.name, "Ada");
  assert.deepEqual(read.tags, ["math"]);
  assert.ok(read.joined instanceof Date);
  assert.equal(await people.get(ada.id), ada, "the same session gives the same object");

  const updated = await people.update(ada.id, { age: 37, bio: null });
  assert.equal(updated, ada);
  assert.equal(ada.age, 37);
  assert.equal(ada.bio, null);
  await people.update(ada.id, { age: undefined });
  assert.equal(ada.age, undefined);
  await assert.rejects(people.update(ada.id, { age: -1 }), ValidationError);
  await assert.rejects(people.update("01a236bb-0000-7000-8000-000000000000", { age: 1 }), NotFoundError);

  ada.name = "Ada Lovelace";
  ada.tags.push("poetry");
  const saved = await people.save(ada);
  assert.deepEqual(saved, { created: 0, updated: 1, deleted: 0, edgesCreated: 0, edgesRemoved: 0 });
  assert.deepEqual(await people.save(ada), { created: 0, updated: 0, deleted: 0, edgesCreated: 0, edgesRemoved: 0 });

  await people.delete(ada);
  assert.equal(await people.get(ada.id), null);
  await assert.rejects(people.getOrThrow(ada.id), NotFoundError);
});

test("validation stops a write before anything is sent", async () => {
  const people = ogm().repository("Person");
  assert.throws(() => people.create({ name: "x", email: "x@example.com", age: -3 }), (error: unknown) => {
    assert.ok(error instanceof ValidationError);
    assert.deepEqual(error.issues, [{ path: "Person.age", message: "must be at least 0" }]);
    return true;
  });
  assert.throws(() => people.create({ name: 1 as never, email: "x" }), /Person.name must be a string/);
  assert.throws(() => people.create({ name: "x", email: "x", nickname: "y" } as never), /nickname is not a property/);

  const bob = await people.insert({ name: "Bob", email: "bob@example.com" });
  (bob as { age?: number }).age = 1.5;
  await assert.rejects(people.save(bob), /Person.age must be an integer/);
  assert.equal((await people.count()), 1);
});

test("find pages and sorts through the engine's lookups; list and count through GQ", async () => {
  const people = ogm().repository("Person");
  await people.insert(
    ["Ana", "Ben", "Cai", "Dee", "Eli", "Fay"].map((name, at) => ({
      name,
      email: `${name.toLowerCase()}@example.com`,
      age: 20 + at * 5,
      role: at % 2 ? ("designer" as const) : ("engineer" as const),
    })),
  );
  const first = await people.find({ where: { age: { gte: 25 } }, orderBy: "age", descending: true, limit: 2 });
  assert.deepEqual(first.items.map((person) => person.name), ["Fay", "Eli"]);
  assert.ok(first.next);
  const second = await people.find({ where: { age: { gte: 25 } }, orderBy: "age", descending: true, limit: 2, after: first.next! });
  assert.deepEqual(second.items.map((person) => person.name), ["Dee", "Cai"]);
  const all: string[] = [];
  for await (const person of people.findAll({ where: { role: "designer" }, orderBy: "name", limit: 1 })) all.push(person.name);
  assert.deepEqual(all, ["Ben", "Dee", "Fay"]);
  assert.equal((await people.findOne({ email: "cai@example.com" }))?.name, "Cai");
  assert.equal(await people.findOne({ email: "nobody@example.com" }), null);

  const listed = await people.list({ where: { name: { prefix: "" }, age: { lt: 40 } }, orderBy: { role: "asc", age: "desc" }, skip: 1, limit: 3 });
  // Designers (Dee 35, Ben 25) before engineers (Cai 30, Ana 20), the first skipped.
  assert.deepEqual(listed.map((person) => person.name), ["Ben", "Cai", "Ana"]);
  assert.equal(await people.count({ role: "engineer" }), 3);
  assert.equal(await people.count({ age: { in: [20, 45] } }), 2);

  const matched = await people.match("MATCH (n:Person) WHERE n.age > $age RETURN n ORDER BY n.name", { age: 40 });
  assert.deepEqual(matched.map((person) => person.name), ["Fay"]);
  const many = await people.getMany([first.items[0].id, "01a236bb-0000-7000-8000-000000000000"]);
  assert.equal(many[0], first.items[0]);
  assert.equal(many[1], null);
});

test("a graph of new objects is saved in one batch, relations with edge properties included", async () => {
  const app = ogm();
  const session = app.session();
  const people = session.repository("Person");
  const companies = session.repository("Company");
  const projects = session.repository("Project");

  const acme = companies.create({ name: "Acme", founded: 1999 });
  const grace = people.create({ name: "Grace", email: "grace@example.com" });
  const ada = people.create({
    name: "Ada",
    email: "ada@example.com",
    employer: { node: acme, props: { since: 2020 } },
    friends: [grace],
    projects: [projects.create({ code: "ENG-1", title: "Engine" })],
  });
  const result = await people.save(ada);
  assert.deepEqual(result, { created: 4, updated: 0, deleted: 0, edgesCreated: 3, edgesRemoved: 0 });
  assert.ok(acme.id && grace.id && ada.id);

  // Read it back in another session, eagerly.
  const fresh = app.session().repository("Person");
  const read = await fresh.getOrThrow(ada.id, { include: ["employer", "projects", { friends: ["employer"] }] });
  assert.equal(read.employer?.node.name, "Acme");
  assert.deepEqual(read.employer?.props, { since: 2020 });
  assert.deepEqual(read.friends?.map((friend) => friend.name), ["Grace"]);
  assert.equal(read.friends?.[0].employer, null, "loaded, and empty");
  assert.deepEqual(read.projects?.map((project) => project.code), ["ENG-1"]);

  // The other end of the same edges, and both directions of "knows".
  const company = await app.session().repository("Company").getOrThrow(acme.id, { include: ["staff"] });
  assert.deepEqual(company.staff?.map((link) => [link.node.name, link.props.since]), [["Ada", 2020]]);
  const graceRead = await fresh.getOrThrow(grace.id, { include: ["friends"] });
  assert.equal(graceRead.friends?.[0], read, "same object for the same node in one session");

  // The node carries every label of its model.
  const labels = await app.namespace.query("MATCH (n:Work) RETURN labels(n)");
  assert.deepEqual(labels.rows, [[["Project", "Work"]]]);
});

test("one failing write leaves nothing written", async () => {
  const app = ogm();
  const people = app.repository("Person");
  await people.insert({ name: "Ada", email: "ada@example.com" });
  await app.schema.apply();
  const session = app.session();
  const repo = session.repository("Person");
  const one = repo.create({ name: "One", email: "one@example.com" });
  const clash = repo.create({ name: "Clash", email: "ada@example.com", friends: [one] });
  session.add(one, clash);
  await assert.rejects(session.flush(), (error: unknown) => error instanceof GrafenoError && /unique/.test(error.message));
  assert.equal(await people.count(), 1);
  assert.equal(session.isPersisted(one), false);
  clash.email = "clash@example.com";
  assert.equal((await session.flush()).created, 2);
  assert.equal(await people.count(), 3);
});

test("relation changes: replace, unlink, invalidate, edge properties and lazy loading", async () => {
  const app = ogm();
  const session = app.session();
  const people = session.repository("Person");
  const companies = session.repository("Company");
  const projects = session.repository("Project");
  const [acme, globex] = await companies.insert([{ name: "Acme" }, { name: "Globex" }]);
  const [p1, p2] = await projects.insert([
    { code: "ABC-1", title: "One" },
    { code: "ABC-2", title: "Two" },
  ]);
  const ada = await people.insert({ name: "Ada", email: "ada@example.com", employer: { node: acme, props: { since: 2020 } }, projects: [p1, p2] });

  // Change the edge's properties: the edge is replaced.
  ada.employer = { node: acme, props: { since: 2021 } };
  assert.deepEqual(await people.save(ada), { created: 0, updated: 0, deleted: 0, edgesCreated: 1, edgesRemoved: 1 });
  // Move to another company.
  ada.employer = { node: globex, props: { since: 2024 } };
  await people.save(ada);
  // Leave a project: works_on is invalidated, so it stays in the history.
  ada.projects = [p2];
  assert.deepEqual(await people.save(ada), { created: 0, updated: 0, deleted: 0, edgesCreated: 0, edgesRemoved: 1 });

  const other = app.session();
  const read = await other.repository("Person").getOrThrow(ada.id);
  const before = read.employer;
  assert.equal(before, undefined, "not loaded");
  assert.equal(other.isLoaded(read, "employer"), false);
  await other.load(read, ["employer", "projects"]);
  assert.equal(read.employer?.node.name, "Globex");
  assert.deepEqual(read.employer?.props, { since: 2024 });
  assert.deepEqual(read.projects?.map((project) => project.code), ["ABC-2"]);
  const edges = await app.namespace.query("MATCH (:Person)-[r:works_at]->(c:Company) RETURN c.name");
  assert.deepEqual(edges.rows, [["Globex"]], "works_at edges were deleted");
  const history = await app.namespace.query(
    "MATCH (:Person)-[r:works_on]->(w:Work) VALID AT '2000-01-01' RETURN w.code",
  );
  assert.deepEqual(history.rows, [], "no project before they began");
  const all = await app.namespace.query("MATCH (:Person)-[r:works_on]->(w:Work) RETURN w.code, r.@valid_to IS NULL ORDER BY w.code");
  assert.deepEqual(all.rows, [["ABC-1", false], ["ABC-2", true]], "the ended edge is kept, with its end");

  // Assigning a relation that was never loaded replaces the stored edges.
  const third = app.session().repository("Person");
  const again = await third.getOrThrow(ada.id);
  again.employer = null;
  assert.deepEqual(await third.save(again), { created: 0, updated: 0, deleted: 0, edgesCreated: 0, edgesRemoved: 1 });
  assert.equal(await app.repository("Company").count({ staff: { name: "Ada" } }), 0);

  // A reference relates a node by id without reading it.
  const fourth = app.session();
  const ref = fourth.repository("Person").ref(ada.id);
  ref.employer = { node: fourth.repository("Company").ref(acme.id), props: { since: 2026 } };
  await fourth.repository("Person").save(ref);
  assert.equal(await app.repository("Person").count({ employer: { name: "Acme" } }), 1);
  assert.equal((await app.session().repository("Person").getOrThrow(ada.id)).name, "Ada", "the reference changed no property");
});

test("both-direction relations, removal and the other side's loaded values", async () => {
  const app = ogm();
  const session = app.session();
  const people = session.repository("Person");
  const [a, b, c] = await people.insert([
    { name: "A", email: "a@example.com" },
    { name: "B", email: "b@example.com" },
    { name: "C", email: "c@example.com" },
  ]);
  a.friends = [b];
  b.friends = [a];
  const saved = await people.save(a, b);
  assert.equal(saved.edgesCreated, 1, "one knows edge for the pair");
  await session.load([a, b, c], ["friends"]);
  assert.deepEqual(b.friends.map((friend) => friend.name), ["A"]);

  c.friends = [a];
  await people.save(c);
  await session.load(a, "friends");
  assert.deepEqual(a.friends?.map((friend) => friend.name).sort(), ["B", "C"]);

  // Unlinking on one side updates the other side's loaded value.
  a.friends = a.friends!.filter((friend) => friend !== b);
  await people.save(a);
  assert.deepEqual(b.friends, []);

  // Removing a node removes it from loaded relations.
  await people.delete(c);
  assert.deepEqual(a.friends, []);
  assert.equal(await people.count(), 2);
  await assert.rejects(people.save(c), /removed|does not know/);
});

test("a transaction reads its own writes and commits or rolls back as one", async () => {
  const app = ogm();
  const acme = await app.repository("Company").insert({ name: "Acme" });

  const ada = await app.transaction(async (session) => {
    const people = session.repository("Person");
    const company = await session.repository("Company").getOrThrow(acme.id);
    const person = people.create({ name: "Ada", email: "ada@example.com", employer: { node: company, props: { since: 2020 } } });
    await people.save(person);
    assert.equal((await people.find({ where: { name: "Ada" } })).items[0], person, "the transaction sees its write");
    assert.equal(await people.count({ employer: { name: "Acme" } }), 1);
    person.age = 40; // flushed at the end
    return person;
  });
  const read = await app.session().repository("Person").getOrThrow(ada.id, { include: ["employer"] });
  assert.equal(read.age, 40);
  assert.equal(read.employer?.node.name, "Acme");

  await assert.rejects(
    app.transaction(async (session) => {
      await session.repository("Person").insert({ name: "Ghost", email: "ghost@example.com" });
      throw new Error("changed my mind");
    }),
    /changed my mind/,
  );
  assert.equal(await app.repository("Person").count({ name: "Ghost" }), 0);

  await assert.rejects(
    app.transaction(async (session) => session.repository("Person").insert({ id: "01a236bb-0000-7000-8000-000000000001", name: "X", email: "x" })),
    /in a batch/,
  );
});

test("entities created with ids of their own are upserted", async () => {
  const app = ogm();
  const people = app.session().repository("Person");
  const id = "01a236bb-0000-7000-8000-00000000abcd";
  const ada = await people.insert({ id, name: "Ada", email: "ada@example.com" });
  assert.equal(ada.id, id);
  const again = await app.session().repository("Person").insert({ id, name: "Ada L.", email: "ada@example.com" });
  assert.equal(again.id, id);
  assert.equal(await app.repository("Person").count(), 1);
  assert.equal((await app.session().repository("Person").getOrThrow(id)).name, "Ada L.");
});

test("schema rules: plan, apply, enforce and drop what is obsolete", async () => {
  const app = ogm();
  const before = await app.schema.plan();
  assert.equal(before.present.length, 0);
  assert.ok(before.create.length > 10);
  const applied = await app.schema.apply();
  assert.deepEqual(applied.create.map((rule) => rule.name), before.create.map((rule) => rule.name));
  const after = await app.schema.plan();
  assert.equal(after.create.length, 0);
  assert.equal(after.present.length, before.create.length);

  // The engine enforces them for every writer, not only the OGM.
  await assert.rejects(app.namespace.query("CREATE (:Person {name: 'No email', email: 1})"), /STRING/);
  await assert.rejects(app.namespace.query("CREATE (:Company {founded: 1})"), /name/);
  const indexes = await app.namespace.indexes();
  assert.ok(indexes.some((index) => index.name === "ogm_Person_name_index"));

  // A smaller schema: its plan names what the OGM made and no longer declares.
  const smaller = defineSchema({ Person: { properties: { name: p.string().index() } } });
  const shrunk = new Ogm(app.namespace, smaller);
  const plan = await shrunk.schema.plan();
  assert.ok(plan.obsolete.some((rule) => rule.name === "ogm_Person_email_unique"));
  await app.namespace.query("CREATE INDEX not_ours IF NOT EXISTS FOR (n:Person) ON (n.age)");
  await shrunk.schema.apply({ drop: true });
  const left = (await app.namespace.indexes()).map((index) => index.name).sort();
  assert.ok(left.includes("not_ours"), "an index the OGM did not make is kept");
  assert.ok(!left.includes("ogm_Person_email_unique"));
  assert.deepEqual((await shrunk.schema.plan()).obsolete, []);
});

test("data migrations run once each, in order", async () => {
  const app = ogm();
  await app.repository("Person").insert([
    { name: "ada", email: "ada@example.com" },
    { name: "bob", email: "bob@example.com" },
  ]);
  const ran: string[] = [];
  const migrations = [
    {
      id: "001-capitalize",
      description: "Capitalize names",
      async up({ session }: { session: import("../src/index.ts").Session<typeof schema.__defs> }) {
        ran.push("001");
        const people = session.repository("Person");
        for await (const person of people.findAll()) person.name = person.name[0].toUpperCase() + person.name.slice(1);
        await session.flush();
      },
    },
    {
      id: "002-tag",
      async up({ namespace }: { namespace: import("@grafenodb/client").Namespace }) {
        ran.push("002");
        await namespace.query("MATCH (n:Person) SET n.tags = ['migrated']");
      },
    },
  ];
  assert.deepEqual(await app.migrate(migrations), ["001-capitalize", "002-tag"]);
  assert.deepEqual(await app.migrate(migrations), []);
  assert.deepEqual(ran, ["001", "002"]);
  assert.deepEqual(await app.appliedMigrations(), ["001-capitalize", "002-tag"]);
  const names = (await app.session().repository("Person").list({ orderBy: "name" })).map((person) => [person.name, person.tags]);
  assert.deepEqual(names, [
    ["Ada", ["migrated"]],
    ["Bob", ["migrated"]],
  ]);
});

class Account {
  declare id: string;
  declare owner: string;
  declare balance: number;
  declare transfers?: Account[];

  deposit(amount: number): void {
    this.balance += amount;
  }
}

test("models declared as classes get instances with their methods", async () => {
  const bank = defineSchema({
    Account: {
      class: Account,
      properties: { owner: p.string().unique(), balance: p.integer().min(0).default(0) },
      relations: { transfers: rel.many("Account", { label: "sent_to" }) },
    },
  });
  const app = new Ogm(engine.namespace(), bank);
  await app.schema.apply();
  const accounts = app.repository("Account");
  const alice = await accounts.insert({ owner: "alice" });
  assert.ok(alice instanceof Account);
  assert.equal(alice.balance, 0);
  alice.deposit(100);
  const bob = accounts.create({ owner: "bob", balance: 5 });
  alice.transfers = [bob];
  await accounts.save(alice);

  const other = app.session();
  const read = await other.repository("Account").getOrThrow(alice.id, { include: ["transfers"] });
  assert.ok(read instanceof Account);
  assert.equal(read.balance, 100);
  assert.ok(read.transfers?.[0] instanceof Account);
  assert.equal(read.transfers?.[0].owner, "bob");

  read.deposit(-500);
  await assert.rejects(other.repository("Account").save(read), ValidationError);
});

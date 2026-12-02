// The schema, validation, encoding, filters and declared rules: no engine.

import { test } from "node:test";
import assert from "node:assert/strict";

import { defineSchema, type Issue, OgmError, p, rel } from "../src/index.ts";
import { declaredRules } from "../src/migrations.ts";
import { compileFind, compileGq, compileOrder, Params } from "../src/where.ts";
import { schema } from "./model.ts";

function issues(prop: ReturnType<typeof p.string> | { validate(v: unknown, path: string, out: Issue[]): void }, value: unknown) {
  const out: Issue[] = [];
  prop.validate(value, "x", out);
  return out.map((issue) => issue.message);
}

test("models resolve labels, properties and relations", () => {
  const person = schema.model("Person");
  assert.equal(person.label, "Person");
  assert.deepEqual([...person.properties.keys()], ["name", "email", "age", "role", "joined", "tags", "bio"]);
  const employer = person.relations.get("employer")!;
  assert.equal(employer.target.name, "Company");
  assert.equal(employer.direction, "out");
  assert.deepEqual([...employer.properties!.keys()], ["since"]);
  assert.deepEqual(schema.model("Project").labels, ["Project", "Work"]);
  assert.equal(person.relations.get("projects")!.onUnlink, "invalidate");
});

test("a schema that does not hold together is refused", () => {
  assert.throws(() => defineSchema({ A: { properties: {}, relations: { b: rel.one("B", { label: "x" }) } } }), /not a model/);
  assert.throws(() => defineSchema({ A: { properties: { id: p.string() } } }), /node id/);
  assert.throws(() => defineSchema({ A: { properties: { "bad name": p.string() } } }), OgmError);
  assert.throws(() => defineSchema({ A: { properties: { x: p.string() }, relations: { x: rel.one("A", { label: "y" }) } } }), /both/);
  assert.throws(() => defineSchema({ A: { properties: { x: p.string() }, indexes: [["y"]] } }), /not a property/);
  assert.throws(() => defineSchema({ A: { properties: {}, relations: { r: rel.many("A", { label: "has space" }) } } }), /edge label/);
});

test("properties check their values", () => {
  assert.deepEqual(issues(p.string(), undefined), ["is required"]);
  assert.deepEqual(issues(p.string().optional(), undefined), []);
  assert.deepEqual(issues(p.string(), null), ["may not be null"]);
  assert.deepEqual(issues(p.string().nullable(), null), []);
  assert.deepEqual(issues(p.string(), 3), ["must be a string"]);
  assert.deepEqual(issues(p.integer(), 1.5), ["must be an integer"]);
  assert.deepEqual(issues(p.number(), Number.NaN), ["must be a finite number"]);
  assert.deepEqual(issues(p.integer().min(0).max(10), 11), ["must be at most 10"]);
  assert.deepEqual(issues(p.string().min(2), "a"), ["must be at least 2"]);
  assert.deepEqual(issues(p.string().pattern(/^\d+$/), "a1"), ["must match /^\\d+$/"]);
  assert.deepEqual(issues(p.enum(["a", "b"]), "c"), ['must be one of "a", "b"']);
  assert.deepEqual(issues(p.datetime(), "2026-01-01"), ["must be a valid Date"]);
  assert.deepEqual(issues(p.list(p.integer()), [1, "2"]), ["must be an integer"]);
  assert.deepEqual(issues(p.json(), [1]), ["must be a plain object"]);
  assert.deepEqual(issues(p.integer().check((v) => v % 2 === 0, "must be even"), 3), ["must be even"]);
});

test("values are stored as the engine keeps them and read back", () => {
  const when = new Date("2026-05-06T07:08:09.010Z");
  assert.equal(p.datetime().encode(when), "2026-05-06T07:08:09.010Z");
  assert.deepEqual(p.datetime().decode("2026-05-06T07:08:09.010Z"), when);
  assert.deepEqual(p.list(p.datetime()).encode([when]), ["2026-05-06T07:08:09.010Z"]);
  assert.equal(p.string().nullable().encode(null), null);
  let calls = 0;
  const stamp = p.integer().default(() => ++calls);
  assert.equal(stamp.makeDefault(), 1);
  assert.equal(stamp.makeDefault(), 2);
});

test("filters compile to lookup conditions and to GQ", () => {
  const person = schema.model("Person");
  const when = new Date("2026-01-01T00:00:00.000Z");
  assert.deepEqual(compileFind(person, { name: "Ada", age: { gte: 18, lt: 65 }, joined: { gt: when }, bio: null }), {
    name: "Ada",
    age: { gte: 18, lt: 65 },
    joined: { gt: "2026-01-01T00:00:00.000Z" },
    bio: { exists: false },
  });
  assert.throws(() => compileFind(person, { employer: { name: "x" } }), /list\(\) or count\(\)/);
  assert.throws(() => compileFind(person, { nope: 1 }), /no property "nope"/);

  const params = new Params();
  const gq = compileGq(person, { name: { prefix: "A" }, age: { in: [1, 2] }, employer: { name: "Acme" } }, "n", params);
  assert.equal(
    gq,
    "n.`name` STARTS WITH $p0 AND n.`age` IN $p1 AND EXISTS { MATCH (n)-[r_1:`works_at`]->(m_0:`Company`) " +
      "WHERE (r_1.@valid_to IS NULL OR r_1.@valid_to > $now) AND m_0.`name` = $p2 }",
  );
  assert.deepEqual(Object.keys(params.values).sort(), ["now", "p0", "p1", "p2"]);
  assert.equal(params.values.p2, "Acme");

  const logic = new Params();
  assert.equal(
    compileGq(person, { $or: [{ age: { lt: 18 } }, { $not: { role: "engineer" } }], employer: { $edge: { since: { gte: 2020 } } } }, "n", logic),
    "((n.`age` < $p0) OR (NOT (n.`role` = $p1))) AND EXISTS { MATCH (n)-[r_1:`works_at`]->(m_0:`Company`) " +
      "WHERE (r_1.@valid_to IS NULL OR r_1.@valid_to > $now) AND r_1.`since` >= $p2 }",
  );
  assert.equal(compileGq(person, { $or: [] }, "n", new Params()), "false");
  assert.throws(() => compileGq(person, { friends: { $edge: { since: 1 } } }, "n", new Params()), /no edge properties/);
  assert.throws(() => compileGq(person, { employer: { $edge: { nope: 1 } } }, "n", new Params()), /no edge property "nope"/);
  assert.throws(() => compileFind(person, { $or: [] }), /list\(\) or count\(\) for \$or/);
  assert.equal(compileOrder(person, { age: "desc", name: "asc" }, "n"), " ORDER BY n.`age` DESC, n.`name`");
  assert.throws(() => compileOrder(person, { age: "down" } as never, "n"), /asc/);
});

test("the schema declares indexes and constraints, named ogm_…", () => {
  const rules = declaredRules(schema);
  const names = rules.map((rule) => rule.name);
  for (const name of [
    "ogm_Person_name_index",
    "ogm_Person_name_not_null",
    "ogm_Person_name_type",
    "ogm_Person_email_unique",
    "ogm_Person_age_type",
    "ogm_Person_joined_type",
    "ogm_Company_name_key",
    "ogm_Project_code_title_index",
    "ogm_rel_works_at_since_not_null",
  ]) {
    assert.ok(names.includes(name), `${name} in ${names.join(", ")}`);
  }
  assert.ok(!names.includes("ogm_Person_age_not_null"), "optional: no not-null rule");
  assert.ok(!names.includes("ogm_Person_bio_not_null"), "nullable: no not-null rule");
  assert.ok(!names.includes("ogm_Project_budget_type"), "numbers have no engine type");
  assert.equal(
    rules.find((rule) => rule.name === "ogm_Person_joined_type")!.statement,
    "CREATE CONSTRAINT ogm_Person_joined_type IF NOT EXISTS FOR (n:`Person`) REQUIRE n.`joined` IS :: DATETIME",
  );
  assert.equal(new Set(names).size, names.length);
  const light = declaredRules(schema, { notNull: false, types: false }).map((rule) => rule.name);
  assert.ok(light.every((name) => !name.endsWith("_not_null") && !name.endsWith("_type")));
});

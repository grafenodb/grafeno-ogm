// Type-level checks: compiled by `npm run typecheck`, never run. Each
// `@ts-expect-error` must be an error, so the inferred types stay strict.

import type { Grafeno } from "@grafenodb/client";

import { defineSchema, type EntityOf, type InputOf, type Link, Ogm, p, rel } from "../src/index.ts";
import { type Company, type Person, type Project, schema } from "./model.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function expectType<T extends true>(): T | void {}

// Properties: required, optional, defaults, enums, lists, dates, nullable.
expectType<Equal<Person["name"], string>>();
expectType<Equal<Person["age"], number | undefined>>();
expectType<Equal<Person["role"], "engineer" | "designer" | "manager">>();
expectType<Equal<Person["joined"], Date>>();
expectType<Equal<Person["tags"], string[]>>();
expectType<Equal<Person["bio"], string | null | undefined>>();
expectType<Equal<Project["budget"], number | undefined>>();

// Relations: entities, links with edge properties, lists, cycles.
expectType<Equal<Person["friends"], Person[] | undefined>>();
expectType<Equal<Person["employer"], Link<Company, { since: number }> | null | undefined>>();
expectType<Equal<Company["staff"], Link<Person, { since: number }>[] | undefined>>();
expectType<Equal<Project["lead"], Person | null | undefined>>();

// Inputs: defaults and optional properties may be left out, the rest may not.
const input: InputOf<typeof schema, "Person"> = { name: "Ada", email: "ada@example.com" };
// @ts-expect-error email is required
const missing: InputOf<typeof schema, "Person"> = { name: "Ada" };
// @ts-expect-error not one of the enum's values
const wrongRole: InputOf<typeof schema, "Person"> = { name: "Ada", email: "a", role: "chef" };

declare const client: Grafeno;
const ogm = new Ogm(client.namespace("types"), schema);
const people = ogm.repository("Person");

async function reads(): Promise<void> {
  const page = await people.find({ where: { age: { gte: 18 }, role: "designer" }, orderBy: "age", include: ["employer"] });
  expectType<Equal<(typeof page.items)[number], Person>>();
  // @ts-expect-error no such property
  await people.find({ where: { nickname: "x" } });
  // @ts-expect-error find sorts by a property
  await people.find({ orderBy: "employer" });
  // @ts-expect-error find takes property conditions only
  await people.find({ where: { employer: { name: "Acme" } } });
  await people.list({ where: { employer: { name: { prefix: "Ac" } } }, orderBy: { age: "desc", name: "asc" } });
  // @ts-expect-error no such relation
  await people.get("id", { include: ["enemies"] });
  await people.get("id", { include: [{ friends: ["employer", { projects: ["lead"] }] }] });
  // @ts-expect-error Company has no relation "projects"
  await ogm.repository("Company").get("id", { include: [{ staff: ["employer"] }, "projects"] });
  // @ts-expect-error no model named Planet
  ogm.repository("Planet");
  // @ts-expect-error update takes properties of the model
  await people.update("id", { nickname: "x" });

  // Combined conditions and edge filters.
  await people.count({ $or: [{ age: { lt: 18 } }, { employer: { $edge: { since: { gte: 2020 } } } }], $not: { role: "manager" } });
  // @ts-expect-error friends has no edge properties
  await people.count({ friends: { $edge: { since: 1 } } });
  // @ts-expect-error since is a number
  await people.count({ employer: { $edge: { since: "x" } } });

  // Include with options, typed by the related model and its edge.
  await ogm.repository("Company").get("id", { include: [{ staff: { where: { age: { gt: 30 } }, edge: { since: 2020 }, orderBy: { age: "desc" }, limit: 2 } }] });
  // @ts-expect-error Person has no property "founded"
  await ogm.repository("Company").get("id", { include: [{ staff: { where: { founded: 1 } } }] });

  // Bulk operations.
  const upserted: Person = await people.upsert({ name: "Ada", email: "a" }, { on: ["email"] });
  // @ts-expect-error upsert finds by properties of the model
  await people.upsert({ name: "Ada", email: "a" }, { on: ["employer"] });
  const { entity, created } = await people.findOrCreate({ email: "a" }, { name: "Ada" });
  expectType<Equal<typeof entity, Person>>();
  expectType<Equal<typeof created, boolean>>();
  await people.updateMany({ role: "designer" }, { tags: [] });
  await people.increment({ name: "Ada" }, { age: 1 });
  // @ts-expect-error only numeric properties grow
  await people.increment("id", { name: 1 });

  // Traversal, typed by the relation's target.
  const companies = await people.traverse(upserted, "employer");
  expectType<Equal<(typeof companies)[number], Company>>();
  await people.traverse("id", "friends", { depth: [1, 3], where: { role: "designer" } });
  // @ts-expect-error no such relation
  await people.traverse("id", "enemies");

  // The query builder: rows typed by name, optional parts nullable.
  const rows = await ogm.match("p", "Person").related("p", "employer", "c").optional("c", "staff", "s").where("c", { name: "Acme" }).all();
  expectType<Equal<(typeof rows)[number]["p"], Person>>();
  expectType<Equal<(typeof rows)[number]["c"], Company>>();
  expectType<Equal<(typeof rows)[number]["s"], Person | null>>();
  // @ts-expect-error no name "x" is bound
  ogm.match("p", "Person").where("x", {});
  // @ts-expect-error Company has no relation "friends"
  ogm.match("c", "Company").related("c", "friends", "f");
  // @ts-expect-error Person has no property "founded"
  ogm.match("p", "Person").orderBy("p", "founded");
  const leads: Person[] = await ogm.match("w", "Project").related("w", "lead", "l").pluck("l");
  void leads;
}

// Models declared as classes: the class is the entity type.
class Tag {
  declare id: string;
  declare name: string;
  declare parent?: Tag | null;
  label(): string {
    return `#${this.name}`;
  }
}
const tags = defineSchema({
  Tag: { class: Tag, properties: { name: p.string().unique() }, relations: { parent: rel.one("Tag", { label: "under" }) } },
});
expectType<Equal<EntityOf<typeof tags, "Tag">, Tag & { id: string }>>();
async function classes(): Promise<void> {
  const repo = new Ogm(client.namespace("tags"), tags).repository("Tag");
  const tag = repo.create({ name: "graphs" });
  tag.parent = repo.create({ name: "data" });
  tag.label();
  // @ts-expect-error name is a string
  repo.create({ name: 1 });
}

export { input, missing, wrongRole, reads, classes };

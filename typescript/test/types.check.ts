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

// The schema the tests use: people, the companies they work at, the
// projects they work on, and friendships.

import { defineSchema, type EntityOf, p, rel } from "../src/index.ts";

export const schema = defineSchema({
  Person: {
    properties: {
      name: p.string().index(),
      email: p.string().unique(),
      age: p.integer().min(0).optional(),
      role: p.enum(["engineer", "designer", "manager"]).default("engineer"),
      joined: p.datetime().default(() => new Date("2026-01-01T00:00:00.000Z")),
      tags: p.list(p.string()).default(() => []),
      bio: p.string().nullable().optional(),
    },
    relations: {
      employer: rel.one("Company", { label: "works_at", properties: { since: p.integer().min(1900) } }),
      friends: rel.many("Person", { label: "knows", direction: "both" }),
      projects: rel.many("Project", { label: "works_on", onUnlink: "invalidate" }),
    },
  },
  Company: {
    properties: {
      name: p.string().key(),
      founded: p.integer().optional(),
    },
    relations: {
      staff: rel.many("Person", { label: "works_at", direction: "in", properties: { since: p.integer() } }),
    },
  },
  Project: {
    labels: ["Work"],
    properties: {
      code: p.string().pattern(/^[A-Z]{3}-\d+$/),
      title: p.string(),
      budget: p.number().optional(),
    },
    indexes: [["code", "title"]],
    relations: {
      lead: rel.one("Person", { label: "leads", direction: "in" }),
    },
  },
});

export type Person = EntityOf<typeof schema, "Person">;
export type Company = EntityOf<typeof schema, "Company">;
export type Project = EntityOf<typeof schema, "Project">;

// The engine rules a schema declares (property indexes and constraints),
// compared with what the namespace has, and data migrations run once each.

import type { Namespace } from "@grafenodb/client";

import type { Prop } from "./props.ts";
import { type ModelMeta, q, type Schema } from "./schema.ts";

/** One index or constraint the OGM manages, named `ogm_…`. */
export interface Rule {
  name: string;
  kind: "index" | "constraint";
  /** The statement that creates it. */
  statement: string;
  /** For an index: what it covers, as `SHOW INDEXES` lists it. */
  shape?: { on: "nodes" | "edges"; label: string; property: string };
}

/** What `apply` would do. */
export interface SchemaPlan {
  /** Declared and missing. An index the engine made on its own with the same shape is replaced by it. */
  create: Rule[];
  /** Made by the OGM earlier and no longer declared: dropped by `apply({ drop: true })`. */
  obsolete: { name: string; kind: "index" | "constraint"; statement: string }[];
  /** Declared and present. */
  present: string[];
  /** Declared indexes another index (made by hand, under another name) already covers: left as they are. */
  covered: { name: string; by: string }[];
}

export interface RuleOptions {
  /** `IS NOT NULL` for required properties (default true). */
  notNull?: boolean;
  /** `IS :: TYPE` for typed properties (default true). */
  types?: boolean;
}

export interface ApplyOptions extends RuleOptions {
  /** Drop the OGM's indexes and constraints that are no longer declared (default false). */
  drop?: boolean;
}

/** The indexes and constraints a schema declares. */
export function declaredRules(schema: Schema, options: RuleOptions = {}): Rule[] {
  const notNull = options.notNull ?? true;
  const types = options.types ?? true;
  const rules = new Map<string, Rule>();
  const add = (rule: Rule) => rules.set(rule.name, rule);
  const forNode = (meta: ModelMeta) => `FOR (n:${q(meta.label)})`;
  const fields = (variable: string, props: string[]) =>
    props.length === 1 ? `${variable}.${q(props[0])}` : `(${props.map((prop) => `${variable}.${q(prop)}`).join(", ")})`;

  const propertyRules = (
    owner: string,
    target: string,
    variable: string,
    properties: Map<string, Prop<unknown, boolean, boolean>>,
    on: "nodes" | "edges",
    label: string,
  ) => {
    for (const [name, prop] of properties) {
      const base = `ogm_${owner}_${name}`;
      const { config } = prop;
      if (config.key) {
        add({ name: `${base}_key`, kind: "constraint", statement: `CREATE CONSTRAINT ${base}_key IF NOT EXISTS ${target} REQUIRE (${variable}.${q(name)}) IS KEY` });
      } else if (config.unique) {
        add({ name: `${base}_unique`, kind: "constraint", statement: `CREATE CONSTRAINT ${base}_unique IF NOT EXISTS ${target} REQUIRE ${variable}.${q(name)} IS UNIQUE` });
      } else if (config.index) {
        add({
          name: `${base}_index`,
          kind: "index",
          statement: `CREATE INDEX ${base}_index IF NOT EXISTS ${target} ON (${variable}.${q(name)})`,
          shape: { on, label, property: name },
        });
      }
      if (notNull && !config.optional && !config.nullable && !config.key) {
        add({ name: `${base}_not_null`, kind: "constraint", statement: `CREATE CONSTRAINT ${base}_not_null IF NOT EXISTS ${target} REQUIRE ${variable}.${q(name)} IS NOT NULL` });
      }
      const type = prop.engineType;
      if (types && type) {
        add({ name: `${base}_type`, kind: "constraint", statement: `CREATE CONSTRAINT ${base}_type IF NOT EXISTS ${target} REQUIRE ${variable}.${q(name)} IS :: ${type}` });
      }
    }
  };

  for (const meta of schema.models.values()) {
    propertyRules(meta.label, forNode(meta), "n", meta.properties, "nodes", meta.label);
    for (const props of meta.indexes) {
      const name = `ogm_${meta.label}_${props.join("_")}_index`;
      add({
        name,
        kind: "index",
        statement: `CREATE INDEX ${name} IF NOT EXISTS ${forNode(meta)} ON (${props.map((prop) => `n.${q(prop)}`).join(", ")})`,
        shape: { on: "nodes", label: meta.label, property: props.join(", ") },
      });
    }
    for (const props of meta.unique) {
      const name = `ogm_${meta.label}_${props.join("_")}_unique`;
      add({ name, kind: "constraint", statement: `CREATE CONSTRAINT ${name} IF NOT EXISTS ${forNode(meta)} REQUIRE ${fields("n", props)} IS UNIQUE` });
    }
    if (meta.key) {
      const name = `ogm_${meta.label}_${meta.key.join("_")}_key`;
      add({ name, kind: "constraint", statement: `CREATE CONSTRAINT ${name} IF NOT EXISTS ${forNode(meta)} REQUIRE (${meta.key.map((prop) => `n.${q(prop)}`).join(", ")}) IS KEY` });
    }
    for (const relation of meta.relations.values()) {
      if (relation.properties) {
        propertyRules(`rel_${relation.label}`, `FOR ()-[r:${q(relation.label)}]-()`, "r", relation.properties, "edges", relation.label);
      }
    }
  }
  return [...rules.values()];
}

function rows(result: { columns: string[]; rows: unknown[][] }): Record<string, unknown>[] {
  return result.rows.map((row) => Object.fromEntries(result.columns.map((column, at) => [column, row[at]])));
}

/** Compares a schema's rules with the namespace's. */
export async function planSchema(namespace: Namespace, schema: Schema, options: RuleOptions = {}): Promise<SchemaPlan> {
  const declared = declaredRules(schema, options);
  const constraints = new Set(rows(await namespace.query("SHOW CONSTRAINTS")).map((row) => String(row.name)));
  const indexRows = rows(await namespace.query("SHOW INDEXES"));
  const existing = new Map<string, "index" | "constraint">();
  for (const row of indexRows) if (!constraints.has(String(row.name))) existing.set(String(row.name), "index");
  for (const name of constraints) existing.set(name, "constraint");
  const wanted = new Set(declared.map((rule) => rule.name));
  const create: Rule[] = [];
  const covered: { name: string; by: string }[] = [];
  for (const rule of declared) {
    if (existing.has(rule.name)) continue;
    const shape = rule.shape;
    const same = shape
      ? indexRows.find(
          (row) =>
            !row.unique &&
            (row.on ?? "nodes") === shape.on &&
            row.label === shape.label &&
            row.property === shape.property &&
            (row.kind ?? "value") === "value",
        )
      : undefined;
    if (!same) create.push(rule);
    // An index the engine made on its own is replaced by a CREATE INDEX of the same shape.
    else if (same.origin === "auto") create.push({ ...rule, statement: rule.statement.replace(" IF NOT EXISTS", "") });
    else covered.push({ name: rule.name, by: String(same.name) });
  }
  return {
    create,
    covered,
    present: declared.filter((rule) => existing.has(rule.name)).map((rule) => rule.name),
    obsolete: [...existing]
      .filter(([name]) => name.startsWith("ogm_") && !wanted.has(name))
      .map(([name, kind]) => ({ name, kind, statement: `DROP ${kind === "index" ? "INDEX" : "CONSTRAINT"} ${name} IF EXISTS` })),
  };
}

/** Creates the missing rules (and, with `drop`, drops the obsolete ones); returns the plan it carried out. */
export async function applySchema(namespace: Namespace, schema: Schema, options: ApplyOptions = {}): Promise<SchemaPlan> {
  const plan = await planSchema(namespace, schema, options);
  if (options.drop) for (const rule of plan.obsolete) await namespace.query(rule.statement);
  for (const rule of plan.create) await namespace.query(rule.statement);
  return plan;
}

/** A data migration: run once, in the order given, and recorded by its id. */
export interface Migration<C> {
  id: string;
  /** What it does, for the record. */
  description?: string;
  up(context: C): Promise<void>;
}

/** The label of the nodes that record applied migrations. */
export const MIGRATION_LABEL = "OgmMigration";

/** The ids of the migrations already applied in the namespace. */
export async function appliedMigrations(namespace: Namespace): Promise<string[]> {
  const result = await namespace.query(`MATCH (m:${q(MIGRATION_LABEL)}) RETURN m.id ORDER BY m.applied_at, m.id`);
  return result.rows.map(([id]) => String(id));
}

/** Runs the migrations not applied yet, in order; returns the ids it ran. */
export async function runMigrations<C>(namespace: Namespace, migrations: readonly Migration<C>[], context: C): Promise<string[]> {
  const ids = new Set<string>();
  for (const migration of migrations) {
    if (ids.has(migration.id)) throw new Error(`two migrations have the id ${JSON.stringify(migration.id)}`);
    ids.add(migration.id);
  }
  const done = new Set(await appliedMigrations(namespace));
  const ran: string[] = [];
  for (const migration of migrations) {
    if (done.has(migration.id)) continue;
    await migration.up(context);
    await namespace.createNode({
      labels: [MIGRATION_LABEL],
      props: { id: migration.id, applied_at: new Date().toISOString(), ...(migration.description ? { description: migration.description } : {}) },
    });
    ran.push(migration.id);
  }
  return ran;
}

// Filters: conditions on a model's properties (and, in GQ, on its related
// nodes), compiled to the engine's lookup conditions or to a GQ WHERE.

import type { Prop, PropShape } from "./props.ts";
import { isPlainObject } from "./props.ts";
import { OgmError } from "./errors.ts";
import { type ModelMeta, q, type Relation, type SchemaDef } from "./schema.ts";

/** Conditions on one property; several in one object all hold. */
export interface Conditions<T> {
  eq?: T;
  ne?: T;
  lt?: T;
  lte?: T;
  gt?: T;
  gte?: T;
  in?: readonly T[];
  /** A string property that starts with this. */
  prefix?: string;
  /** Whether the property is set (and not null). */
  exists?: boolean;
}

const OPERATORS = new Set(["eq", "ne", "lt", "lte", "gt", "gte", "in", "prefix", "exists"]);

type PropFilter<P extends PropShape> = {
  [K in keyof P]?: NonNullable<P[K]["__type"]> | null | Conditions<NonNullable<P[K]["__type"]>>;
};

type RelationFilter<D extends SchemaDef, M> = M extends { relations: infer R }
  ? { [N in keyof R]?: R[N] extends Relation<infer T, any, any> ? (T extends keyof D & string ? Where<D, T> : never) : never }
  : {};

/**
 * Conditions on model `K`: a value (equal to it), `null` (not set) or
 * conditions per property; in `list` and `count`, conditions on a
 * relation's nodes too (some related node meets them).
 */
export type Where<D extends SchemaDef, K extends keyof D & string> = PropFilter<D[K]["properties"]> & RelationFilter<D, D[K]>;

/** The property filter alone: what the engine's entity lookups (`find`) take. */
export type FindWhere<D extends SchemaDef, K extends keyof D & string> = PropFilter<D[K]["properties"]>;

function isConditions(value: unknown): value is Conditions<unknown> {
  return isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value).every((key) => OPERATORS.has(key));
}

function property(meta: ModelMeta, name: string): Prop<unknown, boolean, boolean> {
  const prop = meta.properties.get(name);
  if (!prop) throw new OgmError(`${meta.name} has no property ${JSON.stringify(name)}`);
  return prop;
}

function encodeCondition(prop: Prop<unknown, boolean, boolean>, op: string, value: unknown): unknown {
  if (op === "in") return (value as unknown[]).map((item) => prop.encode(item));
  if (op === "prefix" || op === "exists") return value;
  return prop.encode(value);
}

/** The engine's lookup conditions (`POST /nodes/find`). */
export function compileFind(meta: ModelMeta, where: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!where) return undefined;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (meta.relations.has(name)) {
      throw new OgmError(`find takes conditions on properties only; filter on ${meta.name}.${name} with list() or count()`);
    }
    const prop = property(meta, name);
    if (value === null) {
      out[name] = { exists: false };
    } else if (isConditions(value)) {
      out[name] = Object.fromEntries(Object.entries(value).map(([op, arg]) => [op, encodeCondition(prop, op, arg)]));
    } else {
      out[name] = prop.encode(value);
    }
  }
  return out;
}

/** Parameters of a GQ statement being built, named `p0`, `p1`… */
export class Params {
  readonly values: Record<string, unknown> = {};
  #next = 0;

  /** The client's current time, as one `$now` parameter. */
  now(): string {
    this.values.now ??= new Date().toISOString();
    return "$now";
  }

  add(value: unknown): string {
    const name = `p${this.#next++}`;
    this.values[name] = value;
    return `$${name}`;
  }
}

/**
 * An edge that holds now: not ended (`valid_to` unset or later). Times are
 * the client's, as those of the edges the OGM ends.
 */
export function currentEdge(variable: string, params: Params): string {
  return `(${variable}.@valid_to IS NULL OR ${variable}.@valid_to > ${params.now()})`;
}

const COMPARE: Record<string, string> = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" };

/** A GQ condition on the node in `variable` (an empty string when there is none). */
export function compileGq(
  meta: ModelMeta,
  where: Record<string, unknown> | undefined,
  variable: string,
  params: Params,
  depth = 0,
): string {
  if (!where) return "";
  const parts: string[] = [];
  for (const [name, value] of Object.entries(where)) {
    if (value === undefined) continue;
    const relation = meta.relations.get(name);
    if (relation) {
      if (!isPlainObject(value)) throw new OgmError(`${meta.name}.${name}: a relation takes conditions on its nodes`);
      const other = `m${depth}_${parts.length}`;
      const edgeVar = `r${depth}_${parts.length}`;
      const edge = `[${edgeVar}:${q(relation.label)}]`;
      const pattern =
        relation.direction === "out"
          ? `(${variable})-${edge}->(${other}:${q(relation.target.label)})`
          : relation.direction === "in"
            ? `(${variable})<-${edge}-(${other}:${q(relation.target.label)})`
            : `(${variable})-${edge}-(${other}:${q(relation.target.label)})`;
      const inner = compileGq(relation.target, value, other, params, depth + 1);
      const current = currentEdge(edgeVar, params);
      parts.push(`EXISTS { MATCH ${pattern} WHERE ${current}${inner ? ` AND ${inner}` : ""} }`);
      continue;
    }
    const prop = property(meta, name);
    const field = `${variable}.${q(name)}`;
    if (value === null) {
      parts.push(`${field} IS NULL`);
      continue;
    }
    if (!isConditions(value)) {
      parts.push(`${field} = ${params.add(prop.encode(value))}`);
      continue;
    }
    for (const [op, arg] of Object.entries(value)) {
      if (arg === undefined) continue;
      if (op in COMPARE) parts.push(`${field} ${COMPARE[op]} ${params.add(encodeCondition(prop, op, arg))}`);
      else if (op === "in") parts.push(`${field} IN ${params.add(encodeCondition(prop, op, arg))}`);
      else if (op === "prefix") parts.push(`${field} STARTS WITH ${params.add(arg)}`);
      else if (op === "exists") parts.push(arg ? `${field} IS NOT NULL` : `${field} IS NULL`);
    }
  }
  return parts.join(" AND ");
}

/** Sort order: a property, or properties with their direction (`{ age: "desc", name: "asc" }`). */
export type OrderBy<P extends string> = P | Partial<Record<P, "asc" | "desc">>;

export function compileOrder(meta: ModelMeta, order: string | Record<string, string> | undefined, variable: string): string {
  if (!order) return "";
  const entries = typeof order === "string" ? [[order, "asc"]] : Object.entries(order);
  const keys = entries.map(([name, direction]) => {
    property(meta, name);
    if (direction !== "asc" && direction !== "desc") throw new OgmError(`sort ${name} "asc" or "desc", not ${JSON.stringify(direction)}`);
    return `${variable}.${q(name)}${direction === "desc" ? " DESC" : ""}`;
  });
  return keys.length ? ` ORDER BY ${keys.join(", ")}` : "";
}

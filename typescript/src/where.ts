// Filters: conditions on a model's properties, on its related nodes and
// their edges, combined with $or, $and and $not; compiled to the engine's
// lookup conditions (properties only) or to a GQ WHERE.

import type { Prop, PropShape } from "./props.ts";
import { isPlainObject } from "./props.ts";
import { OgmError } from "./errors.ts";
import { type ModelMeta, q, type Relation, type RelationMeta, type SchemaDef } from "./schema.ts";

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

/** Conditions per property: a value (equal), `null` (not set) or `Conditions`. */
export type PropFilter<P extends PropShape> = {
  [K in keyof P]?: NonNullable<P[K]["__type"]> | null | Conditions<NonNullable<P[K]["__type"]>>;
};

/** Conditions combined: any of them (`$or`), all of them (`$and`), or not this (`$not`). */
export interface Logic<W> {
  $or?: readonly W[];
  $and?: readonly W[];
  $not?: W;
}

/** Conditions on an edge's own properties. */
export type EdgeWhere<EP extends PropShape> = PropFilter<EP> & Logic<EdgeWhere<EP>>;

type EdgeFilter<EP> = EP extends PropShape ? ({} extends EP ? {} : { $edge?: EdgeWhere<EP> }) : {};

type RelationFilter<D extends SchemaDef, M> = M extends { relations: infer R }
  ? {
      [N in keyof R]?: R[N] extends Relation<infer T, any, infer EP>
        ? T extends keyof D & string
          ? Where<D, T> & EdgeFilter<EP>
          : never
        : never;
    }
  : {};

/**
 * Conditions on model `K`: per property a value (equal to it), `null` (not
 * set) or conditions; per relation, conditions on its nodes (some related
 * node meets them; `$edge` for the edge's own properties); combined with
 * `$or`, `$and` and `$not`. Taken by `list`, `count`, the bulk operations
 * and the query builder.
 */
export type Where<D extends SchemaDef, K extends keyof D & string> = PropFilter<D[K]["properties"]> &
  RelationFilter<D, D[K]> &
  Logic<Where<D, K>>;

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
    if (name.startsWith("$")) {
      throw new OgmError(`find takes conditions on properties only; use list() or count() for ${name}`);
    }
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
  #variables = 0;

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

  /** A fresh GQ variable name, for patterns inside conditions. */
  variable(prefix: string): string {
    return `${prefix}_${this.#variables++}`;
  }
}

/**
 * An edge that holds now: not ended (`valid_to` unset or later). Times are
 * the client's, as those of the edges the OGM ends.
 */
export function currentEdge(variable: string, params: Params): string {
  return `(${variable}.@valid_to IS NULL OR ${variable}.@valid_to > ${params.now()})`;
}

/** Every edge of a variable-length match holds now. */
export function currentEdges(variable: string, params: Params): string {
  return `all(e IN ${variable} WHERE e.@valid_to IS NULL OR e.@valid_to > ${params.now()})`;
}

/** A relation's pattern from `variable` to `other`, through the edge `edge` (`hops` such as `*1..3`). */
export function relationPattern(relation: RelationMeta, variable: string, edge: string, other: string, hops = ""): string {
  const step = `[${edge}:${q(relation.label)}${hops}]`;
  const target = `(${other}:${q(relation.target.label)})`;
  if (relation.direction === "out") return `(${variable})-${step}->${target}`;
  if (relation.direction === "in") return `(${variable})<-${step}-${target}`;
  return `(${variable})-${step}-${target}`;
}

const COMPARE: Record<string, string> = { eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" };

type Props = Map<string, Prop<unknown, boolean, boolean>>;
const NO_PROPS: Props = new Map();

/** A GQ condition on the node in `variable` (an empty string when there is none). */
export function compileGq(meta: ModelMeta, where: Record<string, unknown> | undefined, variable: string, params: Params): string {
  return conditions(meta.name, meta.properties, meta, where, variable, params);
}

/** A GQ condition on an edge's own properties. */
export function compileEdgeGq(
  owner: string,
  properties: Props | null,
  where: Record<string, unknown> | undefined,
  variable: string,
  params: Params,
): string {
  return conditions(owner, properties ?? NO_PROPS, null, where, variable, params);
}

function conditions(
  owner: string,
  properties: Props,
  meta: ModelMeta | null,
  where: Record<string, unknown> | undefined,
  variable: string,
  params: Params,
): string {
  if (where === undefined) return "";
  if (!isPlainObject(where)) throw new OgmError(`${owner}: conditions are an object, not ${JSON.stringify(where)}`);
  const parts: string[] = [];
  const nested = (value: unknown) =>
    conditions(owner, properties, meta, value as Record<string, unknown>, variable, params) || "true";
  for (const [name, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (name === "$or" || name === "$and") {
      if (!Array.isArray(value)) throw new OgmError(`${owner}: ${name} takes a list of conditions`);
      if (!value.length) {
        parts.push(name === "$or" ? "false" : "true");
        continue;
      }
      parts.push(`(${value.map((item) => `(${nested(item)})`).join(name === "$or" ? " OR " : " AND ")})`);
      continue;
    }
    if (name === "$not") {
      parts.push(`NOT (${nested(value)})`);
      continue;
    }
    const relation = meta?.relations.get(name);
    if (relation) {
      if (!isPlainObject(value)) throw new OgmError(`${owner}.${name}: a relation takes conditions on its nodes`);
      const { $edge, ...rest } = value;
      if ($edge !== undefined && !relation.properties) {
        throw new OgmError(`${owner}.${name} has no edge properties to filter with $edge`);
      }
      const other = params.variable("m");
      const edge = params.variable("r");
      const inner = [
        currentEdge(edge, params),
        compileEdgeGq(`${owner}.${name}`, relation.properties, $edge as Record<string, unknown> | undefined, edge, params),
        conditions(relation.target.name, relation.target.properties, relation.target, rest, other, params),
      ].filter(Boolean);
      parts.push(`EXISTS { MATCH ${relationPattern(relation, variable, edge, other)} WHERE ${inner.join(" AND ")} }`);
      continue;
    }
    const prop = properties.get(name);
    if (!prop) {
      throw new OgmError(`${owner} has no ${meta ? "property or relation" : "edge property"} ${JSON.stringify(name)}`);
    }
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
  const keys = orderKeys(meta, order, variable);
  return keys.length ? ` ORDER BY ${keys.join(", ")}` : "";
}

/** The sort keys of an order on the node in `variable`. */
export function orderKeys(meta: ModelMeta, order: string | Record<string, string> | undefined, variable: string): string[] {
  if (!order) return [];
  const entries = typeof order === "string" ? [[order, "asc"]] : Object.entries(order);
  return entries.map(([name, direction]) => {
    property(meta, name);
    if (direction !== "asc" && direction !== "desc") throw new OgmError(`sort ${name} "asc" or "desc", not ${JSON.stringify(direction)}`);
    return `${variable}.${q(name)}${direction === "desc" ? " DESC" : ""}`;
  });
}

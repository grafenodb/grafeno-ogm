// Queries beyond one model: a typed builder over patterns of several
// models, GQ written by hand (`gq` templates, scripts), and the conversion
// of their results into entities.

import type { Edge, Node, WriteStats } from "@grafenodb/client";

import { OgmError } from "./errors.ts";
import type { EdgePropsOf, Entity, ModelMeta, RelationName, SchemaDef, TargetName } from "./schema.ts";
import { q } from "./schema.ts";
import type { Session } from "./session.ts";
import {
  compileEdgeGq,
  compileGq,
  currentEdge,
  currentEdges,
  type EdgeWhere,
  orderKeys,
  Params,
  relationPattern,
  type Where,
} from "./where.ts";

// GQ written by hand

/** A GQ statement with its parameters: made by `gq`, run by `query`. */
export class GqStatement {
  readonly statement: string;
  readonly params: Record<string, unknown>;

  constructor(statement: string, params: Record<string, unknown> = {}) {
    this.statement = statement;
    this.params = params;
  }

  toString(): string {
    return this.statement;
  }
}

/** An identifier (a label, a property, an edge label) put in a `gq` statement as such, quoted. */
export class Identifier {
  readonly name: string;

  constructor(name: string) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new OgmError(`${JSON.stringify(name)} is not an identifier (letters, digits, underscores)`);
    }
    this.name = name;
  }
}

/** An identifier for a `gq` statement: `` gq`MATCH (n:${ident(label)}) RETURN n` ``. */
export function ident(name: string): Identifier {
  return new Identifier(name);
}

let nextParam = 0;

/**
 * A GQ statement whose interpolated values become parameters, never text:
 * `` gq`MATCH (p:Person) WHERE p.email = ${email} RETURN p` ``. A `Date`
 * goes as its ISO string; `ident(name)` puts an identifier; another `gq`
 * statement is put in place with its parameters.
 */
export function gq(strings: TemplateStringsArray, ...values: unknown[]): GqStatement {
  let statement = strings[0];
  const params: Record<string, unknown> = {};
  values.forEach((value, at) => {
    if (value instanceof GqStatement) {
      statement += value.statement;
      Object.assign(params, value.params);
    } else if (value instanceof Identifier) {
      statement += q(value.name);
    } else {
      const name = `gq${nextParam++}`;
      params[name] = value instanceof Date ? value.toISOString() : value;
      statement += `$${name}`;
    }
    statement += strings[at + 1];
  });
  return new GqStatement(statement, params);
}

/** The rows of a statement, as objects by column; nodes of the schema's models as entities. */
export interface Rows<T = Record<string, unknown>> {
  columns: string[];
  rows: T[];
  stats: WriteStats;
}

function isNode(value: Record<string, unknown>): boolean {
  return typeof value.id === "string" && Array.isArray(value.labels) && typeof value.props === "object" && "created_at" in value;
}

function isEdge(value: Record<string, unknown>): boolean {
  return typeof value.id === "string" && typeof value.label === "string" && typeof value.from === "string" && "to" in value;
}

/** A value of a result: nodes of the schema's models become entities, everything else stays as it is. */
export function convertValue(session: Session<any>, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => convertValue(session, item));
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (isNode(record)) return session.entityOf(record as unknown as Node);
  if (isEdge(record)) return record as unknown as Edge;
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, convertValue(session, item)]));
}

/** Splits a script into its statements, at `;` outside strings, quoted names and comments. */
export function splitStatements(script: string): string[] {
  const statements: string[] = [];
  let current = "";
  for (let at = 0; at < script.length; at++) {
    const char = script[at];
    const next = script[at + 1];
    if (char === "'" || char === '"' || char === "`") {
      let end = at + 1;
      while (end < script.length && script[end] !== char) end += script[end] === "\\" && char !== "`" ? 2 : 1;
      current += script.slice(at, end + 1);
      at = end;
    } else if (char === "/" && next === "/") {
      const end = script.indexOf("\n", at);
      at = end < 0 ? script.length : end - 1;
    } else if (char === "/" && next === "*") {
      const end = script.indexOf("*/", at + 2);
      if (end < 0) throw new OgmError("a /* comment */ in the script is never closed");
      at = end + 1;
    } else if (char === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

// The query builder

type Bindings<D extends SchemaDef> = Record<string, keyof D & string>;

/** A row of the builder: each name bound to its entity (`null` for an optional part that did not match). */
export type Row<D extends SchemaDef, B extends Bindings<D>, O extends string> = {
  [A in keyof B]: A extends O ? Entity<D, B[A]> | null : Entity<D, B[A]>;
};

/** How a relation joins the pattern. */
export interface RelatedOptions<D extends SchemaDef, T extends keyof D & string, EP> {
  /** Conditions on the related nodes. */
  where?: Where<D, T>;
  /** Conditions on the edge's own properties (one step only). */
  edge?: EP extends Record<string, any> ? EdgeWhere<EP> : never;
  /** Steps of a relation from a model to itself: a number or `[min, max]`. */
  depth?: number | readonly [number, number];
}

interface Clause {
  optional: boolean;
  alias: string;
  build(params: Params): { pattern: string; conditions: string[] };
}

const ALIAS = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * A query over a pattern of several models, typed from the schema:
 * `session.match("p", "Person").related("p", "employer", "c").where("c", { name: "Acme" }).all()`.
 * Each name binds the nodes of one model; rows hold their entities.
 */
export class QueryBuilder<D extends SchemaDef, B extends Bindings<D>, O extends string = never> {
  readonly #session: Session<D>;
  readonly #models = new Map<string, ModelMeta>();
  readonly #clauses: Clause[] = [];
  readonly #where = new Map<string, Record<string, unknown>[]>();
  readonly #order: { alias: string; property: string; direction: "asc" | "desc" }[] = [];
  #skip: number | undefined;
  #limit: number | undefined;
  #distinct = false;

  constructor(session: Session<D>, alias: string, model: keyof D & string) {
    this.#session = session;
    const meta = session.schema.model(model);
    this.#bind(alias, meta);
    this.#clauses.push({ optional: false, alias, build: () => ({ pattern: `(${alias}:${q(meta.label)})`, conditions: [] }) });
  }

  #bind(alias: string, meta: ModelMeta): void {
    if (!ALIAS.test(alias)) throw new OgmError(`a name in a query is letters and digits, starting with a letter: not ${JSON.stringify(alias)}`);
    if (this.#models.has(alias)) throw new OgmError(`the name ${alias} is already bound`);
    this.#models.set(alias, meta);
  }

  #model(alias: string): ModelMeta {
    const meta = this.#models.get(alias);
    if (!meta) throw new OgmError(`no name ${JSON.stringify(alias)} is bound in this query`);
    return meta;
  }

  #join<A extends keyof B & string, R extends RelationName<D, B[A]>>(
    optional: boolean,
    from: A,
    relation: R,
    as: string,
    options: RelatedOptions<D, TargetName<D, B[A], R>, EdgePropsOf<D, B[A], R>>,
  ): void {
    const source = this.#model(from);
    const meta = source.relations.get(relation);
    if (!meta) throw new OgmError(`${source.name} has no relation ${JSON.stringify(relation)}`);
    this.#bind(as, meta.target);
    const [min, max] = Array.isArray(options.depth) ? options.depth : [1, options.depth ?? 1];
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min || max > 32) {
      throw new OgmError("depth is 1 to 32 steps: a number, or [min, max]");
    }
    const hops = min === 1 && max === 1 ? "" : `*${min}..${max}`;
    if (hops && meta.target !== source) throw new OgmError(`${source.name}.${relation} leads to ${meta.target.name}: only a relation to the same model goes several steps`);
    if (hops && options.edge) throw new OgmError("conditions on edges (edge) take one step only");
    if (options.where) this.where(as as never, options.where as never);
    const edge = `e_${as}`;
    this.#clauses.push({
      optional,
      alias: as,
      build: (params) => ({
        pattern: relationPattern(meta, from, edge, as, hops),
        conditions: [
          hops ? currentEdges(edge, params) : currentEdge(edge, params),
          compileEdgeGq(`${source.name}.${relation}`, meta.properties, options.edge as Record<string, unknown> | undefined, edge, params),
        ].filter(Boolean),
      }),
    });
  }

  /** Joins the nodes a relation of `from` reaches, bound to `as`: rows only where they exist. */
  related<A extends keyof B & string, R extends RelationName<D, B[A]>, N extends string>(
    from: A,
    relation: R,
    as: N,
    options: RelatedOptions<D, TargetName<D, B[A], R>, EdgePropsOf<D, B[A], R>> = {},
  ): QueryBuilder<D, B & Record<N, TargetName<D, B[A], R>>, O> {
    this.#join(false, from, relation, as, options);
    return this as never;
  }

  /** Like `related`, but rows are kept when there is none: `as` is then `null`. */
  optional<A extends keyof B & string, R extends RelationName<D, B[A]>, N extends string>(
    from: A,
    relation: R,
    as: N,
    options: RelatedOptions<D, TargetName<D, B[A], R>, EdgePropsOf<D, B[A], R>> = {},
  ): QueryBuilder<D, B & Record<N, TargetName<D, B[A], R>>, O | N> {
    this.#join(true, from, relation, as, options);
    return this as never;
  }

  /** Conditions on the nodes bound to a name (several calls all hold). On an optional part, they decide whether it matches. */
  where<A extends keyof B & string>(alias: A, where: Where<D, B[A]>): this {
    this.#model(alias);
    this.#where.set(alias, [...(this.#where.get(alias) ?? []), where as Record<string, unknown>]);
    return this;
  }

  /** Sorts by a property of the nodes bound to a name; calls add keys in order. */
  orderBy<A extends keyof B & string>(alias: A, property: keyof D[B[A]]["properties"] & string, direction: "asc" | "desc" = "asc"): this {
    orderKeys(this.#model(alias), { [property]: direction }, alias);
    this.#order.push({ alias, property, direction });
    return this;
  }

  skip(count: number): this {
    this.#skip = wholeNumber("skip", count);
    return this;
  }

  limit(count: number): this {
    this.#limit = wholeNumber("limit", count);
    return this;
  }

  /** Each combination once. */
  distinct(): this {
    this.#distinct = true;
    return this;
  }

  #compile(returns: string, paged = true): { statement: string; params: Record<string, unknown> } {
    const params = new Params();
    const clauses = this.#clauses.map((clause) => {
      const { pattern, conditions } = clause.build(params);
      for (const where of this.#where.get(clause.alias) ?? []) {
        const condition = compileGq(this.#models.get(clause.alias)!, where, clause.alias, params);
        if (condition) conditions.push(condition);
      }
      return `${clause.optional ? "OPTIONAL MATCH" : "MATCH"} ${pattern}${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""}`;
    });
    const order = this.#order.map(({ alias, property, direction }) => `${alias}.${q(property)}${direction === "desc" ? " DESC" : ""}`);
    const statement =
      `${clauses.join(" ")} ${returns}` +
      (paged && order.length ? ` ORDER BY ${order.join(", ")}` : "") +
      (paged && this.#skip !== undefined ? ` SKIP ${this.#skip}` : "") +
      (paged && this.#limit !== undefined ? ` LIMIT ${this.#limit}` : "");
    return { statement, params: params.values };
  }

  /** The GQ statement and parameters the query runs. */
  toGQ(): { statement: string; params: Record<string, unknown> } {
    return this.#compile(`RETURN ${this.#distinct ? "DISTINCT " : ""}${[...this.#models.keys()].join(", ")}`);
  }

  /** Every row. */
  async all(): Promise<Row<D, B, O>[]> {
    const { statement, params } = this.toGQ();
    const result = await this.#session.backend.query(statement, params);
    const aliases = [...this.#models.keys()];
    return result.rows.map((row) =>
      Object.fromEntries(
        aliases.map((alias, at) => {
          const node = row[at] as Node | null;
          return [alias, node === null ? null : this.#session.hydrate(this.#models.get(alias)!, node)];
        }),
      ),
    ) as Row<D, B, O>[];
  }

  /** The first row, or null. */
  async first(): Promise<Row<D, B, O> | null> {
    const limit = this.#limit;
    this.#limit = 1;
    try {
      return (await this.all())[0] ?? null;
    } finally {
      this.#limit = limit;
    }
  }

  /** The entities bound to one name, each once, in the rows' order. */
  async pluck<A extends keyof B & string>(alias: A): Promise<(A extends O ? Entity<D, B[A]> | null : Entity<D, B[A]>)[]> {
    this.#model(alias);
    const seen = new Set<unknown>();
    const out: unknown[] = [];
    for (const row of await this.all()) {
      const value = (row as Record<string, unknown>)[alias];
      if (seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out as never;
  }

  /** How many rows (each combination once with `distinct`), regardless of skip and limit. */
  async count(): Promise<number> {
    const aliases = [...this.#models.keys()].join(", ");
    const { statement, params } = this.#compile(
      this.#distinct ? `WITH DISTINCT ${aliases} RETURN count(*)` : "RETURN count(*)",
      false,
    );
    const result = await this.#session.backend.query(statement, params);
    return Number(result.rows[0]?.[0] ?? 0);
  }
}

function wholeNumber(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new OgmError(`${name} must be a whole number, 0 or more`);
  return value;
}

/** A shortest path: its nodes (entities where their label is a model's) and edges. */
export interface PathResult {
  length: number;
  nodes: unknown[];
  edges: Edge[];
}

/** What `path` follows. */
export interface PathOptions {
  /** Edge labels it may follow (any by default). */
  via?: readonly string[];
  /** At most this many steps (32 at most; 8 by default). */
  maxDepth?: number;
  /** `both` (default): edges either way; `out`: only from the start toward the end. */
  direction?: "out" | "both";
}

/** The GQ statement of a shortest path between two node ids, over edges that hold now. */
export function pathStatement(from: string, to: string, options: PathOptions): { statement: string; params: Record<string, unknown> } {
  const max = options.maxDepth ?? 8;
  if (!Number.isSafeInteger(max) || max < 1 || max > 32) throw new OgmError("maxDepth is 1 to 32");
  const labels = (options.via ?? []).map((label) => q(ident(label).name)).join("|");
  const step = `[r${labels ? `:${labels}` : ""}*..${max}]`;
  const pattern = options.direction === "out" ? `(a)-${step}->(b)` : `(a)-${step}-(b)`;
  const params = new Params();
  const statement =
    `MATCH (a {@id: ${params.add(from)}}), (b {@id: ${params.add(to)}}) ` +
    `MATCH p = shortestPath(${pattern}) WHERE ${currentEdges("r", params)} ` +
    "RETURN nodes(p), relationships(p), length(p)";
  return { statement, params: params.values };
}

// A repository reads and writes the entities of one model, in a session.

import { GrafenoError, type Node } from "@grafenodb/client";

import { NotFoundError, OgmError, ValidationError } from "./errors.ts";
import type { Issue, PropShape, PropsIn } from "./props.ts";
import type { EdgePropsOf, Entity, Include, Input, ModelMeta, RelationMeta, RelationName, SchemaDef, TargetName } from "./schema.ts";
import { q } from "./schema.ts";
import type { FlushResult, Session } from "./session.ts";
import {
  compileEdgeGq,
  compileFind,
  compileGq,
  compileOrder,
  currentEdge,
  currentEdges,
  type EdgeWhere,
  type FindWhere,
  type OrderBy,
  Params,
  relationPattern,
  type Where,
} from "./where.ts";

type PropName<D extends SchemaDef, K extends keyof D & string> = keyof D[K]["properties"] & string;

export interface ReadOptions<D extends SchemaDef, K extends keyof D & string> {
  /** Relations to load with the entities. */
  include?: Include<D, K>;
}

/** An entity lookup (`POST /nodes/find`): one sort key, pages with a cursor. */
export interface FindOptions<D extends SchemaDef, K extends keyof D & string> extends ReadOptions<D, K> {
  where?: FindWhere<D, K>;
  orderBy?: PropName<D, K>;
  /** Needs `orderBy`. */
  descending?: boolean;
  /** 1 to 1000; 100 by default. */
  limit?: number;
  /** The `next` of the previous page. */
  after?: string;
}

/** A page of `find`: continue with `after: next` while it is not null. */
export interface FoundPage<E> {
  items: E[];
  next: string | null;
  /** How the engine read it (the index it used, or a scan). */
  plan: string;
}

/** A GQ listing: several sort keys, offsets and conditions on related nodes. */
export interface ListOptions<D extends SchemaDef, K extends keyof D & string> extends ReadOptions<D, K> {
  where?: Where<D, K>;
  orderBy?: OrderBy<PropName<D, K>>;
  skip?: number;
  limit?: number;
}

function count(name: string, value: number | undefined): string {
  if (value === undefined) return "";
  if (!Number.isSafeInteger(value) || value < 0) throw new OgmError(`${name} must be a whole number, 0 or more`);
  return ` ${name.toUpperCase()} ${value}`;
}

export class Repository<D extends SchemaDef, K extends keyof D & string> {
  readonly session: Session<D>;
  readonly model: ModelMeta;

  constructor(session: Session<D>, model: ModelMeta) {
    this.session = session;
    this.model = model;
  }

  #entity(node: Node | null): Entity<D, K> | null {
    if (!node || !node.labels.includes(this.model.label)) return null;
    return this.session.hydrate(this.model, node) as Entity<D, K>;
  }

  async #include(entities: Entity<D, K>[], include: Include<D, K> | undefined): Promise<void> {
    await this.session.loadInclude(this.model, entities as object[], include as readonly unknown[] | undefined);
  }

  /**
   * A new entity, validated, with its defaults: not stored until saved (or
   * added to the session and flushed). With an `id` of its own, saving
   * upserts the node with that id.
   */
  create(data: Input<D, K>): Entity<D, K> {
    const entity = (this.model.class ? new this.model.class() : {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(data)) if (value !== undefined) entity[key] = value;
    this.session.track(this.model, entity);
    const issues: Issue[] = [];
    this.session.validateEntity(entity, issues);
    if (issues.length) throw new ValidationError(issues);
    return entity as Entity<D, K>;
  }

  /** A reference to the node with this id, without reading it (to relate it, or to update what you set on it). */
  ref(id: string): Entity<D, K> {
    return this.session.reference(this.model, id) as Entity<D, K>;
  }

  /** The entity with this id, or null (none, or not of this model). */
  async get(id: string, options: ReadOptions<D, K> = {}): Promise<Entity<D, K> | null> {
    const [node] = await this.session.backend.getNodes([id]);
    const entity = this.#entity(node ?? null);
    if (entity) await this.#include([entity], options.include);
    return entity;
  }

  /** The entity with this id; `NotFoundError` when there is none. */
  async getOrThrow(id: string, options: ReadOptions<D, K> = {}): Promise<Entity<D, K>> {
    const entity = await this.get(id, options);
    if (!entity) throw new NotFoundError(this.model.name, id);
    return entity;
  }

  /** Entities by id, in the order asked; null where there is none. */
  async getMany(ids: readonly string[], options: ReadOptions<D, K> = {}): Promise<(Entity<D, K> | null)[]> {
    const nodes = await this.session.backend.getNodes([...ids]);
    const entities = nodes.map((node) => this.#entity(node));
    await this.#include(entities.filter((entity): entity is Entity<D, K> => !!entity), options.include);
    return entities;
  }

  /** A page of entities by their properties, through the engine's entity lookups. */
  async find(options: FindOptions<D, K> = {}): Promise<FoundPage<Entity<D, K>>> {
    const page = await this.session.backend.findNodes({
      label: this.model.label,
      where: compileFind(this.model, options.where as Record<string, unknown> | undefined),
      ...(options.orderBy ? { order_by: options.orderBy } : {}),
      ...(options.descending ? { descending: true } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.after ? { after: options.after } : {}),
    });
    const items = page.items.map((node) => this.#entity(node)).filter((entity): entity is Entity<D, K> => !!entity);
    await this.#include(items, options.include);
    return { items, next: page.next, plan: page.plan };
  }

  /** Every entity `find` finds, following the pages. */
  async *findAll(options: Omit<FindOptions<D, K>, "after"> = {}): AsyncGenerator<Entity<D, K>> {
    let after: string | undefined;
    do {
      const page = await this.find({ ...options, after });
      yield* page.items;
      after = page.next ?? undefined;
    } while (after);
  }

  /** The first entity that meets the conditions, or null. */
  async findOne(where: FindWhere<D, K>, options: ReadOptions<D, K> = {}): Promise<Entity<D, K> | null> {
    const page = await this.find({ where, limit: 1, include: options.include });
    return page.items[0] ?? null;
  }

  /** Entities through GQ: several sort keys, `skip`, and conditions on related nodes. */
  async list(options: ListOptions<D, K> = {}): Promise<Entity<D, K>[]> {
    const params = new Params();
    const condition = compileGq(this.model, options.where as Record<string, unknown> | undefined, "n", params);
    const statement =
      `MATCH (n:${q(this.model.label)})` +
      (condition ? ` WHERE ${condition}` : "") +
      " RETURN n" +
      compileOrder(this.model, options.orderBy as string | Record<string, string> | undefined, "n") +
      count("skip", options.skip) +
      count("limit", options.limit);
    const result = await this.session.backend.query(statement, params.values);
    const items = result.rows.map(([node]) => this.#entity(node as Node)!);
    await this.#include(items, options.include);
    return items;
  }

  /** How many entities meet the conditions. */
  async count(where?: Where<D, K>): Promise<number> {
    const params = new Params();
    const condition = compileGq(this.model, where as Record<string, unknown> | undefined, "n", params);
    const result = await this.session.backend.query(
      `MATCH (n:${q(this.model.label)})${condition ? ` WHERE ${condition}` : ""} RETURN count(n)`,
      params.values,
    );
    return Number(result.rows[0]?.[0] ?? 0);
  }

  /** Entities from a GQ statement of your own: the nodes of its first column. */
  async match(statement: string, params: Record<string, unknown> = {}, options: ReadOptions<D, K> = {}): Promise<Entity<D, K>[]> {
    const result = await this.session.backend.query(statement, params);
    const items = result.rows.map(([value]) => {
      const node = value as Node | null;
      if (!node || typeof node !== "object" || !Array.isArray(node.labels)) {
        throw new OgmError(`match: the first column must hold nodes, not ${JSON.stringify(value)}`);
      }
      const entity = this.#entity(node);
      if (!entity) throw new OgmError(`match: node ${node.id} is not a ${this.model.name} (no label ${this.model.label})`);
      return entity;
    });
    await this.#include(items, options.include);
    return items;
  }

  /** Creates and stores entities (with what their relations reach), in one write. */
  async insert(data: Input<D, K>): Promise<Entity<D, K>>;
  async insert(data: readonly Input<D, K>[]): Promise<Entity<D, K>[]>;
  async insert(data: Input<D, K> | readonly Input<D, K>[]): Promise<Entity<D, K> | Entity<D, K>[]> {
    const many = Array.isArray(data);
    const entities = (many ? data : [data]).map((item) => this.create(item as Input<D, K>));
    await this.session.flushEntities(entities as object[]);
    return many ? entities : entities[0];
  }

  /**
   * Stores entities and everything their relations reach: new ones are
   * created, changed ones updated, relations brought in line. One write.
   */
  save(...entities: Entity<D, K>[]): Promise<FlushResult> {
    for (const entity of entities) {
      if (!this.session.has(entity)) this.session.track(this.model, entity);
    }
    return this.session.flushEntities(entities as object[]);
  }

  /** Deletes entities (or nodes by id) with their edges. */
  delete(...entities: (Entity<D, K> | string)[]): Promise<FlushResult> {
    const list = entities.map((entity) => (typeof entity === "string" ? this.ref(entity) : entity)) as object[];
    this.session.remove(...list);
    return this.session.flushEntities(list);
  }

  /**
   * Changes some properties of the node with this id (validated; a key set
   * to `undefined` is removed) and returns the entity.
   */
  async update(id: string, changes: Changes<D, K>): Promise<Entity<D, K>> {
    const [node] = await this.session.backend.getNodes([id]);
    if (!node || !node.labels.includes(this.model.label)) throw new NotFoundError(this.model.name, id);
    const { props, remove } = this.#changes(changes as Record<string, unknown>);
    try {
      await this.session.backend.write({
        creates: [],
        updates: [{ id, props, remove }],
        edgeDeletes: [],
        edgeInvalidates: [],
        edgeCreates: [],
        nodeDeletes: [],
      });
    } catch (error) {
      if (error instanceof GrafenoError && error.status === 404) throw new NotFoundError(this.model.name, id);
      throw error;
    }
    const stored = { ...node.props, ...props };
    for (const name of remove) delete stored[name];
    const entity = this.session.hydrate(this.model, node) as Record<string, unknown>;
    // The session's object (if it had one) and its snapshot now hold the new values.
    this.session.refresh(entity, { ...node, props: stored });
    return entity as Entity<D, K>;
  }

  /** Validated property changes: values to set, and keys set to `undefined` to remove. */
  #changes(changes: Record<string, unknown>): { props: Record<string, unknown>; remove: string[] } {
    const issues: Issue[] = [];
    const props: Record<string, unknown> = {};
    const remove: string[] = [];
    for (const [name, value] of Object.entries(changes)) {
      const prop = this.model.properties.get(name);
      if (!prop) {
        issues.push({
          path: `${this.model.name}.${name}`,
          message: this.model.relations.has(name)
            ? "is a relation: change it on the entity and save it"
            : `is not a property of ${this.model.name}`,
        });
        continue;
      }
      prop.validate(value, `${this.model.name}.${name}`, issues);
      if (value === undefined) remove.push(name);
      else props[name] = prop.encode(value);
    }
    if (issues.length) throw new ValidationError(issues);
    return { props, remove };
  }

  /** The nodes of a statement's first column, the session's objects brought up to date. */
  #refreshed(rows: unknown[][]): Entity<D, K>[] {
    return rows.map(([value]) => {
      const node = value as Node;
      const entity = this.session.hydrate(this.model, node);
      this.session.refresh(entity, node);
      return entity as Entity<D, K>;
    });
  }

  /** `MATCH (n:Label) WHERE …` for a filter or one id. */
  #match(target: string | Where<D, K> | undefined, params: Params): string {
    if (typeof target === "string") return `MATCH (n:${q(this.model.label)} {@id: ${params.add(target)}})`;
    const condition = compileGq(this.model, target as Record<string, unknown> | undefined, "n", params);
    return `MATCH (n:${q(this.model.label)})${condition ? ` WHERE ${condition}` : ""}`;
  }

  // Bulk operations

  /**
   * Creates the node, or updates the one whose `on` properties (the model's
   * key by default) hold the same values: one `MERGE`, so two writers never
   * make two nodes. Defaults apply when it is created; relations given are
   * saved after it. Returns the entity.
   */
  async upsert(data: Input<D, K>, options: { on?: readonly PropName<D, K>[] } = {}): Promise<Entity<D, K>> {
    const on: readonly string[] =
      options.on ??
      this.model.key ??
      [...this.model.properties].filter(([, prop]) => prop.config.key).map(([name]) => name);
    if (!on.length) throw new OgmError(`upsert needs the properties that identify a ${this.model.name}: { on: [...] }, or a key`);
    const values = data as Record<string, unknown>;
    if (values.id !== undefined) throw new OgmError("upsert finds the node by its properties; give no id");
    const issues: Issue[] = [];
    const created: Record<string, unknown> = {};
    const changed: Record<string, unknown> = {};
    for (const key of Object.keys(values)) {
      if (!this.model.properties.has(key) && !this.model.relations.has(key)) {
        issues.push({ path: `${this.model.name}.${key}`, message: `is not a property or relation of ${this.model.name}` });
      }
    }
    for (const [name, prop] of this.model.properties) {
      const given = values[name];
      const value = given === undefined ? prop.makeDefault() : given;
      prop.validate(value, `${this.model.name}.${name}`, issues);
      if (value !== undefined) created[name] = prop.encode(value);
      if (given !== undefined) changed[name] = prop.encode(given);
    }
    for (const name of on) {
      if (!this.model.properties.has(name)) throw new OgmError(`${this.model.name} has no property ${JSON.stringify(name)}`);
      if (values[name] === undefined || values[name] === null) {
        issues.push({ path: `${this.model.name}.${name}`, message: "is required to find the node (upsert on it)" });
      }
    }
    if (issues.length) throw new ValidationError(issues);
    const params = new Params();
    const keys = on.map((name) => `${q(name)}: ${params.add(created[name])}`).join(", ");
    for (const name of on) {
      delete created[name];
      delete changed[name];
    }
    const extra = this.model.labels.slice(1).map((label) => `:${q(label)}`).join("");
    const statement =
      `MERGE (n:${q(this.model.label)} {${keys}})` +
      (Object.keys(created).length ? ` ON CREATE SET n += ${params.add(created)}` : "") +
      (Object.keys(changed).length ? ` ON MATCH SET n += ${params.add(changed)}` : "") +
      (extra ? ` SET n${extra}` : "") +
      " RETURN n";
    const result = await this.session.backend.query(statement, params.values);
    const [entity] = this.#refreshed(result.rows);
    const relations = [...this.model.relations.keys()].filter((name) => values[name] !== undefined);
    if (relations.length) {
      for (const name of relations) (entity as Record<string, unknown>)[name] = values[name];
      await this.session.flushEntities([entity]);
    }
    return entity;
  }

  /**
   * The first entity that meets the conditions, or a new one made of the
   * conditions' plain values and `data`. For one write that cannot make two
   * nodes, use `upsert` on a key.
   */
  async findOrCreate(where: Where<D, K>, data: Partial<Input<D, K>> = {}): Promise<{ entity: Entity<D, K>; created: boolean }> {
    const [found] = await this.list({ where, limit: 1 });
    if (found) return { entity: found, created: false };
    const plain: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(where)) {
      const prop = this.model.properties.get(name);
      if (prop && value !== null && value !== undefined && (typeof value !== "object" || value instanceof Date || prop.config.kind === "json" || Array.isArray(value))) {
        plain[name] = value;
      }
    }
    const entity = await this.insert({ ...plain, ...data } as Input<D, K>);
    return { entity, created: true };
  }

  /**
   * Changes properties of every node that meets the conditions, in one
   * statement (validated; a key set to `undefined` is removed). The
   * session's objects for them are brought up to date. Returns how many.
   */
  async updateMany(where: Where<D, K>, changes: Changes<D, K>): Promise<number> {
    const { props, remove } = this.#changes(changes as Record<string, unknown>);
    if (!Object.keys(props).length && !remove.length) return 0;
    const params = new Params();
    const statement =
      this.#match(where, params) +
      (Object.keys(props).length ? ` SET n += ${params.add(props)}` : "") +
      (remove.length ? ` REMOVE ${remove.map((name) => `n.${q(name)}`).join(", ")}` : "") +
      " RETURN n";
    const result = await this.session.backend.query(statement, params.values);
    return this.#refreshed(result.rows).length;
  }

  /** Deletes every node that meets the conditions, with its edges, in one statement. Returns how many. */
  async deleteMany(where: Where<D, K>): Promise<number> {
    const params = new Params();
    const result = await this.session.backend.query(
      `${this.#match(where, params)} WITH n, n.@id AS id DETACH DELETE n RETURN id`,
      params.values,
    );
    const ids = result.rows.map(([id]) => String(id));
    this.session.deleted(this.model, ids);
    return ids.length;
  }

  /**
   * Adds to numeric properties (a negative amount subtracts) of the node
   * with this id, or of every node that meets the conditions, in the engine:
   * no lost updates between writers. A missing value counts as 0. Returns how many.
   */
  async increment(target: string | Where<D, K>, by: Partial<Record<NumericProp<D, K>, number>>): Promise<number> {
    const params = new Params();
    const sets: string[] = [];
    const issues: Issue[] = [];
    for (const [name, amount] of Object.entries(by as Record<string, number | undefined>)) {
      if (amount === undefined) continue;
      const prop = this.model.properties.get(name);
      const kind = prop?.config.kind;
      if (kind !== "integer" && kind !== "number") {
        issues.push({ path: `${this.model.name}.${name}`, message: "is not a numeric property" });
        continue;
      }
      if (kind === "integer" ? !Number.isSafeInteger(amount) : !Number.isFinite(amount)) {
        issues.push({ path: `${this.model.name}.${name}`, message: `cannot grow by ${amount}` });
        continue;
      }
      sets.push(`n.${q(name)} = coalesce(n.${q(name)}, 0) + ${params.add(amount)}`);
    }
    if (issues.length) throw new ValidationError(issues);
    if (!sets.length) return 0;
    const result = await this.session.backend.query(`${this.#match(target, params)} SET ${sets.join(", ")} RETURN n`, params.values);
    return this.#refreshed(result.rows).length;
  }

  // The graph

  /**
   * The nodes reached from `start` through a relation: one step, or
   * `depth` steps of it (`3`, or `[1, 3]`; a relation from a model to
   * itself), each node once, at its shortest distance.
   */
  async traverse<R extends RelationName<D, K>>(
    start: Entity<D, K> | string,
    relation: R,
    options: TraverseOptions<D, TargetName<D, K, R>, EdgePropsOf<D, K, R>> = {},
  ): Promise<Entity<D, TargetName<D, K, R>>[]> {
    const meta = this.#relation(relation);
    const [min, max] = Array.isArray(options.depth) ? options.depth : [1, options.depth ?? 1];
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min || max > 32) {
      throw new OgmError("depth is 1 to 32 steps: a number, or [min, max]");
    }
    if ((min !== 1 || max !== 1) && meta.target !== this.model) {
      throw new OgmError(`${this.model.name}.${relation} leads to ${meta.target.name}: only a relation to the same model goes several steps`);
    }
    if (options.edge && max > 1) throw new OgmError("conditions on edges (edge) take one step only");
    const params = new Params();
    const id = params.add(this.#id(start));
    const hops = min === 1 && max === 1 ? "" : `*${min}..${max}`;
    const conditions = [
      hops ? currentEdges("r", params) : currentEdge("r", params),
      compileEdgeGq(`${this.model.name}.${relation}`, meta.properties, options.edge as Record<string, unknown> | undefined, "r", params),
      compileGq(meta.target, options.where as Record<string, unknown> | undefined, "m", params),
      `m.@id <> ${id}`,
    ].filter(Boolean);
    const statement =
      `MATCH ${relationPattern(meta, `s {@id: ${id}}`, "r", "m", hops)} WHERE ${conditions.join(" AND ")} RETURN DISTINCT m` +
      compileOrder(meta.target, options.orderBy as string | Record<string, string> | undefined, "m") +
      count("skip", options.skip) +
      count("limit", options.limit);
    const result = await this.session.backend.query(statement, params.values);
    const items = result.rows.map(([node]) => this.session.hydrate(meta.target, node as Node));
    await this.session.loadInclude(meta.target, items, options.include as readonly unknown[] | undefined);
    return items as Entity<D, TargetName<D, K, R>>[];
  }

  /** How many nodes a relation of the entity reaches (meeting the conditions, if given). */
  async countRelated<R extends RelationName<D, K>>(
    entity: Entity<D, K> | string,
    relation: R,
    options: { where?: Where<D, TargetName<D, K, R>>; edge?: EdgeWhere<EdgePropsOf<D, K, R>> } = {},
  ): Promise<number> {
    const meta = this.#relation(relation);
    const params = new Params();
    const id = params.add(this.#id(entity));
    const conditions = [
      currentEdge("r", params),
      compileEdgeGq(`${this.model.name}.${relation}`, meta.properties, options.edge as Record<string, unknown> | undefined, "r", params),
      compileGq(meta.target, options.where as Record<string, unknown> | undefined, "m", params),
    ].filter(Boolean);
    const result = await this.session.backend.query(
      `MATCH ${relationPattern(meta, `s {@id: ${id}}`, "r", "m")} WHERE ${conditions.join(" AND ")} RETURN count(DISTINCT m)`,
      params.values,
    );
    return Number(result.rows[0]?.[0] ?? 0);
  }

  #relation(name: string): RelationMeta {
    const relation = this.model.relations.get(name);
    if (!relation) throw new OgmError(`${this.model.name} has no relation ${JSON.stringify(name)}`);
    return relation;
  }

  #id(entity: object | string): string {
    if (typeof entity === "string") return entity;
    const id = (entity as { id?: unknown }).id;
    if (typeof id !== "string" || !this.session.isPersisted(entity)) throw new OgmError(`this ${this.model.name} is not saved yet`);
    return id;
  }
}

/** Property changes: new values, and `undefined` to remove an optional property. */
export type Changes<D extends SchemaDef, K extends keyof D & string> = Partial<Omit<PropsIn<D[K]["properties"]>, never>>;

type NumericProp<D extends SchemaDef, K extends keyof D & string> = {
  [P in PropName<D, K>]: NonNullable<D[K]["properties"][P]["__type"]> extends number ? P : never;
}[PropName<D, K>];

/** How far `traverse` goes, and which nodes it keeps. */
export interface TraverseOptions<D extends SchemaDef, T extends keyof D & string, EP extends PropShape> extends ReadOptions<D, T> {
  /** Steps: a number (exactly up to it, from 1) or `[min, max]`; 1 by default, at most 32. */
  depth?: number | readonly [number, number];
  where?: Where<D, T>;
  /** Conditions on the edge's own properties (one step only). */
  edge?: EdgeWhere<EP>;
  orderBy?: OrderBy<keyof D[T]["properties"] & string>;
  skip?: number;
  limit?: number;
}

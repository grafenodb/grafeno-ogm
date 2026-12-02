// A repository reads and writes the entities of one model, in a session.

import { GrafenoError, type Node } from "@grafenodb/client";

import { NotFoundError, OgmError, ValidationError } from "./errors.ts";
import type { Issue } from "./props.ts";
import type { Entity, Include, Input, ModelMeta, SchemaDef } from "./schema.ts";
import { q } from "./schema.ts";
import type { FlushResult, Session } from "./session.ts";
import { compileFind, compileGq, compileOrder, type FindWhere, type OrderBy, Params, type Where } from "./where.ts";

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
  async update(id: string, changes: Partial<Omit<Input<D, K>, "id">>): Promise<Entity<D, K>> {
    const [node] = await this.session.backend.getNodes([id]);
    if (!node || !node.labels.includes(this.model.label)) throw new NotFoundError(this.model.name, id);
    const issues: Issue[] = [];
    const props: Record<string, unknown> = {};
    const remove: string[] = [];
    for (const [name, value] of Object.entries(changes)) {
      const prop = this.model.properties.get(name);
      if (!prop) {
        issues.push({
          path: `${this.model.name}.${name}`,
          message: this.model.relations.has(name) ? "is a relation: change it on the entity and save it" : `is not a property of ${this.model.name}`,
        });
        continue;
      }
      prop.validate(value, `${this.model.name}.${name}`, issues);
      if (value === undefined) remove.push(name);
      else props[name] = prop.encode(value);
    }
    if (issues.length) throw new ValidationError(issues);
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
}

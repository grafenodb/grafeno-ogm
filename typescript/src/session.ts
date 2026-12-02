// A session: one object per node (an identity map), what each entity was
// when read (a snapshot), and the unit of work that turns the differences
// into one write.

import type { Node, Edge } from "@grafenodb/client";

import { type Backend, emptyPlan, type NodeRef, planIsEmpty, type WritePlan } from "./backend.ts";
import { OgmError, ValidationError } from "./errors.ts";
import { type Issue, isPlainObject } from "./props.ts";
import { convertValue, GqStatement, type PathOptions, type PathResult, pathStatement, QueryBuilder, type Rows } from "./query.ts";
import { Repository } from "./repository.ts";
import { type Entity, type Include, type ModelMeta, type RelationMeta, type Schema, type SchemaDef } from "./schema.ts";
import { compileEdgeGq, compileGq, currentEdge, orderKeys, Params, relationPattern } from "./where.ts";

/** How to load one relation: only some related nodes, sorted, at most `limit` per entity. */
export interface RelationLoadOptions {
  where?: Record<string, unknown>;
  /** Conditions on the edges' own properties. */
  edge?: Record<string, unknown>;
  orderBy?: string | Record<string, string>;
  limit?: number;
}

interface LoadedEdge {
  edgeId: string;
  target: object;
  /** The edge's properties as stored (only those the relation declares). */
  props: Record<string, unknown>;
}

interface State {
  meta: ModelMeta;
  /** The node id: set when persisted, or given by the application for a new entity. */
  id: string | undefined;
  persisted: boolean;
  /** A reference made from an id alone: its properties were never read. */
  stub: boolean;
  removed: boolean;
  /** Properties as stored when last read or written (only the declared ones). */
  snapshot: Record<string, unknown>;
  /** The edges of each loaded relation, as last read or written. */
  loaded: Map<string, LoadedEdge[]>;
}

interface Desired {
  node: object;
  props: Record<string, unknown>;
}

/** What a flush wrote. */
export interface FlushResult {
  created: number;
  updated: number;
  deleted: number;
  edgesCreated: number;
  edgesRemoved: number;
}

type AnyEntity = Record<string, unknown> & { id?: string };

export class Session<D extends SchemaDef = SchemaDef> {
  readonly schema: Schema<D>;
  readonly backend: Backend;
  readonly #states = new WeakMap<object, State>();
  readonly #identity = new Map<string, WeakRef<object>>();
  readonly #registry = new FinalizationRegistry<string>((key) => {
    if (!this.#identity.get(key)?.deref()) this.#identity.delete(key);
  });
  readonly #added = new Set<object>();
  readonly #removed = new Set<object>();
  readonly #repositories = new Map<string, Repository<D, any>>();

  constructor(schema: Schema<D>, backend: Backend) {
    this.schema = schema;
    this.backend = backend;
  }

  /** The repository of one model, in this session. */
  repository<K extends keyof D & string>(name: K): Repository<D, K> {
    let repo = this.#repositories.get(name);
    if (!repo) {
      repo = new Repository<D, K>(this, this.schema.model(name));
      this.#repositories.set(name, repo);
    }
    return repo as Repository<D, K>;
  }

  /** Whether the session knows the entity (read, saved, created or added in it). */
  has(entity: object): boolean {
    return this.#states.has(entity);
  }

  /** Whether the entity is stored (read from the engine or saved). */
  isPersisted(entity: object): boolean {
    return this.#states.get(entity)?.persisted ?? false;
  }

  /** Whether a relation of the entity was loaded (or saved) in this session. */
  isLoaded(entity: object, relation: string): boolean {
    const state = this.#state(entity);
    return !state.persisted || state.loaded.has(relation);
  }

  /** Marks entities to be written by the next `flush` (new ones are created). */
  add(...entities: object[]): this {
    for (const entity of entities) {
      const state = this.#state(entity);
      if (state.removed) throw new OgmError(`${state.meta.name} ${state.id} was removed; it cannot be added again`);
      this.#added.add(entity);
    }
    return this;
  }

  /** Marks entities to be deleted (with their edges) by the next `flush`. */
  remove(...entities: object[]): this {
    for (const entity of entities) {
      this.#state(entity);
      this.#added.delete(entity);
      this.#removed.add(entity);
    }
    return this;
  }

  /** Forgets an entity: later flushes leave it alone. */
  detach(entity: object): void {
    const state = this.#states.get(entity);
    if (!state) return;
    this.#added.delete(entity);
    this.#removed.delete(entity);
    if (state.id) this.#identity.delete(this.#key(state.meta, state.id));
    this.#states.delete(entity);
  }

  /** Forgets every entity. */
  clear(): void {
    this.#identity.clear();
    this.#added.clear();
    this.#removed.clear();
  }

  /**
   * Loads relations of entities (lazy loading): names, or deeper levels as
   * `{ friends: ["employer"] }`. One GQ statement per relation and level.
   */
  async load<K extends keyof D & string>(
    entities: Entity<D, K> | readonly Entity<D, K>[],
    include: Include<D, K> | Include<D, K>[number],
  ): Promise<void> {
    const list = (Array.isArray(entities) ? entities : [entities]) as object[];
    if (!list.length) return;
    const tree = Array.isArray(include) ? include : [include];
    const byModel = new Map<ModelMeta, object[]>();
    for (const entity of list) {
      const meta = this.#state(entity).meta;
      byModel.set(meta, [...(byModel.get(meta) ?? []), entity]);
    }
    for (const [meta, group] of byModel) await this.loadInclude(meta, group, tree as readonly unknown[]);
  }

  /** Writes what changed: new, changed and removed entities and their relations, in one batch. */
  flush(): Promise<FlushResult> {
    return this.flushEntities(undefined);
  }

  // Internals used by repositories

  /** The state of an entity the session knows. */
  #state(entity: object): State {
    const state = this.#states.get(entity);
    if (!state) throw new OgmError("the session does not know this entity: read it, create it with a repository, or save it first");
    return state;
  }

  #key(meta: ModelMeta, id: string): string {
    return `${meta.name}:${id}`;
  }

  #remember(meta: ModelMeta, id: string, entity: object): void {
    const key = this.#key(meta, id);
    this.#identity.set(key, new WeakRef(entity));
    this.#registry.register(entity, key);
  }

  /** The entity of a node read from the engine: the session's own object when it has one. */
  hydrate(meta: ModelMeta, node: Node): object {
    const known = this.#identity.get(this.#key(meta, node.id))?.deref();
    if (known) {
      const state = this.#states.get(known)!;
      if (state.stub) this.#fill(known as AnyEntity, state, node);
      return known;
    }
    const entity = (meta.class ? Object.create(meta.class.prototype) : {}) as AnyEntity;
    entity.id = node.id;
    const state: State = { meta, id: node.id, persisted: true, stub: false, removed: false, snapshot: {}, loaded: new Map() };
    this.#fill(entity, state, node);
    this.#states.set(entity, state);
    this.#remember(meta, node.id, entity);
    return entity;
  }

  // Queries beyond one model

  /**
   * Runs GQ written by hand (a string with `params`, or a `gq` statement):
   * rows as objects by column, nodes of the schema's models as this
   * session's entities, edges as edge records.
   */
  async query<T = Record<string, unknown>>(statement: string | GqStatement, params: Record<string, unknown> = {}): Promise<Rows<T>> {
    const [text, values] = statement instanceof GqStatement ? [statement.statement, { ...statement.params, ...params }] : [statement, params];
    const result = await this.backend.query(text, values);
    return {
      columns: result.columns,
      rows: result.rows.map(
        (row) => Object.fromEntries(result.columns.map((column, at) => [column, convertValue(this, row[at])])) as T,
      ),
      stats: result.stats,
    };
  }

  /** A query over a pattern of several models, starting with the nodes of `model` bound to `alias`. */
  match<A extends string, K extends keyof D & string>(alias: A, model: K): QueryBuilder<D, Record<A, K>> {
    return new QueryBuilder<D, Record<A, K>>(this, alias, model);
  }

  /** The shortest path between two nodes over edges that hold now, or null. */
  async path(from: object | string, to: object | string, options: PathOptions = {}): Promise<PathResult | null> {
    const id = (entity: object | string) => {
      if (typeof entity === "string") return entity;
      const value = (entity as AnyEntity).id;
      if (typeof value !== "string" || !this.isPersisted(entity)) throw new OgmError("path: this entity is not saved yet");
      return value;
    };
    const { statement, params } = pathStatement(id(from), id(to), options);
    const result = await this.backend.query(statement, params);
    const row = result.rows[0];
    if (!row) return null;
    return {
      nodes: (row[0] as Node[]).map((node) => this.entityOf(node)),
      edges: row[1] as Edge[],
      length: Number(row[2]),
    };
  }

  /** The entity of a node, by its labels (the model whose label it has); the node itself when no model has one. */
  entityOf(node: Node): unknown {
    for (const label of node.labels) {
      for (const meta of this.schema.models.values()) {
        if (meta.label === label) return this.hydrate(meta, node);
      }
    }
    return node;
  }

  /** The session's object for a node, if it has one. */
  known(meta: ModelMeta, id: string): object | undefined {
    return this.#identity.get(this.#key(meta, id))?.deref();
  }

  /** Nodes deleted by a statement: their entities are removed, and left out of loaded relations. */
  deleted(meta: ModelMeta, ids: readonly string[]): void {
    const gone = new Set<object>();
    for (const id of ids) {
      const entity = this.known(meta, id);
      if (!entity) continue;
      const state = this.#states.get(entity)!;
      state.removed = true;
      this.#identity.delete(this.#key(meta, id));
      this.#added.delete(entity);
      this.#removed.delete(entity);
      gone.add(entity);
    }
    if (gone.size) this.#forget(new Set(), gone, new Set(), (entity) => this.#states.get(entity)?.id ?? "");
  }

  /** Sets an entity's properties (and snapshot) to what the node holds. */
  refresh(entity: object, node: Node): void {
    this.#fill(entity as AnyEntity, this.#state(entity), node);
  }

  #fill(entity: AnyEntity, state: State, node: Node): void {
    state.stub = false;
    state.snapshot = {};
    for (const [name, prop] of state.meta.properties) {
      const stored = node.props[name];
      if (stored === undefined) {
        if (name in entity) entity[name] = undefined;
        continue;
      }
      entity[name] = prop.decode(structuredClone(stored));
      state.snapshot[name] = stored;
    }
  }

  /** A reference to a node by id, without reading it. */
  reference(meta: ModelMeta, id: string): object {
    const known = this.#identity.get(this.#key(meta, id))?.deref();
    if (known) return known;
    const entity = (meta.class ? Object.create(meta.class.prototype) : {}) as AnyEntity;
    entity.id = id;
    this.#states.set(entity, { meta, id, persisted: true, stub: true, removed: false, snapshot: {}, loaded: new Map() });
    this.#remember(meta, id, entity);
    return entity;
  }

  /** Starts tracking a new entity (defaults applied), not yet added. */
  track(meta: ModelMeta, entity: object): void {
    const state = this.#states.get(entity);
    if (state) {
      if (state.meta !== meta) throw new OgmError(`this entity is a ${state.meta.name}, not a ${meta.name}`);
      return;
    }
    const values = entity as AnyEntity;
    for (const [name, prop] of meta.properties) {
      if (values[name] === undefined && prop.config.hasDefault) values[name] = prop.makeDefault();
    }
    const id = typeof values.id === "string" ? values.id : undefined;
    this.#states.set(entity, { meta, id, persisted: false, stub: false, removed: false, snapshot: {}, loaded: new Map() });
  }

  /** Adopts an object met in a relation: a reference when it has an id, else a new entity. */
  #adopt(meta: ModelMeta, entity: object): void {
    if (this.#states.has(entity)) {
      const state = this.#states.get(entity)!;
      if (state.meta !== meta && state.meta.label !== meta.label) {
        throw new OgmError(`a ${state.meta.name} cannot be related as a ${meta.name}`);
      }
      return;
    }
    const id = (entity as AnyEntity).id;
    if (typeof id === "string") {
      const known = this.#identity.get(this.#key(meta, id))?.deref();
      if (known && known !== entity) {
        throw new OgmError(`${meta.name} ${id} is already in the session as another object; use that one`);
      }
      this.#states.set(entity, { meta, id, persisted: true, stub: true, removed: false, snapshot: {}, loaded: new Map() });
      this.#remember(meta, id, entity);
    } else {
      this.track(meta, entity);
    }
  }

  /** Issues of an entity's properties: all of them, or (for a reference) those it sets. */
  validateEntity(entity: object, issues: Issue[]): void {
    const state = this.#state(entity);
    const values = entity as AnyEntity;
    const where = state.meta.name;
    for (const key of Object.keys(values)) {
      if (key !== "id" && values[key] !== undefined && !state.meta.properties.has(key) && !state.meta.relations.has(key)) {
        issues.push({ path: `${where}.${key}`, message: `is not a property or relation of ${where}` });
      }
    }
    for (const [name, prop] of state.meta.properties) {
      if (state.stub && values[name] === undefined) continue;
      prop.validate(values[name], `${where}.${name}`, issues);
    }
    if (!state.persisted) {
      for (const relation of state.meta.relations.values()) {
        if (relation.required && (values[relation.name] === undefined || values[relation.name] === null)) {
          issues.push({ path: `${where}.${relation.name}`, message: "is required" });
        }
      }
    }
  }

  #encoded(state: State, entity: AnyEntity): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [name, prop] of state.meta.properties) {
      const value = entity[name];
      if (value !== undefined) out[name] = prop.encode(value);
    }
    return out;
  }

  /** The relation's value as links to nodes with encoded edge properties; edge-property issues added. */
  #desired(relation: RelationMeta, value: unknown, path: string, issues: Issue[]): Desired[] {
    if (value === null) {
      if (relation.cardinality === "many") issues.push({ path, message: "must be a list (empty for none)" });
      return [];
    }
    const items = relation.cardinality === "many" ? value : [value];
    if (!Array.isArray(items)) {
      issues.push({ path, message: "must be a list" });
      return [];
    }
    const out: Desired[] = [];
    items.forEach((item: unknown, at) => {
      const here = relation.cardinality === "many" ? `${path}[${at}]` : path;
      if (relation.properties) {
        if (!isPlainObject(item) || typeof item.node !== "object" || item.node === null) {
          issues.push({ path: here, message: "must be a link, { node, props }" });
          return;
        }
        const props = (item.props ?? {}) as Record<string, unknown>;
        const encoded: Record<string, unknown> = {};
        for (const key of Object.keys(props)) {
          if (!relation.properties.has(key)) issues.push({ path: `${here}.props.${key}`, message: "is not a property of the edge" });
        }
        for (const [name, prop] of relation.properties) {
          prop.validate(props[name], `${here}.props.${name}`, issues);
          if (props[name] !== undefined) encoded[name] = prop.encode(props[name]);
        }
        out.push({ node: item.node, props: encoded });
      } else {
        if (typeof item !== "object" || item === null) {
          issues.push({ path: here, message: `must be a ${relation.target.name}` });
          return;
        }
        out.push({ node: item, props: {} });
      }
    });
    return out;
  }

  /** Loads one relation of entities of one model; returns the related entities. */
  async loadRelation(
    entities: object[],
    relation: RelationMeta,
    assign: boolean,
    options: RelationLoadOptions = {},
  ): Promise<object[]> {
    const sources = new Map<string, object>();
    for (const entity of entities) {
      const state = this.#state(entity);
      if (state.persisted && state.id) sources.set(state.id, entity);
      else if (assign) (entity as AnyEntity)[relation.name] = relation.cardinality === "one" ? null : [];
    }
    if (!sources.size) return [];
    const params = new Params();
    params.values.ids = [...sources.keys()];
    const conditions = [
      currentEdge("r", params),
      compileEdgeGq(`${relation.model.name}.${relation.name}`, relation.properties, options.edge, "r", params),
      compileGq(relation.target, options.where, "m", params),
    ].filter(Boolean);
    const order = ["id", ...orderKeys(relation.target, options.orderBy, "m")].join(", ");
    const result = await this.backend.query(
      `UNWIND $ids AS id MATCH ${relationPattern(relation, "n {@id: id}", "r", "m")} WHERE ${conditions.join(" AND ")} ` +
        `RETURN id, r, m ORDER BY ${order}`,
      params.values,
    );
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 0)) {
      throw new OgmError("an include's limit must be a whole number, 0 or more");
    }
    const found = new Map<string, LoadedEdge[]>();
    const targets: object[] = [];
    for (const [id, edgeRow, nodeRow] of result.rows) {
      const edgeRecord = edgeRow as Edge;
      const list = found.get(id as string) ?? [];
      if (list.some((known) => known.edgeId === edgeRecord.id)) continue;
      if (options.limit !== undefined && list.length >= options.limit) continue;
      const node = this.hydrate(relation.target, nodeRow as Node);
      const props: Record<string, unknown> = {};
      for (const name of relation.properties?.keys() ?? []) {
        if (edgeRecord.props[name] !== undefined) props[name] = edgeRecord.props[name];
      }
      list.push({ edgeId: edgeRecord.id, target: node, props });
      found.set(id as string, list);
      targets.push(node);
    }
    for (const [id, entity] of sources) {
      const list = found.get(id) ?? [];
      this.#states.get(entity)!.loaded.set(relation.name, list);
      if (assign) (entity as AnyEntity)[relation.name] = this.#value(relation, list);
    }
    return targets;
  }

  #value(relation: RelationMeta, list: LoadedEdge[]): unknown {
    const items = list.map((edge) => {
      if (!relation.properties) return edge.target;
      const props: Record<string, unknown> = {};
      for (const [name, prop] of relation.properties) {
        if (edge.props[name] !== undefined) props[name] = prop.decode(structuredClone(edge.props[name]));
      }
      return { node: edge.target, props };
    });
    return relation.cardinality === "one" ? (items[0] ?? null) : items;
  }

  /** Loads an include tree on entities of one model. */
  async loadInclude(meta: ModelMeta, entities: object[], include: readonly unknown[] | undefined): Promise<void> {
    if (!include?.length || !entities.length) return;
    const levels = new Map<string, { deeper: unknown[]; options: RelationLoadOptions }>();
    const level = (name: string) => {
      const known = levels.get(name) ?? { deeper: [], options: {} };
      levels.set(name, known);
      return known;
    };
    for (const item of include) {
      if (typeof item === "string") level(item);
      else if (isPlainObject(item)) {
        for (const [name, value] of Object.entries(item)) {
          const known = level(name);
          if (Array.isArray(value)) known.deeper.push(...value);
          else if (isPlainObject(value)) {
            const { include: deeper, ...options } = value as RelationLoadOptions & { include?: unknown[] };
            known.options = options;
            known.deeper.push(...(deeper ?? []));
          } else if (value !== undefined) {
            throw new OgmError(`include: ${name} takes a list of deeper relations or { where, edge, orderBy, limit, include }`);
          }
        }
      } else throw new OgmError(`include takes relation names and { relation: [...] }, not ${JSON.stringify(item)}`);
    }
    for (const [name, { deeper, options }] of levels) {
      const relation = meta.relations.get(name);
      if (!relation) throw new OgmError(`${meta.name} has no relation ${JSON.stringify(name)}`);
      const targets = await this.loadRelation(entities, relation, true, options);
      await this.loadInclude(relation.target, [...new Set(targets)], deeper);
    }
  }

  /**
   * Writes the differences of `roots` and everything they reach through
   * their relations (all the session's entities when `roots` is undefined).
   */
  async flushEntities(roots: object[] | undefined): Promise<FlushResult> {
    // 1. What to write: the roots (or every entity known), and what their relations reach.
    const visited: object[] = [];
    const seen = new Set<object>();
    const queue: object[] = roots
      ? [...roots]
      : [
          ...this.#added,
          ...this.#removed,
          ...[...this.#identity.values()].map((ref) => ref.deref()).filter((entity): entity is object => !!entity),
        ];
    const issues: Issue[] = [];
    while (queue.length) {
      const entity = queue.shift()!;
      if (seen.has(entity)) continue;
      seen.add(entity);
      const state = this.#state(entity);
      if (state.removed) {
        if (roots?.includes(entity)) throw new OgmError(`${state.meta.name} ${state.id} was removed; it cannot be saved`);
        continue;
      }
      visited.push(entity);
      if (this.#removed.has(entity)) continue;
      for (const relation of state.meta.relations.values()) {
        const value = (entity as AnyEntity)[relation.name];
        if (value === undefined) continue;
        for (const link of this.#desired(relation, value, `${state.meta.name}.${relation.name}`, issues)) {
          this.#adopt(relation.target, link.node);
          queue.push(link.node);
        }
      }
    }
    for (const entity of visited) if (!this.#removed.has(entity)) this.validateEntity(entity, issues);
    if (issues.length) throw new ValidationError(issues);

    // 2. Relations assigned without being loaded: read their edges first.
    const unread = new Map<RelationMeta, object[]>();
    for (const entity of visited) {
      const state = this.#states.get(entity)!;
      if (!state.persisted || this.#removed.has(entity)) continue;
      for (const relation of state.meta.relations.values()) {
        if ((entity as AnyEntity)[relation.name] !== undefined && !state.loaded.has(relation.name)) {
          unread.set(relation, [...(unread.get(relation) ?? []), entity]);
        }
      }
    }
    for (const [relation, entities] of unread) await this.loadRelation(entities, relation, false);

    // 3. The plan.
    const plan: WritePlan = emptyPlan();
    const keys = new Map<object, number>();
    const ref = (entity: object): NodeRef => {
      const state = this.#states.get(entity)!;
      if (state.persisted || state.id) return { id: state.id! };
      return { key: keys.get(entity)! };
    };
    const refKey = (entity: object) => {
      const node = ref(entity);
      return "id" in node ? node.id : `#${node.key}`;
    };
    const isRemoved = (entity: object) => this.#removed.has(entity) || this.#states.get(entity)!.removed;
    const updated = new Map<object, Record<string, unknown>>();
    for (const entity of visited) {
      const state = this.#states.get(entity)!;
      if (this.#removed.has(entity)) {
        if (state.persisted) plan.nodeDeletes.push(state.id!);
        continue;
      }
      const encoded = this.#encoded(state, entity as AnyEntity);
      if (!state.persisted) {
        keys.set(entity, keys.size);
        plan.creates.push({ key: keys.get(entity)!, labels: state.meta.labels, props: encoded, ...(state.id ? { id: state.id } : {}) });
        updated.set(entity, encoded);
        continue;
      }
      const changed: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(encoded)) {
        if (!sameValue(state.snapshot[name], value)) changed[name] = value;
      }
      const remove = state.stub ? [] : Object.keys(state.snapshot).filter((name) => !(name in encoded));
      if (Object.keys(changed).length || remove.length) {
        plan.updates.push({ id: state.id!, props: changed, remove });
        updated.set(entity, encoded);
      }
    }

    const now = new Date().toISOString();
    const unlinked = new Set<string>();
    const created = new Set<string>();
    const rewritten: { entity: object; relation: RelationMeta; keep: LoadedEdge[]; add: { key: number; desired: Desired }[] }[] = [];
    for (const entity of visited) {
      if (this.#removed.has(entity)) continue;
      const state = this.#states.get(entity)!;
      for (const relation of state.meta.relations.values()) {
        const value = (entity as AnyEntity)[relation.name];
        if (value === undefined) continue;
        const desired = this.#desired(relation, value, "", []).filter((link) => !isRemoved(link.node));
        const loaded = state.persisted ? [...(state.loaded.get(relation.name) ?? [])] : [];
        const keep: LoadedEdge[] = [];
        const add: { key: number; desired: Desired }[] = [];
        for (const link of desired) {
          const at = loaded.findIndex((edge) => edge.target === link.node && sameValue(edge.props, link.props));
          if (at >= 0) {
            keep.push(loaded[at]);
            loaded.splice(at, 1);
            continue;
          }
          const [from, to] = relation.direction === "in" ? [link.node, entity] : [entity, link.node];
          const pair = `${relation.label}|${refKey(from)}|${refKey(to)}`;
          const reverse = `${relation.label}|${refKey(to)}|${refKey(from)}`;
          if (created.has(pair) || (relation.direction === "both" && created.has(reverse))) continue;
          created.add(pair);
          const key = plan.edgeCreates.length;
          plan.edgeCreates.push({
            key,
            from: ref(from),
            to: ref(to),
            label: relation.label,
            props: link.props,
            // Edges whose end is kept also say when they began.
            ...(relation.onUnlink === "invalidate" ? { validFrom: now } : {}),
          });
          add.push({ key, desired: link });
        }
        for (const edge of loaded) {
          if (unlinked.has(edge.edgeId) || isRemoved(edge.target)) continue;
          unlinked.add(edge.edgeId);
          if (relation.onUnlink === "invalidate") plan.edgeInvalidates.push({ id: edge.edgeId, at: now });
          else plan.edgeDeletes.push(edge.edgeId);
        }
        rewritten.push({ entity, relation, keep, add });
      }
    }

    // 4. Write, then bring the session up to date.
    const result: FlushResult = {
      created: plan.creates.length,
      updated: plan.updates.length,
      deleted: plan.nodeDeletes.length,
      edgesCreated: plan.edgeCreates.length,
      edgesRemoved: plan.edgeDeletes.length + plan.edgeInvalidates.length,
    };
    const outcome = planIsEmpty(plan) ? { nodes: new Map<number, string>(), edges: new Map<number, string>() } : await this.backend.write(plan);
    for (const [entity, key] of keys) {
      const state = this.#states.get(entity)!;
      const id = state.id ?? outcome.nodes.get(key)!;
      state.id = id;
      state.persisted = true;
      (entity as AnyEntity).id = id;
      this.#remember(state.meta, id, entity);
    }
    for (const [entity, encoded] of updated) {
      const state = this.#states.get(entity)!;
      state.snapshot = state.stub ? { ...state.snapshot, ...structuredClone(encoded) } : structuredClone(encoded);
    }
    const touched = new Set<string>();
    for (const { entity, relation, keep, add } of rewritten) {
      const list = [
        ...keep,
        ...add.map(({ key, desired }) => ({ edgeId: outcome.edges.get(key)!, target: desired.node, props: desired.props })),
      ];
      this.#states.get(entity)!.loaded.set(relation.name, list);
      touched.add(`${refKey(entity)}|${relation.name}`);
    }
    const removedNodes = new Set<object>();
    for (const entity of visited) {
      if (!this.#removed.has(entity)) continue;
      const state = this.#states.get(entity)!;
      state.removed = true;
      if (state.id) this.#identity.delete(this.#key(state.meta, state.id));
      removedNodes.add(entity);
      this.#removed.delete(entity);
    }
    for (const entity of visited) this.#added.delete(entity);
    if (unlinked.size || removedNodes.size) this.#forget(unlinked, removedNodes, touched, refKey);
    return result;
  }

  /** Takes edges that are gone (and removed nodes) out of the other entities' loaded relations. */
  #forget(edges: Set<string>, nodes: Set<object>, touched: Set<string>, refKey: (entity: object) => string): void {
    for (const ref of this.#identity.values()) {
      const entity = ref.deref();
      if (!entity) continue;
      const state = this.#states.get(entity)!;
      for (const [name, list] of state.loaded) {
        if (touched.has(`${refKey(entity)}|${name}`)) continue;
        const gone = list.filter((edge) => edges.has(edge.edgeId) || nodes.has(edge.target));
        if (!gone.length) continue;
        const relation = state.meta.relations.get(name)!;
        const kept = list.filter((edge) => !gone.includes(edge));
        state.loaded.set(name, kept);
        const values = entity as AnyEntity;
        const goneTargets = new Set(gone.map((edge) => edge.target));
        const current = values[name];
        const nodeOf = (item: unknown) => (relation.properties ? (item as { node: object }).node : (item as object));
        if (relation.cardinality === "one") {
          if (current && goneTargets.has(nodeOf(current))) values[name] = null;
        } else if (Array.isArray(current)) {
          values[name] = current.filter((item) => !goneTargets.has(nodeOf(item)));
        }
      }
    }
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, at) => sameValue(item, other[at]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((key) => left[key] !== undefined);
  const otherKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return keys.length === otherKeys.length && keys.every((key) => sameValue(left[key], right[key]));
}

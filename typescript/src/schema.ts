// Models and relations: the schema of an application's graph, declared
// once, with the types of its entities inferred from it.

import { Prop, type PropShape, type PropsIn, type PropsOut } from "./props.ts";
import { OgmError } from "./errors.ts";
import type { EdgeWhere, OrderBy, Where } from "./where.ts";

/** Which way a relation's edges point, seen from the entity that has it. */
export type RelationDirection = "out" | "in" | "both";

/** What unlinking does to the edge: delete it, or end it (`valid_to` now) and keep its history. */
export type OnUnlink = "delete" | "invalidate";

export interface RelationOptions<EP extends PropShape> {
  /** The edge label. */
  label: string;
  /** `out` (default): this node is the source; `in`: the target is; `both`: either (new edges go out). */
  direction?: RelationDirection;
  /** The edge's own typed properties; the relation then holds links, `{ node, props }`. */
  properties?: EP;
  /** `delete` (default) or `invalidate`. */
  onUnlink?: OnUnlink;
  /** For `one` relations: a new entity must have it. */
  required?: boolean;
}

/** A relation's declaration: made by `rel.one` and `rel.many`. */
export class Relation<Target extends string, Card extends "one" | "many", EP extends PropShape> {
  declare readonly __edge: EP;
  readonly target: Target;
  readonly cardinality: Card;
  readonly label: string;
  readonly direction: RelationDirection;
  readonly properties: EP | undefined;
  readonly onUnlink: OnUnlink;
  readonly required: boolean;

  constructor(target: Target, cardinality: Card, options: RelationOptions<EP>) {
    this.target = target;
    this.cardinality = cardinality;
    this.label = options.label;
    this.direction = options.direction ?? "out";
    this.properties = options.properties;
    this.onUnlink = options.onUnlink ?? "delete";
    this.required = options.required ?? false;
  }
}

/** Relation builders: the target is a model's name in the same schema. */
export const rel = {
  /** At most one related node: the entity's field holds it, or `null`. */
  one<const T extends string, const EP extends PropShape = {}>(target: T, options: RelationOptions<EP>): Relation<T, "one", EP> {
    return new Relation(target, "one", options);
  },
  /** Any number of related nodes: the entity's field holds a list. */
  many<const T extends string, const EP extends PropShape = {}>(
    target: T,
    options: RelationOptions<EP> & { required?: never },
  ): Relation<T, "many", EP> {
    return new Relation(target, "many", options);
  },
};

type AnyRelation = Relation<string, "one" | "many", PropShape>;

/** A class whose instances are a model's entities: built with no arguments. */
export type EntityClass = new () => object;

/** One model of a schema. */
export interface ModelDef {
  /** The node label; the model's name by default. */
  label?: string;
  /** More labels written on every node of the model. */
  labels?: readonly string[];
  properties: PropShape;
  relations?: Record<string, AnyRelation>;
  /** Entities are instances of this class (its instance type is the entity type). */
  class?: EntityClass;
  /** Property indexes on several properties: `[["last", "first"]]`. */
  indexes?: readonly (readonly string[])[];
  /** Unique values over several properties: `[["isbn", "edition"]]`. */
  unique?: readonly (readonly string[])[];
  /** The natural key over several properties: `["isbn", "edition"]`. */
  key?: readonly string[];
}

export type SchemaDef = Record<string, ModelDef>;

/** A relation's value on the entity, related nodes typed from the schema. */
export interface Link<N, P> {
  node: N;
  props: P;
}

type RelationsOf<M extends ModelDef> = M["relations"] extends Record<string, AnyRelation> ? M["relations"] : {};

type Target<D extends SchemaDef, T> = T extends keyof D & string ? Entity<D, T> : never;

type Held<D extends SchemaDef, R> =
  R extends Relation<infer T, any, infer EP> ? ({} extends EP ? Target<D, T> : Link<Target<D, T>, PropsOut<EP>>) : never;

type RelationValue<D extends SchemaDef, R> =
  R extends Relation<any, "one", any> ? Held<D, R> | null : Held<D, R>[];

type RelationFields<D extends SchemaDef, M extends ModelDef> = {
  -readonly [R in keyof RelationsOf<M>]?: RelationValue<D, RelationsOf<M>[R]>;
};

/** The model definitions of a schema (or the definitions themselves). */
export type DefsOf<S> = S extends Schema<infer D> ? D : S extends SchemaDef ? S : never;

/** The names of a schema's models. */
export type ModelName<S> = keyof DefsOf<S> & string;

/**
 * The entity of model `K`: its id, its properties and its relations (each
 * `undefined` until loaded). With a `class`, the class's instance type.
 */
export type Entity<D extends SchemaDef, K extends keyof D & string> = D[K]["class"] extends new () => infer I
  ? I & { id: string }
  : { id: string } & PropsOut<D[K]["properties"]> & RelationFields<D, D[K]>;

/** What creating an entity of model `K` takes. */
export type Input<D extends SchemaDef, K extends keyof D & string> = { id?: string } & PropsIn<D[K]["properties"]> &
  (D[K]["class"] extends new () => infer I
    ? { -readonly [R in keyof RelationsOf<D[K]> & keyof I]?: I[R] }
    : RelationFields<D, D[K]>);

/** The entity type of model `K` of a schema: `EntityOf<typeof schema, "Person">`. */
export type EntityOf<S, K extends ModelName<S>> = Entity<DefsOf<S>, K>;

/** What creating an entity of model `K` of a schema takes. */
export type InputOf<S, K extends ModelName<S>> = Input<DefsOf<S>, K>;

/** The names of model `K`'s relations. */
export type RelationName<D extends SchemaDef, K extends keyof D & string> = keyof RelationsOf<D[K]> & string;

/** The model a relation of model `K` points at. */
export type TargetName<D extends SchemaDef, K extends keyof D & string, R> = R extends keyof RelationsOf<D[K]>
  ? RelationsOf<D[K]>[R] extends Relation<infer T, any, any>
    ? T & keyof D & string
    : never
  : never;

/** The edge properties a relation of model `K` declares. */
export type EdgePropsOf<D extends SchemaDef, K extends keyof D & string, R> = R extends keyof RelationsOf<D[K]>
  ? RelationsOf<D[K]>[R] extends Relation<any, any, infer EP>
    ? EP
    : {}
  : {};

/** How to load one relation: some of its nodes, sorted, at most `limit` per entity, and deeper levels. */
export interface IncludeOptions<D extends SchemaDef, T extends keyof D & string, EP extends PropShape> {
  where?: Where<D, T>;
  /** Conditions on the edges' own properties. */
  edge?: EdgeWhere<EP>;
  orderBy?: OrderBy<keyof D[T]["properties"] & string>;
  /** At most this many related nodes per entity. */
  limit?: number;
  include?: Include<D, T>;
}

/**
 * Relations to load with the entities: names, deeper levels as
 * `{ name: [...] }`, or `{ name: { where, edge, orderBy, limit, include } }`.
 * A relation loaded with conditions or a limit holds only those nodes; saving
 * it changes only the edges it holds.
 */
export type Include<D extends SchemaDef, K extends keyof D & string> = readonly (
  | RelationName<D, K>
  | {
      [R in RelationName<D, K>]?:
        | Include<D, TargetName<D, K, R>>
        | IncludeOptions<D, TargetName<D, K, R>, EdgePropsOf<D, K, R>>;
    }
)[];

// Runtime metadata

/** A relation, resolved. */
export interface RelationMeta {
  name: string;
  model: ModelMeta;
  target: ModelMeta;
  cardinality: "one" | "many";
  label: string;
  direction: RelationDirection;
  properties: Map<string, Prop<unknown, boolean, boolean>> | null;
  onUnlink: OnUnlink;
  required: boolean;
}

/** A model, resolved. */
export interface ModelMeta {
  name: string;
  label: string;
  /** Every label written: `label` first. */
  labels: string[];
  properties: Map<string, Prop<unknown, boolean, boolean>>;
  relations: Map<string, RelationMeta>;
  class: EntityClass | undefined;
  indexes: string[][];
  unique: string[][];
  key: string[] | null;
}

/** All the models of an application. */
export class Schema<D extends SchemaDef = SchemaDef> {
  declare readonly __defs: D;
  readonly models: ReadonlyMap<string, ModelMeta>;

  constructor(models: Map<string, ModelMeta>) {
    this.models = models;
  }

  model(name: string): ModelMeta {
    const meta = this.models.get(name);
    if (!meta) throw new OgmError(`no model named ${JSON.stringify(name)} in the schema`);
    return meta;
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function identifier(kind: string, value: string): string {
  if (!IDENTIFIER.test(value)) {
    throw new OgmError(`${kind} ${JSON.stringify(value)} must be letters, digits and underscores, not starting with a digit`);
  }
  return value;
}

function propMap(owner: string, shape: PropShape): Map<string, Prop<unknown, boolean, boolean>> {
  const map = new Map<string, Prop<unknown, boolean, boolean>>();
  for (const [name, prop] of Object.entries(shape)) {
    identifier(`property ${owner}.${name}:`, name);
    if (name === "id") throw new OgmError(`${owner}: "id" is the node id, not a property`);
    if (!(prop instanceof Prop)) throw new OgmError(`${owner}.${name} is not a property (use p.string(), p.integer()…)`);
    map.set(name, prop as Prop<unknown, boolean, boolean>);
  }
  return map;
}

/**
 * Declares the models of an application. Relations name their target
 * model, so models may refer to each other and to themselves.
 */
export function defineSchema<const D extends SchemaDef>(definitions: D): Schema<D> {
  const models = new Map<string, ModelMeta>();
  for (const [name, def] of Object.entries(definitions)) {
    identifier("model name", name);
    const label = identifier(`label of ${name}:`, def.label ?? name);
    const labels = [label, ...(def.labels ?? []).filter((extra) => extra !== label)];
    labels.forEach((extra) => identifier(`label of ${name}:`, extra));
    const properties = propMap(name, def.properties);
    const known = (list: readonly string[], what: string) => {
      for (const prop of list) {
        if (!properties.has(prop)) throw new OgmError(`${name}.${what} names ${JSON.stringify(prop)}, which is not a property`);
      }
      return [...list];
    };
    models.set(name, {
      name,
      label,
      labels,
      properties,
      relations: new Map(),
      class: def.class,
      indexes: (def.indexes ?? []).map((list) => known(list, "indexes")),
      unique: (def.unique ?? []).map((list) => known(list, "unique")),
      key: def.key ? known(def.key, "key") : null,
    });
  }
  for (const [name, def] of Object.entries(definitions)) {
    const model = models.get(name)!;
    for (const [relName, relation] of Object.entries(def.relations ?? {})) {
      identifier(`relation ${name}.${relName}:`, relName);
      if (!(relation instanceof Relation)) throw new OgmError(`${name}.${relName} is not a relation (use rel.one or rel.many)`);
      if (relName === "id" || model.properties.has(relName)) {
        throw new OgmError(`${name}.${relName} is both a property and a relation`);
      }
      const target = models.get(relation.target);
      if (!target) throw new OgmError(`${name}.${relName} points at ${JSON.stringify(relation.target)}, which is not a model of the schema`);
      model.relations.set(relName, {
        name: relName,
        model,
        target,
        cardinality: relation.cardinality,
        label: identifier(`edge label of ${name}.${relName}:`, relation.label),
        direction: relation.direction,
        properties: relation.properties ? propMap(`${name}.${relName}`, relation.properties) : null,
        onUnlink: relation.onUnlink,
        required: relation.required,
      });
    }
  }
  return new Schema<D>(models);
}

/** Quotes a (checked) identifier for GQ. */
export function q(name: string): string {
  return "`" + name.replaceAll("`", "``") + "`";
}

/** The labels of a model, for a GQ pattern: `:\`A\`:\`B\``. */
export function labelPattern(meta: ModelMeta): string {
  return `:${q(meta.label)}`;
}

export type { PropsIn, PropsOut };

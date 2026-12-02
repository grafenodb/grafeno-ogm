// @grafenodb/ogm: an object-graph mapper for Grafeno, on @grafenodb/client.

export { Ogm, SchemaRules, type MigrationContext } from "./ogm.ts";
export { Session, type FlushResult } from "./session.ts";
export { Repository, type FindOptions, type FoundPage, type ListOptions, type ReadOptions } from "./repository.ts";
export {
  defineSchema,
  rel,
  Relation,
  Schema,
  type DefsOf,
  type Entity,
  type EntityClass,
  type EntityOf,
  type Input,
  type Include,
  type InputOf,
  type Link,
  type ModelDef,
  type ModelMeta,
  type ModelName,
  type OnUnlink,
  type RelationDirection,
  type RelationMeta,
  type RelationName,
  type RelationOptions,
  type SchemaDef,
} from "./schema.ts";
export { p, Prop, type Issue, type PropKind, type PropShape, type PropsIn, type PropsOut } from "./props.ts";
export { type Conditions, type FindWhere, type OrderBy, type Where } from "./where.ts";
export { type ApplyOptions, type Migration, MIGRATION_LABEL, type Rule, type RuleOptions, type SchemaPlan } from "./migrations.ts";
export { NotFoundError, OgmError, ValidationError } from "./errors.ts";
export { NamespaceBackend, TransactionBackend, type Backend, type WritePlan } from "./backend.ts";

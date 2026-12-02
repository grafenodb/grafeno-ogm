// The entry point: a schema bound to a namespace of an engine.

import type { BeginOptions, Namespace } from "@grafenodb/client";

import { NamespaceBackend, TransactionBackend } from "./backend.ts";
import {
  applySchema,
  appliedMigrations,
  type ApplyOptions,
  declaredRules,
  type Migration,
  planSchema,
  type Rule,
  type RuleOptions,
  runMigrations,
  type SchemaPlan,
} from "./migrations.ts";
import type { Repository } from "./repository.ts";
import type { Schema, SchemaDef } from "./schema.ts";
import { Session } from "./session.ts";

/** What a data migration gets. */
export interface MigrationContext<D extends SchemaDef> {
  ogm: Ogm<D>;
  namespace: Namespace;
  /** A session of its own, for the migration's reads and writes. */
  session: Session<D>;
}

/** The engine rules (indexes and constraints) of the schema. */
export class SchemaRules {
  readonly #namespace: Namespace;
  readonly #schema: Schema;

  constructor(namespace: Namespace, schema: Schema) {
    this.#namespace = namespace;
    this.#schema = schema;
  }

  /** The indexes and constraints the schema declares, as statements. */
  declared(options: RuleOptions = {}): Rule[] {
    return declaredRules(this.#schema, options);
  }

  /** What `apply` would create, what is there, and what is obsolete. */
  plan(options: RuleOptions = {}): Promise<SchemaPlan> {
    return planSchema(this.#namespace, this.#schema, options);
  }

  /** Creates what is missing (and drops what is obsolete with `drop`). */
  apply(options: ApplyOptions = {}): Promise<SchemaPlan> {
    return applySchema(this.#namespace, this.#schema, options);
  }
}

export class Ogm<D extends SchemaDef = SchemaDef> {
  readonly namespace: Namespace;
  readonly models: Schema<D>;
  /** Indexes and constraints: `plan()` and `apply()`. */
  readonly schema: SchemaRules;
  #default: Session<D> | undefined;

  constructor(namespace: Namespace, schema: Schema<D>) {
    this.namespace = namespace;
    this.models = schema;
    this.schema = new SchemaRules(namespace, schema);
  }

  /** A new session: its own identity map and unit of work, writes in one batch per flush. */
  session(): Session<D> {
    return new Session(this.models, new NamespaceBackend(this.namespace));
  }

  /**
   * The repository of a model on the OGM's own session, for scripts and
   * simple uses; give each request or task a `session()` of its own.
   */
  repository<K extends keyof D & string>(name: K): Repository<D, K> {
    this.#default ??= this.session();
    return this.#default.repository(name);
  }

  /**
   * Runs `work` with a session inside an explicit engine transaction: its
   * reads see its own writes, and what is left unflushed is flushed when
   * `work` returns, then everything is committed (or rolled back if it throws).
   */
  async transaction<T>(work: (session: Session<D>) => Promise<T>, options: BeginOptions = {}): Promise<T> {
    return this.namespace.transaction(async (tx) => {
      const session = new Session(this.models, new TransactionBackend(tx));
      const value = await work(session);
      if (!options.readOnly) await session.flush();
      return value;
    }, options);
  }

  /** Runs the data migrations not applied yet, in order; returns the ids it ran. */
  migrate(migrations: readonly Migration<MigrationContext<D>>[]): Promise<string[]> {
    return runMigrations(this.namespace, migrations, { ogm: this, namespace: this.namespace, session: this.session() });
  }

  /** The ids of the migrations already applied. */
  appliedMigrations(): Promise<string[]> {
    return appliedMigrations(this.namespace);
  }
}

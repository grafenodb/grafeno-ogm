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
import { OgmError } from "./errors.ts";
import { type GqStatement, type PathOptions, type PathResult, type QueryBuilder, type Rows, splitStatements } from "./query.ts";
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
    return this.#session().repository(name);
  }

  #session(): Session<D> {
    this.#default ??= this.session();
    return this.#default;
  }

  /** GQ written by hand, on the OGM's own session: see `Session.query`. */
  query<T = Record<string, unknown>>(statement: string | GqStatement, params: Record<string, unknown> = {}): Promise<Rows<T>> {
    return this.#session().query<T>(statement, params);
  }

  /** A query over a pattern of several models, on the OGM's own session: see `Session.match`. */
  match<A extends string, K extends keyof D & string>(alias: A, model: K): QueryBuilder<D, Record<A, K>> {
    return this.#session().match(alias, model);
  }

  /** The shortest path between two nodes, on the OGM's own session: see `Session.path`. */
  path(from: object | string, to: object | string, options: PathOptions = {}): Promise<PathResult | null> {
    return this.#session().path(from, to, options);
  }

  /**
   * Runs a GQ script: statements separated by `;` (comments and strings are
   * understood), each with `params`, all in one transaction by default (all
   * of them or none). Returns each statement's rows. Index and constraint
   * statements are run with `{ transaction: false }`, each on its own.
   */
  async script(script: string, params: Record<string, unknown> = {}, options: { transaction?: boolean } = {}): Promise<Rows[]> {
    const statements = splitStatements(script);
    for (const statement of statements) {
      if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(statement)) {
        throw new OgmError(`a script runs in one transaction of its own: leave out ${statement.split(/\s/)[0].toUpperCase()}`);
      }
    }
    const run = async (session: Session<D>) => {
      const out: Rows[] = [];
      for (const statement of statements) out.push(await session.query(statement, params));
      return out;
    };
    if (options.transaction === false) return run(this.session());
    return this.namespace.transaction((tx) => run(new Session(this.models, new TransactionBackend(tx))));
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

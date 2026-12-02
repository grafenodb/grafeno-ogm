// Typed properties: what a model's (or a relation's) property holds, how it
// is checked, how it is stored in the engine and read back, and which
// engine rules (indexes, constraints) it asks for.

/** The kinds of values a property can hold. */
export type PropKind = "string" | "integer" | "number" | "boolean" | "datetime" | "enum" | "list" | "json";

/** One problem found by validation: where (`path`) and what. */
export interface Issue {
  path: string;
  message: string;
}

interface PropConfig {
  kind: PropKind;
  optional: boolean;
  nullable: boolean;
  hasDefault: boolean;
  defaultValue?: unknown;
  index: boolean;
  unique: boolean;
  key: boolean;
  checks: ((value: never) => string | null)[];
  item?: Prop<unknown, boolean, boolean>;
  values?: readonly string[];
}

/**
 * A property's declaration. `T` is the value the application sees, `Opt`
 * whether it may be absent from an entity, `Def` whether it has a default
 * (and so may be left out when creating one).
 */
export class Prop<T, Opt extends boolean = false, Def extends boolean = false> {
  /** The value's type, for type inference only (never set). */
  declare readonly __type: T;
  declare readonly __optional: Opt;
  declare readonly __default: Def;
  readonly config: Readonly<PropConfig>;

  constructor(config: PropConfig) {
    this.config = config;
  }

  #with<U = T, O extends boolean = Opt, D extends boolean = Def>(change: Partial<PropConfig>): Prop<U, O, D> {
    return new Prop<U, O, D>({ ...this.config, ...change });
  }

  /** The property may be absent (not stored). */
  optional(): Prop<T, true, Def> {
    return this.#with({ optional: true });
  }

  /** The property may hold `null` (stored as a `null` value). */
  nullable(): Prop<T | null, Opt, Def> {
    return this.#with({ nullable: true });
  }

  /** The value a new entity gets when it has none; a function is called each time. */
  default(value: T | (() => T)): Prop<T, Opt, true> {
    return this.#with({ hasDefault: true, defaultValue: value });
  }

  /** A property index in the engine (lookups and sorting by it are fast). */
  index(): this {
    return this.#with({ index: true }) as this;
  }

  /** No two nodes of the label share the value (an engine constraint, and an index). */
  unique(): this {
    return this.#with({ unique: true }) as this;
  }

  /** Unique and always present: the node's natural key (an engine `IS KEY` constraint). */
  key(): this {
    return this.#with({ key: true }) as this;
  }

  /** A check of your own: `test` returns true when the value is valid. */
  check(test: (value: NonNullable<T>) => boolean, message: string): this {
    const rule = (value: NonNullable<T>) => (test(value) ? null : message);
    return this.#with({ checks: [...this.config.checks, rule as (value: never) => string | null] }) as this;
  }

  /** At least `limit`: a number's value, a date, a string's or a list's length. */
  min(limit: number | Date): this {
    return this.check((value) => measure(value) >= +limit, `must be at least ${describe(limit)}`);
  }

  /** At most `limit`: a number's value, a date, a string's or a list's length. */
  max(limit: number | Date): this {
    return this.check((value) => measure(value) <= +limit, `must be at most ${describe(limit)}`);
  }

  /** A string that matches `pattern`. */
  pattern(pattern: RegExp, message = `must match ${pattern}`): this {
    return this.check((value) => typeof value === "string" && new RegExp(pattern.source, pattern.flags).test(value), message);
  }

  /** Whether the property must be present (neither optional nor defaulted away). */
  get required(): boolean {
    return !this.config.optional;
  }

  /** The default for a new entity, or undefined. */
  makeDefault(): T | undefined {
    if (!this.config.hasDefault) return undefined;
    const value = this.config.defaultValue;
    return (typeof value === "function" ? (value as () => T)() : value) as T;
  }

  /** Adds this value's problems to `issues`. */
  validate(value: unknown, path: string, issues: Issue[]): void {
    if (value === undefined) {
      if (!this.config.optional) issues.push({ path, message: "is required" });
      return;
    }
    if (value === null) {
      if (!this.config.nullable) issues.push({ path, message: "may not be null" });
      return;
    }
    const problem = this.#typeProblem(value, path, issues);
    if (problem) {
      issues.push({ path, message: problem });
      return;
    }
    for (const rule of this.config.checks) {
      const message = rule(value as never);
      if (message) issues.push({ path, message });
    }
  }

  #typeProblem(value: unknown, path: string, issues: Issue[]): string | null {
    switch (this.config.kind) {
      case "string":
        return typeof value === "string" ? null : "must be a string";
      case "integer":
        return Number.isSafeInteger(value) ? null : "must be an integer";
      case "number":
        return typeof value === "number" && Number.isFinite(value) ? null : "must be a finite number";
      case "boolean":
        return typeof value === "boolean" ? null : "must be a boolean";
      case "datetime":
        return value instanceof Date && !Number.isNaN(value.getTime()) ? null : "must be a valid Date";
      case "enum":
        return this.config.values!.includes(value as string)
          ? null
          : `must be one of ${this.config.values!.map((v) => JSON.stringify(v)).join(", ")}`;
      case "list": {
        if (!Array.isArray(value)) return "must be a list";
        value.forEach((item, at) => this.config.item!.validate(item, `${path}[${at}]`, issues));
        return null;
      }
      case "json":
        return isPlainObject(value) ? null : "must be a plain object";
    }
  }

  /** The value as the engine stores it (a `Date` as its ISO string). */
  encode(value: unknown): unknown {
    if (value === undefined || value === null) return value;
    switch (this.config.kind) {
      case "datetime":
        return (value as Date).toISOString();
      case "list":
        return (value as unknown[]).map((item) => this.config.item!.encode(item));
      case "json":
        return structuredClone(value);
      default:
        return value;
    }
  }

  /** The value as the application sees it, from what the engine stored. */
  decode(value: unknown): unknown {
    if (value === undefined || value === null) return value;
    switch (this.config.kind) {
      case "datetime":
        return typeof value === "string" || typeof value === "number" ? new Date(value) : value;
      case "list":
        return Array.isArray(value) ? value.map((item) => this.config.item!.decode(item)) : value;
      default:
        return value;
    }
  }

  /** The engine's type for an `IS :: TYPE` constraint, when one fits. */
  get engineType(): string | null {
    switch (this.config.kind) {
      case "string":
      case "enum":
        return "STRING";
      case "integer":
        return "INTEGER";
      case "boolean":
        return "BOOLEAN";
      case "datetime":
        return "DATETIME";
      case "list":
        return "LIST";
      case "json":
        return "MAP";
      case "number":
        // JSON cannot tell 1.0 from 1: a FLOAT rule would refuse whole numbers.
        return null;
    }
  }
}

function measure(value: unknown): number {
  if (typeof value === "string" || Array.isArray(value)) return value.length;
  if (value instanceof Date) return value.getTime();
  return Number(value);
}

function describe(limit: number | Date): string {
  return limit instanceof Date ? limit.toISOString() : String(limit);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function base(kind: PropKind, extra: Partial<PropConfig> = {}): PropConfig {
  return { kind, optional: false, nullable: false, hasDefault: false, index: false, unique: false, key: false, checks: [], ...extra };
}

/** Property builders: `p.string()`, `p.integer().min(0)`, `p.list(p.string())`… */
export const p = {
  string: (): Prop<string> => new Prop(base("string")),
  /** A whole number (a safe integer). */
  integer: (): Prop<number> => new Prop(base("integer")),
  /** Any finite number. */
  number: (): Prop<number> => new Prop(base("number")),
  boolean: (): Prop<boolean> => new Prop(base("boolean")),
  /** A `Date`, stored as an ISO 8601 string. */
  datetime: (): Prop<Date> => new Prop(base("datetime")),
  /** One of the given strings. */
  enum: <const V extends readonly [string, ...string[]]>(values: V): Prop<V[number]> =>
    new Prop(base("enum", { values })),
  /** A list of values of one type. */
  list: <T>(item: Prop<T, boolean, boolean>): Prop<T[]> =>
    new Prop(base("list", { item: item as Prop<unknown, boolean, boolean> })),
  /** A JSON object (a map in the engine). */
  json: <T extends Record<string, unknown> = Record<string, unknown>>(): Prop<T> => new Prop(base("json")),
};

/** A model's or a relation's properties. */
export type PropShape = Record<string, Prop<any, boolean, boolean>>;

type OptionalKeys<P extends PropShape> = { [K in keyof P]: P[K]["__optional"] extends true ? K : never }[keyof P];
type RequiredKeys<P extends PropShape> = Exclude<keyof P, OptionalKeys<P>>;
type InputOptionalKeys<P extends PropShape> = {
  [K in keyof P]: P[K]["__optional"] extends true ? K : P[K]["__default"] extends true ? K : never;
}[keyof P];

type Flat<T> = { [K in keyof T]: T[K] } & {};

/** The values of an entity's properties, as read. */
export type PropsOut<P extends PropShape> = Flat<
  { [K in RequiredKeys<P>]: P[K]["__type"] } & { [K in OptionalKeys<P>]?: P[K]["__type"] }
>;

/** The values given to create an entity: properties with defaults may be left out. */
export type PropsIn<P extends PropShape> = Flat<
  { [K in Exclude<keyof P, InputOptionalKeys<P>>]: P[K]["__type"] } & {
    [K in InputOptionalKeys<P>]?: P[K]["__type"];
  }
>;

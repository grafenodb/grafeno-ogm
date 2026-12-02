import type { Issue } from "./props.ts";

/** A mistake in using the OGM (a schema that does not hold together, an unknown property…). */
export class OgmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OgmError";
  }
}

/** Entities that break their model's rules; nothing was written. */
export class ValidationError extends OgmError {
  /** Every problem found, with its path (`Person.age`, `Person.employer.props.since`). */
  readonly issues: Issue[];

  constructor(issues: Issue[]) {
    super(issues.map((issue) => `${issue.path} ${issue.message}`).join("; "));
    this.name = "ValidationError";
    this.issues = issues;
  }
}

/** A node that does not exist (or is not of the model asked for). */
export class NotFoundError extends OgmError {
  readonly model: string;
  readonly id: string;

  constructor(model: string, id: string) {
    super(`no ${model} with id ${id}`);
    this.name = "NotFoundError";
    this.model = model;
    this.id = id;
  }
}

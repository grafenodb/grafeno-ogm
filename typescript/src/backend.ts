// Where a session reads and writes: a namespace (writes in one batch) or
// an explicit transaction (everything in GQ, inside the transaction).

import { type BatchOp, type FindInput, type FindPage, GrafenoError, type Namespace, type Node, type QueryResult, type Transaction } from "@grafenodb/client";

import { OgmError } from "./errors.ts";
import { q } from "./schema.ts";
import { Params } from "./where.ts";

/** A node in a write plan: one that exists, or one created by the plan (its `key`). */
export type NodeRef = { id: string } | { key: number };

/** Everything a flush writes, in order. */
export interface WritePlan {
  creates: { key: number; labels: string[]; props: Record<string, unknown>; id?: string }[];
  updates: { id: string; props: Record<string, unknown>; remove: string[] }[];
  edgeDeletes: string[];
  edgeInvalidates: { id: string; at: string }[];
  edgeCreates: { key: number; from: NodeRef; to: NodeRef; label: string; props: Record<string, unknown>; validFrom?: string }[];
  nodeDeletes: string[];
}

export interface WriteOutcome {
  /** The id of each created node, by its key. */
  nodes: Map<number, string>;
  /** The id of each created edge, by its key. */
  edges: Map<number, string>;
}

export function emptyPlan(): WritePlan {
  return { creates: [], updates: [], edgeDeletes: [], edgeInvalidates: [], edgeCreates: [], nodeDeletes: [] };
}

export function planIsEmpty(plan: WritePlan): boolean {
  return Object.values(plan).every((list) => list.length === 0);
}

export interface Backend {
  readonly transactional: boolean;
  query(statement: string, params?: Record<string, unknown>): Promise<QueryResult>;
  /** Nodes by id, in order; null where there is none. */
  getNodes(ids: string[]): Promise<(Node | null)[]>;
  findNodes(input: FindInput): Promise<FindPage>;
  write(plan: WritePlan): Promise<WriteOutcome>;
}

const READ_MANY_LIMIT = 512;

/** Reads with the namespace's routes; writes a plan as one batch (all or nothing). */
export class NamespaceBackend implements Backend {
  readonly transactional = false;
  readonly namespace: Namespace;

  constructor(namespace: Namespace) {
    this.namespace = namespace;
  }

  query(statement: string, params: Record<string, unknown> = {}): Promise<QueryResult> {
    return this.namespace.query(statement, params);
  }

  async getNodes(ids: string[]): Promise<(Node | null)[]> {
    const out: (Node | null)[] = [];
    for (let at = 0; at < ids.length; at += READ_MANY_LIMIT) {
      const { nodes } = await this.namespace.readMany({ nodes: ids.slice(at, at + READ_MANY_LIMIT) });
      out.push(...nodes);
    }
    return out;
  }

  findNodes(input: FindInput): Promise<FindPage> {
    return this.namespace.findNodes(input);
  }

  async write(plan: WritePlan): Promise<WriteOutcome> {
    const ops: BatchOp[] = [];
    const nodeOps = new Map<number, number>();
    const edgeOps = new Map<number, number>();
    const ref = (node: NodeRef) => ("id" in node ? node.id : `$n${node.key}`);
    for (const create of plan.creates) {
      nodeOps.set(create.key, ops.length);
      ops.push(
        create.id === undefined
          ? { op: "create_node", ref: `$n${create.key}`, node: { labels: create.labels, props: create.props } }
          : { op: "upsert_node", node: { id: create.id, labels: create.labels, props: create.props } },
      );
    }
    for (const update of plan.updates) {
      ops.push({
        op: "update_node",
        id: update.id,
        patch: { props: update.props, ...(update.remove.length ? { remove_props: update.remove } : {}) },
      });
    }
    for (const id of plan.edgeDeletes) ops.push({ op: "delete_edge", id });
    for (const { id, at } of plan.edgeInvalidates) ops.push({ op: "invalidate_edge", id, at });
    for (const edge of plan.edgeCreates) {
      edgeOps.set(edge.key, ops.length);
      ops.push({
        op: "create_edge",
        edge: {
          from: ref(edge.from),
          label: edge.label,
          to: ref(edge.to),
          props: edge.props,
          ...(edge.validFrom ? { valid_from: edge.validFrom } : {}),
        },
      });
    }
    for (const id of plan.nodeDeletes) ops.push({ op: "delete_node", id });
    const outcome: WriteOutcome = { nodes: new Map(), edges: new Map() };
    if (!ops.length) return outcome;
    const result = await this.namespace.batch(ops);
    for (const [key, at] of nodeOps) outcome.nodes.set(key, String(result.results[at].id));
    for (const [key, at] of edgeOps) outcome.edges.set(key, String(result.results[at].id));
    return outcome;
  }
}

/** Everything as GQ statements inside an explicit transaction. */
export class TransactionBackend implements Backend {
  readonly transactional = true;
  readonly transaction: Transaction;

  constructor(transaction: Transaction) {
    this.transaction = transaction;
  }

  query(statement: string, params: Record<string, unknown> = {}): Promise<QueryResult> {
    return this.transaction.query(statement, params);
  }

  async getNodes(ids: string[]): Promise<(Node | null)[]> {
    if (!ids.length) return [];
    const result = await this.query("UNWIND $ids AS id MATCH (n {@id: id}) RETURN n", { ids });
    const found = new Map<string, Node>();
    for (const [node] of result.rows) found.set((node as Node).id, node as Node);
    return ids.map((id) => found.get(id) ?? null);
  }

  /** The lookup as GQ; its cursor is an offset (`o:<n>`), good within one transaction. */
  async findNodes(input: FindInput): Promise<FindPage> {
    const params = new Params();
    const parts: string[] = [];
    for (const [name, value] of Object.entries(input.where ?? {})) {
      const field = `n.${q(name)}`;
      const conditions =
        value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : { eq: value };
      for (const [op, arg] of Object.entries(conditions)) {
        if (op === "eq") parts.push(`${field} = ${params.add(arg)}`);
        else if (op === "ne") parts.push(`${field} <> ${params.add(arg)}`);
        else if (op === "lt") parts.push(`${field} < ${params.add(arg)}`);
        else if (op === "lte") parts.push(`${field} <= ${params.add(arg)}`);
        else if (op === "gt") parts.push(`${field} > ${params.add(arg)}`);
        else if (op === "gte") parts.push(`${field} >= ${params.add(arg)}`);
        else if (op === "in") parts.push(`${field} IN ${params.add(arg)}`);
        else if (op === "prefix") parts.push(`${field} STARTS WITH ${params.add(arg)}`);
        else if (op === "exists") parts.push(arg ? `${field} IS NOT NULL` : `${field} IS NULL`);
      }
    }
    const limit = input.limit ?? 100;
    const offset = input.after ? Number(input.after.replace(/^o:/, "")) : 0;
    const order = input.order_by ? `n.${q(input.order_by)}${input.descending ? " DESC" : ""}, n.@id` : "n.@id";
    const statement =
      `MATCH (n${input.label ? `:${q(input.label)}` : ""})` +
      (parts.length ? ` WHERE ${parts.join(" AND ")}` : "") +
      ` RETURN n ORDER BY ${order} SKIP ${offset} LIMIT ${limit + 1}`;
    const result = await this.query(statement, params.values);
    const items = result.rows.slice(0, limit).map(([node]) => node as Node);
    return { items, next: result.rows.length > limit ? `o:${offset + limit}` : null, plan: "gq in a transaction" };
  }

  async write(plan: WritePlan): Promise<WriteOutcome> {
    const outcome: WriteOutcome = { nodes: new Map(), edges: new Map() };
    const id = (node: NodeRef) => ("id" in node ? node.id : outcome.nodes.get(node.key)!);
    for (const create of plan.creates) {
      if (create.id !== undefined) {
        throw new OgmError("an entity created with an id of its own is saved in a batch (a session), not in a transaction");
      }
      const labels = create.labels.map((label) => `:${q(label)}`).join("");
      const set = Object.keys(create.props).length ? " SET n += $props" : "";
      const result = await this.query(`CREATE (n${labels})${set} RETURN n.@id`, { props: create.props });
      outcome.nodes.set(create.key, String(result.rows[0][0]));
    }
    for (const update of plan.updates) {
      const set = Object.keys(update.props).length ? " SET n += $props" : "";
      const remove = update.remove.length ? ` REMOVE ${update.remove.map((key) => `n.${q(key)}`).join(", ")}` : "";
      const result = await this.query(`MATCH (n {@id: $id})${set}${remove} RETURN n.@id`, { id: update.id, props: update.props });
      if (!result.rows.length) throw new GrafenoError(404, "not_found", `node ${update.id} not found`);
    }
    for (const edge of plan.edgeDeletes) await this.query("MATCH ()-[r {@id: $id}]->() DELETE r", { id: edge });
    for (const edge of plan.edgeInvalidates) {
      await this.query("MATCH ()-[r {@id: $id}]->() SET r.@valid_to = $at", { id: edge.id, at: edge.at });
    }
    for (const edge of plan.edgeCreates) {
      // An edge's valid_from is given when it is created; SET may only end it.
      const since = edge.validFrom ? " {@valid_from: $validFrom}" : "";
      const set = Object.keys(edge.props).length ? " SET r += $props" : "";
      const result = await this.query(
        `MATCH (a {@id: $from}), (b {@id: $to}) CREATE (a)-[r:${q(edge.label)}${since}]->(b)${set} RETURN r.@id`,
        { from: id(edge.from), to: id(edge.to), props: edge.props, validFrom: edge.validFrom ?? null },
      );
      if (!result.rows.length) throw new GrafenoError(404, "not_found", `node ${id(edge.from)} or ${id(edge.to)} not found`);
      outcome.edges.set(edge.key, String(result.rows[0][0]));
    }
    for (const node of plan.nodeDeletes) await this.query("MATCH (n {@id: $id}) DETACH DELETE n", { id: node });
    return outcome;
  }
}

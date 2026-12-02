// The engine the tests run against. With GRAFENO_URL (and GRAFENO_TOKEN
// when it needs one), an engine already running; otherwise `grafeno serve
// --memory` started for the tests, from GRAFENO_BIN when set, else a debug
// build of the engine checked out next to this repository (`../grafeno`
// beside `grafeno-ogm`, built with `cargo build -p grafeno-server`), else
// `grafeno` from the PATH. Each test file uses namespaces of its own, so
// files can share one running engine.

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { Grafeno, type Namespace } from "@grafenodb/client";

const exe = process.platform === "win32" ? ".exe" : "";
const sibling = fileURLToPath(new URL(`../../../grafeno/target/debug/grafeno${exe}`, import.meta.url));

export const engineBinary = process.env.GRAFENO_BIN ?? (existsSync(sibling) ? sibling : `grafeno${exe}`);

export interface Engine {
  client: Grafeno;
  /** A namespace no other test uses. */
  namespace(prefix?: string): Namespace;
  stop(): Promise<void>;
}

export async function startEngine(): Promise<Engine> {
  let server: ChildProcess | undefined;
  let url = process.env.GRAFENO_URL;
  let token = process.env.GRAFENO_TOKEN;
  if (!url) {
    token = "ogm-test-token";
    const child = spawn(engineBinary, ["serve", "--memory", "--addr", "127.0.0.1:0", "--token", token], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    server = child;
    url = await new Promise<string>((resolve, reject) => {
      let output = "";
      child.stderr!.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        // Wait for the whole line: a chunk can end in the middle of the port.
        const match = output.match(/listening on (http:\/\/\S+)\r?\n/);
        if (match) resolve(match[1]);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`grafeno exited with ${code}: ${output}`)));
    });
  }
  const client = new Grafeno({ url, ...(token ? { token } : {}) });
  await client.connect();
  return {
    client,
    namespace: (prefix = "ogm") => client.namespace(`${prefix}_${randomUUID().slice(0, 8)}`),
    async stop() {
      if (server) {
        server.kill();
        await once(server, "exit");
      }
    },
  };
}

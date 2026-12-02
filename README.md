# grafeno-ogm

Object-graph mappers for [Grafeno](https://github.com/grafenodb/grafeno),
the graph engine for agent memory and knowledge: typed models over labels
and properties, relations over edges, sessions that save a graph of objects
in one write, and the engine's indexes and constraints declared from the
models. Each language lives in its own folder, with its own version,
changelog, tests and workflows, and builds on that language's Grafeno SDK.
The design they share is in [docs/design.md](docs/design.md).

| Language | Folder | Package | Install |
| --- | --- | --- | --- |
| TypeScript and JavaScript | [`typescript/`](typescript/README.md) | `@grafenodb/ogm` | `npm install @grafenodb/ogm @grafenodb/client` |
| Python | `python/` (planned) | | |

## How the packages are built and released

- **Separate pipelines.** Each language has its own workflow in
  `.github/workflows/`, named after its folder (`typescript.yml`), which
  runs only when that folder (or the workflow) changes. Publishing goes
  through one workflow, `publish.yml`, the file the registries trust
  (trusted publishing), with a job per language that runs only for its
  tags.
- **Tested against the real engine.** The tests start `grafeno serve
  --memory` and talk to it; in CI, the engine's latest published release.
- **Tagged per language.** A release is a tag `<folder>-v<version>`, such
  as `typescript-v0.1.0`, whose version matches the package and has a
  section in its `CHANGELOG.md`; the publish workflow tests it again and
  publishes it.

## Developing with a local engine

Check out the engine next to this repository and build it:

```bash
git clone https://github.com/grafenodb/grafeno.git ../grafeno
```

```bash
cargo build --manifest-path ../grafeno/Cargo.toml -p grafeno-server
```

The tests use that build when they find it (or the binary in
`GRAFENO_BIN`, `grafeno` from the PATH, or an engine already running at
`GRAFENO_URL`).

## License

MIT or Apache-2.0, at your choice: [LICENSE-MIT](LICENSE-MIT),
[LICENSE-APACHE](LICENSE-APACHE).

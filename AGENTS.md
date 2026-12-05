# Agent instructions

Use `codegraph` for symbol/caller queries and `qmd search -c pitot-docs` for
documentation lookups. Read the domain reference below before changing those
subsystems:

| Area | Reference |
| --- | --- |
| Telemetry engine, DuckDB 2, Batch format 6, Parquet/VARIANT, caches | `docs/agent-reference.md#telemetry-engine-and-format` |
| API routes, error shapes, MCP tool naming & pagination | `docs/agent-reference.md#api-and-mcp-naming` |
| CalVer release format (`YYYY.M.N[-alpha\|-beta\|-rc]`) | `docs/agent-reference.md#product-versioning` |
| Secret delivery & operations | `docs/operations.md` |

## Configuration conventions

- Environment-only config; `internal/config/config.go` is authoritative
  (defaults -> nonempty process env). Custom names use `PITOT_*` only (no
  pre-rename prefix); vendor keys keep `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`,
  `OPENAI_API_KEY`, `OPENAI_BASE_URL`. `PITOT_AI_PROVIDER` / `PITOT_AI_MODEL`
  select chat (empty disables; `anthropic` or `openai` requires its key and
  ignores unselected provider settings).
- Every `secret:"true"` field accepts `<ENV>_FILE` (both nonempty fails; strip
  one trailing LF/CRLF; never log secret values; no file-mode check).
- `group` tags serve docgen only (`ai`, `alerts`, `auth`, `ingest`, `mcp`,
  `metrics`, `server`, `smtp`, `storage`). Run `just docs-generate` and verify
  `just docs-generate-check` after schema changes; secret defaults never appear
  in public artifacts.
- Binary does not load dotenv (`just run` uses Node's native `parseEnv` on
  optional ignored `./.env`, inherited env wins; never shell-source dotenv).
  Only `PITOT_*` rejects unknown names.
- Native listener defaults to `127.0.0.1:7520`; container sets `PITOT_ADDR=:7520`
  and `PITOT_DATA_DIR=/var/lib/pitot/data`.
- Public repo ships no operator secrets or recipients; keep `secrets/`, personal
  env files, and private migration sources ignored and outside Docker inputs.

## Public repository

- Keep credentials, private telemetry, local workstation paths, and private AI
  session links out of tracked files, commits, and PR descriptions
  (`.gitleaks.toml` + lefthook + Leaks workflow; squash merges use PR
  title/description).
- Keep local agent caches, indexes, evaluation records, and browser evidence out
  of both Git and Docker build context.
- Design proposals live in `docs/proposals/NNNN-slug.md` and ADRs in
  `docs/adr/NNNN-slug.md`; keep agent scratch plans out of the repo.

## Control database

- SQLite (`modernc.org/sqlite` via `database/sql`), sqlc bindings, and
  timestamped Goose SQL migrations (`-- +goose Up`) in `internal/db/migrations`
  (no pgx/PostgreSQL for control state; DuckDB owns telemetry separately).
- Published migrations are immutable; add a new migration and extend the
  checksum ledger in `internal/db/migrations_test.go`. Run `just db-gen` after
  schema/query changes and verify storage tests.
- No Atlas conversion, legacy tracker, or schema fallback; a DB with application
  tables must have a positive applied Goose version before init.

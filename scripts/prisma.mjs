import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { URL } from "node:url";

const DEFAULT_MAINTENANCE_STATEMENT_TIMEOUT_MS = 30_000;
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;

function resolveMaintenanceTimeoutMs(env = process.env) {
  const raw =
    env.DATABASE_STATEMENT_TIMEOUT_MAINTENANCE_MS ?? env.DATABASE_STATEMENT_TIMEOUT_DEFAULT_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_MAINTENANCE_STATEMENT_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_STATEMENT_TIMEOUT_MS) {
    throw new RangeError(
      `Statement timeout must be an integer between 1 and ${MAX_STATEMENT_TIMEOUT_MS} ms; received ${String(raw)}.`
    );
  }
  return parsed;
}

function applyStatementTimeoutOption(databaseUrl, timeoutMs) {
  const parsed = new URL(databaseUrl);
  const existingOptions = (parsed.searchParams.get("options") ?? "").trim();
  const tokens = existingOptions === "" ? [] : existingOptions.split(/\s+/);
  const preserved = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (token === "-c" && typeof next === "string" && /^statement_timeout=/i.test(next)) {
      i += 1;
      continue;
    }
    if (/^-c\s*statement_timeout=/i.test(token)) {
      continue;
    }
    preserved.push(token);
  }
  preserved.push("-c", `statement_timeout=${timeoutMs}`);
  parsed.searchParams.set("options", preserved.join(" "));
  return parsed.toString();
}

const schemaPath = "prisma/schema.prisma";
const command = process.argv[2] ?? "validate";

if (!existsSync(schemaPath)) {
  console.log(`Skipping prisma ${command}; ${schemaPath} does not exist yet.`);
  process.exit(0);
}

process.env.DATABASE_URL ??= "postgresql://postgres:postgres@localhost:5432/lumenbazaar";

// Prisma CLI commands are maintenance operations. Apply a bounded statement
// timeout via PostgreSQL's `options` connection parameter so a pathological
// migration or validation query cannot exhaust the connection pool.
const maintenanceTimeoutMs = resolveMaintenanceTimeoutMs(process.env);
process.env.DATABASE_URL = applyStatementTimeoutOption(
  process.env.DATABASE_URL,
  maintenanceTimeoutMs
);

const pnpmCommand = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

const result = spawnSync(pnpmCommand, ["exec", "prisma", command, "--schema", schemaPath], {
  env: process.env,
  shell: true,
  stdio: "inherit"
});

if (result.error !== undefined) {
  console.error(result.error.message);
}

process.exit(result.status ?? 1);

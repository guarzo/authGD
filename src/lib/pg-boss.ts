import type { ConstructorOptions } from "pg-boss";

export const PGBOSS_OLD_SCHEMA = "pgboss" as const;
export const PGBOSS_SCHEMA = "pgboss_v48" as const;

if (!/^[a-z_][a-z0-9_]*$/.test(PGBOSS_SCHEMA)) {
  throw new Error("invalid pg-boss schema name");
}

export function pgBossOptions(
  connectionString: string,
  options: Omit<ConstructorOptions, "connectionString" | "schema"> = {},
): ConstructorOptions {
  return { ...options, connectionString, schema: PGBOSS_SCHEMA };
}

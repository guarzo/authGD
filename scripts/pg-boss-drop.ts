import { runPgBossDrop } from "../src/services/pg-boss-drop";

function parseDryRun(argument: string | undefined): boolean {
  if (argument === "--dry-run") return true;
  if (argument === "--drop") return false;
  throw new Error("pgboss:drop requires exactly --dry-run or --drop");
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL not set");
  if (process.argv.length > 3) {
    throw new Error("pgboss:drop accepts one argument: --dry-run or --drop");
  }
  const result = await runPgBossDrop({
    databaseUrl,
    dryRun: parseDryRun(process.argv[2]),
  });
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "pgboss:drop failed");
  process.exitCode = 1;
});

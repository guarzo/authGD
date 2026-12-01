import { runPgBossRollback } from "../src/services/pg-boss-migration";

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL not set");
  const result = await runPgBossRollback({
    databaseUrl,
    confirmWorkerZero: process.argv[2] ?? "",
  });
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  checkV06Readiness,
  v06FoundationChecksum,
} from "../src/internal/postgres/v06-readiness.js";
import { checkRetentionReadiness } from "../src/internal/postgres/readiness.js";

it("pins the portable migration checksum", () => {
  const root = new URL("../../../contracts/persistence/v06/", import.meta.url);
  const { formatVersion, migrations } = JSON.parse(
    readFileSync(new URL("catalog.json", root), "utf8"),
  ) as {
    formatVersion: number;
    migrations: { version: number; path: string; checksum: string }[];
  };
  expect(formatVersion).toBe(1);
  expect(migrations).toEqual([{ version: 1, path: "0001.sql", checksum: v06FoundationChecksum }]);
  const sql = readFileSync(new URL("0001.sql", root));
  expect(sql.includes(13)).toBe(false);
  expect(createHash("sha256").update(sql).digest("hex")).toBe(v06FoundationChecksum);
});

it("checks cancellation before connecting", async () => {
  const pool = new Pool();
  try {
    await expect(checkV06Readiness(pool, AbortSignal.abort())).rejects.toThrow("cancelled");
  } finally {
    await pool.end();
  }
});

it.skipIf(!process.env.HEIMDALL_TEST_V06_DATABASE_URL)(
  "checks the live cutover marker",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_V06_DATABASE_URL });
    try {
      const status = (check: Promise<void>) =>
        check.then(
          () => "ready",
          (error: Error) => error.message,
        );
      const candidate = await status(checkV06Readiness(pool));
      const baseline = await status(checkRetentionReadiness(pool));
      expect([candidate, baseline]).toEqual(
        process.env.HEIMDALL_TEST_V06_READY === "1"
          ? ["ready", "unavailable"]
          : ["unavailable", "ready"],
      );
    } finally {
      await pool.end();
    }
  },
);

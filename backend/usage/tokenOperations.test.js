// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

test("refundUsageTokens rejects when the DB refund transaction fails", async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const originalConnect = pg.Pool.prototype.connect;
  const queries = [];

  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/burntbeats_test";

  pg.Pool.prototype.connect = async () => ({
    query: async (sql) => {
      queries.push(String(sql));
      if (String(sql).startsWith("BEGIN")) return { rows: [] };
      if (String(sql).startsWith("ROLLBACK")) return { rows: [] };
      throw new Error("refund transaction failed");
    },
    release: () => {},
  });

  try {
    const { refundUsageTokens } = await import(
      `./tokenOperations.js?refund-failure=${Date.now()}`
    );

    await assert.rejects(
      () => refundUsageTokens("user_refund_failure", 2),
      /Token refund failed|Database error during token refund/,
    );
    assert.equal(queries.some((sql) => sql.startsWith("ROLLBACK")), true);
  } finally {
    const { closePool } = await import("../db.js");
    await closePool();
    pg.Pool.prototype.connect = originalConnect;
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }
  }
});

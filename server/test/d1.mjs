// A stand-in for Cloudflare D1 for the tests: SQLite in memory (built into Node), with the real migrations, and the
// few D1 calls the server uses (prepare, bind, first, all, run, batch; a batch is all-or-nothing like D1's).
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

const folder = new URL("../migrations/", import.meta.url);

export function memoryD1() {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(file, folder), "utf8"));
  }
  const plain = (row) => (row ? { ...row } : null);
  function execute(sql, args) {
    const statement = db.prepare(sql);
    if (statement.columns().length > 0) return { results: statement.all(...args).map(plain), meta: { changes: 0 } };
    return { results: [], meta: { changes: Number(statement.run(...args).changes) } };
  }
  const prepared = (sql, args = []) => ({
    sql, args,
    bind: (...values) => prepared(sql, values),
    first: async () => plain(db.prepare(sql).get(...args)),
    all: async () => execute(sql, args),
    run: async () => execute(sql, args),
  });
  return {
    db,
    prepare: (sql) => prepared(sql),
    batch: async (list) => {
      db.exec("BEGIN");
      try {
        const out = list.map((statement) => execute(statement.sql, statement.args));
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

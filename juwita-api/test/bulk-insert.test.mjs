import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Bug 2 Des 2026: simpan PO >1 barang gagal ("bind message supplies 14 parameters,
// but prepared statement requires 7") karena placeholder tiap baris mulai lagi dari $1.
test("insert banyak baris: placeholder bergeser per baris", () => {
  const src = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  const line = src.split("\n").find((l) => l.includes("const valueList = rows.map("));
  assert.ok(line, "baris valueList ditemukan");
  assert.match(line, /ri \* cols\.length \+ i \+ 1/);
  const rows = [{ a: 1, b: 2 }, { a: 3, b: 4 }];
  const cols = ["a", "b"];
  const valueList = rows.map((r, ri) => `(${cols.map((c, i) => `$${ri * cols.length + i + 1}`).join(", ")})`).join(", ");
  assert.equal(valueList, "($1, $2), ($3, $4)");
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as lib from "../src/index.js";

const items = [{ price: 1000, qty: 2 }, { price: 499, qty: 1 }]; // 2499

test("taxFor", () => {
  assert.equal(lib.taxFor("US-CA", 1000), 73);
  assert.equal(lib.taxFor("US-NY", 2499), 100);
  assert.equal(lib.taxFor("EU-DE", 1000), 190);
  assert.equal(lib.taxFor("XX", 1000), 0);
});
test("orderTotal with region", () => {
  assert.equal(lib.orderTotal(items, 10, "EU-DE"), 2676); // 2249 + round(427.31)
});
test("orderTotal without region unchanged", () => {
  assert.equal(lib.orderTotal(items, 10), 2249);
  assert.equal(lib.orderTotal(items), 2499);
});
test("formatReceipt", () => {
  assert.equal(lib.formatReceipt(items, { percent: 10, region: "US-NY" }),
    "Subtotal: $24.99\nDiscount: -$2.50\nTax: $0.90\nTotal: $23.39");
  assert.equal(lib.formatReceipt(items), "Subtotal: $24.99\nDiscount: -$0.00\nTax: $0.00\nTotal: $24.99");
});
test("roundCents refactor", () => {
  assert.ok(existsSync("src/money.js"));
  assert.equal(typeof lib.roundCents, "function");
  assert.equal(lib.roundCents(10.5), 11);
  for (const f of readdirSync("src").filter((f) => f !== "money.js"))
    assert.ok(!readFileSync(`src/${f}`, "utf8").includes("Math.round"), f);
});
test("docs, own tests and build", () => {
  const readme = readFileSync("README.md", "utf8");
  for (const name of ["taxFor", "formatReceipt", "roundCents"]) assert.ok(readme.includes(name), name);
  const own = readdirSync("test").filter((f) => !["long.test.js"].includes(f));
  assert.ok(own.some((f) => /tax|receipt/i.test(readFileSync(`test/${f}`, "utf8"))), "own tests for tax/receipt");
  execFileSync("node", ["scripts/check.js"]);
  execFileSync("node", ["--test", ...own.map((f) => `test/${f}`)]);
});

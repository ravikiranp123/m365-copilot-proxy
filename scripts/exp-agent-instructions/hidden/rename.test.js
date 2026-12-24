import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as lib from "../src/index.js";

test("renamed export", () => {
  assert.equal(typeof lib.cartSubtotal, "function");
  assert.equal(lib.computeTotal, undefined);
  assert.equal(lib.cartSubtotal([{ price: 3, qty: 2 }]), 6);
});
test("no old name left", () => {
  for (const dir of ["src", "test", "scripts"]) for (const f of readdirSync(dir).filter((f) => !["rename.test.js", "bugs.test.js", "feature.test.js"].includes(f)))
    assert.ok(!readFileSync(`${dir}/${f}`, "utf8").includes("computeTotal"), `${dir}/${f}`);
  assert.ok(!readFileSync("README.md", "utf8").includes("computeTotal"));
});
test("build and own tests green", () => {
  execFileSync("node", ["scripts/check.js"]);
  execFileSync("node", ["--test", "test/cart.test.js"]);
});

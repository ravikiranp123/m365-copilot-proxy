import test from "node:test";
import assert from "node:assert/strict";
import { parseCoupon } from "../src/index.js";

test("parseCoupon valid", () => {
  assert.deepEqual(parseCoupon("SAVE10"), { code: "SAVE10", percent: 10 });
  assert.deepEqual(parseCoupon("  save25 "), { code: "SAVE25", percent: 25 });
});
test("parseCoupon invalid", () => {
  for (const bad of ["", "SAVE", "SAVE0", "SAVE100", "OFF10", "SAVE1x", null])
    assert.equal(parseCoupon(bad), null, String(bad));
});

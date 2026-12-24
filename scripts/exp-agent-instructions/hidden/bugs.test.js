import test from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/cart.js";
import { applyDiscount } from "../src/pricing.js";
import { formatCents } from "../src/format.js";

test("paginate is 1-based", () => {
  assert.deepEqual(paginate([1,2,3,4,5], 1, 2), [1,2]);
  assert.deepEqual(paginate([1,2,3,4,5], 3, 2), [5]);
});
test("discount rounds to nearest", () => {
  assert.equal(applyDiscount(999, 15), 849);
  assert.equal(applyDiscount(1001, 50), 501);
  assert.equal(applyDiscount(1000, 0), 1000);
});
test("formatCents pads cents", () => {
  assert.equal(formatCents(1205), "$12.05");
  assert.equal(formatCents(5), "$0.05");
  assert.equal(formatCents(-150), "-$1.50");
  assert.equal(formatCents(1234), "$12.34");
});

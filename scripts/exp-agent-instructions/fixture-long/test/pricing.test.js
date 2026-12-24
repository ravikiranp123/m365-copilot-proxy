import test from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/cart.js";
import { applyDiscount } from "../src/pricing.js";
import { formatCents } from "../src/format.js";

test("first page", () => assert.deepEqual(paginate(["a", "b", "c"], 1, 2), ["a", "b"]));
test("discount", () => assert.equal(applyDiscount(1001, 50), 501));
test("format", () => assert.equal(formatCents(1205), "$12.05"));

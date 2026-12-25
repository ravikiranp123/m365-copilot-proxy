import test from "node:test";
import assert from "node:assert/strict";
import { computeTotal, itemCount } from "../src/cart.js";
import { receiptLine } from "../src/format.js";

const items = [{ price: 250, qty: 2 }, { price: 1025, qty: 1 }];
test("computeTotal", () => assert.equal(computeTotal(items), 1525));
test("computeTotal empty", () => assert.equal(computeTotal([]), 0));
test("computeTotal single", () => assert.equal(computeTotal([{ price: 7, qty: 3 }]), 21));
test("itemCount", () => assert.equal(itemCount(items), 3));
test("receipt", () => assert.equal(receiptLine(items), "Total: $15.25"));

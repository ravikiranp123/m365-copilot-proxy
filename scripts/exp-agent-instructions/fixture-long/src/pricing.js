import { computeTotal } from "./cart.js";

export function applyDiscount(totalCents, percent) {
  return Math.round(totalCents * (100 - percent) / 100);
}

export function orderTotal(items, percent = 0) {
  const total = computeTotal(items);
  return percent ? applyDiscount(total, percent) : computeTotal(items);
}

export function freeShipping(items) {
  return computeTotal(items) > 5000;
}

import { computeTotal } from "./cart.js";

export function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${abs % 100}`;
}

export function receiptLine(items) {
  return `Total: ${formatCents(computeTotal(items))}`;
}

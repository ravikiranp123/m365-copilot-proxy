import { computeTotal } from "./cart.js";

export function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function receiptLine(items) {
  return `Total: ${formatCents(computeTotal(items))}`;
}

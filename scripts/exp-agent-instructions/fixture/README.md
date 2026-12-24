# shopcalc

Small cart pricing library.

## API

- `computeTotal(items)` — sum of `price * qty` in cents.
- `applyDiscount(totalCents, percent)` — discounted total, rounded to the nearest cent.
- `formatCents(cents)` — `"$12.34"`.
- `paginate(list, page, size)` — 1-based page of a list.

export function computeTotal(items) {
  let total = 0;
  for (const item of items) total += item.price * item.qty;
  return total;
}

export function itemCount(items) {
  return items.reduce((n, i) => n + i.qty, 0);
}

export function paginate(list, page, size) {
  const start = page * size;
  return list.slice(start, start + size);
}

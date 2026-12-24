"""Summarize thoroughness_study.py results.json per arm (Markdown table).

Usage: thoroughness_analyze.py <out-dir>/results.json
"""
import json, sys
from collections import defaultdict

res = json.load(open(sys.argv[1]))
cells = defaultdict(list)
hint_seen = defaultdict(set)
for s in res:
    key = (s["hint"], s["mode"])
    for i, t in enumerate(s["turns"]):
        cells[key].append((i, t))
        for st in t["turn_starts"]:
            if "isFirst=false" in st:
                hint_seen[key].add("on" if "continuationHint=on" in st else "off")


def mean(xs):
    return sum(xs) / len(xs) if xs else float("nan")


print("| Hint | streamingMode | Sessions | Turns | Calls/turn (all / T1 / later) | Reads before 1st edit | "
      "Turns with check after last edit | Correct turns | Give-ups | Cap-20 turns | Hint on wire |")
print("|---|---|---:|---:|---|---:|---:|---:|---:|---:|---|")
for key in sorted(cells):
    ts = [t for _, t in cells[key] if not t["cap20"]]
    first = [t for i, t in cells[key] if i == 0 and not t["cap20"]]
    later = [t for i, t in cells[key] if i > 0 and not t["cap20"]]
    sess = sum(1 for s in res if (s["hint"], s["mode"]) == key)
    print(f"| {'on' if key[0] else 'off'} | {key[1]} | {sess} | {len(cells[key])} | "
          f"{mean([t['calls'] for t in ts]):.2f} / {mean([t['calls'] for t in first]):.2f} / {mean([t['calls'] for t in later]):.2f} | "
          f"{mean([t['reads_before_first_edit'] for t in ts]):.2f} | "
          f"{sum(t['verify_after_last_edit'] > 0 for t in ts)}/{len(ts)} | "
          f"{sum(t['correct'] for t in ts)}/{len(ts)} | {sum(t['giveup'] for _, t in cells[key])} | "
          f"{sum(t['cap20'] for _, t in cells[key])} | {','.join(sorted(hint_seen[key])) or '-'} |")

print()
print("Per prompt (all arms): correct / verified-after-edit")
for i in range(3):
    ts = [t for v in cells.values() for j, t in v if j == i]
    print(f"  T{i + 1}: {sum(t['correct'] for t in ts)}/{len(ts)} correct, "
          f"{sum(t['verify_after_last_edit'] > 0 for t in ts)}/{len(ts)} verified, mean calls {mean([t['calls'] for t in ts]):.2f}")

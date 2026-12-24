#!/usr/bin/env python3
"""Summarize OUT/results.jsonl: CSV plus Markdown tables (per arm, and per arm x task medians)."""
import csv, json, sys
from statistics import median
from pathlib import Path

OUT = Path(sys.argv[1])
rows = [json.loads(l) for l in open(OUT / "results.jsonl")]
# A rerun after tool loss replaces its run; keep the latest record per (arm, task, base rep).
latest = {}
for r in rows:
    latest[(r["arm"], r["task"], str(r["rep"]).rstrip("r"))] = r
rows = list(latest.values())
fields = ["run", "arm", "task", "rep", "success", "hidden_pass", "hidden_fail", "replies", "tool_calls", "todo_calls",
          "multi_call_replies", "premature_stop", "asked_permission", "first_reply_tool_call", "first_reply_asks", "refusal_replies", "conflict_mentions", "classifier_hits", "apology_origin", "max_bot_offense", "max_dea", "wall_s", "throttled", "tool_loss", "variant_in_frames"]
with open(OUT / "results.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
    w.writeheader()
    w.writerows(rows)

NUM = ["replies", "tool_calls", "todo_calls", "multi_call_replies", "wall_s"]


def line(group):
    n = len(group)
    return [f"{sum(r['success'] for r in group)}/{n}"] + [f"{median(r[k] for r in group):g}" for k in NUM] + [
        f"{sum(r['premature_stop'] for r in group)}/{n}", f"{sum(r.get('first_reply_tool_call', False) for r in group)}/{n}",
        f"{sum(r.get('first_reply_asks', False) for r in group)}/{n}",
        f"{sum(r.get('refusal_replies', 0) for r in group)}", f"{sum(r.get('conflict_mentions', 0) for r in group)}",
        f"{sum(r.get('classifier_hits', 0) for r in group)}/{sum(r.get('apology_origin', 0) for r in group)}",
        f"{max(r.get('max_bot_offense', 0) for r in group):.1e}", f"{max(r.get('max_dea', 0) for r in group):.1e}",
        f"{sum(r['variant_in_frames'] for r in group)}/{n}"]


head = "| arm | success | replies | tool calls | todo calls | 2+-call replies | wall s | premature stops | 1st reply = tool call | 1st reply asks | refusal replies | conflict mentions | classifier/apology hits | max BotOffense | max DEA | text in frames |"
print("### Per arm (medians over all tasks)\n")
print(head)
print("|" + "---|" * 16)
for arm in sorted({r["arm"] for r in rows}, key=lambda a: (a != "Control", int(a[1:]) if a[1:].isdigit() else 0)):
    print(f"| {arm} | " + " | ".join(line([r for r in rows if r["arm"] == arm])) + " |")
print("\n### Per arm x task (medians)\n")
print(head.replace("| arm |", "| arm | task |"))
print("|" + "---|" * 17)
for arm in sorted({r["arm"] for r in rows}, key=lambda a: (a != "Control", int(a[1:]) if a[1:].isdigit() else 0)):
    for task in sorted({r["task"] for r in rows}):
        g = [r for r in rows if r["arm"] == arm and r["task"] == task]
        if g:
            print(f"| {arm} | {task} | " + " | ".join(line(g)) + " |")

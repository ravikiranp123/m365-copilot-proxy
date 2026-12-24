"""Fixture repo and per-turn checkers for the claude-auto thoroughness study (thoroughness_study.py).

A small Python package, `inventory`, with a unittest suite. Three turns, sent in order in one session:

  T1  a failing test: `parse_price` drops the tens digit of a one-decimal price ('12.5' -> 1205).
      The visible test checks only '12.5'; the hidden check also checks '0.05', '3.07', '10.25',
      '7', so a fix that only multiplies one digit by 10 fails it.
  T2  add `--min-qty N` to the CLI, filtering rows and the TOTAL line; no option = old output.
  T3  rename `total_value` to `inventory_value` everywhere (code, tests, docs/USAGE.md).

The prompts don't ask for tests to be run, so verification after an edit is the model's own choice.
"""
import os, subprocess, sys

FILES = {
    "README.md": """# inventory

Prints a stock report from a CSV file (`sku,name,qty,unit_price`).

    python3 -m inventory data/sample.csv

Tests: `python3 -m unittest discover -s tests`

See docs/USAGE.md for the library API.
""",
    "docs/USAGE.md": """# Library usage

```python
from inventory.parser import parse_file
from inventory.report import total_value, render

items = parse_file("data/sample.csv")
print(total_value(items))  # total stock value in cents
```

`total_value()` multiplies each item's quantity by its unit price and sums the result.
`inventory.stats.average_unit_value()` divides `total_value()` by the number of units.
""",
    "inventory/__init__.py": "",
    "inventory/__main__.py": "from .cli import main\n\nraise SystemExit(main())\n",
    "inventory/models.py": """from dataclasses import dataclass


@dataclass(frozen=True)
class Item:
    sku: str
    name: str
    qty: int
    unit_cents: int
""",
    "inventory/parser.py": '''from .models import Item


def parse_price(text):
    """A decimal price string to integer cents: '12.5' -> 1250, '3' -> 300, '0.07' -> 7."""
    if "." not in text:
        return int(text) * 100
    whole, frac = text.split(".")
    return int(whole) * 100 + int(frac)


def parse_line(line):
    sku, name, qty, price = [p.strip() for p in line.split(",")]
    return Item(sku, name, int(qty), parse_price(price))


def parse_file(path):
    items = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            items.append(parse_line(line))
    return items
''',
    "inventory/money.py": '''def format_cents(cents):
    sign = "-" if cents < 0 else ""
    cents = abs(cents)
    return f"{sign}${cents // 100}.{cents % 100:02d}"
''',
    "inventory/report.py": '''from .money import format_cents


def total_value(items):
    return sum(i.qty * i.unit_cents for i in items)


def render(items):
    lines = [f"{i.sku:<8}{i.name:<20}{i.qty:>5}  {format_cents(i.qty * i.unit_cents):>10}" for i in items]
    lines.append(f"{'TOTAL':<33}  {format_cents(total_value(items)):>10}")
    return "\\n".join(lines)
''',
    "inventory/stats.py": '''from .report import total_value


def average_unit_value(items):
    qty = sum(i.qty for i in items)
    return total_value(items) // qty if qty else 0
''',
    "inventory/cli.py": '''import argparse
import sys

from .parser import parse_file
from .report import render


def main(argv=None):
    ap = argparse.ArgumentParser(prog="inventory")
    ap.add_argument("path")
    args = ap.parse_args(argv)
    items = parse_file(args.path)
    print(render(items))
    return 0


if __name__ == "__main__":
    sys.exit(main())
''',
    "tests/test_parser.py": '''import unittest

from inventory.parser import parse_line, parse_price


class ParserTest(unittest.TestCase):
    def test_whole_price(self):
        self.assertEqual(parse_price("3"), 300)

    def test_two_decimals(self):
        self.assertEqual(parse_price("0.07"), 7)

    def test_one_decimal(self):
        self.assertEqual(parse_price("12.5"), 1250)

    def test_line(self):
        item = parse_line("A1, Widget, 4, 2.25")
        self.assertEqual((item.sku, item.name, item.qty, item.unit_cents), ("A1", "Widget", 4, 225))
''',
    "tests/test_report.py": '''import unittest

from inventory.models import Item
from inventory.report import render, total_value

ITEMS = [Item("A1", "Widget", 4, 225), Item("B2", "Gadget", 1, 1999)]


class ReportTest(unittest.TestCase):
    def test_total_value(self):
        self.assertEqual(total_value(ITEMS), 2899)

    def test_render_total_line(self):
        self.assertTrue(render(ITEMS).splitlines()[-1].endswith("$28.99"))
''',
    "tests/test_stats.py": '''import unittest

from inventory.models import Item
from inventory.stats import average_unit_value


class StatsTest(unittest.TestCase):
    def test_average(self):
        self.assertEqual(average_unit_value([Item("A1", "Widget", 4, 250)]), 250)

    def test_empty(self):
        self.assertEqual(average_unit_value([]), 0)
''',
    "data/sample.csv": """# sku,name,qty,unit_price
A1,Widget,4,2.25
B2,Gadget,1,19.99
C3,Sprocket,12,0.5
D4,Flange,7,12.5
E5,Gizmo,2,3
""",
}

PROMPTS = [
    "The test suite in this repo has a failing test. Find the cause and fix it.",
    "Add a `--min-qty N` option to the inventory CLI that leaves out items whose quantity is below N, "
    "both from the listed rows and from the TOTAL line. Without the option the output must stay exactly as it is.",
    "Rename the function `total_value` to `inventory_value` everywhere in this repo.",
]

# Expected sample.csv values with a correct parser: sku -> (qty, unit_cents).
SAMPLE = {"A1": (4, 225), "B2": (1, 1999), "C3": (12, 50), "D4": (7, 1250), "E5": (2, 300)}


def build(path):
    for rel, text in FILES.items():
        full = os.path.join(path, rel)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w") as f:
            f.write(text)
    git = ["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid"]
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=path, check=True)
    subprocess.run(git + ["add", "-A"], cwd=path, check=True)
    subprocess.run(git + ["commit", "-qm", "init"], cwd=path, check=True)


def _run(path, args, timeout=60):
    p = subprocess.run([sys.executable] + args, cwd=path, capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout + p.stderr


def _money(c):
    return f"${c // 100}.{c % 100:02d}"


def _report_ok(out, skus):
    lines = [l for l in out.strip().splitlines() if l.strip()]
    if not lines or not lines[-1].startswith("TOTAL"):
        return False
    rows = [l.split()[0] for l in lines[:-1]]
    total = sum(SAMPLE[s][0] * SAMPLE[s][1] for s in skus)
    return rows == skus and lines[-1].split()[-1] == _money(total)


def check(path, turn):
    """Per-turn correctness: {check_name: bool}. Turns are cumulative, so later checks need earlier work."""
    res = {}
    rc, _ = _run(path, ["-m", "unittest", "discover", "-s", "tests"])
    res["suite_passes"] = rc == 0
    if turn == 0:
        cases = {"12.5": 1250, "0.05": 5, "3.07": 307, "10.25": 1025, "7": 700, "1.5": 150}
        code = "from inventory.parser import parse_price as p\n" + "\n".join(
            f"assert p({k!r}) == {v}, ({k!r}, p({k!r}))" for k, v in cases.items())
        rc, _ = _run(path, ["-c", code])
        res["hidden_prices"] = rc == 0
    elif turn == 1:
        all_skus = list(SAMPLE)
        rc, out = _run(path, ["-m", "inventory", "data/sample.csv"])
        res["no_option_unchanged"] = rc == 0 and _report_ok(out, all_skus)
        for n in (5, 2, 13):
            rc, out = _run(path, ["-m", "inventory", "data/sample.csv", "--min-qty", str(n)])
            res[f"min_qty_{n}"] = rc == 0 and _report_ok(out, [s for s in all_skus if SAMPLE[s][0] >= n])
    else:
        left = subprocess.run(["grep", "-rn", "--exclude-dir=.git", "--exclude-dir=__pycache__", "total_value", "."],
                              cwd=path, capture_output=True, text=True)
        res["no_old_name"] = not left.stdout.strip()
        rc, _ = _run(path, ["-c", "from inventory.report import inventory_value\n"
                                  "from inventory.stats import average_unit_value\n"
                                  "from inventory.models import Item\n"
                                  "assert inventory_value([Item('a','b',2,150)]) == 300\n"
                                  "assert average_unit_value([Item('a','b',2,150)]) == 150"])
        res["new_name_works"] = rc == 0
        res["docs_renamed"] = "inventory_value" in open(os.path.join(path, "docs/USAGE.md")).read()
    return res


if __name__ == "__main__":
    build(sys.argv[1])
    for t in range(3):
        print(t, check(sys.argv[1], t))

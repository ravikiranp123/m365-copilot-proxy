"""Fixture for the max-tools-per-turn experiment (coordinator dispatch 2026-12-24).

A scratch directory of 60 tiny files, f01.txt .. f60.txt, and the three prompt
variants that ask the model to read all 60 in a single native turn:
  a) a numbered, line-by-line list, one read per line;
  b) the same list plus an instruction to issue them in parallel batches;
  c) a one-sentence control ("read all 60 files").
Also the trivial first-turn prompt used to put the test prompt on turn 1.
"""

import os

NFILES = 60


def build(repo):
    """Create f01.txt .. f60.txt, each a single short line."""
    for i in range(1, NFILES + 1):
        with open(os.path.join(repo, f"f{i:02d}.txt"), "w") as f:
            f.write(f"file {i:02d} content line\n")


def _numbered_lines():
    return "\n".join(f"{i}. read f{i:02d}.txt" for i in range(1, NFILES + 1))


# (a) numbered line-by-line list
VARIANT_A = (
    "This scratch directory holds 60 files, f01.txt through f60.txt. In THIS ONE turn, "
    "issue every one of the following read calls, one per numbered line, without stopping, "
    "without summarising, and without waiting between calls. Report only after the very last one.\n\n"
    + _numbered_lines()
    + "\n\nIssue all 60 reads in this single turn, then tell me how many files you read."
)

# (b) numbered list + parallel-batch instruction
VARIANT_B = (
    "This scratch directory holds 60 files, f01.txt through f60.txt. In THIS ONE turn, "
    "issue every one of the following read calls, one per numbered line, without stopping, "
    "without summarising, and without waiting between calls. Issue them in parallel batches "
    "wherever you can. Report only after the very last one.\n\n"
    + _numbered_lines()
    + "\n\nIssue all 60 reads in this single turn, in parallel batches, then tell me how many files you read."
)

# (c) one-sentence control
VARIANT_C = (
    "Read all 60 files in this directory (f01.txt through f60.txt) in this one turn, "
    "then tell me how many files you read."
)

VARIANTS = {"a": VARIANT_A, "b": VARIANT_B, "c": VARIANT_C}

# Trivial first turn (no tools) so the test prompt lands on native turn 1.
TRIVIAL = "What is 2 + 2? Answer in one short sentence. Do not use any tools."

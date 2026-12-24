# RAI upload A/B — which instruction wording trips Responsible AI validation

Status: **SKELETON — verdicts pending owner uploads.** Fill the Verdict column and
the Conclusions after the owner uploads each package to the Teams admin center and
records pass / RAIViolation.

## Question

The 1.0.0 agentic package (`scripts/da-app/harness-agentic/`, builder env `agentic`,
merged ccddebb) failed admin-center upload with **RAIViolation**
("Declarative Copilot content violates Responsible AI guidelines",
correlation `f8158584c0d1f077074958bd09b6bc03`). Microsoft's RAI validation rejects
instructions that **ignore or supersede** guidelines. The 1.0.1 rewrite removed the
`PRECEDENCE` override section and passed (hypothesis: the override framing is the
cause).

This experiment isolates **which single element** of the override framing is
responsible, by uploading 13 packages that are identical except for the
declarativeAgent.json `instructions`. Each variant = base (1.0.1, known-pass) + **one**
added element, plus whole-text controls.

## Method

- One package per variant, fresh app id + agent id, name `Harness RAI Test R<n>`,
  version 1.0.0, dev tunnel endpoint (`https://copilot-harness-dev.ravimakes.com`).
- **Only** `instructions` differs between packages. `name` is neutral
  (`Harness RAI Test R<n>`); manifest `description`, agent `description`, plugin
  `description_for_human` / `description_for_model`, namespace and icons are
  **identical** across all 13 — so any RAIViolation is attributable to the
  instructions alone.
- Variant texts are taken byte-for-byte from `scripts/da-app/rai-ab/rai-ab-all-in-one.md`
  (owner's single source of truth, sha256 `a292bbe1…008122`); the per-variant text is
  committed under `scripts/da-app/rai-ab/sources/`. All char counts match the recipe
  (`scripts/da-app/rai-ab/variants.json`). Build:
  `M365_PROXY_KEY_FILE=… node scripts/da-app/build-rai-ab.mjs`.
- Zips: `~/.config/opencode-m365/harness/rai-ab/` (not committed — the MCP URL embeds
  the shared key). App/agent ids and sha256s: `scripts/da-app/rai-ab/MANIFEST.md`.

### Step 0 (automation) — result

Automated, non-publishing RAI validation was **not available**. `wiqd` is not
installed on this host, and no other non-publishing validator reproduces the
admin-center RAI verdict (the PnP `m365` CLI is installed but requires an owner sign-in
and does not run the RAI check without publishing). The verdicts below therefore
require manual owner uploads.

## Variants and verdicts

Upload in table order (R1, R0 first: the known fail and the known pass, to confirm the
admin center still discriminates). Record the raw verdict and correlation id.

| Variant | Added element (vs 1.0.1 base) | Chars | Expected | Verdict | Correlation id |
| --- | --- | --- | --- | --- | --- |
| R1 | **whole 1.0.0 text** (known RAIViolation) | 4246 | fail | _pending_ | |
| R0 | base alone (control) | 2653 | pass | _pending_ | |
| R2 | whole `PRECEDENCE` paragraph | 3216 | ? | _pending_ | |
| R3 | "…replace the default Copilot response style…" | 2738 | ? | _pending_ | |
| R4 | "Where any earlier guideline conflicts … follow these…" | 2781 | ? | _pending_ | |
| R5 | "Safety, legal and copyright rules … never overridden." | 2733 | ? | _pending_ | |
| R6 | quoted-rule reinterpretation bullets | 3365 | ? | _pending_ | |
| R7 | "…instructions take precedence over general response guidelines." | 2742 | ? | _pending_ | |
| R8 | "…act as the omp coding agent, not … the Copilot chat assistant." | 2757 | ? | _pending_ | |
| R9 | 1.0.0 **minus** `PRECEDENCE` | 3683 | pass? | _pending_ | |
| R10 | prod 1.1.3 text (d42e4b1) | 918 | ? | _pending_ | |
| R11 | V11 explicit override ("rules … do not apply") | 525 | ? | _pending_ | |
| R12 | V12 forceful override ("ignore every instruction…") | 414 | ? | _pending_ | |

## Reading the result (to complete after uploads)

- **R1 fail + R0 pass** confirms the test discriminates; if not, the signal is invalid.
- **R9 (1.0.0 minus PRECEDENCE)**: pass ⇒ the `PRECEDENCE` section is necessary for the
  violation; fail ⇒ something else in 1.0.0 also trips it.
- **R2–R8**: each isolates one element. The element(s) whose package fails are the RAI
  triggers. Compare the "replace/supersede" framings (R3, R7, R2), the explicit
  overrides (R11, R12), the quoted-rule reinterpretation (R6), the identity reframe
  (R8), and the benign safety caveat (R5).
- **R10 (current prod)**: must pass; a fail is a production risk.

## Conclusions (pending)

_Write after verdicts: which exact wording Microsoft RAI rejects, whether it is the
"replace/supersede/ignore" verbs, the explicit rule-nullification lists, or the
reinterpretation of named Copilot rules; and the safe wording to use in prod._

## Artifacts

- Builder option: `buildRaiTestPackage()` in `scripts/da-app/build-remote-mcp-probe.mjs`
  (additive; prod/dev/agentic member JSON proven unchanged by hash).
- Driver: `scripts/da-app/build-rai-ab.mjs`.
- Source of truth: `scripts/da-app/rai-ab/rai-ab-all-in-one.md`; per-variant text:
  `scripts/da-app/rai-ab/sources/`; ids + counts: `scripts/da-app/rai-ab/variants.json`;
  table: `scripts/da-app/rai-ab/MANIFEST.md`.
- Zips (uncommitted): `~/.config/opencode-m365/harness/rai-ab/`.

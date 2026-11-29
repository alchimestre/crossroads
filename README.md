# crossroads

Finds closed-choice decisions in a repo — LLM calls and keyword rules — that a decision model (Jev) could make instead. It keeps the ones where a confident answer skips a whole turn or call, pilots them on real picks and benchmarks a passed pilot against the current decider.

```sh
bun src/survey.ts survey <target>
```

```mermaid
flowchart LR
  S([survey]) --> R[report.md<br/>candidates.jsonl]
  R --> H{read code,<br/>set overrides}
  H --> P([report])
  P --> R
  R -->|Ranked + 30 real picks| L([pilot])
  L -->|passed| B([bench])
```

## Requirements

| Tool | Install | Needed for |
|---|---|---|
| `bun` | `brew install oven-sh/bun/bun` | everything |
| `ast-grep` | `brew install ast-grep` | `survey` |
| `graphify` | `uv tool install graphifyy` | optional: following calls through LLM wrappers |
| `TYPESAFE_API_KEY` | environment variable | `pilot`, `bench-run` |

## Run a survey

1. Add `skills/` to your agent's skill directories.
2. Survey the target repo:

```sh
bun src/survey.ts survey <target> --picks <target>/.scratch/crossroads/picks.jsonl
```

| Option | Effect |
|---|---|
| `--graph <graph.json>` | Uses an existing graphify graph built at the target root |
| *(no `--graph`)* | Builds a code-only call graph in `<target>/.scratch/crossroads/graph/` (no LLM; seconds for a small repo, minutes for a large one; reused when HEAD is unchanged and the tree is clean); skipped with a warning when `graphify` is missing |

3. Open `<target>/.scratch/crossroads/<date>/report.md`:

| Section | Holds |
|---|---|
| Changed since last run | Records added, gone or moved since the previous run |
| Ranked | Every gate passes and `question` has instructions, labels, input and reference |
| Not pilot-ready | Every gate passes; a `question` field is missing |
| Undecided | No gate fails, at least one is unknown |
| Rejected appendix | At least one gate fails |

4. Read each Undecided and passing record's code and callers, then set its verdict on that record's line in `candidates.jsonl`:

```json
"overrides": { "skip turn": "fail" }
```

5. Regenerate the report:

```sh
bun src/survey.ts report <target>/.scratch/crossroads/<date>
```

6. Print a label rewrite for a record whose Evidence line says "label rewrite available":

```sh
bun src/survey.ts rewrite <target>/.scratch/crossroads/<date> <id>
```

The diff moves the if/elif chain on the LLM answer into a label function that keeps the original conditions in order, branches on the returned label, and logs each pick. Every answer reaches the branch it reached before; the prompt is unchanged. It prints only; review and apply it yourself.

When the answer indexes a dict of integer keys (`situation_to_type.get(situation)`), the keys are the labels and the diff adds only the pick log before the lookup.

## Gates

| Gate | Passes when | Otherwise |
|---|---|---|
| `skip turn` | An LLM call in code whose answer the code compares with a literal, a constant set or a `switch` | Unknown for other LLM calls, routing catalogs and code branches until overridden |
| `security` | No security term in path, function or call | Fails |
| `fallback` | `fallback.accepted` is `true` | Unknown |
| `judges text` | A code branch searches text case-insensitively for a word | Fails; code branches only |

## Layout

| Path | What it is |
|---|---|
| `skills/crossroads-survey/SKILL.md` | Agent skill: survey, pilot and benchmark procedure |
| `src/survey.ts` | CLI: `survey`, `report`, `pilot`, `bench`, `bench-run`, `bench-score` |
| `src/backend.ts` | Jev client, exported as `crossroads/backend` |
| `test/crossroads.ts` | Offline checks: `bun test/crossroads.ts` |

## Limits

- Never replaces security or permission checks, offline or no-key paths, hot loops, or audit-reproducible decisions.
- A pilot needs 30 real logged picks, at least 3 per label; generated cases do not count.
- Every extracted record and automatic pass is a candidate, not a verdict: read its consumers first.
- `report` and `survey` copy every human-edited record to `<target>/crossroads-verdicts.jsonl`; commit it to keep verdicts across clones.

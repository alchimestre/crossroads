# Skill bench

Runs the `crossroads-survey` skill body as an agent on five pinned repos and scores its `skip turn` verdicts against audited labels. Each run spends model quota and takes 1–3 minutes.

| File | Role |
|---|---|
| `labels/<repo>.jsonl` | One audited record per line: `locations`, `label` (`pass`, `fail`, `unsure`), `evidence`, `reason`. `unsure` never scores. |
| `run.sh <repo> <skill.md> <tag>` | One run on a fresh copy of `$CROSSROADS_TARGETS/<repo>`; writes `<tag>.jsonl`, `.answer`, `.score`. |
| `score.ts <repo> <answer>` | Scores the last JSON block of the answer. A missing verdict counts as wrong. |
| `matrix.ts <round-dir> <reps> <arm>=<skill.md>...` | All arms × repos × reps, 12 at a time; prints balanced accuracy per arm, `null` when a run failed. |
| `overlay.yml` | Turns the advisor off, so a review never follows the final answer. |

## Targets

| Repo | Commit |
|---|---|
| https://github.com/onyx-dot-app/onyx | `0794d92` |
| https://github.com/khoj-ai/khoj | `ae229ca` |
| https://github.com/assafelovic/gpt-researcher | `38bfe68` |
| https://github.com/firecrawl/firecrawl | `73aea36` |
| https://github.com/mem0ai/mem0 | `cae3d8c` |

Each target needs a graphify graph at `<target>/.scratch/crossroads/graph/graph.json`; `bun src/survey.ts survey <target>` builds it.

## Run

```sh
CROSSROADS_TARGETS=/path/to/targets bun bench/skill/matrix.ts runs/r1 3 seed=seed.md candidate=candidate.md
```

`MODEL` overrides the model (default `anthropic/claude-sonnet-5-5:medium`).

## Limits

- 3 positive labels: pass recall moves in steps of a third.
- Labels cover records the survey leaves undecided or passes; rejected records are not scored.

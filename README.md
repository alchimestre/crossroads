# crossroads

Finds closed-choice decisions in a repo's harness code, product code, routing catalogs and session history that a decision model (Jev) could make instead of an LLM call or a keyword rule. It keeps those where a confident answer skips a whole turn or call, pilots them against real picks and benchmarks a passed pilot against the current decider.

| Path | What it is |
|---|---|
| `skills/crossroads-survey/SKILL.md` | Agent skill: the survey, pilot and benchmark procedure |
| `src/survey.ts` | CLI: `survey`, `report`, `pilot`, `bench`, `bench-run`, `bench-score` |
| `src/backend.ts` | Jev client, exported as `crossroads/backend` |
| `test/crossroads.ts` | Offline checks |

## Requirements

| Tool | Install |
|---|---|
| `bun` | `brew install oven-sh/bun/bun` |
| `ast-grep` | `brew install ast-grep` |
| `TYPESAFE_API_KEY` | environment variable; `pilot` and `bench-run` only |

## Use

1. Add `skills/` to your agent's skill directories.
2. Survey a repo:

```sh
bun src/survey.ts survey <target> --picks <target>/.scratch/crossroads/picks.jsonl
```

3. Run the checks:

```sh
bun test/crossroads.ts
```

## Limits

- Never replaces security or permission checks, offline or no-key paths, hot loops, or audit-reproducible decisions.
- A pilot needs 30 real logged picks; generated cases do not meet that gate.

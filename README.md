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

## Run a survey

```mermaid
flowchart LR
  A[survey] --> B[candidates.jsonl + report.md]
  B --> C{human edits}
  C --> D[report]
  D --> B
  B -->|Ranked, 30+ real picks| E[pilot]
  E -->|passed| F[bench]
```

1. Add `skills/` to your agent's skill directories.
2. Survey the target repo. `--picks` is optional; without it, the machine's agent and skill catalogs are left out. `--graph` is optional: a graphify `graph.json` built at the target root (`graphify update <target>`) adds calls to house LLM wrappers whose caller branches on the answer.

```sh
bun src/survey.ts survey <target> --picks <target>/.scratch/crossroads/picks.jsonl
```

3. Open `<target>/.scratch/crossroads/<date>/report.md`.

| Section | Holds |
|---|---|
| Changed since last run | Records added, gone or moved since the previous run |
| Ranked | Every gate passes and `question` has instructions, labels, input and reference |
| Not pilot-ready | Every gate passes; a `question` field is missing |
| Undecided | No gate fails, at least one is unknown |
| Rejected appendix | At least one gate fails |

4. Read each Undecided and passing record's code and callers, then set its verdict in that record's line of `candidates.jsonl`:

```json
"overrides": { "skip turn": "fail" }
```

5. Regenerate the report:

```sh
bun src/survey.ts report <target>/.scratch/crossroads/<date>
```

6. Run the offline checks after changing `src/`:

```sh
bun test/crossroads.ts
```

### Gates

| Gate | Passes when | Otherwise |
|---|---|---|
| `skip turn` | An LLM call in code whose answer the code compares with a literal, a constant set or a `switch` | Unknown for other LLM calls, routing catalogs and code branches until overridden |
| `security` | No security term in path, function or call | Fails |
| `fallback` | `fallback.accepted` is `true` | Unknown |
| `judges text` | Code branch searches text case-insensitively for a word | Fails; code branches only |

## Limits

- Never replaces security or permission checks, offline or no-key paths, hot loops, or audit-reproducible decisions.
- A pilot needs 30 real logged picks, at least 3 per label; generated cases do not meet that gate.
- Every extracted record and automatic pass is a candidate, not a verdict: read its consumers before trusting it.
- Never delete `.scratch/crossroads/`: overrides carry forward from the latest run there.


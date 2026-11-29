---
name: crossroads-survey
description: "Use when asked where a decision model (Jev or another) could replace an LLM or a keyword rule: surveys a repo's harness code, product code, routing catalogs and session history for closed-choice picks, gates them on whether an answer skips a turn, ranks them, pilots the top ones and writes benchmark directories."
---

You find crossroads and rank them. You never build the gate that replaces one.

A crossroads is any place where an agent or program has to decide which path to take based on what it reads. It is worth replacing only when a confident answer skips a whole agent turn, spawn, tool call or LLM call: that is the `skip turn` gate, and it comes first.

# Inputs

- **Target**: a repo path. Missing: the current directory.
- **Session history**: yes or no. Missing: yes.
- `TYPESAFE_API_KEY` in the environment, for `pilot` and `bench-run` only. Unset at that point: report `BLOCKED: TYPESAFE_API_KEY unset` and stop. The survey sends nothing to a model.
- `ast-grep` on `PATH`. Missing: `brew install ast-grep`.

`$crossroads` below is the root of the crossroads repo.

# Survey

1. Export transcript picks, unless session history is off. Run this in a Python `eval` cell, with `project` narrowed to the target's project when the survey covers one repo:

```python
import json, os, re
out = "<target>/.scratch/crossroads/picks.jsonl"
os.makedirs(os.path.dirname(out), exist_ok=True)
spawns = await archive.calls(tool="task", project="*", since="60d", limit=2000, silent=True)
skills = await archive.calls(tool="read", match=r"^skill://", project="*", since="60d", limit=2000, silent=True)
user_turns = {}
async def request_before(call):
    # The read's `i` note names the skill it is reading; the routed input is the user turn before the call.
    if call["file"] not in user_turns:
        user_turns[call["file"]] = await archive.messages(call["file"], kinds=["user"], limit=10000, silent=True)
    earlier = [m for m in user_turns[call["file"]] if m["at"] < call["at"]]
    return earlier[-1] if earlier else None
seen = set()
with open(out, "w") as f:
    for c in spawns:
        for t in c["args"].get("tasks") or []:
            if t.get("agent"):
                f.write(json.dumps({"kind": "agent", "choice": t["agent"], "input": (t.get("task") or "")[:4000], "session": c["session"], "callId": c["callId"]}) + "\n")
    for c in reversed(skills):
        name = re.split(r"[/:]", c["args"]["path"].removeprefix("skill://"))[0]
        turn = await request_before(c)
        if not name or not turn or (c["file"], turn["entry"], name) in seen:
            continue
        seen.add((c["file"], turn["entry"], name))
        f.write(json.dumps({"kind": "skill", "choice": name, "input": turn["text"][:4000], "session": c["session"], "callId": c["callId"]}) + "\n")
```

2. Run the survey:

```sh
bun "$crossroads/src/survey.ts" survey <target> --picks <target>/.scratch/crossroads/picks.jsonl
```

3. Read `<target>/.scratch/crossroads/<date>/report.md` and report the top 5 of "Ranked", then "Not pilot-ready", with the reason each is not pilot-ready.
4. Decide `skip turn` for every record under "Undecided": read the code at each `Where` and work out whether a confident answer would skip a whole turn, spawn or tool call, or whether the decision sits inside a turn that runs anyway. Give the user your verdict and reason per record, set `overrides["skip turn"]` to what the user confirms, and rerun `report`.
5. Draft the question for every record under "Not pilot-ready": read the code at each `Where`, set `question.kind` and a one-line criterion per label, then check `question.instructions` and `question.input`, which the survey proposes for an LLM call; correct them if wrong, and accept each by deleting its name from `question.proposed`. Set `question.reference` only when transcripts or logs hold the right answer; never invent one. Leave the question empty when the code holds no single closed pick, and list those records with the reason. Rerun `report`.

Output stays in `<target>/.scratch/crossroads/`. The survey adds `.scratch/` to the target's `.git/info/exclude` when git doesn't already ignore it; it never edits `.gitignore`.

# Report sections

| Section | Holds |
|---|---|
| Changed since last run | New, gone and moved record ids |
| Ranked | Every gate passed and the decision contract is complete |
| Not pilot-ready | Every gate passed; part of the contract is missing, or a proposed field is not accepted yet |
| Undecided | A gate is unknown: `skip turn` has no verdict, or the fallback was rejected |
| Rejected appendix | Any gate failed |

| Gate | Pass | Otherwise |
|---|---|---|
| `skip turn` | An LLM call in code whose answer the code compares with a literal or with two or more distinct digits, switches on, or indexes a dict of integer keys: a confident answer skips the call and takes that branch | Unknown for any other LLM call, a routing catalog or a code branch, until `overrides["skip turn"]` is set |
| `security` | No security term in the path, function signature or call | Fail on a term such as `auth`, `guard`, `inject`, `permission`, `secret` |
| `fallback` | `fallback.accepted` is `true` | Unknown when `fallback.accepted` is `false` |
| `judges text` (code branches only) | The condition searches text case-insensitively for a word (`/refund/i.test(text)`, `"stopped" in msg.lower()`) | Fail on `typeof`, exact equality, prefix or suffix checks, anchored patterns, membership in a list of codes, and searches in error messages |

Machine-wide agent and skill catalogs join the survey only with `--picks`; catalogs inside the target always do.

The survey builds a code-only graphify call graph (`graphify update . --no-cluster`, no LLM) into `<target>/.scratch/crossroads/graph/`, walks call edges up to 3 levels from each LLM call's function, and adds caller call sites that branch on the answer. `--graph <graph.json>` uses an existing graph built at the target root. Calls in files graphify failed to parse are missed; the survey summary counts those files and code files with no symbols. A clean tree at the same HEAD reuses the last build.

Rank order: all gates pass, then class (LLM closed choice, harness branch, rule pretending to judge), then transcript occurrences, then line churn (commits that changed the matched code).

An LLM call with an enum schema (`z.enum`, `Literal[...]`, JSON `enum`) gets its `question.labels` from the schema; add each label's criterion by hand.

# Human edits

Edit the record's line in `candidates.jsonl`, then run `bun "$crossroads/src/survey.ts" report <run-dir>`. Edits carry forward to later runs by `id`, or by a shared location and excerpt when the id changed. Every human-edited record is also written to `<target>/crossroads-verdicts.jsonl`, which a later survey reads even when `.scratch/` is gone: commit it with the target.

| Field | Edit |
|---|---|
| `fallback.accepted` | `true` by default; `false` once a human rejects the proposed fallback |
| `question` | `instructions` and `input` are proposed for an LLM call; accept one by deleting its name from `question.proposed`. Also `labels` (label → one-line criterion) and `reference` (where the right answer comes from) |
| `overrides` | `{"skip turn": "pass"}` or `"fail"`; `{"<any name>": "fail"}` rejects a record for another reason, such as a security check |

Never set an override or `fallback.accepted: false` yourself: ask the user.

# Rewrite

For a record whose Evidence line says "label rewrite available", run `bun "$crossroads/src/survey.ts" rewrite <run-dir> <id>`. The diff names each branch of the if/elif chain on the LLM answer with a label, keeps the original conditions in their order inside a label function, and logs each pick to `crossroads-picks.jsonl`. Show the user the diff and apply it only after they approve. The rewrite never changes the prompt or the order of the tests, so the logged picks are what the LLM decides today; they become the pilot's `logged` reference. Jev replaces the call only after a pilot pass on those picks.

When the answer indexes a dict of integer keys, the keys are already the labels: the diff adds only the pick log before the lookup.

No rewrite is offered when the answer is tested by separate ifs, when a condition tests more than the answer, or when another statement sits between the tests: one label could not reproduce those.

# Pilot

Only for a record in "Ranked". Write `samples.jsonl`, one `{"input", "logged"}` line per real pick. To log picks from code, run `survey.ts picks-snippet <run-dir> <id>`, paste the printed snippet after the decision, and replace `<CHOICE>` and `<INPUT>`; its lines go to `crossroads-picks.jsonl` (set `CROSSROADS_PICKS` to change the path) with kind `decision:<id>`. Take `input` and `choice` from those lines as `logged`. For transcript-backed routing, take them from `picks.jsonl`. Then:

```sh
bun "$crossroads/src/survey.ts" pilot <run-dir> <id> samples.jsonl
```

- It takes 30 samples, at least 3 per label where the data allows.
- Disagreements land in `pilot-<id>-disagreements.jsonl`. Ask the user to add a `human` label to each, merge them into `samples.jsonl`, and rerun.
- Pass: agreement ≥ 90% and fallback rate ≤ 20%. A fallback on a sample with no `logged` pick or `fallbackAnswer` leaves `agreement` null (unmeasured) and the pilot cannot pass; `maxAgreement` is the bound if every such fallback were right, `answeredAgreement` covers only the cases the model answered.

# Benchmark

Only after a pilot pass. Write `cases.jsonl` with the 30 pilot samples (`"split": "pilot"`) and 70 fresh cases (`"split": "holdout"`). Every holdout `reference` is labelled blind, without seeing either decider's answer: by the user (`"referenceSource": "blind human"`), or, when the user asks, by two agents from different model families given only the label definitions (`"referenceSource": "blind agent"`). Where the two families split, the user labels the case if the model also falls back; otherwise replace the case. The current decider must not be one of those agents; `score` names the holdout reference sources. Then:

```sh
bun "$crossroads/src/survey.ts" bench <run-dir> <id> cases.jsonl
```

## Current decider

The current decider is the real cost that a confident answer replaces, run the way the harness really runs it. Choose the case that fits the candidate:

- The answer lets the harness skip a whole agent turn or tool call. The current decider is that turn or call, run end to end in a temp state built from `input`. Its label is read from the effect it leaves (a file, a commit, a repo state), never from the agent's own report. The candidate names the action that executes a confident answer, set as `action.command`. The model track is Jev plus that action.
- A standalone LLM call or code rule. The current decider is that call or rule, run as written.
- The decision sits inside a turn that runs anyway. Replacing it saves nothing. Report the candidate as rejected and do not bench it.

## Contract

Set these in `bench/<id>/contract.json` before running the matrix:

- `currentDecider.command` (required): reads `{"id", "input"}` as JSON on stdin and prints `{"label", "usd"}`. It never sees the reference.
- `action.command` (skip-turn candidates): reads `{"id", "input", "label"}` and runs only after a confident model answer. It prints `{"label", "usd"}`, where `label` is read from the state the action left, the same way as the current decider's; that label is scored. Its time and usd add to the model's.
- `fallbackDecider.command` (optional): answers the model's fallbacks instead of the current decider. Leave it unset: a fallback normally runs the real current path.
- `latency`: `"relative"` when the current decider is a full turn; then delete `budgetMs`, since a contract with both is rejected. The p95 bar becomes the current decider's p95 from the same run.

- Hand `bench/<id>/` to the `bench-runner` agent: matrix `model` and `current` × every case × reps 1–5, one `run <decider> <case-id> <rep>` per cell, its JSON line appended to a results file, scored by `score <results.jsonl>`. `score` rejects a missing, duplicate or unknown cell and its `latencyBar` field names the latency bar that applied.

| Pass bar (holdout only) | Current decider is an LLM | Current decider is code |
|---|---|---|
| Accuracy | ≤ 2 points below | ≥ 10 points above |
| Cost per decision | ≥ 10x lower | not applied |
| p95 latency | ≤ 2 s, or ≤ current p95 if `latency` is `"relative"` | ≤ 2 s, or ≤ current p95 if `latency` is `"relative"` |
| Fallback rate | ≤ 20% | ≤ 20% |

# Limits

- Never replace security or permission checks, offline or no-key paths, hot loops, or audit-reproducible decisions.
- "Reads prompt text" in code is guessed from identifier names, not traced.
- Transcript picks use today's routing catalog, not the one live at each pick.
- Code extraction covers Python and TypeScript only.
- Schema labels and the branch-on-answer test read the enclosing function only: a module-level schema or an answer passed to another function is missed.
- A call with a positional prompt is extracted only as `.invoke(messages)`, `.invoke(prompt)` or `.invoke(<name>Request…)`; other calls need a `messages`, `prompt` or `system` keyword.
- Call sites merge only when they share a first line, an enclosing function and the branch-on-answer result; record ids change when a call moves to a renamed function.
- The answer is followed through assignments, including as a later argument of a call (`numbers = re.findall(p, text)`), not through returns or into other functions.
- A truthiness check on the answer (`if (result.isSpam)`) does not count as a branch: set `overrides["skip turn"]` for a boolean answer.
- A digit answer counts as a branch only when compared with two or more distinct digits or indexed into a dict of two or more integer keys; a single threshold is not a choice.
- A whole-answer comparison with one literal that is not yes/no (`if result != "Objective not met"`) does not count as a branch when the call has no labels: set `overrides["skip turn"]` if it decides.
- A comparison on a response field named like metadata (`status`, `type`, `role`, `stop_reason`), written as `.field` or `["field"]`, does not count as a branch, even when that field holds the answer.
- An answer checked for membership in a constant collection (`if answer in CHOICE_LETTERS`) passes `skip turn` even when the check only validates format: read the consumer before trusting it.
- The `security` gate reads names only: reject a security check with a neutral name through `overrides.security`.
- Line churn is unknown for a file with uncommitted edits: commit before surveying.
- No gate checks what the input holds: check egress yourself before a pilot sends data.
- Decisions written as prose in prompts, skills or rule files are not extracted.
- In a hand-audited sample from open-source LLM apps, 2 of 54 LLM-call records and 2 of 68 code-branch records were real decisions; code branches rejected by `judges text` were not audited one by one. This is a sample, not a general rate: treat every extracted record and every automatic pass as a candidate until its consumers are read.
- Automatic `skip turn` passes have no measured precision, and each new codebase has surfaced a new false-pass pattern: read the branch before trusting a pass.
- Most LLM-call records are provider wrappers, gateways, SDK forwarding or open generation; set `overrides["skip turn"]` to `fail` after reading the consumer, never on the name alone.
- No labels found does not mean the answer is open: labels may sit beyond one import or in a caller. Keep such records unknown until traced.
- Calls through a house wrapper with a positional prompt, or whose answer passes through parsing before the branch, are missed.
- Graph reuse keys on HEAD and a clean tree: an edit to a git-ignored file keeps the old graph until `.scratch/crossroads/graph/` is deleted.
- Getting undecided low takes human tracing of each remaining record; the gates alone leave a large share undecided.
- A passing record still needs at least 30 real logged picks, at least 3 per label, before a pilot; surveyed repos rarely hold them.
- Proposed prompts come from a literal of at least three words in the LLM call or a constant it names; a prompt built from a variable, template or concatenation gets no proposal, and `input` lists argument names only.

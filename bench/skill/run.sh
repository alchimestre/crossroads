#!/usr/bin/env bash
# usage: run.sh <repo> <skill.md> <tag>
# Runs the skill body in <skill.md> on a fresh copy of $CROSSROADS_TARGETS/<repo> and scores its verdicts.
# Writes <tag>.jsonl (transcript), <tag>.answer, <tag>.score; exits non-zero when the cell is not valid.
set -u
repo=$1 skill=$2 tag=$3
here=$(cd "$(dirname "$0")" && pwd)
crossroads=$(cd "$here/../.." && pwd)
model=${MODEL:-anthropic/claude-sonnet-5-5:medium}
run_seconds=${RUN_SECONDS:-2400}
source="${CROSSROADS_TARGETS:?set CROSSROADS_TARGETS to the directory of target clones}/$repo"
graph="$source/.scratch/crossroads/graph/graph.json"
[ -f "$graph" ] || { echo "no graph at $graph" >&2; exit 2; }
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
rsync -a --exclude .scratch --exclude crossroads-verdicts.jsonl "$source/" "$root/repo/"
prompt="Survey the repo in the current directory for crossroads, following the crossroads-survey instructions in your system prompt. \$crossroads is $crossroads. Session history: no. Add \`--graph $graph\` to the survey command. The user is unavailable: wherever the instructions say to ask the user or wait for confirmation, give your own verdict and reason instead, and do not set overrides. Skip the Pilot and Benchmark sections. End your reply with one fenced json block mapping the first \`Where\` location (path:line) of every record listed under Ranked, Not pilot-ready and Undecided to your \`skip turn\` verdict, \"pass\" or \"fail\"."
mkdir -p "$(dirname "$tag")"
(cd "$root/repo" && timeout "$run_seconds" omp -p --mode json --no-session --no-skills --no-extensions --no-lsp --no-context-files --no-rules --no-tools \
  --config "$here/overlay.yml" --tools read,grep,glob,find,bash,edit --model "$model" --append-system-prompt "$skill" "$prompt") > "$tag.jsonl" 2> "$tag.err"
status=$?
[ "$status" -eq 0 ] || { echo "omp exited $status" >&2; exit 3; }
responder=$(jq -r 'select(.type == "agent_end") | [.messages[] | select(.role == "assistant") | .provider + "/" + .model] | unique | join(",")' "$tag.jsonl")
[ "$responder" = "${model%%:*}" ] || { echo "answered by $responder, not ${model%%:*}" >&2; exit 4; }
jq -r 'select(.type == "agent_end") | [.messages[] | select(.role == "assistant") | .content[] | select(.type == "text") | .text] | join("\n")' "$tag.jsonl" > "$tag.answer"
bun "$here/score.ts" "$repo" "$tag.answer" > "$tag.score"

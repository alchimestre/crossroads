// Crossroads survey CLI. Run: bun src/survey.ts <command> ...
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { jevBackend } from "./backend.ts";
import type { BenchCase } from "./bench.ts";
import { runCase, scoreBenchDir, writeBench } from "./bench.ts";
import type { CallGraph, GraphGaps, Pick } from "./extract.ts";
import { attachPicks, callSiteAt, cleanCommit, codeUnits, lineChurn, parseGraphGaps, positionalArgumentNames, routingUnits } from "./extract.ts";
import type { Sample } from "./pilot.ts";
import { pickSnippet, runPilot } from "./pilot.ts";
import type { CandidateRecord, RunDiff } from "./records.ts";
import { applyGates, buildRecords, carryForward, diffRuns, gateStatus, rank, readJsonl, readVerdicts, VERDICTS_FILE, writeVerdicts } from "./records.ts";
import { renderReport } from "./report.ts";
import { labelChain } from "./rewrite.ts";

const RUNS_DIR = join(".scratch", "crossroads");
const USAGE = `usage:
  survey <target-repo> [--picks picks.jsonl] [--graph graph.json]   extract, gate, rank; builds a graphify call graph unless --graph is given
  report <run-dir>                             re-apply human edits in candidates.jsonl and regenerate report.md
  pilot <run-dir> <id> <samples.jsonl>         pilot one pilot-ready record
  picks-snippet <run-dir> <id>                 print the pick-logging snippet for a record's call site
  rewrite <run-dir> <id>                       print a behaviour-preserving label rewrite of a record's call site as a diff
  bench <run-dir> <id> <cases.jsonl>           write bench/<id>/ for a record that passed its pilot
  bench-run <bench-dir> <model|current> <case-id> <rep 1-5>
  bench-score <bench-dir> <results.jsonl>`;

const [command, ...args] = process.argv.slice(2);
const commands: Record<string, (args: string[]) => Promise<void> | void> = {
	survey,
	report: (args) => saveRun(args[0], loadRecords(args[0]), null),
	pilot,
	"picks-snippet": ([runDir, id]) => console.log(pickSnippet(findRecord(loadRecords(runDir), id))),
	rewrite,
	bench,
	"bench-run": async ([dir, decider, caseId, rep]) => console.log(JSON.stringify(await runCase(dir, decider, caseId, Number(rep), jevBackend()))),
	"bench-score": ([dir, results]) => console.log(JSON.stringify(scoreBenchDir(dir, results), null, 2)),
};
const handler = commands[command ?? ""];
if (!handler) {
	console.error(USAGE);
	process.exit(2);
}
await handler(args);

async function survey(args: string[]): Promise<void> {
	const target = resolve(args[0] ?? ".");
	const picksPath = flag(args, "--picks");
	const picks = picksPath ? readJsonl<Pick>(picksPath) : [];
	// Machine-wide agent and skill catalogs are routing decisions of this harness, not of the target; only transcript picks can decide them.
	const catalogs = picks.length ? routingUnits(target, installedAgentDirs(target), installedSkills(target)) : routingUnits(target);
	const graphFlag = flag(args, "--graph");
	const built: GraphBuild = graphFlag ? { path: graphFlag } : buildGraph(target);
	const graph = loadGraph(built.path);
	const units = attachPicks([...catalogs, ...codeUnits(target, graph)], picks);
	const runsRoot = join(target, RUNS_DIR);
	const runDir = join(runsRoot, new Date().toISOString().slice(0, 10));
	const previousDir = previousRun(runsRoot, runDir);
	const previous = previousDir ? loadRecords(previousDir) : [];
	const stateDir = existsSync(join(runDir, "candidates.jsonl")) ? runDir : previousDir;
	const state = stateDir === previousDir ? previous : loadRecords(runDir);
	const records = buildRecords(units, (unit) => lineChurn(target, unit));
	carryForward(records, state);
	carryForward(records, readVerdicts(target));
	excludeScratch(target);
	const summary = `${units.length} units extracted from ${target}; ${records.length} records.${graphGapNote(built.gaps)}`;
	saveRun(runDir, records, previousDir ? diffRuns(records, previous) : null, summary);
	console.log(`${summary}\n${join(runDir, "report.md")}`);
}

type GraphBuild = { path?: string; gaps?: GraphGaps };
type GraphStamp = { commit: string; gaps: GraphGaps };

// Code-only graphify build (no LLM), written under the runs dir so the target tree stays clean; paths are relative to the target.
// graphify re-extracts every file on each update, so a clean repo at the same commit reuses the last build.
// shortcut: reuse is keyed on HEAD and a clean tree, so an edit to a git-ignored file keeps the old graph; delete graph/ to force a rebuild.
function buildGraph(target: string): GraphBuild {
	const out = join(target, RUNS_DIR, "graph");
	const graphPath = join(out, "graph.json");
	const stampPath = join(out, "build.json");
	const commit = cleanCommit(target, [VERDICTS_FILE]);
	const stamp = existsSync(stampPath) ? (JSON.parse(readFileSync(stampPath, "utf8")) as GraphStamp) : undefined;
	if (commit && stamp?.commit === commit && existsSync(graphPath)) return { path: graphPath, gaps: stamp.gaps };
	rmSync(stampPath, { force: true });
	const build = spawnSync("graphify", ["update", ".", "--no-cluster"], { cwd: target, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], maxBuffer: 1 << 30, env: { ...process.env, GRAPHIFY_OUT: out } });
	if (build.status !== 0) {
		console.error(`call graph skipped: graphify update failed (${build.error?.message ?? build.stderr.trim().split("\n").at(-1)}); wrapper callers are not followed`);
		return {};
	}
	const gaps = parseGraphGaps(build.stderr);
	if (commit) writeFileSync(stampPath, JSON.stringify({ commit, gaps }));
	return { path: graphPath, gaps };
}

function graphGapNote(gaps: GraphGaps | undefined): string {
	if (!gaps || gaps.syntaxErrors + gaps.noSymbols === 0) return "";
	return ` Call graph: ${gaps.syntaxErrors} files had syntax errors and ${gaps.noSymbols} code files yielded no symbols; calls in them may be missing.`;
}

function loadGraph(path: string | undefined): CallGraph | undefined {
	return path && existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as CallGraph) : undefined;
}

function saveRun(runDir: string, records: CandidateRecord[], diff: RunDiff | null, summary = `${records.length} records.`): void {
	const ranked = rank(records);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "candidates.jsonl"), ranked.map((record) => JSON.stringify(record)).join("\n") + "\n");
	const passing = ranked.filter((record) => gateStatus(record) !== "fail").length;
	writeFileSync(join(runDir, "report.md"), renderReport(ranked, diff, `${summary} ${passing} not rejected.`));
	writeVerdicts(join(runDir, "..", "..", ".."), ranked);
}

async function pilot([runDir, id, samplesPath]: string[]): Promise<void> {
	const records = loadRecords(runDir);
	const record = findRecord(records, id);
	const outcome = await runPilot(record, readJsonl<Sample>(samplesPath), jevBackend());
	record.pilot = outcome.result;
	saveRun(runDir, records, null);
	const disagreementsPath = join(runDir, `pilot-${id}-disagreements.jsonl`);
	if (outcome.disagreements.length) writeFileSync(disagreementsPath, outcome.disagreements.map((d) => JSON.stringify(d)).join("\n") + "\n");
	else rmSync(disagreementsPath, { force: true });
	console.log(JSON.stringify(outcome.result));
}

function bench([runDir, id, casesPath]: string[]): void {
	const record = findRecord(loadRecords(runDir), id);
	const benchDir = join(runDir, "bench", id);
	writeBench(record, readJsonl<BenchCase>(casesPath), benchDir);
	console.log(benchDir);
}

// Gates are recomputed on load, so a pilot never trusts a stale gate stored in the file.
function loadRecords(runDir: string): CandidateRecord[] {
	const records = readJsonl<CandidateRecord>(join(runDir, "candidates.jsonl"));
	records.forEach(applyGates);
	return records;
}

function findRecord(records: CandidateRecord[], id: string): CandidateRecord {
	const record = records.find((candidate) => candidate.id === id);
	if (!record) throw new Error(`no record ${id}`);
	return record;
}

function rewrite([runDir, id]: string[]): void {
	const record = findRecord(loadRecords(runDir), id);
	if (gateStatus(record) === "fail") throw new Error(`${id} is rejected: a rejected record never gets a rewrite`);
	const root = resolve(runDir, "..", "..", "..");
	if (record.locations.length > 1) throw new Error(`${id} merges ${record.locations.length} call sites: rewrite each by hand or split the record`);
	const site = callSiteAt(root, record.locations[0]);
	if (!site) throw new Error(`${record.locations[0]}: no LLM call whose answer drives a branch`);
	const python = record.locations[0].split(":")[0].endsWith(".py");
	const snippet = pickSnippet(record).replace("<INPUT>", positionalArgumentNames(site.call)[0] ?? (python ? "None" : "null"));
	// The pick log must never change what the function does: a failed write is swallowed.
	const guarded = (lines: string[], indent: string) => python
		? [`${indent}try:`, ...lines.map((line) => `${indent}    ${line}`), `${indent}except Exception:`, `${indent}    pass`]
		: [`${indent}try {`, ...lines.map((line) => `${indent}\t${line}`), `${indent}} catch {}`];
	const log = (indent: string, value: string) => guarded(snippet.replace("<CHOICE>", value).split("\n"), indent);
	const chain = labelChain(site.scope, site.branches, site.file.endsWith(".py"), log);
	if (typeof chain === "string") throw new Error(`${record.locations[0]}: no rewrite: ${chain}`);
	const path = join(root, site.file);
	const rewritten = join(mkdtempSync(join(tmpdir(), "crossroads-rewrite-")), site.file.split("/").at(-1)!);
	writeFileSync(rewritten, readFileSync(path, "utf8").replace(site.scope, chain.scope));
	const diff = spawnSync("diff", ["-u", "--label", `a/${site.file}`, "--label", `b/${site.file}`, path, rewritten], { encoding: "utf8" });
	console.log(`Labels: ${chain.labels.join(", ")}\n${diff.stdout}`);
}

function previousRun(runsRoot: string, runDir: string): string | undefined {
	if (!existsSync(runsRoot)) return undefined;
	const current = runDir.slice(runsRoot.length + 1);
	const earlier = readdirSync(runsRoot).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name) && name < current).sort();
	const latest = earlier.at(-1);
	if (latest) return join(runsRoot, latest);
	return existsSync(join(runDir, "candidates.jsonl")) ? runDir : undefined;
}

// Keeps run output out of the target's git without touching its .gitignore.
function excludeScratch(target: string): void {
	const ignored = spawnSync("git", ["check-ignore", "-q", join(RUNS_DIR, "x")], { cwd: target });
	if (ignored.status !== 1) return;
	const gitDir = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: target, encoding: "utf8" }).stdout.trim();
	const exclude = resolve(target, gitDir, "info", "exclude");
	mkdirSync(resolve(exclude, ".."), { recursive: true });
	const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
	appendFileSync(exclude, `${current.endsWith("\n") || !current ? "" : "\n"}.scratch/\n`);
}

function flag(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
}

// omp agent sources, lowest precedence first: bundled, plugins, user, project.
function installedAgentDirs(target: string): string[] {
	const ompHome = join(homedir(), ".omp");
	const bundled = mkdtempSync(join(tmpdir(), "crossroads-agents-"));
	const unpack = spawnSync("omp", ["agents", "unpack", "--dir", bundled, "--force"], { encoding: "utf8" });
	if (unpack.status !== 0) console.error(`bundled agents skipped: omp agents unpack failed (${unpack.error?.message ?? unpack.stderr.trim()})`);
	const plugins = globSync("plugins/cache/plugins/*/agents", { cwd: ompHome }).map((dir) => join(ompHome, dir)).sort();
	const dirs = [bundled, ...plugins, join(ompHome, "agent", "agents"), join(target, ".omp", "agents")];
	return dirs.filter((dir) => existsSync(dir));
}

// Skills the model routes among: omp's visible skills as seen from the target; hidden ones never reach the prompt.
function installedSkills(target: string): Record<string, string> {
	const list = spawnSync("omp", ["skill", "list", "--json"], { cwd: target, encoding: "utf8" });
	if (list.status !== 0) {
		console.error(`installed skills skipped: omp skill list failed (${list.error?.message ?? list.stderr.trim()})`);
		return {};
	}
	try {
		const { skills } = JSON.parse(list.stdout) as { skills: Array<{ name: string; description: string; hide?: boolean }> };
		return Object.fromEntries(skills.filter((skill) => !skill.hide).map((skill) => [skill.name, skill.description]));
	} catch (error) {
		console.error(`installed skills skipped: omp skill list output unreadable (${(error as Error).message})`);
		return {};
	}
}

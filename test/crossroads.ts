// Checks crossroads-survey logic without network calls. Run: bun test/crossroads.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionBackend, Question } from "../src/backend.ts";
import { effectiveConfidence, isFallback } from "../src/backend.ts";
import type { BenchCase, RunResult } from "../src/bench.ts";
import { HOLDOUT_CASES, PILOT_CASES, runCase, scoreBench, writeBench } from "../src/bench.ts";
import { attachPicks, branchesOnAnswer, callSiteAt, cleanCommit, codeUnits, lineChurn, parseGraphGaps, positionalArgumentNames, routingUnits, schemaLabels } from "../src/extract.ts";
import { labelChain } from "../src/rewrite.ts";
import { applyGates, buildRecords, carryForward, gateStatus, humanEdited, rank, readVerdicts, recordId, VERDICTS_FILE, writeVerdicts } from "../src/records.ts";
import { pickSnippet, runPilot } from "../src/pilot.ts";

function check(condition: unknown, label: string): void {
	if (!condition) throw new Error(`FAIL ${label}`);
	console.log(`ok ${label}`);
}

// --- effective confidence and fallback --------------------------------------
{
	const yesNo: Question = { kind: "yes_no", instructions: "" };
	const choice: Question = { kind: "choice", instructions: "", labels: { a: "", b: "" } };
	check(effectiveConfidence("yes_no", { pYes: 0.1 }) === 0.9, "yes/no confidence is max(p, 1-p)");
	check(!isFallback(yesNo, { pYes: 0.1 }), "confident 'no' is not a fallback");
	check(isFallback(yesNo, { pYes: 0.55 }), "uncertain yes/no falls back");
	check(isFallback(yesNo, {}), "missing yes/no value falls back");
	check(isFallback(choice, { label: "c", confidence: 0.95 }), "label outside contract falls back");
	check(isFallback(choice, { label: "a", confidence: 1.5 }), "confidence outside [0,1] falls back");
	check(!isFallback(choice, { label: "a", probabilities: { a: 0.8, b: 0.2 } }), "choice without confidence uses top probability");
}

// --- record id ---------------------------------------------------------------
check(recordId("prompt text", "Pick  A or B") === recordId("prompt text", "pick a or b"), "id ignores case and whitespace");
check(recordId("prompt text", "pick a or b") !== recordId("harness code", "pick a or b"), "id includes source");

// --- repo extraction, merge, carry-forward -----------------------------------
const root = mkdtempSync(join(tmpdir(), "crossroads-"));
for (const [name, text] of [["a", "Review code."], ["b", "Run benchmarks."]]) {
	mkdirSync(join(root, "agents"), { recursive: true });
	writeFileSync(join(root, "agents", `${name}.md`), `---\ndescription: ${text}\n---\n\nDecide whether the change needs a spec review or not.\n`);
}
mkdirSync(join(root, "extensions"));
writeFileSync(join(root, "extensions", "gate.ts"), "export function gate(event: { prompt: string }) {\n\tif (/urgent/i.test(event.prompt)) return 'fast';\n\tif (count > 3) return 'slow';\n}\n");
writeFileSync(join(root, "classify.py"), "def route(client, message):\n    out = client.chat(messages=[{'role': 'user', 'content': 'Answer yes or no: ' + message.body}])\n    return out == 'yes'\n");
writeFileSync(join(root, "triage.ts"), 'export async function triage(llm: Function, ticket: string) {\n\tconst Team = z.enum(["billing", "technical"]);\n\tconst answer = await llm({ prompt: ticket, schema: Team });\n\tif (answer === "billing") return 1;\n\treturn 2;\n}\n');
writeFileSync(join(root, "draft.ts"), "export async function draft(llm: Function, ticket: string) {\n\tconst reply = await llm({ prompt: ticket });\n\treturn reply;\n}\n");
writeFileSync(join(root, "labels.py"), 'LETTERS = ["A", "B", "C"]\n');
writeFileSync(join(root, "grade.py"), "from labels import (\n    LETTERS,\n)\n\ndef grade(model, messages):\n    response = model.invoke(messages)\n    letter = response.content.strip()\n    if letter in LETTERS:\n        return 1\n");
writeFileSync(join(root, "flow.py"), "CHAT_CLASS = \"chat\"\nSEARCH_CLASS = \"search\"\n\ndef classify_flow(llm, query):\n    response = llm.invoke(\n        GenerationRequest(messages=[query]),\n    )\n    content = response.text.strip().lower()\n    if CHAT_CLASS in content:\n        return False\n    if SEARCH_CLASS in content:\n        return True\n    return False\n");
writeFileSync(join(root, "sentinel.py"), "def check(llm, page):\n    result = llm.chat(messages=[{'role': 'user', 'content': page}])\n    if result != 'Objective not met':\n        return result\n    return None\n");
writeFileSync(join(root, "safety.py"), "def check_safe(system_prompt):\n    request = PROMPT.format(prompt=system_prompt)\n    verdict = classify(request)\n    if verdict == \"no\":\n        logger.error(f\"Unsafe prompt: {system_prompt}\")\n");
mkdirSync(join(root, "test"));
writeFileSync(join(root, "test", "fixture.ts"), "export function fixture(event: { prompt: string }) {\n\tif (/urgent/i.test(event.prompt)) return 'fast';\n}\n");

const units = attachPicks([...routingUnits(root), ...codeUnits(root)], [{ kind: "agent", choice: "a" }, { kind: "agent", choice: "b" }]);
const routing = units.find((unit) => unit.heading === "agent routing");
check(routing?.options?.a === "Review code.", "routing catalog unit lists agent descriptions");
check(routing?.occurrences?.count === 2, "transcript picks attach to the routing catalog");
check(units.filter((unit) => unit.class === "harness branch").length === 1, "only the text-reading harness branch is extracted");
check(units.some((unit) => unit.class === "llm closed choice" && unit.location.startsWith("classify.py")), "closed-answer LLM call is extracted");
{
	const triage = units.find((unit) => unit.location.startsWith("triage.ts"));
	check(Object.keys(triage?.options ?? {}).join() === "billing,technical" && triage?.branchesOnAnswer === true, "an enum schema supplies the labels; a branch on the answer is seen");
	check(!units.some((unit) => unit.location.startsWith("draft.ts")), "an LLM call whose answer is returned raw is not extracted");
	check(units.find((unit) => unit.location.startsWith("classify.py"))?.branchesOnAnswer === true, "a compared Python answer is seen as a branch through extraction");
	check(schemaLabels("", "llm(prompt, Literal['spam', 'ham'])").join() === "spam,ham", "an enum schema written inside the call supplies the labels");
	check(schemaLabels("def run(mode: Literal['bash', 'node']):\n    run(prompt=p, mode=mode)", "run(prompt=p, mode=mode)").length === 0, "an enum on a parameter the call does not receive as a schema supplies no labels");
	const call = "llm({ prompt })";
	check(branchesOnAnswer(`const { label } = await ${call};\nswitch (label) {}`, call), "a destructured answer that is switched on counts as branched");
	check(!branchesOnAnswer(`const reply = await ${call};\nreturn reply;`, call), "an answer returned raw is not a branch");
	check(!branchesOnAnswer(`images = ${call}\nif images:\n    pass\nif images is not None:\n    pass`, call), "a truthiness or None check on the answer is not a branch");
	check(branchesOnAnswer(`out = ${call}\nreturn out.strip().lower() in ("yes", "y")`, call), "a membership test on the normalised answer counts as branched");
	check(!branchesOnAnswer(`const msg = await ${call};\nif (msg.stop_reason === 'tool_use') run();`, call), "a comparison on response metadata is not a branch on the answer");
	check(!branchesOnAnswer(`const reply = await ${call};\nif (reply["type"] === 'error') run();`, call), "a bracket-form comparison on response metadata is not a branch on the answer");
	check(units.find((unit) => unit.location.startsWith("grade.py"))?.branchesOnAnswer === true, "a positional invoke(messages) call is extracted; a branch on a variable assigned from the answer is seen");
	check(units.find((unit) => unit.location.startsWith("flow.py"))?.branchesOnAnswer === true, "a positional GenerationRequest call is extracted; a constant tested for membership in the answer is a branch");
	check(Object.keys(units.find((unit) => unit.location.startsWith("flow.py"))?.options ?? {}).join() === "chat,search", "labels come from module-level constants the answer is compared with");
	check(Object.keys(units.find((unit) => unit.location.startsWith("grade.py"))?.options ?? {}).join() === "A,B,C", "labels come from a constant imported from another module");
	check(units.find((unit) => unit.location.startsWith("sentinel.py"))?.branchesOnAnswer === false, "a whole-answer comparison with one non-yes/no literal is a sentinel, not a branch, when the call has no labels");
	check(!branchesOnAnswer(`const msg = await ${call};\nconst reason = msg.stop_reason;\nif (reason === 'tool_use') run();`, call), "a variable assigned from response metadata is not followed");
	check(!branchesOnAnswer(`text = ${call}\nif "\`\`\`json" in text:\n    text = text.split("\`\`\`json")[1]`, call), "a literal searched for inside the answer is parsing, not a branch");
	check(!units.some((unit) => unit.location.startsWith("safety.py")), "a .format(prompt=...) call and a log line mentioning a prompt are not LLM calls");
	check(branchesOnAnswer(`raw = ${call}\nresponse = json.loads(clean_json(raw.text))\nok = response["decision"] == "Yes"`, call), "an answer parsed through json.loads is followed to its branch");
	check(!branchesOnAnswer(`const reply = await ${call};\nconst text = typeof reply === "string" ? reply : "";`, call), "a typeof check on the answer is not a branch on it");
	check(!branchesOnAnswer(`days = ${call}\nif days == 0:\n    today()`, call), "comparing a numeric answer with a number is not a closed choice");
	const wrapperRoot = mkdtempSync(join(tmpdir(), "crossroads-graph-"));
	writeFileSync(join(wrapperRoot, "wrap.py"), "def ask(prompt):\n    return client.invoke(messages=[prompt])\n\ndef notify(text):\n    raw = ask(text)\n    response = json.loads(raw)\n    if response[\"decision\"] == \"Yes\":\n        return True\n    return False\n\ndef title(text):\n    return ask(text)\n");
	const graph = { nodes: [{ id: "ask", label: "ask()", source_file: "wrap.py", source_location: "L1" }, { id: "notify", label: "notify()", source_file: "wrap.py", source_location: "L4" }, { id: "title", label: "title()", source_file: "wrap.py", source_location: "L11" }], links: [{ source: "notify", target: "ask", relation: "calls" }, { source: "title", target: "ask", relation: "calls" }] };
	const viaGraph = codeUnits(wrapperRoot, graph).map((unit) => unit.location);
	check(viaGraph.includes("wrap.py:5") && !viaGraph.includes("wrap.py:12") && !codeUnits(wrapperRoot).some((unit) => unit.location === "wrap.py:5"), "a call graph finds a wrapper caller that branches on the answer, and only that one");
	const warnings: string[] = [];
	const logError = console.error;
	console.error = (message: string) => warnings.push(message);
	codeUnits(wrapperRoot, graph);
	codeUnits(wrapperRoot, { nodes: [], links: [] });
	console.error = logError;
	check(warnings.length === 1 && warnings[0].includes("different root"), "a call graph that maps no LLM-call function warns about the root, and a matching one does not");
	const chainRoot = mkdtempSync(join(tmpdir(), "crossroads-chain-"));
	writeFileSync(join(chainRoot, "chain.py"), "def ask(prompt):\n    return client.invoke(messages=[prompt])\n\ndef notify(text):\n    raw = ask(text)\n    response = json.loads(raw)\n    return response[\"decision\"]\n\ndef outer(text):\n    verdict = notify(text)\n    if verdict == \"Yes\":\n        return True\n    return False\n");
	const chainGraph = { nodes: [{ id: "ask", label: "ask()", source_file: "chain.py", source_location: "L1" }, { id: "notify", label: "notify()", source_file: "chain.py", source_location: "L4" }, { id: "outer", label: "outer()", source_file: "chain.py", source_location: "L9" }], links: [{ source: "notify", target: "ask", relation: "calls" }, { source: "outer", target: "notify", relation: "calls" }] };
	const chainLocations = codeUnits(chainRoot, chainGraph).map((unit) => unit.location);
	check(chainLocations.includes("chain.py:10") && !chainLocations.includes("chain.py:5"), "a caller two wrappers above the LLM call is found when it branches on the answer");
	rmSync(chainRoot, { recursive: true });
	rmSync(wrapperRoot, { recursive: true });
	const repo = mkdtempSync(join(tmpdir(), "crossroads-churn-"));
	const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
	git("init", "-q");
	for (const keywords of ["urgent", "urgent|asap"]) {
		writeFileSync(join(repo, "rule.ts"), `const first = 1;\nif (/${keywords}/.test(prompt)) go();\n`);
		git("add", "rule.ts");
		git("commit", "-qm", keywords);
	}
	check(lineChurn(repo, { location: "rule.ts:2", endLine: 2 }) === 2 && lineChurn(repo, { location: "rule.ts:1", endLine: 1 }) === 1, "line churn counts the commits that changed the unit's lines");
	const graphLog = "warning: 2 file(s) had syntax errors and may be partially extracted: a.js (first error at line 24, no symbols extracted)\nwarning: 592 code file(s) yielded no symbols (1.42 MB) — a data file\n";
	check(parseGraphGaps(graphLog).syntaxErrors === 2 && parseGraphGaps(graphLog).noSymbols === 592 && parseGraphGaps("").noSymbols === 0, "graphify's parse warnings are counted");
	check(cleanCommit(repo, []) !== undefined, "a committed clean tree has a commit to key the graph build on");
	writeFileSync(join(repo, "untracked.ts"), "x\n");
	check(cleanCommit(repo, []) === undefined && cleanCommit(repo, ["untracked.ts"]) !== undefined, "an untracked file dirties the tree for graph reuse unless it is a named survey output");
	check(lineChurn(root, { location: "classify.py:2", endLine: 2 }) === null, "line churn is null outside git");
	writeFileSync(join(repo, "rule.ts"), "// shifted\n");
	check(lineChurn(repo, { location: "rule.ts:1", endLine: 1 }) === null, "line churn is null for a file with uncommitted edits");
	rmSync(repo, { recursive: true });
}
{
	const installed = mkdtempSync(join(tmpdir(), "crossroads-installed-"));
	writeFileSync(join(installed, "scout.md"), "---\ndescription: Explore code.\n---\n");
	writeFileSync(join(installed, "a.md"), "---\ndescription: Installed copy.\n---\n");
	const catalog = routingUnits(root, [installed]).find((unit) => unit.heading === "agent routing");
	check(catalog?.options?.scout === "Explore code.", "installed agents join the routing catalog");
	check(catalog?.options?.a === "Review code.", "the target's own agent overrides an installed one");
	check(catalog?.excerpt === routing?.excerpt, "catalog record id is unchanged by installed agents");
}
{
	writeFileSync(join(root, "agents", "folded.md"), "---\ndescription: >\n  Folded across\n  two lines.\nmodel: x\n---\n");
	mkdirSync(join(root, "skills", "own"), { recursive: true });
	writeFileSync(join(root, "skills", "own", "SKILL.md"), "---\ndescription: Own skill.\n---\n");
	const [agents, skills] = routingUnits(root, [], { hosted: "Installed skill.", own: "Installed copy." });
	check(agents.options?.folded === "Folded across two lines.", "a YAML block-scalar description is read whole");
	check(skills.options?.hosted === "Installed skill.", "installed skills join the routing catalog");
	check(skills.options?.own === "Own skill.", "the target's own skill overrides an installed one");
	rmSync(join(root, "skills"), { recursive: true });
	rmSync(join(root, "agents", "folded.md"));
}

const backend: DecisionBackend = { name: "fake", limits: { maxStateTokens: 32_000, maxOptions: 255, maxLevels: 10 }, usdPerInputToken: 0, ask: async () => ({ answers: {}, ms: 0, inputTokens: 0 }) };
const CHURN = 4;
const records = buildRecords(units, () => CHURN);
const branch = units.find((unit) => unit.class === "harness branch")!;
const [merged] = buildRecords([branch, { ...branch, location: "extensions/other.ts:2" }], () => CHURN);
check(merged.locations.length === 2 && merged.churn === CHURN, "identical excerpts in two files merge into one record; churn lands on the record");
const [exactCheck, prefixCheck, errorCheck, wordSearch] = buildRecords([
	{ ...branch, excerpt: 'if (typeof content === "string") return content;' },
	{ ...branch, excerpt: 'if text.startswith("Thought:"):' },
	{ ...branch, excerpt: 'if (err?.message?.includes("timeout")) {' },
	{ ...branch, excerpt: "if (/refund|money back/i.test(text)) {" },
]);
check([exactCheck, prefixCheck, errorCheck].every((record) => record.gates["judges text"].status === "fail") && wordSearch.gates["judges text"].status === "pass", "typeof, prefix and error-message checks fail the judges-text gate; a case-insensitive word search passes it");
check(!branchesOnAnswer(`const response = await ${"llm({ prompt: p })"};\nif (response.choices.length === 0) throw new Error();`, "llm({ prompt: p })"), "an empty-response length check is not a branch on the answer");
check(branchesOnAnswer(`n = ${"llm({ prompt: p })"};\nif n == 0:\n    a()\nelif n == 1:\n    b()`, "llm({ prompt: p })"), "two distinct digits the answer is compared with form a numeric scale");
check(branchesOnAnswer(`response = llm.invoke(prompt)\nnumbers = re.findall(r"[0-3]", response.text)\nsituation = int(numbers[-1])\nkinds = {0: "none", 1: "main", 2: "adjacent"}\nreturn kinds.get(situation, "main")`, "llm.invoke(prompt)"), "an answer parsed from a call argument and used as a key of an int-keyed dict is a branch");
const triageRecord = records.find((record) => record.locations[0].startsWith("triage.ts"))!;
const routingRecord = records.find((record) => record.heading === "agent routing")!;
check(Object.keys(triageRecord.gates)[0] === "skip turn" && gateStatus(triageRecord) === "pass", "skip turn is the first gate; an LLM call whose answer the code branches on passes it, with the fallback accepted by default");
const triageUnit = units.find((unit) => unit.location.startsWith("triage.ts"))!;
const [unbranched] = buildRecords([{ ...triageUnit, branchesOnAnswer: false }]);
check(unbranched.gates["skip turn"].status === "unknown", "an LLM call whose answer drives no branch leaves skip turn undecided");
const sameCall = buildRecords([triageUnit, { ...triageUnit, location: "other.ts:9", branchesOnAnswer: false }]);
check(sameCall.length === 2 && sameCall[0].gates["skip turn"].status === "pass" && sameCall[1].gates["skip turn"].status === "unknown", "two call sites with the same first line stay apart when only one branches on its answer");
const otherFunction = buildRecords([triageUnit, { ...triageUnit, location: "other.ts:9", heading: "function other() {" }]);
check(otherFunction.length === 2, "call sites with the same first line in different functions stay apart");
const [guard] = buildRecords([{ ...triageUnit, location: "lib/promptInjectionGuard.ts:1" }]);
check(gateStatus(guard) === "fail" && guard.gates.security.status === "fail", "a security term in the path fails the record even when skip turn passes");
check(routingRecord.gates["skip turn"].status === "unknown" && merged.gates["skip turn"].status === "unknown", "a routing pick or a code branch leaves skip turn undecided");
check(gateStatus(rank(records)[0]) === "pass" && rank(records)[0].class === "llm closed choice", "an LLM call that passes its gates ranks first");

const next = buildRecords(units);
triageRecord.fallback.accepted = false;
routingRecord.overrides = { "skip turn": "fail" };
carryForward(next, records);
const carried = next.find((record) => record.id === triageRecord.id);
check(carried?.fallback.accepted === false && gateStatus(carried) === "unknown", "a human-rejected fallback carries forward by id and keeps the gate unknown");
check(gateStatus(next.find((record) => record.id === routingRecord.id)!) === "fail", "a human skip-turn override carries forward and rejects the record");
const renamed = buildRecords(units).map((record) => ({ ...record, id: `renamed-${record.id}` }));
carryForward(renamed, records);
check(gateStatus(renamed.find((record) => record.locations[0] === triageRecord.locations[0])!) === "unknown", "human fields carry forward by location and excerpt when the id changed");
const renamedTriage = renamed.find((record) => record.locations[0] === triageRecord.locations[0])!;
const split = [{ ...renamedTriage, id: "split-a", overrides: {} }, { ...renamedTriage, id: "split-b", overrides: {}, locations: [triageRecord.locations[0], "other.ts:9"] }];
carryForward(split, [{ ...triageRecord, overrides: { "skip turn": "fail" } }]);
check(split.every((record) => !Object.keys(record.overrides).length), "an override does not carry when the previous record matches more than one new record");
{
	const catalogRecord = (labels: Record<string, string>) => ({ ...routingRecord, overrides: { "skip turn": "pass" as const }, question: { kind: "choice" as const, instructions: "pick", labels, input: "text", reference: "logs" } });
	const fresh = [catalogRecord({ a: "", scout: "" })];
	carryForward(fresh, [{ ...catalogRecord({ a: "" }), fallback: { proposal: "x", accepted: true } }]);
	check(fresh[0].question.labels?.scout !== undefined && fresh[0].fallback.accepted, "fresh catalog labels survive carry-forward; human fields still carry");
	const pilotBackend: DecisionBackend = { ...backend, ask: async () => ({ answers: { decision: { label: "a", confidence: 0.9 } }, ms: 1, inputTokens: 1 }) };
	const undecided = { ...fresh[0], overrides: {} };
	applyGates(undecided);
	const refusal = await runPilot(undecided, [], pilotBackend).then(() => "", String);
	check(refusal.includes("skip turn"), "pilot refuses a record whose skip-turn gate is undecided");
	const outcome = await runPilot(fresh[0], [{ input: "x", logged: "a" }, { input: "y", logged: "uninstalled" }, { input: " ", logged: "a" }], pilotBackend);
	check(typeof outcome.result === "object" && outcome.result.outsideLabels === 1, "pilot drops samples whose logged pick is outside the labels");
	check(typeof outcome.result === "object" && outcome.result.emptyInputs === 1 && outcome.result.samples === 1, "pilot drops samples with an empty input");
	const mostlySure: DecisionBackend = { ...backend, ask: async (state) => ({ answers: { decision: { label: "a", confidence: state.input === "unsure" ? 0.1 : 0.9 } }, ms: 1, inputTokens: 1 }) };
	const sureSamples = ["p", "q", "r", "s"].map((input) => ({ input, human: "a" }));
	const unscored = await runPilot(fresh[0], [...sureSamples, { input: "unsure", human: "a" }], mostlySure);
	const scored = await runPilot(fresh[0], [...sureSamples, { input: "unsure", human: "a", fallbackAnswer: "a" }], mostlySure);
	const [blind, known] = [unscored, scored].map((outcome) => (typeof outcome.result === "object" ? outcome.result : {}));
	check(blind.agreement === null && blind.unscoredFallbacks === 1 && blind.maxAgreement === 1 && blind.passed === false, "a fallback with no logged or fallback answer leaves agreement unmeasured and blocks a pass");
	check(known.agreement === 1 && known.passed === true, "the same pilot passes once the fallback answer is known");
}

// --- proposals and pick snippets ----------------------------------------------
{
	const classify = records.find((record) => record.locations[0].startsWith("classify.py"))!;
	check(classify.question.instructions.includes("Answer yes or no") && classify.question.proposed?.includes("instructions"), "an LLM call proposes its prompt from the code");
	check(!humanEdited(classify), "an unaccepted proposal is not a human edit");
	const stale = { ...classify, question: { ...classify.question, instructions: "old proposal" } };
	const refreshed = buildRecords(units, () => CHURN);
	carryForward(refreshed, [stale]);
	check(refreshed.find((record) => record.id === classify.id)!.question.instructions === classify.question.instructions, "an unaccepted proposal follows fresh extraction");
	const accepted = { ...classify, question: { ...classify.question, instructions: "Reply yes or no", proposed: [] } };
	const kept = buildRecords(units, () => CHURN);
	carryForward(kept, [accepted]);
	check(kept.find((record) => record.id === classify.id)!.question.instructions === "Reply yes or no" && humanEdited(accepted), "a human-written prompt carries forward and counts as an edit");
	check(attachPicks([], [{ kind: "decision:x", choice: "a" }]).length === 0, "decision picks do not become routing catalogs");
	check(pickSnippet(classify).includes(`"kind": "decision:${classify.id}"`), "a Python call site logs its pick under the decision kind");
	check(pickSnippet(triageRecord).includes(`kind: "decision:${triageRecord.id}"`), "a TypeScript call site logs its pick under the decision kind");
	let refused = false;
	try {
		pickSnippet({ ...classify, locations: ["notes.md:1"] });
	} catch {
		refused = true;
	}
	check(refused, "a file type without a logger gets no snippet");
}

// --- benchmark pass bars ------------------------------------------------------
function fullMatrix(cases: BenchCase[], make: (decider: RunResult["decider"], i: number, rep: number) => RunResult): RunResult[] {
	return cases.flatMap((_, i) => [1, 2, 3, 4, 5].flatMap((rep) => [make("model", i, rep), make("current", i, rep)]));
}
{
	const cases: BenchCase[] = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, split: i < 3 ? "pilot" : "holdout", input: "", reference: "a", referenceSource: "blind human" }));
	const results = fullMatrix(cases, (decider, i, rep) => ({ case: `c${i}`, decider, rep, label: decider === "model" && i === 3 ? "b" : "a", fallback: false, ms: 100, usd: decider === "model" ? 0.00001 : 0.001 }));
	const llm = scoreBench({ class: "llm closed choice", budgetMs: 2_000 }, cases, results);
	check(llm.table.model.pilot.accuracy === 1, "pilot split scored separately");
	check(!llm.checks.accuracy && !llm.checks.passed, "holdout accuracy drop over 2 points fails");
	const rule = scoreBench({ class: "rule pretending to judge", budgetMs: 2_000 }, cases, results);
	check(!("cost" in rule.checks), "code deciders skip the cost bar");
	const throws = (results: RunResult[]) => {
		try {
			scoreBench({ class: "llm closed choice", budgetMs: 2_000 }, cases, results);
			return false;
		} catch {
			return true;
		}
	};
	check(throws([]), "empty results are rejected, not scored as a pass");
	check(throws(results.slice(1)), "a missing rep is rejected");
	check(throws([...results, results[0]]), "a duplicate cell is rejected");
}
{
	const cases: BenchCase[] = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, split: i < 3 ? "pilot" : "holdout", input: "", reference: "a", referenceSource: "blind human" }));
	const timed = (modelMs: number) => fullMatrix(cases, (decider, i, rep) => ({ case: `r${i}`, decider, rep, label: "a", fallback: false, ms: decider === "model" ? modelMs : 100, usd: 0 }));
	const relative = { class: "llm closed choice" as const, latency: "relative" as const };
	const faster = scoreBench(relative, cases, timed(50));
	check(faster.checks.passed && faster.latencyBar.includes("current decider"), "relative latency bar passes when model p95 is at or below current p95, and names the bar");
	const slower = scoreBench(relative, cases, timed(200));
	check(!slower.checks.latency && !slower.checks.passed, "relative latency bar fails when model p95 is above current p95");
	check(scoreBench({ class: "llm closed choice" as const, budgetMs: 2_000 }, cases, timed(200)).checks.latency, "absent latency field keeps the absolute budget");
	const rejection = (contract: object) => {
		try {
			scoreBench(contract as never, cases, timed(50));
			return "";
		} catch (error) {
			return String(error);
		}
	};
	check(rejection({ ...relative, budgetMs: 2_000 }).includes("delete budgetMs"), "a contract with both budgetMs and the relative bar is rejected, so the ignored budget cannot mislead");
	check(rejection({ class: "llm closed choice" }).includes("needs budgetMs"), "a contract with neither latency bar is rejected");
	const typo = JSON.parse('{"class":"llm closed choice","budgetMs":2000,"latency":"Relative"}');
	let typoRejected = false;
	try {
		scoreBench(typo, cases, timed(50));
	} catch {
		typoRejected = true;
	}
	check(typoRejected, "an unknown latency value is rejected, not scored against the budget");
}

// --- generated bench directory, end to end ------------------------------------
{
	const benchDir = join(root, "bench", "x");
	const cases: BenchCase[] = Array.from({ length: PILOT_CASES + HOLDOUT_CASES }, (_, i) => ({ id: `k${i}`, split: i < PILOT_CASES ? "pilot" : "holdout", input: `case ${i}`, reference: "a", referenceSource: "blind human" }));
	const record = { ...buildRecords(units)[0], class: "llm closed choice" as const, pilot: { passed: true }, question: { kind: "choice" as const, instructions: "pick", labels: { a: "", b: "" }, input: "text", reference: "human" } };
	writeBench(record, cases, benchDir);
	const contractPath = join(benchDir, "contract.json");
	const contract = JSON.parse(readFileSync(contractPath, "utf8"));
	contract.currentDecider.command = `echo '{"label":"a","usd":0.001}'`;
	writeFileSync(contractPath, JSON.stringify(contract));
	const viaScript = spawnSync(join(benchDir, "run"), ["current", "k0", "1"], { encoding: "utf8" });
	check(JSON.parse(viaScript.stdout).label === "a" && JSON.parse(viaScript.stdout).rep === 1, "generated run script answers one cell");
	const fake: DecisionBackend = { ...backend, usdPerInputToken: 1e-8, ask: async () => ({ answers: { decision: { label: "a", confidence: 0.9 } }, ms: 150, inputTokens: 100 }) };
	const results: RunResult[] = [];
	for (const item of cases) for (let rep = 1; rep <= 5; rep++) for (const decider of ["model", "current"]) results.push(await runCase(benchDir, decider, item.id, rep, fake));
	const resultsPath = join(root, "results.jsonl");
	const score = (lines: RunResult[]) => {
		writeFileSync(resultsPath, lines.map((line) => JSON.stringify(line)).join("\n"));
		return spawnSync(join(benchDir, "score"), [resultsPath], { encoding: "utf8" });
	};
	check(score([]).status !== 0, "generated score script rejects an empty results file");
	check(score(results.slice(0, results.length / 2)).status !== 0, "generated score script rejects a partial matrix");
	const full = score(results);
	check(full.status === 0 && JSON.parse(full.stdout).checks.passed === true, "generated score script passes a complete matrix");
	const stdinLog = join(root, "current-stdin.jsonl");
	const leakCases = cases.map((item) => ({ ...item, referenceSource: item.split === "holdout" ? "blind agent" : item.referenceSource, fallbackAnswer: "b" }));
	writeBench(record, leakCases, benchDir);
	const leakContract = JSON.parse(readFileSync(contractPath, "utf8"));
	leakContract.currentDecider.command = `cat >> '${stdinLog}'; echo >> '${stdinLog}'; echo '{"label":"a","usd":0}'`;
	writeFileSync(contractPath, JSON.stringify(leakContract));
	const unsure: DecisionBackend = { ...backend, ask: async () => ({ answers: { decision: { label: "a", confidence: 0.1 } }, ms: 1, inputTokens: 1 }) };
	const fellBack = await runCase(benchDir, "model", "k40", 1, unsure);
	await runCase(benchDir, "current", "k40", 1, unsure);
	const seenInputs = readFileSync(stdinLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	check(fellBack.fallback && seenInputs.length === 2 && seenInputs.every((seen) => Object.keys(seen).sort().join() === "id,input"), "the current decider and the model's fallback see only id and input, never reference or fallbackAnswer");
	check(JSON.parse(score(results).stdout).holdoutReferenceSources.join() === "blind agent", "a blind-agent holdout is accepted and named in the score output");
	leakContract.fallbackDecider = { command: `echo '{"label":"b","usd":0}'` };
	writeFileSync(contractPath, JSON.stringify(leakContract));
	check((await runCase(benchDir, "model", "k40", 1, unsure)).label === "b", "a set fallbackDecider answers the model's fallback instead of the current decider");
	leakContract.action = { command: `sleep 0.2; echo '{"label":"a"}'` };
	writeFileSync(contractPath, JSON.stringify(leakContract));
	const acted = await runCase(benchDir, "model", "k0", 1, fake);
	check(!acted.fallback && acted.label === "a" && acted.ms >= 350, "a confident model answer adds the action's time to its own");
	leakContract.action = { command: `echo '{}'` };
	writeFileSync(contractPath, JSON.stringify(leakContract));
	check((await runCase(benchDir, "model", "k0", 1, fake)).label === null, "an action that reports no resulting state scores as no label, not as Jev's label");
	const actionStdin = join(root, "action-stdin.json");
	leakContract.action = { command: `cat > '${actionStdin}'; echo '{"label":"a"}'` };
	writeFileSync(contractPath, JSON.stringify(leakContract));
	await runCase(benchDir, "model", "k0", 1, fake);
	check(Object.keys(JSON.parse(readFileSync(actionStdin, "utf8"))).sort().join() === "id,input,label", "the action sees only id, input and label, never reference or fallbackAnswer");
	writeFileSync(contractPath, JSON.stringify({ ...leakContract, latency: "relative" }));
	const loadError = await runCase(benchDir, "model", "k0", 1, fake).then(() => "", (error) => String(error));
	check(loadError.includes("delete budgetMs"), "run rejects a bad latency contract on its first cell, before any model call");
}
{
	const target = mkdtempSync(join(tmpdir(), "crossroads-verdicts-"));
	const [edited, untouched] = buildRecords(units, () => CHURN);
	writeVerdicts(target, [{ ...edited, overrides: { "skip turn": "fail" } }, untouched]);
	const fresh = buildRecords(units, () => CHURN);
	carryForward(fresh, readVerdicts(target));
	check(fresh.find((record) => record.id === edited.id)!.overrides["skip turn"] === "fail", "an override in the verdicts file survives a fresh survey with no .scratch");
	writeVerdicts(target, [untouched]);
	check(readVerdicts(target).some((record) => record.id === edited.id), "a verdict whose record is absent from a run is kept");
	writeVerdicts(target, [{ ...edited, overrides: { "skip turn": "fail" }, occurrences: { count: 1, samples: [{ kind: "skill", choice: "x", input: "private request", session: "s1", callId: "c1" }] } }]);
	check(!readFileSync(join(target, VERDICTS_FILE), "utf8").includes("private request") && readVerdicts(target)[0].overrides["skip turn"] === "fail", "the verdicts file keeps the override but drops transcript samples");
	rmSync(target, { recursive: true, force: true });
}
{
	const rewriteRoot = mkdtempSync(join(tmpdir(), "crossroads-rewrite-"));
	const python = "def decide(client, text):\n    answer = client.chat(messages=[text]).strip()\n    if answer == \"refund\":\n        return \"R\"\n    elif answer in (\"escalate\", \"urgent\"):\n        return \"E\"\n    elif answer != \"keep\":\n        return \"X\"\n    else:\n        return \"K\"\n";
	const typescript = "const z = { enum: (labels: string[]) => labels };\nexport function decide(client: { chat: (request: { messages: string[]; schema: string[] }) => string }, text: string): string {\n\tconst Decision = z.enum([\"refund\", \"escalate\"]);\n\tconst answer = client.chat({ messages: [text], schema: Decision }).trim();\n\tif (answer === \"refund\") {\n\t\treturn \"R\";\n\t} else if (answer === \"escalate\") {\n\t\treturn \"E\";\n\t}\n\treturn \"K\";\n}\n";
	writeFileSync(join(rewriteRoot, "decide.py"), python);
	writeFileSync(join(rewriteRoot, "decide.ts"), typescript);
	writeFileSync(join(rewriteRoot, "split.py"), "def split(client, text):\n    answer = client.chat(messages=[text])\n    if answer == \"a\":\n        log()\n    if answer == \"b\":\n        return 2\n");
	writeFileSync(join(rewriteRoot, "scale.py"), "def decide(client, text):\n    answer = int(client.chat(messages=[text]))\n    to_kind = {\n        0: \"none\",\n        1: \"some\",\n    }\n    kind = to_kind.get(\n        answer, \"none\"\n    )\n    return kind\n");
	const answers = ["refund", "escalate", "urgent", "keep", "something else", " refund "];
	const outputs = (file: string, runner: string[]) => spawnSync(runner[0], [...runner.slice(1), file, JSON.stringify(answers)], { encoding: "utf8" }).stdout.trim();
	const pythonRunner = ["python3", "-c", "import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location('m', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\nclass Client:\n    def __init__(self, answer): self.answer = answer\n    def chat(self, messages): return self.answer\nprint([m.decide(Client(a), 'x') for a in json.loads(sys.argv[2])])"];
	// The module path is a command-line argument, so the runner has to import it dynamically.
	const tsRunner = ["bun", "-e", "const { decide } = await import(process.argv[1]); console.log(JSON.stringify(JSON.parse(process.argv[2]).map((a: string) => decide({ chat: () => a }, 'x'))))"];
	for (const [file, runner] of [["decide.py", pythonRunner], ["decide.ts", tsRunner]] as const) {
		const site = callSiteAt(rewriteRoot, `${file}:${file.endsWith(".py") ? 2 : 4}`)!;
		const chain = labelChain(site.scope, site.branches, file.endsWith(".py"));
		const original = join(rewriteRoot, file);
		const rewritten = join(rewriteRoot, `rewritten-${file}`);
		writeFileSync(rewritten, readFileSync(original, "utf8").replace(site.scope, typeof chain === "string" ? "" : chain.scope));
		const before = outputs(original, runner);
		check(typeof chain !== "string" && before.length > 0 && outputs(rewritten, runner) === before, `the ${file} label rewrite sends every answer, the fall-through included, to the branch it reached before`);
	}
	const split = callSiteAt(rewriteRoot, "split.py:2")!;
	check(typeof labelChain(split.scope, split.branches, true) === "string", "separate ifs on the answer get no rewrite: both can run, one label could not");
	const scale = callSiteAt(rewriteRoot, "scale.py:2")!;
	const scaleChain = labelChain(scale.scope, scale.branches, true, (indent, value) => [`${indent}picked.append(${value})`]);
	check(typeof scaleChain !== "string" && scaleChain.labels.join() === "0,1,other", "an int-keyed dict lookup on the answer gets its keys as labels");
	const scaleOriginal = readFileSync(join(rewriteRoot, "scale.py"), "utf8");
	writeFileSync(join(rewriteRoot, "rewritten-scale.py"), "picked = []\n" + scaleOriginal.replace(scale.scope, typeof scaleChain === "string" ? "" : scaleChain.scope));
	const scaleRunner = (file: string) => spawnSync("python3", ["-c", "import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location('m', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\nclass Client:\n    def __init__(self, answer): self.answer = answer\n    def chat(self, messages): return self.answer\nprint(json.dumps([[m.decide(Client(a), 'x') for a in ['0', '1', '2']], getattr(m, 'picked', None)]))", join(rewriteRoot, file)], { encoding: "utf8" }).stdout.trim();
	const [scaleBefore] = JSON.parse(scaleRunner("scale.py") || "[[]]");
	const [scaleAfter, scalePicks] = JSON.parse(scaleRunner("rewritten-scale.py") || "[[], []]");
	check(scaleBefore.length === 3 && JSON.stringify(scaleAfter) === JSON.stringify(scaleBefore) && typeof scaleChain !== "string" && JSON.stringify(scalePicks) === JSON.stringify(scaleChain.labels), "the dict rewrite returns what it did for mapped and unmapped keys, and logs exactly its labels, an unmapped key as other");
	check(codeUnits(rewriteRoot).filter((unit) => unit.rewritable && !unit.location.startsWith("rewritten-")).map((unit) => unit.location).sort().join() === "decide.py:2,decide.ts:4,scale.py:2", "the survey marks one-chain and dict-lookup call sites as rewritable");
	check(positionalArgumentNames("llm.invoke(\n    request,\n    context=GenerationContext(flow=FLOW),\n)")[0] === "request", "the pick input is the positional argument, not a keyword name the call site does not hold");
	check(positionalArgumentNames("client.chat({ messages: [text], model: MODEL.name })")[0] === "text", "an object argument logs the first variable it reads, not a key or a property");
	const picksPath = join(rewriteRoot, "picks.jsonl");
	const snippet = pickSnippet({ ...buildRecords(codeUnits(rewriteRoot), () => 0).find((record) => record.locations[0] === "scale.py:2")! }).replace("<CHOICE>", "'1'").replace("<INPUT>", "Request()");
	spawnSync("python3", ["-c", `class Request:\n    pass\n${snippet}`], { env: { ...process.env, CROSSROADS_PICKS: picksPath } });
	check(readFileSync(picksPath, "utf8").split("\n").filter(Boolean).length === 1, "a pick whose input is not JSON-serialisable is still written");
	rmSync(rewriteRoot, { recursive: true, force: true });
}

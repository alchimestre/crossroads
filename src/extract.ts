import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { labelChain } from "./rewrite.ts";

export type Source = "prompt text" | "harness code" | "session" | "other repo";
export type CrossroadsClass = "llm closed choice" | "prompt instruction" | "harness branch" | "rule pretending to judge";

export type Unit = {
	source: Source;
	class: CrossroadsClass;
	location: string;
	heading: string;
	excerpt: string; // identity text: what a human would recognise as the decision point
	options?: Record<string, string>;
	occurrences?: Occurrences;
	endLine?: number; // code units: last line of the matched statement
	branchesOnAnswer?: boolean;
	proposal?: Proposal;
	rewritable?: boolean;
};

export type Occurrences = { count: number; samples: Pick[] };
export type Pick = { kind: string; choice: string; input?: string; session?: string; callId?: string };

export type Proposal = Partial<Record<"instructions" | "input", string>>;

const IGNORED = /(^|\/)(node_modules|\.git|\.scratch|dist|build|vendor|forks)\//;
const TEST_FILE = /\/(tests?|__tests__|spec|fixtures)\/|\.(test|spec)\.[jt]sx?$|\/test_[^/]*\.py$|_test\.py$|\/conftest\.py$/;
const MIN_CONDITION_ITEMS = 2;
const SAMPLES_PER_KIND = 5;
const MIN_SCALE_VALUES = 2;
const MIN_PROMPT_WORDS = 3;
export const DECISION_PICK_PREFIX = "decision:";

export function listFiles(root: string, pattern: string): string[] {
	return globSync(pattern, { cwd: root }).filter((path) => !IGNORED.test(`/${path}`)).sort();
}

export function description(markdown: string): string | undefined {
	const match = markdown.match(/^description:[ \t]*(.*)$((?:\n[ \t]+\S.*)*)/m);
	if (!match) return undefined;
	const blockIndicator = /^[>|][-+]?\s*$/;
	const text = (match[1].replace(blockIndicator, "") + match[2]).replace(/\s+/g, " ").trim();
	return text.replace(/^["']|["']$/g, "") || undefined;
}

// installedAgentDirs: agent definition dirs outside the target, lowest precedence first; installedSkills: name → description.
// The target's own agents and skills win over installed ones.
export function routingUnits(root: string, installedAgentDirs: string[] = [], installedSkills: Record<string, string> = {}): Unit[] {
	const catalogs: Array<[string, string, (path: string) => string, Record<string, string>]> = [
		["agent", "**/agents/*.md", (path) => basename(path, ".md"), {}],
		["skill", "**/SKILL.md", (path) => basename(dirname(path)), installedSkills],
	];
	const units: Unit[] = [];
	for (const [kind, pattern, nameOf, installed] of catalogs) {
		const options: Record<string, string> = { ...installed };
		const sources = kind === "agent" ? [...installedAgentDirs.map((dir) => [dir, "*.md"]), [root, pattern]] : [[root, pattern]];
		for (const [dir, glob] of sources) {
			for (const path of listFiles(dir, glob)) {
				const text = description(readFileSync(join(dir, path), "utf8"));
				if (text) options[nameOf(path)] = text;
			}
		}
		if (Object.keys(options).length < MIN_CONDITION_ITEMS) continue;
		units.push(catalogUnit(kind, pattern, options));
	}
	return units;
}

export function catalogUnit(kind: string, location: string, options: Record<string, string>): Unit {
	return {
		source: location === "session" ? "session" : "prompt text",
		class: "llm closed choice",
		location,
		heading: `${kind} routing`,
		excerpt: `Choose which ${kind} handles the request.`,
		options,
	};
}

// Transcript picks attach to the routing catalog of the same kind; a kind without a catalog gets its own unit.
export function attachPicks(units: Unit[], picks: Pick[]): Unit[] {
	const byKind = Map.groupBy(picks, (pick) => pick.kind);
	const extra: Unit[] = [];
	for (const [kind, group] of byKind) {
		if (kind.startsWith(DECISION_PICK_PREFIX)) continue;
		const occurrences = { count: group.length, samples: group.slice(0, SAMPLES_PER_KIND) };
		const catalog = units.find((unit) => unit.heading === `${kind} routing`);
		if (catalog) {
			catalog.occurrences = occurrences;
			continue;
		}
		const seen = Object.fromEntries([...new Set(group.map((pick) => pick.choice))].map((choice) => [choice, choice]));
		extra.push({ ...catalogUnit(kind, "session", seen), occurrences });
	}
	return [...units, ...extra];
}

const TEXT_SUBJECT = /\b\w*(prompt|message|assignment|instruction|request|task|text|content|body|title|description|comment|query)s?\b/i;
const JUDGING_TEST = /\.test\(|re\.(search|match|fullmatch)\(|\.match\(|\.includes\(|\bin\s+[A-Z_]{2,}|\bin\s*[[({]|[=!]==?\s*["'`]|\.startsWith\(|\.endswith\(|\.startswith\(|\.lower\(\)|\.toLowerCase\(\)/;
const CLOSED_ANSWER = /response_format|json_schema|z\.enum|Literal\[|generateObject|tool_choice|yes or no|one of:|respond with only|classify|[=!]==?\s*["'](yes|no|true|false)["']/i;
const PROMPT_ARGUMENT = /\b(messages|prompt|system)\s*[:=]|^[\w.]+\.a?invoke\(\s*(?:messages|prompt|\w*[Rr]equest)\b/;
const HARNESS_PATH = /^(extensions|hooks)\//;
const STRING_FORMAT = /^[^(]*\.format\(/;

const LANGUAGES = [
	{ name: "TypeScript", glob: "**/*.{ts,tsx,mts,cts,js,mjs}", branch: ["if_statement", "ternary_expression", "switch_statement"], call: "call_expression", fn: ["function_declaration", "arrow_function", "method_definition", "function_expression"] },
	{ name: "Python", glob: "**/*.py", branch: ["if_statement", "conditional_expression", "match_statement"], call: "call", fn: ["function_definition"] },
];

type Match = { ruleId: string; text: string; file: string; range: { start: { line: number }; end: { line: number } } };

export function codeUnits(root: string, graph?: CallGraph): Unit[] {
	return LANGUAGES.flatMap((language) => {
		const files = listFiles(root, language.glob).filter((path) => !TEST_FILE.test(`/${path}`));
		if (!files.length) return [];
		const matches = astMatches(root, language, files);
		const direct = llmCallUnits(root, matches);
		const viaWrappers = graph ? wrapperCallerUnits(root, matches, graph).filter((unit) => !direct.some((known) => known.location === unit.location)) : [];
		return [...branchUnits(matches), ...direct, ...viaWrappers];
	});
}

function astMatches(root: string, language: (typeof LANGUAGES)[number], files: string[]): Match[] {
	const kinds = (ids: string[]) => `{any: [${ids.map((id) => `{kind: ${id}}`).join(", ")}]}`;
	const rules = [
		`id: branch\nlanguage: ${language.name}\nrule: ${kinds(language.branch)}`,
		`id: call\nlanguage: ${language.name}\nrule: {kind: ${language.call}}`,
		`id: fn\nlanguage: ${language.name}\nrule: ${kinds(language.fn)}`,
	].join("\n---\n");
	const result = spawnSync("ast-grep", ["scan", "--inline-rules", rules, "--json=stream", ...files], { cwd: root, encoding: "utf8", maxBuffer: 1 << 30 });
	if (result.error) throw new Error(`ast-grep unavailable: ${result.error.message} (brew install ast-grep)`);
	return result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Match);
}

function enclosing(matches: Match[], target: Match): Match | undefined {
	const inside = (fn: Match) => fn.file === target.file && fn.range.start.line <= target.range.start.line && fn.range.end.line >= target.range.end.line;
	return matches.filter((m) => m.ruleId === "fn" && inside(m)).sort((a, b) => a.text.length - b.text.length)[0];
}

const STRING_LITERAL = /(["'`])(?:\\.|(?!\1).)*\1/g;

function branchUnits(matches: Match[]): Unit[] {
	return matches
		.filter((m) => m.ruleId === "branch")
		.filter((m) => {
			const condition = m.text.split("\n")[0];
			const code = condition.replace(STRING_LITERAL, '""');
			return TEXT_SUBJECT.test(code) && JUDGING_TEST.test(condition);
		})
		.map((m) => {
			const harness = HARNESS_PATH.test(m.file);
			return codeUnit(matches, m, harness ? "harness code" : "other repo", harness ? "harness branch" : "rule pretending to judge");
		});
}

function llmCallUnits(root: string, matches: Match[]): Unit[] {
	return matches
		.filter(isLlmCall)
		.filter((m) => CLOSED_ANSWER.test(scopeText(matches, m)) || branchesOnAnswer(scopeText(matches, m), m.text))
		.filter((m, index, calls) => !calls.some((outer, j) => j !== index && outer.file === m.file && outer.text.length > m.text.length && outer.text.includes(m.text)))
		.map((m) => llmCallUnit(root, matches, m));
}

function isLlmCall(m: Match): boolean {
	return m.ruleId === "call" && !STRING_FORMAT.test(m.text) && PROMPT_ARGUMENT.test(m.text.replace(QUOTED, '""'));
}

export type CallGraph = { nodes: Array<{ id: string; label: string; source_file?: string; source_location?: string }>; links: Array<{ source: string; target: string; relation: string }> };
const CALLER_DEPTH = 3;

// Calls a house wrapper makes to an LLM are found by walking a graphify call graph up from each LLM call's function;
// a caller's call to the wrapper becomes a unit only when the caller branches on its answer.
// shortcut: trusts graphify's `calls` edges, which miss calls in files it failed to parse; the survey summary counts those files.
export function wrapperCallerUnits(root: string, matches: Match[], graph: CallGraph): Unit[] {
	const nodeOf = (fn: Match) => graph.nodes.find((node) => node.source_file === fn.file && Number(node.source_location?.slice(1)) === fn.range.start.line + 1);
	const callersOf = new Map<string, string[]>();
	const callable = new Set(graph.nodes.filter((node) => node.label.endsWith("()")).map((node) => node.id));
	for (const link of graph.links.filter((edge) => edge.relation === "calls" && callable.has(edge.source) && callable.has(edge.target))) callersOf.set(link.target, [...(callersOf.get(link.target) ?? []), link.source]);
	const llmFns = llmFunctions(matches);
	const seeds = llmFns.map((fn) => nodeOf(fn)?.id ?? "").filter(Boolean);
	if (llmFns.length && !seeds.length) console.error("call graph matches no LLM-call function: it was built at a different root than the target; wrapper callers are not followed. Rebuild it from the target root.");
	const seen = new Set(seeds);
	const units: Unit[] = [];
	let frontier = [...seen];
	for (let depth = 1; depth <= CALLER_DEPTH; depth++) {
		const next = frontier.flatMap((callee) => (callersOf.get(callee) ?? []).filter((caller) => !seen.has(caller)).map((caller) => ({ caller, callee })));
		for (const { caller } of next) seen.add(caller);
		units.push(...next.flatMap(({ caller, callee }) => callSiteUnits(root, matches, graph, caller, callee)));
		frontier = next.map(({ caller }) => caller);
	}
	return units;
}

function llmFunctions(matches: Match[]): Match[] {
	const functions = matches.filter(isLlmCall).map((m) => enclosing(matches, m));
	return [...new Set(functions)].filter((fn): fn is Match => fn !== undefined);
}

function callSiteUnits(root: string, matches: Match[], graph: CallGraph, callerId: string, calleeId: string): Unit[] {
	const caller = graph.nodes.find((node) => node.id === callerId);
	const callee = graph.nodes.find((node) => node.id === calleeId);
	const line = Number(caller?.source_location?.slice(1));
	const fn = matches.find((m) => m.ruleId === "fn" && m.file === caller?.source_file && m.range.start.line + 1 === line);
	if (!fn || !callee) return [];
	const name = callee.label.replace(/^\./, "").replace(/\(\)$/, "");
	const callsCallee = new RegExp(`(?:^|[\\w.])\\b${name}\\(`);
	return matches
		.filter((m) => m.ruleId === "call" && m.file === fn.file && m.range.start.line >= fn.range.start.line && m.range.end.line <= fn.range.end.line)
		.filter((m) => callsCallee.test(m.text.split("\n")[0]) && branchesOnAnswer(fn.text, m.text))
		.map((m) => llmCallUnit(root, matches, m));
}

function llmCallUnit(root: string, matches: Match[], m: Match): Unit {
	const unit = codeUnit(matches, m, HARNESS_PATH.test(m.file) ? "harness code" : "other repo", "llm closed choice");
	const scope = scopeText(matches, m);
	const branches = answerBranches(scope, m.text);
	const schema = schemaLabels(scope, m.text);
	const digits = branches.flatMap((branch) => branch.match(TRAILING_DIGIT)?.slice(1) ?? []);
	const labels = schema.length >= MIN_CONDITION_ITEMS ? schema : [...new Set([...constantLabels(root, m.file, branches), ...digits])];
	const hasLabels = labels.length >= MIN_CONDITION_ITEMS;
	unit.branchesOnAnswer = (hasLabels ? branches : branches.filter((branch) => !SENTINEL_COMPARISON.test(branch))).length > 0;
	if (hasLabels) unit.options = Object.fromEntries(labels.map((label) => [label, ""]));
	unit.proposal = { instructions: promptText(root, m.file, scope, m.text), input: argumentNames(m.text).join(", ") };
	unit.rewritable = unit.branchesOnAnswer && typeof labelChain(scope, branches, m.file.endsWith(".py")) !== "string";
	return unit;
}

function scopeText(matches: Match[], m: Match): string {
	return enclosing(matches, m)?.text ?? m.text;
}

const LABEL_SCHEMA = String.raw`z\.enum\(\s*\[([^\]]*)\]|Literal\[([^\]]*)\]|["']?enum["']?\s*[:=]\s*\[([^\]]*)\]`;
const NAMED_SCHEMA = new RegExp(String.raw`\b(\w+)\s*=\s*(?:${LABEL_SCHEMA})`, "g");
const QUOTED = /(["'`])((?:\\.|(?!\1).)*)\1/g;

// Labels come only from an enum schema the call receives: written inside the call, or bound to a name the call passes.
// shortcut: a name bound outside the enclosing function is missed, follow the identifier when that costs labels.
export function schemaLabels(scope: string, call: string): string[] {
	const inline = call.match(new RegExp(LABEL_SCHEMA));
	const passed = [...scope.matchAll(NAMED_SCHEMA)].find((named) => new RegExp(`\\b${named[1]}\\b`).test(call));
	const members = inline?.slice(1).find(Boolean) ?? passed?.slice(2).find(Boolean) ?? "";
	return [...members.matchAll(QUOTED)].map((quoted) => quoted[2]);
}

const KEYWORD_ARGUMENT = /\b(\w+)\s*[:=](?![=])/g;
const POSITIONAL_ARGUMENT = /[(,]\s*([A-Za-z_]\w*)\s*(?=[,)])/g;

// The names a call receives: keyword and object keys, and identifiers passed by position.
// shortcut: names only, not what each argument holds; an argument built from an expression is missed.
export function argumentNames(call: string): string[] {
	const text = call.replace(QUOTED, '""');
	const names = [...text.matchAll(KEYWORD_ARGUMENT), ...text.matchAll(POSITIONAL_ARGUMENT)].map((match) => match[1]);
	return [...new Set(names)];
}

// A keyword argument's name is a parameter of the callee, not a variable in scope; only names read as values can be logged.
// A positional variable comes first; else the first variable read inside an argument expression (`{ messages: [text] }` gives `text`).
export function positionalArgumentNames(call: string): string[] {
	const text = call.replace(QUOTED, '""');
	const positional = [...text.matchAll(POSITIONAL_ARGUMENT)].map((match) => match[1]);
	const argumentsText = text.slice(text.indexOf("(") + 1);
	const nested = [...argumentsText.matchAll(VALUE_NAME)].map((match) => match[1]).filter((name) => !NON_VALUE_WORDS[name]);
	return [...new Set([...positional, ...nested])];
}

const VALUE_NAME = /(?<![\w.$])([A-Za-z_]\w*)\b(?!\s*[:(=.\w])/g;
const NON_VALUE_WORDS: Record<string, true> = { true: true, false: true, null: true, undefined: true, None: true, True: true, False: true, await: true, new: true, this: true, self: true };

const CONSTANT_NAME = /\b[A-Z][A-Z0-9_]+\b/g;
const PYTHON_IMPORT = /^from\s+([\w.]+)\s+import\s+(\([^)]*\)|.*)$/gm;
const TRAILING_DIGIT = /(?<![\w.])([0-9])$/;

// Labels from the upper-case constants the code compares the answer with, read where their module defines them.
// shortcut: follows one Python `from x import NAME` by walking up from the file; TS imports and re-exports are missed, add them when they cost labels.
export function constantLabels(root: string, file: string, branches: string[]): string[] {
	const source = readFileSync(join(root, file), "utf8");
	const names = new Set(branches.flatMap((branch) => branch.match(CONSTANT_NAME) ?? []));
	return [...names].flatMap((name) => {
		const value = constantValue(root, file, source, name, constantDefinition) ?? "";
		return [...value.matchAll(QUOTED)].map((quoted) => quoted[2]);
	});
}

function constantDefinition(name: string): RegExp {
	return new RegExp(`^(?:export\\s+)?(?:const\\s+)?${name}\\s*(?::[^=\\n]+)?=\\s*([[({][^\\])}]*[\\])}]|["'][^"'\\n]*["'])`, "m");
}

function importedDefinition(root: string, file: string, source: string, name: string, definition: (name: string) => RegExp): RegExpMatchArray | null {
	const imported = [...source.matchAll(PYTHON_IMPORT)].find((line) => new RegExp(`\\b${name}\\b`).test(line[2]));
	if (!imported) return null;
	const modulePath = `${imported[1].replace(/^\.+/, "").replaceAll(".", "/")}.py`;
	for (let dir = dirname(file); ; dir = dirname(dir)) {
		const candidate = join(root, dir, modulePath);
		if (existsSync(candidate)) return readFileSync(candidate, "utf8").match(definition(name));
		if (dirname(dir) === dir) return null;
	}
}

function constantValue(root: string, file: string, source: string, name: string, definition: (name: string) => RegExp): string | undefined {
	const match = source.match(definition(name)) ?? importedDefinition(root, file, source, name, definition);
	return match?.slice(1).find((group) => group !== undefined);
}

function promptDefinition(name: string): RegExp {
	return new RegExp(`^(?:export\\s+)?(?:const\\s+)?${name}\\s*(?::[^=\\n]+)?=\\s*(?:"""([\\s\\S]*?)"""|'''([\\s\\S]*?)'''|\`([\\s\\S]*?)\`|"([^"\\n]*)"|'([^'\\n]*)')`, "m");
}

function isPrompt(text: string | undefined): text is string {
	return text !== undefined && text.trim().split(/\s+/).length >= MIN_PROMPT_WORDS;
}

// The instructions: the first string the call receives with at least MIN_PROMPT_WORDS words, a literal in the call or a constant the call or its function names.
// shortcut: a prompt built from a variable, template or concatenation is not proposed; write it by hand.
function promptText(root: string, file: string, scope: string, call: string): string | undefined {
	const source = readFileSync(join(root, file), "utf8");
	const literals = [...call.matchAll(QUOTED)].map((quoted) => quoted[2]);
	const constantNames = [...new Set([call, scope].flatMap((text) => text.match(CONSTANT_NAME) ?? []))];
	const constants = constantNames.map((name) => constantValue(root, file, source, name, promptDefinition));
	return [...literals, ...constants].find(isPrompt)?.replace(/\s+/g, " ").trim();
}

const ASSIGNED_NAME = /(?:(\w+)|\{\s*(\w+)[^}]*\})\s*(?::[^=\n]+)?=\s*(?:await\s+)?$/;
const ANSWER_PATH = String.raw`(?:\??\.\w+(?:\(\))?|\[[^\]\n]*\])*`;
const LITERAL = String.raw`(?:"[^"\n]*"|'[^'\n]*'|\`[^\`\n]*\`|(?:true|false|True|False)\b)`;
const RESPONSE_METADATA = /(?:\.|\[\s*["'])(?:stop_reason|stopReason|finish_reason|finishReason|status|status_code|statusCode|role|type|model|usage|length)\b/;
// shortcut: a whole-answer comparison with one non-yes/no literal is a sentinel on a call with no labels, upgrade when such a sentinel is a real decision.
const SENTINEL_COMPARISON = /^\w+\s*[=!]==?\s*(["'`])(?!(?:yes|no|y|n|true|false)\1)[^"'`\n]*\1$/i;

// A branch is a comparison of the answer with a literal, a membership test, or a switch/match on it; a truthiness or None check is not,
// nor is a test of response metadata such as stop_reason, which says how the call ended, not what it answered.
// shortcut: follows the variable the call is assigned to through calls that take the answer as an argument, inside the enclosing function; an answer returned raw or passed on is not seen, trace data flow when recall matters.
export function branchesOnAnswer(scope: string, call: string): boolean {
	return answerBranches(scope, call).length > 0;
}

export type CallSite = { file: string; scope: string; scopeLine: number; call: string; branches: string[] };

// Re-reads one surveyed call site, so a rewrite works from the same branches the survey counted.
export function callSiteAt(root: string, location: string): CallSite | undefined {
	const [file, line] = location.split(":");
	const language = LANGUAGES.find((candidate) => candidate.name === (file.endsWith(".py") ? "Python" : "TypeScript"))!;
	const matches = astMatches(root, language, [file]);
	const call = matches.find((m) => m.ruleId === "call" && m.range.start.line + 1 === Number(line) && branchesOnAnswer(scopeText(matches, m), m.text));
	if (!call) return undefined;
	const fn = enclosing(matches, call);
	const scope = fn?.text ?? call.text;
	return { file, scope, scopeLine: (fn ?? call).range.start.line + 1, call: call.text, branches: answerBranches(scope, call.text) };
}

function answerBranches(scope: string, call: string): string[] {
	const callStart = scope.indexOf(call);
	if (callStart === -1) return [];
	const assigned = scope.slice(0, callStart).match(ASSIGNED_NAME);
	const name = assigned?.[1] ?? assigned?.[2];
	if (!name) return [];
	const afterCall = scope.slice(callStart + call.length);
	const names = [name];
	for (let found = true; found; ) {
		const aliasOfAnswer = new RegExp(`\\b(\\w+)\\s*(?::[^=\\n]+)?=\\s*(?:[\\w.]+\\()*(?:[^\\n=()]*,\\s*)?\\b(?:${names.join("|")})\\b${ANSWER_PATH}\\)*\\s*;?\\s*$`, "gm");
		const fresh = [...afterCall.matchAll(aliasOfAnswer)].filter((alias) => !RESPONSE_METADATA.test(alias[0])).map((alias) => alias[1]).filter((alias) => !names.includes(alias));
		names.push(...fresh);
		found = fresh.length > 0;
	}
	const answer = `\\b(?:${names.join("|")})\\b${ANSWER_PATH}`;
	const literalBranch = new RegExp(`${answer}\\s*[=!]==?\\s*${LITERAL}|${answer}\\s+(?:not\\s+)?in\\s*(?:[[({]|[A-Z_]{2,})|\\b[A-Z_]{2,}\\s+(?:not\\s+)?in\\s+${answer}|\\b(?:switch|match)\\s*\\(?\\s*${answer}`, "g");
	const typeChecks = new RegExp(`\\btypeof\\s+$`);
	const literal = [...afterCall.matchAll(literalBranch)].filter((branch) => !typeChecks.test(afterCall.slice(0, branch.index))).map((branch) => branch[0]);
	const scale = [...afterCall.matchAll(new RegExp(`${answer}\\s*[=!]==?\\s*([0-9])(?![\\w.])`, "g"))];
	const numeric = new Set(scale.map((comparison) => comparison[1])).size >= MIN_SCALE_VALUES ? scale.map((comparison) => comparison[0]) : [];
	const mappings = [...afterCall.matchAll(new RegExp(`(\\w+)(?:\\.get\\(|\\[)\\s*${answer}`, "g"))].filter((mapping) => isIntKeyedMapping(scope, mapping[1])).map((mapping) => mapping[0]);
	return [...literal, ...numeric, ...mappings].filter((branch) => !RESPONSE_METADATA.test(branch));
}

const INT_KEY = /(?:^|[\s,{])[0-9]\s*:/g;

// Two or more integer keys in a dict this scope defines make a closed numeric scale the answer can index.
function isIntKeyedMapping(scope: string, name: string): boolean {
	const body = scope.match(new RegExp(`\\b${name}\\s*(?::[^=\\n]+)?=\\s*\\{([^}]*)\\}`))?.[1] ?? "";
	return (body.match(INT_KEY) ?? []).length >= MIN_SCALE_VALUES;
}

// Commits that changed the unit's lines, the creating commit included; null outside git, for lines git cannot trace,
// and for a file with uncommitted edits, whose working-tree line numbers no longer match HEAD.
export function lineChurn(root: string, unit: { location: string; endLine?: number }): number | null {
	const [, file, startLine] = unit.location.match(/^(.*):(\d+)$/) ?? [];
	if (!file || unit.endLine === undefined) return null;
	const clean = spawnSync("git", ["diff", "--quiet", "HEAD", "--", file], { cwd: root });
	if (clean.status !== 0) return null;
	const log = spawnSync("git", ["log", "--no-patch", "--format=%H", `-L${startLine},${unit.endLine}:${file}`], { cwd: root, encoding: "utf8" });
	return log.status === 0 ? log.stdout.split("\n").filter(Boolean).length : null;
}

function codeUnit(matches: Match[], m: Match, source: Source, unitClass: CrossroadsClass): Unit {
	const fn = enclosing(matches, m);
	return {
		source,
		class: unitClass,
		location: `${m.file}:${m.range.start.line + 1}`,
		endLine: m.range.end.line + 1,
		heading: fn?.text.split("\n")[0].trim() ?? relative(".", m.file),
		excerpt: m.text.split("\n")[0].trim(),
	};
}

export type GraphGaps = { syntaxErrors: number; noSymbols: number };
const SYNTAX_ERROR_FILES = /(\d+) file\(s\) had syntax errors/;
const NO_SYMBOL_FILES = /(\d+) code file\(s\) yielded no symbols/;

// Reads the warnings graphify prints on stderr: files it could not parse, and code files it extracted no symbols from.
export function parseGraphGaps(stderr: string): GraphGaps {
	return { syntaxErrors: Number(stderr.match(SYNTAX_ERROR_FILES)?.[1] ?? 0), noSymbols: Number(stderr.match(NO_SYMBOL_FILES)?.[1] ?? 0) };
}

// HEAD when the tree has no changes apart from the named outputs, tracked or untracked; undefined when dirty, outside git, or when git fails.
export function cleanCommit(root: string, outputs: string[]): string | undefined {
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
	const excluded = outputs.map((file) => `:(exclude)${file}`);
	const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", ".", ...excluded], { cwd: root, encoding: "utf8" });
	if (head.status !== 0 || status.status !== 0 || status.stdout !== "") return undefined;
	return head.stdout.trim();
}

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Question } from "./backend.ts";
import type { CrossroadsClass, Occurrences, Proposal, Source, Unit } from "./extract.ts";

export type GateStatus = "pass" | "fail" | "unknown";
export type Gate = { status: GateStatus; reason: string };

export type ProposedField = keyof Proposal;
export type Contract = Question & { input: string; reference: string; proposed?: ProposedField[] };

export type CandidateRecord = {
	id: string;
	source: Source;
	locations: string[];
	class: CrossroadsClass;
	heading: string;
	excerpt: string;
	question: Contract;
	gates: Record<string, Gate>;
	occurrences: Occurrences | null;
	churn?: number | null;
	branchesOnAnswer?: boolean;
	rewritable?: boolean;
	fallback: { proposal: string; accepted: boolean };
	overrides: Record<string, GateStatus>;
	pilot: string | Record<string, unknown>;
	benchmark: string | Record<string, unknown>;
};

export const DEFAULT_BUDGET_MS = 2_000;
const P95 = 0.95;
const MIN_LABELS = 2;
export const SKIP_TURN = "skip turn";
const CODE_SOURCES: Source[] = ["harness code", "other repo"];
const SECURITY_TERM = /inject|guard|auth(?!or)|permission|secur|sanitiz|moderat|credential|password|secret/i;
const TEXT_SEARCH = /\.test\(|re\.(search|match|fullmatch|findall)\(|\.match\(|\.includes\(|\bin\s+\w/;
const CASE_FOLDED = /\/[a-z]*i[a-z]*\.test\(|\.lower\(\)|\.toLowerCase\(\)|re\.I\b|re\.IGNORECASE/;
const WORDY_PATTERN = /(["'`/])[^"'`\n]*\b[A-Za-z]{3,}\b[^"'`\n]*\1/;
const ANCHORED_PATTERN = /\/\^|\$\/[a-z]*\.test\(/;
const PROGRAM_TEXT = /\b(?:err|error|lastError|exc|exception|e)\??\.message\b|\btypeof\b|\.startsWith\(|\.endsWith\(|\.startswith\(|\.endswith\(/;
const ERROR_FILE = /(?:^|\/)errors?\.\w+:/;
const JUDGES_TEXT = "judges text";
export const CLASS_ORDER: CrossroadsClass[] = ["llm closed choice", "prompt instruction", "harness branch", "rule pretending to judge"];
export const LLM_CLASSES: CrossroadsClass[] = ["llm closed choice", "prompt instruction"];
const PROPOSABLE: ProposedField[] = ["instructions", "input"];

export function normalise(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

export function recordId(source: Source, excerpt: string): string {
	return createHash("sha256").update(`${source}\n${normalise(excerpt)}`).digest("hex").slice(0, 12);
}

export function percentile95(values: number[]): number | undefined {
	if (!values.length) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(P95 * sorted.length) - 1)];
}

// Merges units with the same normalised excerpt in the same enclosing function. Call sites that differ on branching stay apart:
// merged, a call whose answer drives no branch would inherit the other's skip-turn pass.
export function buildRecords(units: Unit[], churnOf: (unit: Unit) => number | null = () => null): CandidateRecord[] {
	const records = new Map<string, CandidateRecord>();
	for (const unit of units) {
		const identity = `${unit.heading}\n${unit.excerpt}${unit.branchesOnAnswer ? "\nbranches on answer" : ""}`;
		const id = recordId(unit.source, identity);
		const existing = records.get(id);
		if (existing) {
			existing.locations.push(unit.location);
			continue;
		}
		records.set(id, newRecord(id, unit, churnOf(unit)));
	}
	return [...records.values()];
}

function newRecord(id: string, unit: Unit, churn: number | null): CandidateRecord {
	const record: CandidateRecord = {
		id,
		source: unit.source,
		locations: [unit.location],
		class: unit.class,
		heading: unit.heading,
		excerpt: unit.excerpt,
		question: proposeQuestion(unit),
		gates: {},
		occurrences: unit.occurrences ?? null,
		churn,
		branchesOnAnswer: unit.branchesOnAnswer,
		rewritable: unit.rewritable,
		fallback: { proposal: proposeFallback(unit.class), accepted: true },
		overrides: {},
		pilot: "not pilot-ready",
		benchmark: "not run",
	};
	applyGates(record);
	return record;
}

function proposeQuestion(unit: Unit): Contract {
	const reference = unit.occurrences ? "logged picks from transcripts" : "";
	if (unit.options && unit.heading.endsWith(" routing")) {
		const instructions = `Which ${unit.heading.replace(" routing", "")} should handle this request?`;
		return { kind: "choice", instructions, labels: unit.options, input: "the request or assignment text", reference };
	}
	const proposal = unit.proposal ?? {};
	return {
		kind: "choice",
		instructions: proposal.instructions ?? "",
		labels: unit.options ?? {},
		input: proposal.input ?? "",
		reference,
		proposed: PROPOSABLE.filter((field) => proposal[field]),
	};
}

export function proposeFallback(unitClass: CrossroadsClass): string {
	return LLM_CLASSES.includes(unitClass) ? "defer to the current LLM decider" : "run the existing code path";
}

// Gates are derived from the record alone, so a human edit to `fallback` or `overrides` takes effect on the next report.
export function applyGates(record: CandidateRecord): void {
	record.gates = { [SKIP_TURN]: skipTurnGate(record), security: securityGate(record), fallback: fallbackGate(record) };
	if (!LLM_CLASSES.includes(record.class)) record.gates[JUDGES_TEXT] = judgesTextGate(record);
	for (const [name, status] of Object.entries(record.overrides)) record.gates[name] = { status, reason: "human override" };
}

// Passes only where the code already branches on the LLM answer: those branches are what a confident answer drives once the call is skipped.
// An answer returned raw, a routing pick or a code branch has no known effect to skip to.
function skipTurnGate(record: CandidateRecord): Gate {
	const llmCallInCode = record.class === "llm closed choice" && CODE_SOURCES.includes(record.source);
	if (llmCallInCode && record.branchesOnAnswer) return { status: "pass", reason: "a confident answer skips the LLM call and takes the branch the code already has" };
	return { status: "unknown", reason: `does a confident answer skip a whole turn, spawn or tool call? Set overrides["${SKIP_TURN}"]` };
}

// shortcut: names only (path, function signature, call); a security check with a neutral name passes, reject it with overrides.security.
function securityGate(record: CandidateRecord): Gate {
	const term = [...record.locations, record.heading, record.excerpt].join("\n").match(SECURITY_TERM)?.[0];
	if (term) return { status: "fail", reason: `"${term}" in the path, function or call: security and permission checks are never replaced` };
	return { status: "pass", reason: "no security term in the path, function or call" };
}

function fallbackGate(record: CandidateRecord): Gate {
	return record.fallback.accepted ? { status: "pass", reason: "proposed fallback accepted" } : { status: "unknown", reason: "fallback rejected by a human" };
}

// A code branch judges text only when it searches case-insensitively for a word; exact, anchored, prefix or typeof checks and
// searches in error messages test values code produced, where a rule is already the right tool.
// shortcut: reads the condition's first line only; a case-folded word search on program output still passes, reject it by override.
function judgesTextGate(record: CandidateRecord): Gate {
	const programText = PROGRAM_TEXT.test(record.excerpt) || ANCHORED_PATTERN.test(record.excerpt) || record.locations.every((location) => ERROR_FILE.test(location));
	const wordSearch = TEXT_SEARCH.test(record.excerpt) && CASE_FOLDED.test(record.excerpt) && WORDY_PATTERN.test(record.excerpt);
	if (wordSearch && !programText) return { status: "pass", reason: "searches text case-insensitively for words" };
	return { status: "fail", reason: "exact, prefix or type check on a value code produced: a rule is the right tool" };
}

export function gateStatus(record: CandidateRecord): GateStatus {
	const statuses = Object.values(record.gates).map((gate) => gate.status);
	if (statuses.includes("fail")) return "fail";
	return statuses.every((status) => status === "pass") ? "pass" : "unknown";
}

export function pilotReady(record: CandidateRecord): boolean {
	const { question } = record;
	const labels = Object.keys(question.labels ?? {}).length;
	return gateStatus(record) === "pass" && labels >= MIN_LABELS && !question.proposed?.length && Boolean(question.instructions && question.input && question.reference);
}

export function rankKey(record: CandidateRecord): [number, number, number, number] {
	const status = gateStatus(record) === "pass" ? 0 : 1;
	const occurrences = record.occurrences?.count ?? -1;
	return [status, CLASS_ORDER.indexOf(record.class), -occurrences, -(record.churn ?? 0)];
}

export function rank(records: CandidateRecord[]): CandidateRecord[] {
	const compare = (a: CandidateRecord, b: CandidateRecord) => {
		const [ka, kb] = [rankKey(a), rankKey(b)];
		const position = ka.findIndex((value, index) => value !== kb[index]);
		return position === -1 ? 0 : ka[position] - kb[position];
	};
	return [...records].sort(compare);
}

const CARRIED = ["question", "fallback", "overrides", "pilot", "benchmark"] as const;

// Human-owned fields follow the id from the previous run. When the id changed because the identity rule did, they follow
// the one previous record of the same class sharing a location and excerpt, only if neither side was split or merged:
// a split would spread one human verdict onto calls it was never given for. Labels derived from a routing catalog stay fresh.
export function carryForward(records: CandidateRecord[], previous: CandidateRecord[]): void {
	const byId = new Map(previous.map((record) => [record.id, record]));
	const siteMatches = new Map(records.map((record) => [record, previous.filter((before) => before.class === record.class && before.source === record.source && before.excerpt === record.excerpt && before.locations.some((location) => record.locations.includes(location)))]));
	for (const record of records) {
		const matches = siteMatches.get(record) ?? [];
		const matchedOnce = matches.length === 1 && records.filter((other) => siteMatches.get(other)?.includes(matches[0])).length === 1;
		const before = byId.get(record.id) ?? (matchedOnce ? matches[0] : undefined);
		if (!before) continue;
		const fresh = record.question;
		for (const field of CARRIED) (record as Record<string, unknown>)[field] = before[field];
		record.question = carriedQuestion(fresh, before.question);
		applyGates(record);
	}
}

// Keeps the human's text; takes the fresh proposal only where the human has written or accepted none.
function carriedQuestion(fresh: Contract, before: Contract): Contract {
	const unaccepted = before.proposed ?? [];
	const takesFresh = (field: ProposedField) => unaccepted.includes(field) || !before[field];
	const derived = fresh.labels ?? {};
	const humanCriteria = before.labels ?? {};
	const labels = Object.keys(derived).length ? Object.fromEntries(Object.entries(derived).map(([label, criterion]) => [label, criterion || humanCriteria[label] || ""])) : before.labels;
	return {
		...before,
		instructions: takesFresh("instructions") ? fresh.instructions : before.instructions,
		input: takesFresh("input") ? fresh.input : before.input,
		reference: takesFresh("reference") ? fresh.reference : before.reference,
		labels,
		proposed: PROPOSABLE.filter((field) => takesFresh(field) && fresh.proposed?.includes(field)),
	};
}

export function humanEdited(record: CandidateRecord): boolean {
	const { question } = record;
	const unaccepted = question.proposed ?? [];
	const typed = PROPOSABLE.some((field) => !unaccepted.includes(field) && Boolean(question[field]));
	return Object.keys(record.overrides).length > 0 || !record.fallback.accepted || typed;
}

export type RunDiff = { added: string[]; gone: CandidateRecord[]; moved: string[] };

export function diffRuns(records: CandidateRecord[], previous: CandidateRecord[]): RunDiff {
	const before = new Map(previous.map((record) => [record.id, record]));
	const now = new Set(records.map((record) => record.id));
	return {
		added: records.filter((record) => !before.has(record.id)).map((record) => record.id),
		gone: previous.filter((record) => !now.has(record.id)),
		moved: records.filter((record) => before.has(record.id) && before.get(record.id)?.locations.join() !== record.locations.join()).map((record) => record.id),
	};
}

export const VERDICTS_FILE = "crossroads-verdicts.jsonl";

// Human edits also live in a file at the target root, outside .scratch, so they survive a fresh clone once committed.
export function readVerdicts(target: string): CandidateRecord[] {
	const path = join(target, VERDICTS_FILE);
	return existsSync(path) ? readJsonl<CandidateRecord>(path) : [];
}

// Verdicts for records missing from this run are kept: a call can vanish for a run and come back.
export function writeVerdicts(target: string, records: CandidateRecord[]): void {
	const path = join(target, VERDICTS_FILE);
	const present = new Set(records.map((record) => record.id));
	const absent = readVerdicts(target).filter((record) => !present.has(record.id));
	const edited = [...records.filter(humanEdited), ...absent].map(withoutSamples);
	if (!edited.length && !existsSync(path)) return;
	writeFileSync(path, edited.map((record) => JSON.stringify(record)).join("\n") + (edited.length ? "\n" : ""));
}

// The verdicts file is meant to be committed: transcript samples hold private user requests and session ids.
function withoutSamples(record: CandidateRecord): CandidateRecord {
	return { ...record, occurrences: record.occurrences ? { ...record.occurrences, samples: [] } : null };
}

export function readJsonl<T>(path: string): T[] {
	return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}

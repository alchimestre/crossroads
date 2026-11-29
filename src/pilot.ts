import { extname } from "node:path";
import type { DecisionBackend } from "./backend.ts";
import { BackendError, decidedLabel, isFallback } from "./backend.ts";
import type { CandidateRecord } from "./records.ts";
import { pilotReady } from "./records.ts";
import { DECISION_PICK_PREFIX } from "./extract.ts";

export type Sample = { input: string; logged?: string; human?: string; fallbackAnswer?: string };

export const PILOT_SAMPLES = 30;
const MIN_PER_LABEL = 3;
export const PILOT_AGREEMENT = 0.9;
export const MAX_FALLBACK_RATE = 0.2;
const PILOT_TIMEOUT_MS = 10_000;

export type PilotOutcome = {
	result: Record<string, unknown> | string;
	disagreements: Array<Sample & { model: string | null }>;
};

// Takes up to MIN_PER_LABEL samples per reference label first, then fills in input order.
export function stratify(samples: Sample[], size = PILOT_SAMPLES): Sample[] {
	const reference = (sample: Sample) => sample.human ?? sample.logged ?? "";
	const chosen = new Set<Sample>();
	for (const group of Map.groupBy(samples, reference).values()) group.slice(0, MIN_PER_LABEL).forEach((sample) => chosen.add(sample));
	for (const sample of samples) if (chosen.size < size) chosen.add(sample);
	return [...chosen].slice(0, size);
}

export async function runPilot(record: CandidateRecord, samples: Sample[], backend: DecisionBackend): Promise<PilotOutcome> {
	if (!pilotReady(record)) throw new Error(`${record.id} is not pilot-ready: every gate must pass (skip turn first), and question.instructions, labels, input and reference must be set`);
	const labels = record.question.kind === "yes_no" ? new Set(["yes", "no"]) : new Set(Object.keys(record.question.labels ?? {}));
	const withInput = samples.filter((sample) => sample.input.trim() !== "");
	const usable = withInput.filter((sample) => labels.has(sample.human ?? sample.logged ?? ""));
	const emptyInputs = samples.length - withInput.length;
	const outsideLabels = withInput.length - usable.length;
	const chosen = stratify(usable);
	if (chosen.some((sample) => !sample.human && !sample.logged)) throw new Error("every sample needs a logged pick or a human label");
	let agreed = 0;
	let answeredRight = 0;
	let fallbacks = 0;
	let unscoredFallbacks = 0;
	const disagreements: PilotOutcome["disagreements"] = [];
	for (const sample of chosen) {
		const model = await modelLabel(record, sample, backend);
		const answer = model.fallback ? fallbackAnswer(record, sample) : model.label;
		const reference = sample.human ?? sample.logged;
		if (model.fallback) fallbacks++;
		if (model.fallback && answer === undefined) unscoredFallbacks++;
		if (!model.fallback && model.label === reference) answeredRight++;
		if (!model.fallback && model.label !== sample.logged && !sample.human) disagreements.push({ ...sample, model: model.label });
		if (answer !== undefined && answer === reference) agreed++;
	}
	if (disagreements.length) return { result: `pending: ${disagreements.length} disagreements need a human label`, disagreements };
	// A fallback with no known answer cannot be scored; counting it as a miss or dropping it would both misstate agreement.
	const agreement = unscoredFallbacks ? null : agreed / chosen.length;
	const maxAgreement = (agreed + unscoredFallbacks) / chosen.length;
	const answered = chosen.length - fallbacks;
	const answeredAgreement = answered ? answeredRight / answered : null;
	const fallbackRate = fallbacks / chosen.length;
	const passed = agreement !== null && agreement >= PILOT_AGREEMENT && fallbackRate <= MAX_FALLBACK_RATE;
	const result = { samples: chosen.length, emptyInputs, outsideLabels, agreement, maxAgreement, answeredAgreement, unscoredFallbacks, fallbackRate, passed };
	return { result, disagreements };
}

async function modelLabel(record: CandidateRecord, sample: Sample, backend: DecisionBackend): Promise<{ label: string | null; fallback: boolean }> {
	try {
		const asked = await backend.ask({ input: sample.input }, { decision: record.question }, PILOT_TIMEOUT_MS);
		const answer = asked.answers.decision;
		return { label: decidedLabel(record.question, answer) ?? null, fallback: isFallback(record.question, answer) };
	} catch (error) {
		if (error instanceof BackendError) return { label: null, fallback: true };
		throw error;
	}
}

// The accepted fallback is the current decider, so its answer is the logged pick unless the sample states one.
function fallbackAnswer(record: CandidateRecord, sample: Sample): string | undefined {
	if (!record.fallback.accepted) return undefined;
	return sample.fallbackAnswer ?? sample.logged;
}

const PYTHON_EXTENSIONS: Record<string, true> = { ".py": true };
const TYPESCRIPT_EXTENSIONS: Record<string, true> = { ".ts": true, ".tsx": true, ".js": true, ".jsx": true, ".mjs": true };

export function pickSnippet(record: CandidateRecord): string {
	const file = record.locations[0].split(":")[0];
	const kind = `${DECISION_PICK_PREFIX}${record.id}`;
	const extension = extname(file);
	if (PYTHON_EXTENSIONS[extension]) {
		return [
			"import json, os",
			`with open(os.environ.get("CROSSROADS_PICKS", "crossroads-picks.jsonl"), "a") as picks:`,
			`    picks.write(json.dumps({"kind": "${kind}", "choice": <CHOICE>, "input": <INPUT>}, default=str) + "\\n")`,
		].join("\n");
	}
	if (TYPESCRIPT_EXTENSIONS[extension]) {
		return [
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(process.env.CROSSROADS_PICKS ?? "crossroads-picks.jsonl", JSON.stringify({ kind: "${kind}", choice: <CHOICE>, input: <INPUT> }) + "\\n");`,
		].join("\n");
	}
	throw new Error(`no pick snippet for ${file}: supported extensions are .py, .ts, .tsx, .js, .jsx, .mjs`);
}

// usage: score.ts <repo> <answer.txt>
// Prints {"repo","truePass","falsePass","trueFail","falseFail","missing"} over audited labels only; "unsure" labels never score.
// A missing verdict counts as the wrong one for its label, so silence never beats a guess.
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Verdict = "pass" | "fail";
type Label = { locations: string[]; label: Verdict | "unsure" };

const [repo, answerPath] = process.argv.slice(2);
const labels = readFileSync(join(import.meta.dir, "labels", `${repo}.jsonl`), "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line) as Label)
	.filter((entry) => entry.label !== "unsure");
const verdicts = lastJsonBlock(readFileSync(answerPath, "utf8"));
const counts = { repo, truePass: 0, falsePass: 0, trueFail: 0, falseFail: 0, missing: 0 };
for (const { locations, label } of labels) {
	const verdict = locations.map((location) => verdicts[location]).find((said) => said === "pass" || said === "fail");
	if (verdict !== "pass" && verdict !== "fail") counts.missing++;
	const said = verdict === "pass" || verdict === "fail" ? verdict : label === "pass" ? "fail" : "pass";
	if (said === "pass") counts[label === "pass" ? "truePass" : "falsePass"]++;
	else counts[label === "fail" ? "trueFail" : "falseFail"]++;
}
console.log(JSON.stringify(counts));

function lastJsonBlock(text: string): Record<string, string> {
	const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)];
	const body = blocks.at(-1)?.[1];
	if (!body) return {};
	try {
		return JSON.parse(body) as Record<string, string>;
	} catch {
		return {};
	}
}

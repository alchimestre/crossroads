// usage: matrix.ts <round-dir> <reps> <arm>=<skill.md> [...]
// Runs every arm on every labelled repo, all cells in parallel; a cell with a <tag>.score file is done and never reruns.
// Prints balanced accuracy per arm: the mean of pass recall and fail recall over audited labels.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ATTEMPTS = 3;
const WORKERS = 12;
const [roundDir, repsText, ...armSpecs] = process.argv.slice(2);
const reps = Number(repsText);
const repos = readdirSync(join(import.meta.dir, "labels")).map((name) => name.replace(/\.jsonl$/, ""));
const arms = armSpecs.map((spec) => {
	const [name, path] = spec.split("=");
	return { name, path };
});
const cells = arms.flatMap((arm) => repos.flatMap((repo) => Array.from({ length: reps }, (_, index) => ({ arm, repo, tag: join(roundDir, arm.name, `${repo}-${index + 1}`) }))));
const queue = [...cells];
await Promise.all(Array.from({ length: WORKERS }, async () => {
	for (let cell = queue.shift(); cell; cell = queue.shift()) await runCell(cell.repo, cell.arm.path, cell.tag);
}));
for (const arm of arms) console.log(summary(arm.name, cells.filter((cell) => cell.arm === arm).map((cell) => cell.tag)));

async function runCell(repo: string, skill: string, tag: string): Promise<void> {
	for (let attempt = 1; attempt <= ATTEMPTS && !existsSync(`${tag}.score`); attempt++) {
		const run = Bun.spawn([join(import.meta.dir, "run.sh"), repo, skill, tag], { stdout: "ignore", stderr: "pipe" });
		const status = await run.exited;
		if (status !== 0) console.error(`${tag} attempt ${attempt}: exit ${status} ${(await new Response(run.stderr).text()).trim()}`);
	}
}

function summary(arm: string, tags: string[]): string {
	const scored = tags.filter((tag) => existsSync(`${tag}.score`)).map((tag) => JSON.parse(readFileSync(`${tag}.score`, "utf8")));
	const total = (key: string) => scored.reduce((sum, score) => sum + score[key], 0);
	const passRecall = total("truePass") / (total("truePass") + total("falseFail"));
	const failRecall = total("trueFail") / (total("trueFail") + total("falsePass"));
	const perCell = scored.map((score) => balanced(score));
	const inconclusive = scored.length < tags.length;
	return JSON.stringify({ arm, cells: `${scored.length}/${tags.length}`, inconclusive, balanced: inconclusive ? null : (passRecall + failRecall) / 2, passRecall, failRecall, missing: total("missing"), perCell });
}

function balanced(score: Record<string, number>): number | null {
	const passes = score.truePass + score.falseFail;
	const fails = score.trueFail + score.falsePass;
	const recalls = [passes ? score.truePass / passes : null, fails ? score.trueFail / fails : null].filter((value) => value !== null);
	return recalls.length ? recalls.reduce((sum, value) => sum + value, 0) / recalls.length : null;
}

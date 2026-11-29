// Behaviour-preserving rewrite: an if/elif chain whose conditions all test the LLM answer becomes a label function plus a chain on
// that label. The label function holds the original conditions in the original order, so every answer reaches the same branch.

export type LabelChain = { labels: string[]; scope: string };
type Head = { index: number; indent: string; keyword: string; condition: string };

const FALLTHROUGH = "other";
const PYTHON_HEAD = /^(\s*)(if|elif)\s+(.+?):\s*$/;
const TS_HEAD = /^(\s*)(\}\s*else if|else if|if)\s*\((.+)\)\s*\{\s*$/;
const LABEL_SOURCE = /(["'`])([^"'`\n]*)\1|\b([A-Z][A-Z0-9_]+)\b|\b([0-9])\b/;
const OPENS_COLLECTION = /[([{]$/;
const LITERAL_COLLECTION_REST = /^[^()[\]{}]*[)\]}]$/;
const NEGATED = /!==?|\bnot\s+in\b/;
const PYTHON_NAMES = { fn: "crossroads_label_of", value: "crossroads_label" };
const TS_NAMES = { fn: "crossroadsLabelOf", value: "crossroadsLabel" };

// Returns why no rewrite applies when the branches are not one chain of whole-condition tests on the answer.
export function labelChain(scope: string, branches: string[], python: boolean, log: (indent: string, value: string) => string[] = () => []): LabelChain | string {
	const names = python ? PYTHON_NAMES : TS_NAMES;
	if (scope.includes(names.value)) return `${names.value} is already a name in this function`;
	const lines = scope.split("\n");
	const heads = chainHeads(lines, branches, python);
	if (typeof heads === "string") return heads;
	const labels = uniqueLabels(heads.map((head) => labelOf(head.condition)));
	const indent = heads[0].indent;
	const step = (lines[heads[0].index + 1].match(/^\s*/)?.[0] ?? "").slice(indent.length) || (python ? "    " : "\t");
	const quoted = (label: string) => JSON.stringify(label);
	const labelFunction = python
		? [`${indent}def ${names.fn}():`, ...heads.flatMap((head, at) => [`${indent}${step}if ${head.condition}:`, `${indent}${step}${step}return ${quoted(labels[at])}`]), `${indent}${step}return ${quoted(FALLTHROUGH)}`, `${indent}${names.value} = ${names.fn}()`]
		: [`${indent}const ${names.fn} = (): string => {`, ...heads.map((head, at) => `${indent}${step}if (${head.condition}) return ${quoted(labels[at])};`), `${indent}${step}return ${quoted(FALLTHROUGH)};`, `${indent}};`, `${indent}const ${names.value} = ${names.fn}();`];
	const rewritten = [...lines];
	heads.forEach((head, at) => {
		rewritten[head.index] = lines[head.index].replace(head.condition, `${names.value} ${python ? "==" : "==="} ${quoted(labels[at])}`);
	});
	rewritten.splice(heads[0].index, 0, ...labelFunction, ...log(indent, names.value));
	return { labels: [...labels, FALLTHROUGH], scope: rewritten.join("\n") };
}

function chainHeads(lines: string[], branches: string[], python: boolean): Head[] | string {
	const parsed = lines.map((line, index) => {
		const head = line.match(python ? PYTHON_HEAD : TS_HEAD);
		return head ? { index, indent: head[1], keyword: head[2], condition: head[3].trim() } : undefined;
	});
	const heads: Head[] = [];
	for (const branch of new Set(branches)) {
		const head = parsed.find((candidate) => candidate && wholeCondition(candidate.condition, branch.trim()));
		if (!head) return `"${branch}" is not the whole condition of an if or elif: the condition tests more than the answer`;
		heads.push(head);
	}
	heads.sort((a, b) => a.index - b.index);
	if (heads[0].keyword !== "if") return "the chain on the answer does not start with its own if";
	for (const head of heads.slice(1)) if (head.keyword === "if" || head.indent !== heads[0].indent) return "the answer is tested by separate ifs, which can all run; one label would run only one";
	const between = lines.slice(heads[0].index + 1, heads.at(-1)!.index);
	const outside = between.find((line, offset) => !heads.some((head) => head.index === heads[0].index + 1 + offset) && line.trim() && (line.match(/^\s*/)?.[0].length ?? 0) <= heads[0].indent.length);
	if (outside !== undefined) return "another branch or statement sits between the tests on the answer";
	return heads;
}

// Survey branches cut a membership test at its opening bracket; the rest must be a flat literal collection, nothing that runs code.
function wholeCondition(condition: string, branch: string): boolean {
	if (condition === branch) return true;
	return OPENS_COLLECTION.test(branch) && condition.startsWith(branch) && LITERAL_COLLECTION_REST.test(condition.slice(branch.length));
}

function labelOf(condition: string): string {
	const source = condition.match(LABEL_SOURCE);
	const name = source?.[2] ?? source?.[3] ?? source?.[4] ?? condition;
	return NEGATED.test(condition) ? `not ${name}` : name;
}

function uniqueLabels(labels: string[]): string[] {
	return labels.map((label, at) => (labels.indexOf(label) === at && label !== FALLTHROUGH ? label : `${label} ${at + 1}`));
}

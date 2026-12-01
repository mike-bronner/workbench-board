import { parse, postprocess, preprocess } from "micromark";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";

export interface Criterion {
	part: number;
	lead: string;
	rest: string;
	text: string;
	ticked: boolean;
}

export interface Checklist {
	parts: string[];
	criteria: Criterion[];
}

const taskLine = /^([^[]*\[)([ xX])(\]((?:[ \t\r].*)?))$/s;
const boxTokens = new Set([
	"taskListCheckValueChecked",
	"taskListCheckValueUnchecked",
]);

function trimmed(text: string, characters: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && characters.includes(text.charAt(start))) start++;
	while (end > start && characters.includes(text.charAt(end - 1))) end--;
	return text.slice(start, end);
}

export const phpTrim = (text: string) => trimmed(text, " \t\n\r\0\v");

function boxLines(body: string): number[] {
	const events = postprocess(
		parse({ extensions: [gfmTaskListItem()] })
			.document()
			.write(preprocess()(body, undefined, true)),
	);
	const lines = new Set<number>();
	for (const [kind, token] of events) {
		if (kind === "enter" && boxTokens.has(token.type)) {
			lines.add(token.start.line - 1);
		}
	}
	return [...lines].sort((left, right) => left - right);
}

export function parseChecklist(body: string): Checklist | null {
	if (/\p{Cs}/u.test(body)) return null;
	let lines: number[];
	try {
		lines = boxLines(body);
	} catch {
		return null;
	}
	const parts = body.split(/(\r\n|\r|\n)/);
	const criteria: Criterion[] = [];
	for (const line of lines) {
		const match = taskLine.exec(parts[line * 2] ?? "");
		if (match === null) return null;
		const [, lead = "", box, rest = "", text = ""] = match;
		criteria.push({
			part: line * 2,
			lead,
			rest,
			text: trimmed(text, " \t\r"),
			ticked: box !== " ",
		});
	}
	return {
		parts,
		criteria: criteria.filter((criterion) => criterion.text !== ""),
	};
}

export function textsOf(checklist: Checklist): string[] {
	return [...new Set(checklist.criteria.map((criterion) => criterion.text))];
}

export function tickedTexts(checklist: Checklist): string[] {
	return [
		...new Set(
			checklist.criteria
				.filter((criterion) => criterion.ticked)
				.map((criterion) => criterion.text),
		),
	];
}

export function isFullyTicked(checklist: Checklist, text: string): boolean {
	return checklist.criteria
		.filter((criterion) => criterion.text === text)
		.every((criterion) => criterion.ticked);
}

export function tick(checklist: Checklist, texts: string[]): string {
	const named = new Set(texts);
	const parts = [...checklist.parts];
	for (const { part, lead, rest, text, ticked } of checklist.criteria) {
		if (!ticked && named.has(text)) parts[part] = `${lead}x${rest}`;
	}
	return parts.join("");
}

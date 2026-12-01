import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import type { FieldDefinition, ResolvedItem } from "./items.js";
import { BoardError, same } from "./model.js";

export type FieldInput =
	| { text: string }
	| { number: number }
	| { date: string }
	| { singleSelectOptionId: string }
	| { iterationId: string };

export interface FieldWrite {
	input: FieldInput;
	shown: string | number;
}

const setMutation = `mutation SetFieldValue($project: ID!, $item: ID!, $field: ID!, $value: ProjectV2FieldValue!) {
	updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: $value }) {
		projectV2Item { id }
	}
}`;

const clearMutation = `mutation ClearFieldValue($project: ID!, $item: ID!, $field: ID!) {
	clearProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field }) {
		projectV2Item { id }
	}
}`;

const written = (key: string) =>
	z.object({
		[key]: z.object({ projectV2Item: z.object({ id: z.string() }) }),
	});

async function write(
	github: GitHubApi,
	mutation: string,
	answerKey: string,
	variables: Record<string, unknown>,
) {
	const answer = written(answerKey).safeParse(
		await github.graphql(mutation, variables),
	);
	if (!answer.success) {
		throw new GitHubError(`GitHub's ${answerKey} answer is not usable`);
	}
}

export function fieldNamed(
	catalog: FieldDefinition[],
	name: string,
	type: string,
): FieldDefinition {
	const field = catalog.find((entry) => entry.name === name);
	if (field === undefined) {
		throw new BoardError(`the board has no field named "${name}"`);
	}
	if (field.type !== type) {
		throw new BoardError(
			`the board field "${name}" is ${field.type}, and it must be ${type}`,
		);
	}
	return field;
}

export function textValue(resolved: ResolvedItem, name: string): string | null {
	const value = resolved.fields.find(
		(entry) => entry.field === name && entry.type === "TEXT",
	);
	return value?.type === "TEXT" && value.value !== "" ? value.value : null;
}

export function setFieldValue(
	github: GitHubApi,
	resolved: ResolvedItem,
	field: FieldDefinition,
	value: FieldInput,
): Promise<void> {
	return write(github, setMutation, "updateProjectV2ItemFieldValue", {
		project: resolved.projectId,
		item: resolved.item.item_id,
		field: field.id,
		value,
	});
}

export function clearFieldValue(
	github: GitHubApi,
	resolved: ResolvedItem,
	field: FieldDefinition,
): Promise<void> {
	return write(github, clearMutation, "clearProjectV2ItemFieldValue", {
		project: resolved.projectId,
		item: resolved.item.item_id,
		field: field.id,
	});
}

export function fieldByName(
	catalog: FieldDefinition[],
	name: string,
): FieldDefinition | undefined {
	return (
		catalog.find((entry) => entry.name === name) ??
		catalog.find((entry) => same(entry.name, name))
	);
}

function numberFrom(value: string | number): number | null {
	if (typeof value === "string" && !/^-?\d+(?:\.\d+)?$/.test(value.trim())) {
		return null;
	}
	const number = Number(typeof value === "string" ? value.trim() : value);
	return Number.isFinite(number) ? number : null;
}

function dateFrom(value: string | number): string | null {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
		return null;
	}
	const parsed = new Date(`${value}T00:00:00Z`);
	return Number.isNaN(parsed.getTime()) ||
		parsed.toISOString().slice(0, 10) !== value
		? null
		: value;
}

function choice<T extends { id: string }>(
	field: FieldDefinition,
	entries: T[],
	label: (entry: T) => string,
	value: string | number,
	kind: string,
): T {
	const text = String(value);
	const found =
		entries.find((entry) => same(label(entry), text)) ??
		entries.find((entry) => entry.id === text);
	if (found === undefined) {
		throw new BoardError(
			`the field "${field.name}" has no ${kind} named "${text}". ${
				entries.length === 0
					? `It has no ${kind}s.`
					: `Its ${kind}s are ${entries.map(label).join(", ")}.`
			}`,
		);
	}
	return found;
}

export function fieldWrite(
	field: FieldDefinition,
	value: string | number,
): FieldWrite {
	switch (field.type) {
		case "TEXT": {
			const text = String(value);
			return { input: { text }, shown: text };
		}
		case "NUMBER": {
			const number = numberFrom(value);
			if (number === null) {
				throw new BoardError(
					`the field "${field.name}" is NUMBER, and its value must be a number`,
				);
			}
			return { input: { number }, shown: number };
		}
		case "DATE": {
			const date = dateFrom(value);
			if (date === null) {
				throw new BoardError(
					`the field "${field.name}" is DATE, and its value must be a date as YYYY-MM-DD`,
				);
			}
			return { input: { date }, shown: date };
		}
		case "SINGLE_SELECT": {
			const option = choice(
				field,
				field.options ?? [],
				(entry) => entry.name,
				value,
				"option",
			);
			return {
				input: { singleSelectOptionId: option.id },
				shown: option.name,
			};
		}
		case "ITERATION": {
			const iteration = choice(
				field,
				field.iterations ?? [],
				(entry) => entry.title,
				value,
				"iteration",
			);
			return {
				input: { iterationId: iteration.id },
				shown: iteration.title,
			};
		}
		default:
			throw notWritable(field);
	}
}

const writableTypes = new Set([
	"TEXT",
	"NUMBER",
	"DATE",
	"SINGLE_SELECT",
	"ITERATION",
]);

function notWritable(field: FieldDefinition): BoardError {
	return new BoardError(
		`the field "${field.name}" is ${field.type}, which the API cannot set`,
	);
}

export function clearable(field: FieldDefinition): FieldDefinition {
	if (!writableTypes.has(field.type)) throw notWritable(field);
	return field;
}

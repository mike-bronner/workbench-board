import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import type { FieldDefinition, ResolvedItem } from "./items.js";
import { BoardError } from "./model.js";

export type FieldInput = { text: string } | { singleSelectOptionId: string };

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

import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { parsed } from "./items.js";
import { type ItemKey, same } from "./model.js";

export interface IssueType {
	id: string;
	name: string;
}

export interface IssueField {
	id: string;
	name: string;
	options: { id: string; name: string }[];
}

const defaultIssueType = "PBI";

const priorityBuckets = [
	{ min: 13, name: "Urgent" },
	{ min: 6, name: "High" },
	{ min: 3, name: "Medium" },
	{ min: Number.NEGATIVE_INFINITY, name: "Low" },
];

const typesQuery = `query IssueTypes($owner: String!, $name: String!) {
	repository(owner: $owner, name: $name) {
		issueTypes(first: 100) { nodes { id name } }
	}
}`;

const fieldsQuery = `query IssueFields($owner: String!, $name: String!) {
	repository(owner: $owner, name: $name) {
		issueFields(first: 100) {
			nodes {
				__typename
				... on IssueFieldSingleSelect { id name options { id name } }
			}
		}
	}
}`;

const currentTypeQuery = `query IssueType($id: ID!) {
	node(id: $id) {
		... on Issue { issueType { id name } }
	}
}`;

const setTypeMutation = `mutation SetIssueType($issue: ID!, $type: ID!) {
	updateIssueIssueType(input: { issueId: $issue, issueTypeId: $type }) {
		issue { id }
	}
}`;

const setFieldMutation = `mutation SetIssueFieldValue($issue: ID!, $field: ID!, $option: ID!) {
	updateIssueFieldValue(input: { issueId: $issue, issueField: { fieldId: $field, singleSelectOptionId: $option } }) {
		issue { id }
	}
}`;

const named = z.object({ id: z.string(), name: z.string() });

const typesAnswer = z.object({
	repository: z.object({
		issueTypes: z.object({ nodes: z.array(named) }),
	}),
});

const fieldsAnswer = z.object({
	repository: z.object({
		issueFields: z.object({
			nodes: z.array(z.object({ __typename: z.string() }).loose()),
		}),
	}),
});

const singleSelect = named.extend({ options: z.array(named) });

const currentTypeAnswer = z.object({
	node: z.object({ issueType: named.nullable() }),
});

const issueWritten = (key: string) =>
	z.object({ [key]: z.object({ issue: z.object({ id: z.string() }) }) });

export async function issueTypes(
	github: GitHubApi,
	key: ItemKey,
): Promise<IssueType[]> {
	return parsed(
		typesAnswer,
		await github.graphql(typesQuery, { owner: key.owner, name: key.name }),
		"issue types",
	).repository.issueTypes.nodes;
}

export async function issueFields(
	github: GitHubApi,
	key: ItemKey,
): Promise<IssueField[]> {
	return parsed(
		fieldsAnswer,
		await github.graphql(fieldsQuery, { owner: key.owner, name: key.name }),
		"issue fields",
	).repository.issueFields.nodes.flatMap((node) =>
		node.__typename === "IssueFieldSingleSelect"
			? [parsed(singleSelect, node, "issue field")]
			: [],
	);
}

async function currentType(
	github: GitHubApi,
	contentId: string,
): Promise<IssueType | null> {
	return parsed(
		currentTypeAnswer,
		await github.graphql(currentTypeQuery, { id: contentId }),
		"issue type",
	).node.issueType;
}

async function written(
	github: GitHubApi,
	mutation: string,
	answerKey: string,
	variables: Record<string, unknown>,
) {
	parsed(
		issueWritten(answerKey),
		await github.graphql(mutation, variables),
		answerKey,
	);
}

export async function applyIssueType(
	github: GitHubApi,
	key: ItemKey,
	contentId: string,
	requested: string | undefined,
): Promise<string> {
	if (requested === undefined) {
		const current = await currentType(github, contentId);
		if (current !== null)
			return `kept: the issue already has the type ${current.name}`;
	}
	const name = requested ?? defaultIssueType;
	const type = (await issueTypes(github, key)).find((entry) =>
		same(entry.name, name),
	);
	if (type === undefined) return `skipped: no issue type named "${name}"`;
	await written(github, setTypeMutation, "updateIssueIssueType", {
		issue: contentId,
		type: type.id,
	});
	return type.name;
}

export function priorityBucket(
	options: { id: string; name: string }[],
	wsjf: number,
): { id: string; name: string } | undefined {
	const target = priorityBuckets.findIndex((bucket) => wsjf >= bucket.min);
	const ranks = [target];
	for (let distance = 1; distance < priorityBuckets.length; distance++) {
		ranks.push(target - distance, target + distance);
	}
	for (const rank of ranks) {
		const bucket = priorityBuckets[rank];
		const option =
			bucket === undefined
				? undefined
				: options.find((entry) => same(entry.name, bucket.name));
		if (option !== undefined) return option;
	}
	return undefined;
}

export async function applyIssuePriority(
	github: GitHubApi,
	key: ItemKey,
	contentId: string,
	wsjf: number,
): Promise<string> {
	const field = (await issueFields(github, key)).find((entry) =>
		same(entry.name, "Priority"),
	);
	if (field === undefined) {
		return `skipped: ${key.repo} has no issue Priority field`;
	}
	const option = priorityBucket(field.options, wsjf);
	if (option === undefined) {
		return "skipped: the issue Priority field has no Urgent, High, Medium or Low option";
	}
	await written(github, setFieldMutation, "updateIssueFieldValue", {
		issue: contentId,
		field: field.id,
		option: option.id,
	});
	return option.name;
}

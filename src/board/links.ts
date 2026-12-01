import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import { parsed } from "./items.js";
import { BoardError, type ItemKey, itemKey, same } from "./model.js";

const issueIdQuery = `query IssueId($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) {
		issue(number: $number) { id }
	}
}`;

const blockedByQuery = `query BlockedBy($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) {
		issue(number: $number) {
			id
			blockedBy(first: 50) {
				totalCount
				nodes { number repository { nameWithOwner } }
			}
		}
	}
}`;

const duplicateQuery = `query DuplicateState($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) {
		issue(number: $number) {
			id
			state
			stateReason
			timelineItems(last: 100, itemTypes: [MARKED_AS_DUPLICATE_EVENT, UNMARKED_AS_DUPLICATE_EVENT]) {
				nodes {
					__typename
					... on MarkedAsDuplicateEvent { canonical { ... on Issue { id } } }
				}
			}
		}
	}
}`;

const addBlockedByMutation = `mutation AddBlockedBy($issue: ID!, $blocking: ID!) {
	addBlockedBy(input: { issueId: $issue, blockingIssueId: $blocking }) {
		issue { id }
	}
}`;

const closeDuplicateMutation = `mutation CloseAsDuplicate($issue: ID!, $canonical: ID!) {
	closeIssue(input: { issueId: $issue, stateReason: DUPLICATE, duplicateIssueId: $canonical }) {
		issue { id }
	}
}`;

const issueIn = <T extends z.ZodType>(issue: T) =>
	z.object({
		repository: z.object({ issue: issue.nullable() }).nullable(),
	});

const idAnswer = issueIn(z.object({ id: z.string() }));

const blockedByAnswer = issueIn(
	z.object({
		id: z.string(),
		blockedBy: z.object({
			totalCount: z.int(),
			nodes: z.array(
				z.object({
					number: z.int().positive(),
					repository: z.object({ nameWithOwner: z.string() }),
				}),
			),
		}),
	}),
);

const duplicateAnswer = issueIn(
	z.object({
		id: z.string(),
		state: z.string(),
		stateReason: z.string().nullable(),
		timelineItems: z.object({
			nodes: z.array(
				z.object({
					__typename: z.string(),
					canonical: z.object({ id: z.string().optional() }).nullish(),
				}),
			),
		}),
	}),
);

const writtenAnswer = (key: string) =>
	z.object({ [key]: z.object({ issue: z.object({ id: z.string() }) }) });

async function issueOf<T>(
	github: GitHubApi,
	query: string,
	schema: z.ZodType<{ repository: { issue: T | null } | null }>,
	key: ItemKey,
	what: string,
): Promise<T | null> {
	let answer: unknown;
	try {
		answer = await github.graphql(query, {
			owner: key.owner,
			name: key.name,
			number: key.number,
		});
	} catch (error) {
		if (error instanceof GitHubError && error.status === 404) return null;
		throw error;
	}
	return parsed(schema, answer, what).repository?.issue ?? null;
}

export async function issueId(
	github: GitHubApi,
	key: ItemKey,
): Promise<string | null> {
	return (
		(await issueOf(github, issueIdQuery, idAnswer, key, "issue"))?.id ?? null
	);
}

export async function blockedByOf(
	github: GitHubApi,
	key: ItemKey,
): Promise<{ id: string; blockers: string[] } | null> {
	const issue = await issueOf(
		github,
		blockedByQuery,
		blockedByAnswer,
		key,
		"blocked-by",
	);
	if (issue === null) return null;
	if (issue.blockedBy.totalCount > issue.blockedBy.nodes.length) {
		throw new BoardError(
			`${key.repo}#${key.number} has more blockers than one answer lists, so its existing blockers are unknown`,
		);
	}
	return {
		id: issue.id,
		blockers: issue.blockedBy.nodes.map((node) =>
			itemKey(node.repository.nameWithOwner, node.number),
		),
	};
}

export async function duplicateStateOf(
	github: GitHubApi,
	key: ItemKey,
): Promise<{ id: string; duplicateOf: string | null } | null> {
	const issue = await issueOf(
		github,
		duplicateQuery,
		duplicateAnswer,
		key,
		"duplicate state",
	);
	if (issue === null) return null;
	const latest = issue.timelineItems.nodes.at(-1);
	const closedAsDuplicate =
		same(issue.state, "CLOSED") && same(issue.stateReason ?? "", "DUPLICATE");
	return {
		id: issue.id,
		duplicateOf:
			closedAsDuplicate && latest?.__typename === "MarkedAsDuplicateEvent"
				? (latest.canonical?.id ?? null)
				: null,
	};
}

async function written(
	github: GitHubApi,
	mutation: string,
	answerKey: string,
	variables: Record<string, unknown>,
) {
	parsed(
		writtenAnswer(answerKey),
		await github.graphql(mutation, variables),
		answerKey,
	);
}

export async function addBlockedBy(
	github: GitHubApi,
	issue: string,
	blocking: string,
): Promise<void> {
	await written(github, addBlockedByMutation, "addBlockedBy", {
		issue,
		blocking,
	});
}

export async function closeAsDuplicate(
	github: GitHubApi,
	issue: string,
	canonical: string,
): Promise<void> {
	await written(github, closeDuplicateMutation, "closeIssue", {
		issue,
		canonical,
	});
}

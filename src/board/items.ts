import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import {
	type Board,
	BoardError,
	boardLabel,
	type ItemKey,
	isBoard,
	itemKey,
	servesRepo,
	stateOf,
} from "./model.js";

export interface BoardItem {
	key: string;
	repo: string;
	number: number;
	kind: "issue" | "pull_request";
	title: string;
	url: string;
	state: string;
	status: string | null;
	logical_state: string | null;
	labels: string[];
	assignees: string[];
	created_at: string;
	updated_at: string;
	board: { owner: string; number: number };
	item_id: string;
	content_id: string;
}

export type FieldValue =
	| { field: string; type: "TEXT"; value: string }
	| { field: string; type: "NUMBER"; value: number }
	| { field: string; type: "DATE"; value: string }
	| {
			field: string;
			type: "SINGLE_SELECT";
			value: string;
			option_id: string;
	  }
	| {
			field: string;
			type: "ITERATION";
			value: string;
			iteration_id: string;
			start_date: string;
	  };

export interface FieldDefinition {
	id: string;
	name: string;
	type: string;
	options?: { id: string; name: string }[];
	iterations?: {
		id: string;
		title: string;
		start_date: string;
		duration: number;
	}[];
}

export interface ResolvedItem {
	item: BoardItem;
	projectId: string;
	fields: FieldValue[];
}

export type Resolution =
	| { found: true; resolved: ResolvedItem }
	| { found: false; reason: "no_such_item" | "not_on_board" };

export interface Blockers {
	blocked_by: { item: string; title: string; url: string; state: string }[];
	has_open_blockers: boolean | null;
}

const contentFields = `
	id
	number
	title
	url
	state
	createdAt
	updatedAt
	repository { nameWithOwner }
	labels(first: 100) { totalCount nodes { name } }
	assignees(first: 20) { nodes { login } }
`;

const listQuery = `query BoardItems($owner: String!, $number: Int!, $after: String) {
	repositoryOwner(login: $owner) {
		... on ProjectV2Owner {
			projectV2(number: $number) {
				items(first: 100, after: $after) {
					pageInfo { hasNextPage endCursor }
					nodes {
						id
						status: fieldValueByName(name: "Status") {
							... on ProjectV2ItemFieldSingleSelectValue { name }
						}
						content {
							__typename
							... on Issue { ${contentFields} }
							... on PullRequest { ${contentFields} }
						}
					}
				}
			}
		}
	}
}`;

const fieldName = "field { ... on ProjectV2FieldCommon { name } }";

const projectItemFields = `
	id
	project { id number owner { ... on Organization { login } ... on User { login } } }
	fieldValues(first: 100) {
		nodes {
			__typename
			... on ProjectV2ItemFieldTextValue { text ${fieldName} }
			... on ProjectV2ItemFieldNumberValue { number ${fieldName} }
			... on ProjectV2ItemFieldDateValue { date ${fieldName} }
			... on ProjectV2ItemFieldSingleSelectValue { name optionId ${fieldName} }
			... on ProjectV2ItemFieldIterationValue { title iterationId startDate ${fieldName} }
		}
	}
`;

const resolveQuery = `query ResolveItem($owner: String!, $name: String!, $number: Int!) {
	repository(owner: $owner, name: $name) {
		issueOrPullRequest(number: $number) {
			__typename
			... on Issue { ${contentFields} projectItems(first: 50) { totalCount nodes { ${projectItemFields} } } }
			... on PullRequest { ${contentFields} projectItems(first: 50) { totalCount nodes { ${projectItemFields} } } }
		}
	}
}`;

const catalogQuery = `query FieldCatalog($project: ID!) {
	node(id: $project) {
		... on ProjectV2 {
			fields(first: 100) {
				totalCount
				nodes {
					... on ProjectV2FieldCommon { id name dataType }
					... on ProjectV2SingleSelectField { options { id name } }
					... on ProjectV2IterationField {
						configuration { iterations { id title startDate duration } }
					}
				}
			}
		}
	}
}`;

const blockersQuery = `query Blockers($id: ID!) {
	node(id: $id) {
		... on Issue {
			blockedBy(first: 50) {
				totalCount
				nodes { number title url state repository { nameWithOwner } }
			}
		}
	}
}`;

const maxPages = 50;

const contentKinds = { Issue: "issue", PullRequest: "pull_request" } as const;

const content = z.object({
	__typename: z.enum(["Issue", "PullRequest"]),
	id: z.string(),
	number: z.int().positive(),
	title: z.string(),
	url: z.string(),
	state: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	repository: z.object({ nameWithOwner: z.string() }),
	labels: z.object({
		totalCount: z.int(),
		nodes: z.array(z.object({ name: z.string() })),
	}),
	assignees: z.object({ nodes: z.array(z.object({ login: z.string() })) }),
});

const listPage = z.object({
	repositoryOwner: z
		.object({
			projectV2: z
				.object({
					items: z.object({
						pageInfo: z.object({
							hasNextPage: z.boolean(),
							endCursor: z.string().nullable(),
						}),
						nodes: z.array(
							z.object({
								id: z.string(),
								status: z.object({ name: z.string().optional() }).nullable(),
								content: z
									.object({ __typename: z.string() })
									.loose()
									.nullable(),
							}),
						),
					}),
				})
				.nullable()
				.optional(),
		})
		.nullable(),
});

const named = z.object({ field: z.object({ name: z.string() }) });

const fieldValue = z.discriminatedUnion("__typename", [
	named.extend({
		__typename: z.literal("ProjectV2ItemFieldTextValue"),
		text: z.string().nullable(),
	}),
	named.extend({
		__typename: z.literal("ProjectV2ItemFieldNumberValue"),
		number: z.number().nullable(),
	}),
	named.extend({
		__typename: z.literal("ProjectV2ItemFieldDateValue"),
		date: z.string().nullable(),
	}),
	named.extend({
		__typename: z.literal("ProjectV2ItemFieldSingleSelectValue"),
		name: z.string(),
		optionId: z.string(),
	}),
	named.extend({
		__typename: z.literal("ProjectV2ItemFieldIterationValue"),
		title: z.string(),
		iterationId: z.string(),
		startDate: z.string(),
	}),
]);

const valueTypes = new Set<string>(
	fieldValue.options.map((option) => option.shape.__typename.value),
);

const projectItem = z.object({
	id: z.string(),
	project: z.object({
		id: z.string(),
		number: z.int().positive(),
		owner: z.object({ login: z.string() }),
	}),
	fieldValues: z.object({
		nodes: z.array(z.object({ __typename: z.string() }).loose()),
	}),
});

const resolveAnswer = z.object({
	repository: z
		.object({
			issueOrPullRequest: z
				.object({ __typename: z.string() })
				.loose()
				.nullable(),
		})
		.nullable(),
});

const resolvedContent = content.extend({
	projectItems: z.object({
		totalCount: z.int(),
		nodes: z.array(projectItem),
	}),
});

const catalogAnswer = z.object({
	node: z
		.object({
			fields: z.object({
				totalCount: z.int(),
				nodes: z.array(
					z.object({
						id: z.string(),
						name: z.string(),
						dataType: z.string(),
						options: z
							.array(z.object({ id: z.string(), name: z.string() }))
							.optional(),
						configuration: z
							.object({
								iterations: z.array(
									z.object({
										id: z.string(),
										title: z.string(),
										startDate: z.string(),
										duration: z.int(),
									}),
								),
							})
							.optional(),
					}),
				),
			}),
		})
		.nullable(),
});

const blockersAnswer = z.object({
	node: z
		.object({
			blockedBy: z.object({
				totalCount: z.int(),
				nodes: z.array(
					z.object({
						number: z.int().positive(),
						title: z.string(),
						url: z.string(),
						state: z.string(),
						repository: z.object({ nameWithOwner: z.string() }),
					}),
				),
			}),
		})
		.nullable(),
});

export function parsed<T>(
	schema: z.ZodType<T>,
	answer: unknown,
	what: string,
): T {
	const result = schema.safeParse(answer);
	if (!result.success) {
		throw new GitHubError(`GitHub's ${what} answer is not usable`);
	}
	return result.data;
}

function boardItem(
	board: Board,
	itemId: string,
	status: string | null,
	node: z.output<typeof content>,
): BoardItem {
	const repo = node.repository.nameWithOwner;
	if (node.labels.totalCount > node.labels.nodes.length) {
		throw new BoardError(
			`${itemKey(repo, node.number)} has more labels than one answer lists`,
		);
	}
	return {
		key: itemKey(repo, node.number),
		repo,
		number: node.number,
		kind: contentKinds[node.__typename],
		title: node.title,
		url: node.url,
		state: node.state,
		status,
		logical_state: stateOf(board, status),
		labels: node.labels.nodes.map((label) => label.name),
		assignees: node.assignees.nodes.map((assignee) => assignee.login),
		created_at: node.createdAt,
		updated_at: node.updatedAt,
		board: { owner: board.owner, number: board.number },
		item_id: itemId,
		content_id: node.id,
	};
}

function fieldValues(
	nodes: z.output<typeof projectItem>["fieldValues"]["nodes"],
): FieldValue[] {
	return nodes.flatMap((node): FieldValue[] => {
		if (!valueTypes.has(node.__typename)) return [];
		const value = parsed(fieldValue, node, "field value");
		const field = value.field.name;
		switch (value.__typename) {
			case "ProjectV2ItemFieldTextValue":
				return value.text === null
					? []
					: [{ field, type: "TEXT", value: value.text }];
			case "ProjectV2ItemFieldNumberValue":
				return value.number === null
					? []
					: [{ field, type: "NUMBER", value: value.number }];
			case "ProjectV2ItemFieldDateValue":
				return value.date === null
					? []
					: [{ field, type: "DATE", value: value.date }];
			case "ProjectV2ItemFieldSingleSelectValue":
				return [
					{
						field,
						type: "SINGLE_SELECT",
						value: value.name,
						option_id: value.optionId,
					},
				];
			default:
				return [
					{
						field,
						type: "ITERATION",
						value: value.title,
						iteration_id: value.iterationId,
						start_date: value.startDate,
					},
				];
		}
	});
}

export async function listBoardItems(
	github: GitHubApi,
	board: Board,
): Promise<BoardItem[]> {
	const items: BoardItem[] = [];
	const cursors = new Set<string>();
	let after: string | null = null;
	do {
		if (cursors.size >= maxPages) {
			throw new BoardError(
				`the board ${boardLabel(board)} has more than ${maxPages * 100} items, more than one list reads`,
			);
		}
		const page: z.output<typeof listPage> = parsed(
			listPage,
			await github.graphql(listQuery, {
				owner: board.owner,
				number: board.number,
				after,
			}),
			"board items",
		);
		const project = page.repositoryOwner?.projectV2;
		if (project === undefined || project === null) {
			throw new BoardError(
				`GitHub finds no project ${boardLabel(board)} that ${github.identity} can read`,
			);
		}
		for (const node of project.items.nodes) {
			const kind = node.content?.__typename;
			if (kind !== "Issue" && kind !== "PullRequest") continue;
			const entry = parsed(content, node.content, "board item");
			if (!servesRepo(board, entry.repository.nameWithOwner)) continue;
			items.push(boardItem(board, node.id, node.status?.name ?? null, entry));
		}
		const { hasNextPage, endCursor } = project.items.pageInfo;
		if (hasNextPage && endCursor === null) {
			throw new GitHubError("GitHub's board items answer has no next page");
		}
		if (hasNextPage && cursors.has(endCursor ?? "")) {
			throw new GitHubError(
				"GitHub's board items answer repeats a page cursor",
			);
		}
		after = hasNextPage ? endCursor : null;
		if (after !== null) cursors.add(after);
	} while (after !== null);
	return items;
}

export async function resolveItem(
	github: GitHubApi,
	board: Board,
	key: ItemKey,
): Promise<Resolution> {
	let answer: unknown;
	try {
		answer = await github.graphql(resolveQuery, {
			owner: key.owner,
			name: key.name,
			number: key.number,
		});
	} catch (error) {
		if (error instanceof GitHubError && error.status === 404) {
			return { found: false, reason: "no_such_item" };
		}
		throw error;
	}
	const node = parsed(resolveAnswer, answer, "item").repository
		?.issueOrPullRequest;
	if (node === null || node === undefined) {
		return { found: false, reason: "no_such_item" };
	}
	const entry = parsed(resolvedContent, node, "item");
	const match = entry.projectItems.nodes.find((candidate) =>
		isBoard(board, candidate.project.owner.login, candidate.project.number),
	);
	if (match === undefined) {
		if (entry.projectItems.totalCount > entry.projectItems.nodes.length) {
			throw new BoardError(
				`${itemKey(key.repo, key.number)} is on more projects than one answer lists, so its place on ${boardLabel(board)} is unknown`,
			);
		}
		return { found: false, reason: "not_on_board" };
	}
	const fields = fieldValues(match.fieldValues.nodes);
	const status = fields.find(
		(field) => field.type === "SINGLE_SELECT" && field.field === "Status",
	);
	return {
		found: true,
		resolved: {
			item: boardItem(
				board,
				match.id,
				status?.type === "SINGLE_SELECT" ? status.value : null,
				entry,
			),
			projectId: match.project.id,
			fields,
		},
	};
}

export async function fieldCatalog(
	github: GitHubApi,
	projectId: string,
): Promise<FieldDefinition[]> {
	const node = parsed(
		catalogAnswer,
		await github.graphql(catalogQuery, { project: projectId }),
		"field catalog",
	).node;
	if (node === null) {
		throw new GitHubError("GitHub's field catalog answer names no project");
	}
	if (node.fields.totalCount > node.fields.nodes.length) {
		throw new BoardError("the board has more fields than one answer lists");
	}
	return node.fields.nodes.map((field) => ({
		id: field.id,
		name: field.name,
		type: field.dataType,
		...(field.options === undefined ? {} : { options: field.options }),
		...(field.configuration === undefined
			? {}
			: {
					iterations: field.configuration.iterations.map((iteration) => ({
						id: iteration.id,
						title: iteration.title,
						start_date: iteration.startDate,
						duration: iteration.duration,
					})),
				}),
	}));
}

export async function blockersOf(
	github: GitHubApi,
	contentId: string,
): Promise<Blockers> {
	const node = parsed(
		blockersAnswer,
		await github.graphql(blockersQuery, { id: contentId }),
		"blockers",
	).node;
	if (node === null) {
		throw new GitHubError("GitHub's blockers answer names no issue");
	}
	const blocked_by = node.blockedBy.nodes.map((blocker) => ({
		item: itemKey(blocker.repository.nameWithOwner, blocker.number),
		title: blocker.title,
		url: blocker.url,
		state: blocker.state,
	}));
	const open = blocked_by.some((blocker) => blocker.state === "OPEN");
	const complete = node.blockedBy.totalCount <= blocked_by.length;
	return {
		blocked_by,
		has_open_blockers: open ? true : complete ? false : null,
	};
}

import { z } from "zod";
import type { GitHubApi } from "../github/client.js";
import { GitHubError } from "../github/http.js";
import { defaultIssueType } from "./issues.js";
import { parsed } from "./items.js";
import {
	type Board,
	BoardError,
	boardLabel,
	priorityFieldOf,
	same,
	stateOf,
} from "./model.js";

export interface RequiredField {
	name: string;
	type: string;
}

interface StatusOption {
	id: string;
	name: string;
	color: string;
	description: string;
}

export interface BoardSetup {
	board: Board;
	projectId: string;
	statusFieldId: string | null;
	statusOptions: StatusOption[];
	statusFieldMissing: boolean;
	missingColumns: string[];
	missingFields: RequiredField[];
	conflicts: string[];
}

export type IssueTypeState = "present" | "missing" | "disabled";

export class UnconfirmedChange extends GitHubError {
	constructor(message: string) {
		super(message);
		this.name = "UnconfirmedChange";
	}
}

const statusField = "Status";
const newOptionColor = "GRAY";

const boardQuery = `query SetupBoard($owner: String!, $number: Int!) {
	repositoryOwner(login: $owner) {
		__typename
		... on ProjectV2Owner {
			projectV2(number: $number) {
				id
				fields(first: 100) {
					totalCount
					nodes {
						... on ProjectV2FieldCommon { id name dataType }
						... on ProjectV2SingleSelectField { options { id name color description } }
					}
				}
			}
		}
	}
}`;

const workflowsQuery = `query BoardWorkflows($owner: String!, $number: Int!) {
	repositoryOwner(login: $owner) {
		... on ProjectV2Owner {
			projectV2(number: $number) {
				workflows(first: 100) { totalCount nodes { name enabled } }
			}
		}
	}
}`;

const typesQuery = `query OrganizationIssueTypes($owner: String!) {
	organization(login: $owner) {
		id
		issueTypes(first: 100) { totalCount nodes { id name isEnabled } }
	}
}`;

const statusOptionsMutation = `mutation SetStatusOptions($field: ID!, $options: [ProjectV2SingleSelectFieldOptionInput!]!) {
	updateProjectV2Field(input: { fieldId: $field, singleSelectOptions: $options }) {
		projectV2Field { ... on ProjectV2SingleSelectField { id options { id name } } }
	}
}`;

const createFieldMutation = `mutation CreateBoardField($project: ID!, $name: String!, $type: ProjectV2CustomFieldType!, $options: [ProjectV2SingleSelectFieldOptionInput!]) {
	createProjectV2Field(input: { projectId: $project, name: $name, dataType: $type, singleSelectOptions: $options }) {
		projectV2Field { ... on ProjectV2FieldCommon { id name dataType } }
	}
}`;

const createTypeMutation = `mutation CreateIssueType($owner: ID!, $name: String!, $enabled: Boolean!) {
	createIssueType(input: { ownerId: $owner, name: $name, isEnabled: $enabled }) {
		issueType { id name }
	}
}`;

const option = z.object({
	id: z.string(),
	name: z.string(),
	color: z.string(),
	description: z.string(),
});

const boardAnswer = z.object({
	repositoryOwner: z
		.object({
			__typename: z.string(),
			projectV2: z
				.object({
					id: z.string(),
					fields: z.object({
						totalCount: z.int(),
						nodes: z.array(
							z.object({
								id: z.string(),
								name: z.string(),
								dataType: z.string(),
								options: z.array(option).optional(),
							}),
						),
					}),
				})
				.nullish(),
		})
		.nullable(),
});

const workflowsAnswer = z.object({
	repositoryOwner: z
		.object({
			projectV2: z
				.object({
					workflows: z.object({
						totalCount: z.int(),
						nodes: z.array(
							z.object({ name: z.string(), enabled: z.boolean() }),
						),
					}),
				})
				.nullish(),
		})
		.nullable(),
});

const typesAnswer = z.object({
	organization: z
		.object({
			id: z.string(),
			issueTypes: z.object({
				totalCount: z.int(),
				nodes: z.array(
					z.object({
						id: z.string(),
						name: z.string(),
						isEnabled: z.boolean(),
					}),
				),
			}),
		})
		.nullable(),
});

const statusAnswer = z.object({
	updateProjectV2Field: z.object({
		projectV2Field: z.object({
			id: z.string(),
			options: z.array(z.object({ id: z.string(), name: z.string() })),
		}),
	}),
});

const fieldAnswer = z.object({
	createProjectV2Field: z.object({
		projectV2Field: z.object({ id: z.string(), name: z.string() }),
	}),
});

const typeAnswer = z.object({
	createIssueType: z.object({
		issueType: z.object({ id: z.string(), name: z.string() }),
	}),
});

function requiredFields(board: Board): RequiredField[] {
	const { byField, atField } = board.settings.claims;
	const fields = [
		{ name: byField, type: "TEXT" },
		{ name: atField, type: "TEXT" },
		{ name: priorityFieldOf(board), type: "NUMBER" },
	];
	return fields.filter(
		(field, index) =>
			fields.findIndex(
				(other) => other.name === field.name && other.type === field.type,
			) === index,
	);
}

function confirmed<T>(schema: z.ZodType<T>, answer: unknown, what: string): T {
	const result = schema.safeParse(answer);
	if (!result.success) {
		throw new UnconfirmedChange(
			`GitHub's ${what} answer is not usable, so the change may or may not have applied`,
		);
	}
	return result.data;
}

const ownerKind = (typename: string) =>
	typename === "Organization" ? "organization" : "user";

async function readBoard(github: GitHubApi, board: Board) {
	const notFound = new BoardError(
		`GitHub finds no project ${boardLabel(board)} that ${github.identity} can read`,
	);
	let answer: z.output<typeof boardAnswer>;
	try {
		answer = parsed(
			boardAnswer,
			await github.graphql(boardQuery, {
				owner: board.owner,
				number: board.number,
			}),
			"board setup",
		);
	} catch (error) {
		if (error instanceof GitHubError && error.status === 404) throw notFound;
		throw error;
	}
	const owner = answer.repositoryOwner;
	const project = owner?.projectV2;
	if (owner === null || project === null || project === undefined) {
		throw notFound;
	}
	if (project.fields.totalCount > project.fields.nodes.length) {
		throw new BoardError(
			`the board ${boardLabel(board)} has more fields than one answer lists`,
		);
	}
	return { kind: ownerKind(owner.__typename), project };
}

export async function inspectBoard(
	github: GitHubApi,
	board: Board,
): Promise<BoardSetup> {
	const { kind, project } = await readBoard(github, board);
	const fields = project.fields.nodes;
	const conflicts: string[] = [];
	if (kind !== board.config.ownerType) {
		conflicts.push(
			`the settings say ${board.owner} is ${board.config.ownerType === "user" ? "a user" : "an organization"}, and GitHub says it is ${kind === "user" ? "a user" : "an organization"}`,
		);
	}

	const { byField, atField } = board.settings.claims;
	const clashing = new Set<string>();
	for (const claim of [byField, atField]) {
		for (const fixed of [statusField, priorityFieldOf(board)]) {
			if (same(claim, fixed)) {
				clashing.add(claim);
				conflicts.push(
					`the claim field "${claim}" in the settings has the name of the board's ${fixed} field`,
				);
			}
		}
	}
	if (same(byField, atField)) {
		conflicts.push(
			`the claim fields "${byField}" and "${atField}" in the settings name one field`,
		);
	}

	const lookup = ({ name, type }: RequiredField) => {
		const exact = fields.find((field) => field.name === name);
		if (exact !== undefined) {
			if (exact.dataType === type) return exact;
			conflicts.push(
				`the board field "${name}" is ${exact.dataType}, and it must be ${type}`,
			);
			return null;
		}
		const cased = fields.find((field) => same(field.name, name));
		if (cased !== undefined) {
			conflicts.push(
				`the board field "${cased.name}" differs from "${name}" only in case, and the tools need "${name}" exactly`,
			);
			return null;
		}
		return undefined;
	};

	const columns = Object.values(board.config.statuses);
	const status = lookup({ name: statusField, type: "SINGLE_SELECT" });
	const statusOptions = status?.options ?? [];
	const missingFields = requiredFields(board).filter(
		(field) => !clashing.has(field.name) && lookup(field) === undefined,
	);
	return {
		board,
		projectId: project.id,
		statusFieldId: status?.id ?? null,
		statusOptions,
		statusFieldMissing: status === undefined,
		missingColumns:
			status === null
				? []
				: columns.filter(
						(column) =>
							!statusOptions.some((entry) => same(entry.name, column)),
					),
		missingFields,
		conflicts,
	};
}

export function needsSetup(setup: BoardSetup): boolean {
	return setup.missingColumns.length > 0 || setup.missingFields.length > 0;
}

const workflowsSettingNoStatus = [
	"Auto-add to project",
	"Auto-add sub-issues to project",
	"Auto-archive items",
	"Auto-close issue",
];

export async function statusWorkflows(
	github: GitHubApi,
	board: Board,
): Promise<string[]> {
	const answer = parsed(
		workflowsAnswer,
		await github.graphql(workflowsQuery, {
			owner: board.owner,
			number: board.number,
		}),
		"board workflows",
	);
	const workflows = answer.repositoryOwner?.projectV2?.workflows;
	if (workflows === undefined) {
		throw new BoardError(
			`GitHub finds no project ${boardLabel(board)} that ${github.identity} can read`,
		);
	}
	if (workflows.totalCount > workflows.nodes.length) {
		throw new BoardError(
			`the board ${boardLabel(board)} has more workflows than one answer lists`,
		);
	}
	return workflows.nodes
		.filter(
			(workflow) =>
				workflow.enabled &&
				!workflowsSettingNoStatus.some((name) => same(name, workflow.name)),
		)
		.map((workflow) => workflow.name);
}

export function unmappedColumns(setup: BoardSetup): string[] {
	return setup.statusOptions
		.map((option) => option.name)
		.filter((name) => stateOf(setup.board, name) === null);
}

export async function readIssueTypes(github: GitHubApi, owner: string) {
	const organization = parsed(
		typesAnswer,
		await github.graphql(typesQuery, { owner }),
		"issue types",
	).organization;
	if (organization === null) {
		throw new BoardError(`GitHub finds no organization ${owner}`);
	}
	const { totalCount, nodes } = organization.issueTypes;
	if (totalCount > nodes.length) {
		throw new BoardError(`${owner} has more issue types than one answer lists`);
	}
	const found = nodes.find((entry) => same(entry.name, defaultIssueType));
	const state: IssueTypeState =
		found === undefined ? "missing" : found.isEnabled ? "present" : "disabled";
	return { ownerId: organization.id, state };
}

const newOption = (name: string) => ({
	name,
	color: newOptionColor,
	description: "",
});

export async function addStatusColumns(
	github: GitHubApi,
	setup: BoardSetup,
): Promise<void> {
	const kept = setup.statusOptions.map(({ id, name, color, description }) => ({
		id,
		name,
		color,
		description,
	}));
	const field = confirmed(
		statusAnswer,
		await github.graphql(statusOptionsMutation, {
			field: setup.statusFieldId,
			options: [...kept, ...setup.missingColumns.map(newOption)],
		}),
		"Status update",
	).updateProjectV2Field.projectV2Field;
	const keptAll = kept.every((entry) =>
		field.options.some((answered) => answered.id === entry.id),
	);
	const addedAll = setup.missingColumns.every((column) =>
		field.options.some((answered) => same(answered.name, column)),
	);
	if (!keptAll || !addedAll) {
		throw new UnconfirmedChange(
			"GitHub's answer to the Status update does not list every option it should keep and add",
		);
	}
}

export async function createField(
	github: GitHubApi,
	setup: BoardSetup,
	field: RequiredField,
	options?: string[],
): Promise<void> {
	confirmed(
		fieldAnswer,
		await github.graphql(createFieldMutation, {
			project: setup.projectId,
			name: field.name,
			type: field.type,
			...(options === undefined ? {} : { options: options.map(newOption) }),
		}),
		"created field",
	);
}

export async function createStatusField(
	github: GitHubApi,
	setup: BoardSetup,
): Promise<void> {
	await createField(
		github,
		setup,
		{ name: statusField, type: "SINGLE_SELECT" },
		setup.missingColumns,
	);
}

export async function createDefaultIssueType(
	github: GitHubApi,
	ownerId: string,
): Promise<void> {
	confirmed(
		typeAnswer,
		await github.graphql(createTypeMutation, {
			owner: ownerId,
			name: defaultIssueType,
			enabled: true,
		}),
		"created issue type",
	);
}

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { defaultIssueType, projectIdOf } from "../board/issues.js";
import { type Board, BoardError, boardLabel } from "../board/model.js";
import {
	addStatusColumns,
	type BoardSetup,
	createDefaultIssueType,
	createField,
	createStatusField,
	inspectBoard,
	needsSetup,
	readIssueTypes,
	statusWorkflows,
	UnconfirmedChange,
	unmappedColumns,
} from "../board/setup.js";
import type { GitHubApi, GitHubClient } from "../github/client.js";
import { CredentialError } from "../github/credentials.js";
import { isCI } from "../github/runtime.js";
import { login } from "../settings/schema.js";
import { loginDifferences, teamDifferences } from "../settings/team.js";
import { owner, selectBoards, type ToolContext } from "./read.js";
import { answer, safeMessage } from "./respond.js";

const setupIdentity = "the setup login";

const ciRefusal =
	"check_setup and setup_board act as the person who runs them, through their own gh login, so they do not run in CI. Run them on your own machine.";

const labels = "none required: no tool reads or writes a label";

const userTypes = (board: Board) =>
	`${board.owner} is a user account, and only an organization has issue types`;

export const loginInput = login
	.optional()
	.describe("The gh login to act as. By default, gh's active login.");

const checkInput = z.object({ owner: owner.optional(), login: loginInput });
const setupInput = z.object({
	owner: owner.describe("The owner whose boards to set up."),
	login: loginInput,
});

export function setupApi(
	client: GitHubClient,
	name?: string,
	refusal = ciRefusal,
): GitHubApi {
	if (isCI()) throw new BoardError(refusal);
	return client.forToken(setupIdentity, {
		mode: "token",
		env: "GITHUB_TOKEN",
		login: name,
	});
}

const boardRef = (board: Board) => ({
	owner: board.owner,
	number: board.number,
	owner_type: board.config.ownerType,
});

async function issueTypeReport(github: GitHubApi, board: Board) {
	if (board.config.ownerType === "user") {
		return {
			name: defaultIssueType,
			state: "skipped",
			reason: userTypes(board),
		};
	}
	try {
		const { state } = await readIssueTypes(github, board.owner);
		return { name: defaultIssueType, state };
	} catch (error) {
		return { name: defaultIssueType, state: null, error: safeMessage(error) };
	}
}

async function appReport(client: GitHubClient, board: Board, role: string) {
	const entry = board.settings.roles[role];
	const identity =
		entry === undefined ? undefined : board.settings.identities[entry.identity];
	if (entry === undefined || identity?.mode !== "app") {
		return {
			app_installed: null,
			app_note: "the role's identity is not an App",
		};
	}
	if (board.config.ownerType === "user") {
		return {
			app_installed: null,
			app_note: "a role acts as its fallback on a user-owned board",
		};
	}
	try {
		return {
			app_installed: await client.appInstalled(
				board.settings,
				entry.identity,
				board.owner,
			),
		};
	} catch (error) {
		return {
			app_installed: null,
			app_error: safeMessage(
				error instanceof CredentialError ? error.forRole(role) : error,
			),
		};
	}
}

async function roleReport(client: GitHubClient, board: Board, role: string) {
	const app = await appReport(client, board, role);
	let github: GitHubApi;
	let login: string;
	try {
		github = await client.forRole(board.settings, role, board.owner);
		login = await github.login();
	} catch {
		return {
			login: null,
			report: {
				name: role,
				identity: null,
				resolves: false,
				reads_board: null,
				...app,
				error: `the identity of ${role} is not available`,
			},
		};
	}
	try {
		await projectIdOf(github, board);
		return {
			login,
			report: {
				name: role,
				identity: github.identity,
				resolves: true,
				reads_board: true,
				...app,
			},
		};
	} catch (error) {
		return {
			login,
			report: {
				name: role,
				identity: github.identity,
				resolves: true,
				reads_board: false,
				...app,
				read_error: safeMessage(error),
			},
		};
	}
}

async function teamReport(
	github: GitHubApi,
	board: Board,
	roles: { name: string; login: string | null }[],
) {
	const logins = new Map(roles.map(({ name, login }) => [name, login]));
	const reviewResolves = roles.some(
		({ name, login }) =>
			login !== null &&
			Object.hasOwn(board.settings.roles, name) &&
			board.settings.roles[name]?.kind === "review",
	);
	const setupLogin = reviewResolves
		? await github.login().catch(() => null)
		: undefined;
	const differences = [
		...teamDifferences(board.settings, board.config.statuses),
		...loginDifferences(board.settings, logins, setupLogin),
	];
	return { matches: differences.length === 0, differences };
}

const workflowWarning = (unmapped: string[] | null) =>
	`GitHub does not say which Status column a built-in workflow sets. The workflows in status_setting set an item's Status by themselves, ${unmapped === null ? "and the board's Status columns could not be read" : `and no state maps the columns ${unmapped.map((name) => `"${name}"`).join(", ")}`}. An item a workflow puts in a column no state maps has no state, so every move of it is refused. In the project's Workflows settings, set each of these workflows to a column a state maps, or turn it off. setup_board changes no workflow.`;

function workflowReport(
	workflows: { value: string[] } | { error: string },
	unmapped: string[] | null,
) {
	if ("error" in workflows) {
		return { status_setting: null, error: workflows.error };
	}
	const names = workflows.value;
	return {
		status_setting: names,
		unmapped_columns: unmapped,
		...(names.length > 0 && (unmapped === null || unmapped.length > 0)
			? { warning: workflowWarning(unmapped) }
			: {}),
	};
}

function missing(setup: BoardSetup) {
	return {
		status_field: setup.statusFieldMissing,
		status_columns: setup.missingColumns,
		fields: setup.missingFields,
	};
}

async function checkBoard(
	client: GitHubClient,
	github: GitHubApi,
	board: Board,
) {
	const settled = <T>(pending: Promise<T>) =>
		pending.then(
			(value) => ({ value }),
			(error: unknown) => ({ error: safeMessage(error) }),
		);
	const [setup, workflows, issueType, resolved] = await Promise.all([
		settled(inspectBoard(github, board)),
		settled(statusWorkflows(github, board)),
		issueTypeReport(github, board),
		Promise.all(
			Object.keys(board.settings.roles).map(async (role) => ({
				name: role,
				...(await roleReport(client, board, role)),
			})),
		),
	]);
	const common = {
		issue_type: issueType,
		labels,
		roles: resolved.map(({ report }) => report),
		team: await teamReport(github, board, resolved),
	};
	if ("error" in setup) {
		return {
			...boardRef(board),
			needs_setup: null,
			error: setup.error,
			workflows: workflowReport(workflows, null),
			...common,
		};
	}
	return {
		...boardRef(board),
		needs_setup: needsSetup(setup.value) || issueType.state === "missing",
		missing: missing(setup.value),
		conflicts: setup.value.conflicts,
		workflows: workflowReport(workflows, unmappedColumns(setup.value)),
		...common,
	};
}

async function checkSetup(
	{ client, registry }: ToolContext,
	input: z.output<typeof checkInput>,
) {
	const github = setupApi(client, input.login);
	const { boards, unloaded } = await selectBoards(registry, input.owner);
	return {
		boards: await Promise.all(
			boards.map((board) => checkBoard(client, github, board)),
		),
		...unloaded,
	};
}

interface Failure {
	change: string;
	error: string;
}

interface Tally {
	tried: number;
	unconfirmed: number;
}

async function attempt(
	tally: Tally,
	failed: Failure[],
	change: string,
	write: () => Promise<void>,
): Promise<boolean> {
	tally.tried += 1;
	try {
		await write();
		return true;
	} catch (error) {
		if (error instanceof UnconfirmedChange) tally.unconfirmed += 1;
		failed.push({ change, error: safeMessage(error) });
		return false;
	}
}

async function setupOne(github: GitHubApi, setup: BoardSetup, tally: Tally) {
	const failed: Failure[] = [];
	const added = {
		status_field: false,
		status_columns: [] as string[],
		fields: [] as { name: string; type: string }[],
	};
	if (setup.statusFieldMissing) {
		if (
			await attempt(tally, failed, "create the Status field", () =>
				createStatusField(github, setup),
			)
		) {
			added.status_field = true;
			added.status_columns = setup.missingColumns;
		}
	} else if (setup.missingColumns.length > 0) {
		if (
			await attempt(tally, failed, "add the missing Status columns", () =>
				addStatusColumns(github, setup),
			)
		) {
			added.status_columns = setup.missingColumns;
		}
	}
	for (const field of setup.missingFields) {
		if (
			await attempt(tally, failed, `create the field "${field.name}"`, () =>
				createField(github, setup, field),
			)
		) {
			added.fields.push(field);
		}
	}
	return { ...boardRef(setup.board), added, failed };
}

async function setupIssueType(github: GitHubApi, board: Board, tally: Tally) {
	if (board.config.ownerType === "user") {
		return {
			name: defaultIssueType,
			result: "skipped",
			reason: userTypes(board),
		};
	}
	let read: Awaited<ReturnType<typeof readIssueTypes>>;
	try {
		read = await readIssueTypes(github, board.owner);
	} catch (error) {
		return {
			name: defaultIssueType,
			result: "not_read",
			error: safeMessage(error),
		};
	}
	const { ownerId, state } = read;
	if (state === "present") return { name: defaultIssueType, result: state };
	if (state === "disabled") {
		return {
			name: defaultIssueType,
			result: state,
			reason: `${board.owner} has the issue type ${defaultIssueType}, and it is disabled. Setup changes no existing issue type, so enable it in the organization's settings.`,
		};
	}
	tally.tried += 1;
	try {
		await createDefaultIssueType(github, ownerId);
		return { name: defaultIssueType, result: "created" };
	} catch (error) {
		if (error instanceof UnconfirmedChange) tally.unconfirmed += 1;
		return {
			name: defaultIssueType,
			result: "failed",
			error: safeMessage(error),
		};
	}
}

function outcome(changed: boolean, ok: boolean, tally: Tally): string {
	if (tally.unconfirmed > 0) {
		return "GitHub took a change whose answer does not confirm it, so it may have applied in part. See failed, and run check_setup to see the board as it is now.";
	}
	if (ok) {
		return changed
			? "setup added what the boards were missing"
			: "the boards already have everything setup adds, so nothing changed";
	}
	if (changed) return "some changes applied and some did not. See failed.";
	return tally.tried > 0
		? "no change applied. See failed."
		: "a read did not succeed before any change, so nothing changed. See issue_type.";
}

async function setupBoards(
	{ client, registry }: ToolContext,
	input: z.output<typeof setupInput>,
) {
	const github = setupApi(client, input.login);
	const boards = await registry.ownerBoards(input.owner);
	const first = boards[0];
	if (first === undefined) {
		throw new BoardError(
			`${input.owner} has no settings file, so it has no board to set up`,
		);
	}
	const setups = await Promise.all(
		boards.map((board) => inspectBoard(github, board)),
	);
	const conflicts = setups.flatMap((setup) =>
		setup.conflicts.map(
			(conflict) => `${boardLabel(setup.board)}: ${conflict}`,
		),
	);
	if (conflicts.length > 0) {
		throw new BoardError(
			[
				"setup changed nothing, because these need a person to resolve them:",
				...conflicts,
			].join("\n"),
		);
	}
	const tally: Tally = { tried: 0, unconfirmed: 0 };
	const results = [];
	for (const setup of setups) {
		results.push(
			needsSetup(setup)
				? await setupOne(github, setup, tally)
				: {
						...boardRef(setup.board),
						added: { status_field: false, status_columns: [], fields: [] },
						failed: [],
					},
		);
	}
	const issueType = await setupIssueType(github, first, tally);
	const changed =
		issueType.result === "created" ||
		results.some(
			({ added }) =>
				added.status_field ||
				added.status_columns.length > 0 ||
				added.fields.length > 0,
		);
	const ok =
		!["failed", "not_read"].includes(issueType.result) &&
		results.every((result) => result.failed.length === 0);
	return {
		owner: input.owner,
		changed,
		ok,
		message: outcome(changed, ok, tally),
		boards: results,
		issue_type: issueType,
		labels,
	};
}

export function registerSetupTools(server: McpServer, context: ToolContext) {
	server.registerTool(
		"check_setup",
		{
			description:
				"Check what each configured board is missing, changing nothing. Reports missing Status columns, claim fields and the priority field, which the fields map names and is Priority by default, fields with the right name but the wrong type, and the default issue type on an organization. Reports the board's enabled built-in workflows that set Status, and warns when the board has Status columns no state maps, because GitHub does not say which column a workflow sets. For each role, reports whether its identity resolves, whether it can read the board and whether its App is installed on the owner. In team, compares the settings with what the roles lestrade, watson and holmes need: the eight logical states, each role, its kind, lane and moves, and a login of its own for the review role. Acts as your gh login, so it does not run in CI.",
			inputSchema: checkInput,
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		answer((input) => checkSetup(context, input)),
	);
	server.registerTool(
		"setup_board",
		{
			description:
				"Add what an owner's boards are missing: Status columns, keeping every existing option, the claim fields as text, the priority field the fields map names, Priority by default, as a number, and the default issue type on an organization. Never renames, retypes or deletes anything, and refuses without a change when a field has the right name but the wrong type. A second run changes nothing and says so. Changes no workflow. Acts as your gh login, so it does not run in CI.",
			inputSchema: setupInput,
			annotations: {
				readOnlyHint: false,
				openWorldHint: true,
				destructiveHint: false,
				idempotentHint: true,
			},
		},
		answer((input) => setupBoards(context, input)),
	);
}

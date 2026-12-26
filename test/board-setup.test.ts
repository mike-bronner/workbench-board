import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { createServer } from "../src/server.js";
import { teamRoles } from "../src/settings/team.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const adminToken = `gho_${"D1".repeat(18)}`;
const otherAdminToken = `gho_${"D2".repeat(18)}`;
const buildToken = `gho_${"B3".repeat(18)}`;
const installationToken = `ghs_${"I4".repeat(18)}`;
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs1", format: "pem" })
	.toString();

interface Call {
	method: string;
	path: string;
	auth: string | undefined;
	query: string | undefined;
	operation: string | undefined;
	variables: Record<string, unknown> | undefined;
}

type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply;

type ExecFileCallback = (error: unknown, stdout: string) => void;
const execFileMock = vi.mocked(
	execFile as unknown as (
		command: string,
		args: string[],
		options: object,
		callback: ExecFileCallback,
	) => void,
);

let client: Client | undefined;

afterEach(async () => {
	await client?.close();
	client = undefined;
	execFileMock.mockReset();
});

const gh = "gh auth token --hostname github.com";
const localCommands: Record<string, string> = {
	[gh]: adminToken,
	[`${gh} --user admin-two`]: otherAdminToken,
	[`${gh} --user jdoe-build`]: buildToken,
	"security find-generic-password -s workbench-board -a build-app -w": pem,
};

function fake(
	options: {
		env?: Record<string, string>;
		commands?: Record<string, string>;
		rest?: Record<string, Reply | Route>;
		graphql?: Record<string, Reply | Route>;
	} = {},
) {
	const calls: Call[] = [];
	const commands: string[] = [];
	for (const name of [
		"CI",
		"GITHUB_ACTIONS",
		"GITHUB_TOKEN",
		"BUILD_TOKEN",
		"WORKBENCH_BOARD_OWNERS",
		"WORKBENCH_BOARD_SETTINGS_REFS",
	]) {
		vi.stubEnv(name, undefined);
	}
	for (const [name, value] of Object.entries(options.env ?? {})) {
		vi.stubEnv(name, value);
	}
	execFileMock.mockImplementation((name, args, _options, callback) => {
		const command = [name, ...args].join(" ");
		commands.push(command);
		const result = (options.commands ?? localCommands)[command];
		queueMicrotask(() =>
			result === undefined
				? callback(Object.assign(new Error("failed"), { code: 1 }), "")
				: callback(null, result),
		);
	});
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const body =
			typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			auth: new Headers(init?.headers)
				.get("authorization")
				?.replace(/^Bearer /, ""),
			query: body?.query,
			operation: /^(?:query|mutation) (\w+)/.exec(body?.query ?? "")?.[1],
			variables: body?.variables,
		};
		calls.push(call);
		const route =
			call.operation === undefined
				? options.rest?.[`${call.method} ${call.path}`]
				: options.graphql?.[call.operation];
		const reply =
			route === undefined
				? { status: 404, body: { message: "Not Found" } }
				: typeof route === "function"
					? route(call)
					: route;
		return new Response(
			reply.body === undefined ? null : JSON.stringify(reply.body),
			{ status: reply.status },
		);
	});
	return { calls, commands };
}

const acmeBoard = `
  - owner: acme
    ownerType: organization
    project: 4
    repos: [acme/api]
    statuses:
      triage: Inbox
      development: In progress
      review: In review
      done: Done`;

const soloBoard = `
  - owner: solo
    ownerType: user
    project: 3
    repos: [solo/app]
    statuses:
      triage: Inbox
      development: In progress
      review: In review
      done: Done`;

const roles = `
identities:
  build-token:
    mode: token
    env: BUILD_TOKEN
    login: jdoe-build
roles:
  watson:
    kind: build
    identity: build-token
    transitions:
      - from: triage
        to: development
claims:
  staleAfterMinutes: 240
`;

const settingsFile = (board: string, roleSection = roles) =>
	`boards:${board}\n${roleSection}`;

const contents = (text: string): Reply => ({
	status: 200,
	body: {
		type: "file",
		encoding: "base64",
		content: Buffer.from(text).toString("base64"),
	},
});

const settingsRoute = (owner: string) =>
	`GET /repos/${owner}/.github/contents/.workbench-board.yml`;

interface Option {
	id: string;
	name: string;
	color: string;
	description: string;
}

interface Field {
	id: string;
	name: string;
	dataType: string;
	options?: Option[];
}

interface BoardState {
	typename: "Organization" | "User";
	projectId: string;
	fields: Field[];
	types: { id: string; name: string; isEnabled: boolean }[];
	workflows?: { name: string; enabled: boolean }[];
}

const newProjectWorkflows = [
	{ name: "Item added to project", enabled: true },
	{ name: "Item reopened", enabled: true },
	{ name: "Item closed", enabled: true },
	{ name: "Pull request merged", enabled: true },
	{ name: "Auto-close issue", enabled: true },
	{ name: "Auto-archive items", enabled: true },
	{ name: "Auto-add to project", enabled: false },
	{ name: "Pull request linked to issue", enabled: false },
	{ name: "Code changes requested", enabled: false },
	{ name: "Code review approved", enabled: false },
];
const newProjectStatusWorkflows = [
	"Item added to project",
	"Item reopened",
	"Item closed",
	"Pull request merged",
];

const existingOptions: Option[] = [
	{ id: "opt-inbox", name: "Inbox", color: "BLUE", description: "New work" },
	{ id: "opt-done", name: "Done", color: "GREEN", description: "" },
	{ id: "opt-icebox", name: "Icebox", color: "PURPLE", description: "Later" },
];

function partialBoard(): BoardState {
	return {
		typename: "Organization",
		projectId: "PVT_acme4",
		fields: [
			{ id: "F_title", name: "Title", dataType: "TITLE" },
			{
				id: "F_status",
				name: "Status",
				dataType: "SINGLE_SELECT",
				options: existingOptions.map((entry) => ({ ...entry })),
			},
			{ id: "F_estimate", name: "Estimate", dataType: "NUMBER" },
		],
		types: [{ id: "IT_bug", name: "Bug", isEnabled: true }],
	};
}

function completeBoard(): BoardState {
	return {
		typename: "Organization",
		projectId: "PVT_acme4",
		fields: [
			{
				id: "F_status",
				name: "Status",
				dataType: "SINGLE_SELECT",
				options: ["Inbox", "In Progress", "In review", "Done"].map((name) => ({
					id: `opt-${name}`,
					name,
					color: "GRAY",
					description: "",
				})),
			},
			{ id: "F_by", name: "Claimed by", dataType: "TEXT" },
			{ id: "F_at", name: "Claimed at", dataType: "TEXT" },
			{ id: "F_priority", name: "Priority", dataType: "NUMBER" },
		],
		types: [{ id: "IT_pbi", name: "pbi", isEnabled: true }],
	};
}

function boardRoutes(state: BoardState): Record<string, Route> {
	return {
		SetupBoard: () => ({
			status: 200,
			body: {
				data: {
					repositoryOwner: {
						__typename: state.typename,
						projectV2: {
							id: state.projectId,
							fields: {
								totalCount: state.fields.length,
								nodes: state.fields,
							},
						},
					},
				},
			},
		}),
		BoardWorkflows: () => {
			const workflows = state.workflows ?? newProjectWorkflows;
			return {
				status: 200,
				body: {
					data: {
						repositoryOwner: {
							projectV2: {
								workflows: {
									totalCount: workflows.length,
									nodes: workflows,
								},
							},
						},
					},
				},
			};
		},
		OrganizationIssueTypes: () => ({
			status: 200,
			body: {
				data: {
					organization: {
						id: "O_acme",
						issueTypes: {
							totalCount: state.types.length,
							nodes: state.types,
						},
					},
				},
			},
		}),
		SetStatusOptions: (call) => {
			const field = state.fields.find(
				(entry) => entry.id === call.variables?.field,
			);
			const sent = call.variables?.options as Partial<Option>[];
			if (field === undefined) return { status: 200, body: { errors: [] } };
			field.options = sent.map((entry, index) => ({
				id: entry.id ?? `opt-new-${index}`,
				name: entry.name ?? "",
				color: entry.color ?? "",
				description: entry.description ?? "",
			}));
			return {
				status: 200,
				body: {
					data: {
						updateProjectV2Field: {
							projectV2Field: {
								id: field.id,
								options: field.options.map(({ id, name }) => ({ id, name })),
							},
						},
					},
				},
			};
		},
		CreateBoardField: (call) => {
			const name = String(call.variables?.name);
			const field: Field = {
				id: `F_new_${name}`,
				name,
				dataType: String(call.variables?.type),
				...(call.variables?.options === undefined
					? {}
					: {
							options: (call.variables.options as Option[]).map(
								(entry, index) => ({ ...entry, id: `opt-made-${index}` }),
							),
						}),
			};
			state.fields.push(field);
			return {
				status: 200,
				body: {
					data: {
						createProjectV2Field: {
							projectV2Field: {
								id: field.id,
								name: field.name,
								dataType: field.dataType,
							},
						},
					},
				},
			};
		},
		CreateIssueType: (call) => {
			const name = String(call.variables?.name);
			state.types.push({ id: "IT_new", name, isEnabled: true });
			return {
				status: 200,
				body: {
					data: { createIssueType: { issueType: { id: "IT_new", name } } },
				},
			};
		},
	};
}

const projectReply = (id: string | null): Reply => ({
	status: 200,
	body: {
		data: {
			repositoryOwner: { projectV2: id === null ? null : { id } },
		},
	},
});

const userRoute: Route = (call) =>
	call.auth === buildToken
		? { status: 200, body: { login: "jdoe-build" } }
		: { status: 200, body: { login: "admin" } };

async function connect() {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await createServer().connect(serverSide);
	client = new Client({ name: "setup-test", version: "0.0.0" });
	await client.connect(clientSide);
	return client;
}

async function call(name: string, args: Record<string, unknown> = {}) {
	const result = await (client ?? (await connect())).callTool({
		name,
		arguments: args,
	});
	const text = (result.content as { type: string; text: string }[])
		.map((part) => part.text)
		.join("");
	return {
		isError: result.isError === true,
		text,
		json: () => JSON.parse(text),
	};
}

const mutations = (calls: Call[]) =>
	calls.filter((entry) => entry.query?.startsWith("mutation"));

function expectNoCredentialSource(text: string) {
	for (const secret of [
		adminToken,
		otherAdminToken,
		buildToken,
		installationToken,
		pem.split("\n")[1] ?? "",
		"BUILD_TOKEN",
		"BUILD_APP_KEY",
		"GITHUB_TOKEN",
		"Keychain",
		"keychain",
		"environment variable",
		"jdoe-build",
		"admin-two",
	]) {
		expect(text).not.toContain(secret);
	}
}

const withPriority = (field: string) =>
	`${acmeBoard}\n    fields:\n      priority: ${field}`;

const acmeSetup = (
	state: BoardState,
	extra: Record<string, Reply | Route> = {},
	settings = settingsFile(acmeBoard),
) =>
	fake({
		rest: {
			[settingsRoute("acme")]: contents(settings),
			"GET /user": userRoute,
		},
		graphql: {
			...boardRoutes(state),
			ProjectId: projectReply(state.projectId),
			...extra,
		},
	});

describe("check_setup", () => {
	it("reports every missing column, field and issue type, changing nothing", async () => {
		const { calls } = acmeSetup(partialBoard());

		const result = await call("check_setup", { owner: "acme" });

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			boards: [
				{
					owner: "acme",
					number: 4,
					owner_type: "organization",
					needs_setup: true,
					missing: {
						status_field: false,
						status_columns: ["In progress", "In review"],
						fields: [
							{ name: "Claimed by", type: "TEXT" },
							{ name: "Claimed at", type: "TEXT" },
							{ name: "Priority", type: "NUMBER" },
						],
					},
					conflicts: [],
					workflows: {
						status_setting: newProjectStatusWorkflows,
						unmapped_columns: ["Icebox"],
						warning:
							"GitHub does not say which Status column a built-in workflow sets. The workflows in status_setting set an item's Status by themselves, and no state maps the columns \"Icebox\". An item a workflow puts in a column no state maps has no state, so every move of it is refused. In the project's Workflows settings, set each of these workflows to a column a state maps, or turn it off. setup_board changes no workflow.",
					},
					issue_type: { name: "PBI", state: "missing" },
					labels: "none required: no tool reads or writes a label",
					roles: [
						{
							name: "watson",
							identity: "build-token",
							resolves: true,
							reads_board: true,
							app_installed: null,
							app_note: "the role's identity is not an App",
						},
					],
					team: {
						matches: false,
						differences: [
							'the board maps no Status column to the state "backlog"',
							'the board maps no Status column to the state "ready"',
							'the board maps no Status column to the state "approved"',
							'the board maps no Status column to the state "escalated"',
							"the settings have no role lestrade",
							"the lane of watson is triage, and the team needs ready, development",
							"watson cannot move from ready to development, which the team needs",
							"watson cannot move from development to review, which the team needs",
							"watson cannot move from development to triage, which the team needs",
							"watson cannot move from approved to review, which the team needs",
							"watson cannot move from ready to escalated, which the team needs",
							"watson cannot move from development to escalated, which the team needs",
							"watson cannot move from review to escalated, which the team needs",
							"watson cannot move from approved to escalated, which the team needs",
							"the settings have no role holmes",
						],
					},
				},
			],
		});
		expect(mutations(calls)).toEqual([]);
		expect(
			calls.find((entry) => entry.operation === "SetupBoard"),
		).toMatchObject({
			auth: adminToken,
			variables: { owner: "acme", number: 4 },
		});
		expect(
			calls.find((entry) => entry.operation === "OrganizationIssueTypes"),
		).toMatchObject({ auth: adminToken, variables: { owner: "acme" } });
		expect(
			calls.find((entry) => entry.operation === "ProjectId"),
		).toMatchObject({
			auth: buildToken,
			variables: { owner: "acme", number: 4 },
		});
		expectNoCredentialSource(result.text);
	});

	it("requires the priority field the fields map names, and no field named Priority", async () => {
		acmeSetup(partialBoard(), {}, settingsFile(withPriority("Estimate")));

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.missing.fields).toEqual([
			{ name: "Claimed by", type: "TEXT" },
			{ name: "Claimed at", type: "TEXT" },
		]);
		expect(board.conflicts).toEqual([]);
	});

	it("reports a mapped priority field with the wrong type", async () => {
		acmeSetup(partialBoard(), {}, settingsFile(withPriority("Title")));

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.conflicts).toEqual([
			'the board field "Title" is TITLE, and it must be NUMBER',
		]);
		expect(board.missing.fields).toEqual([
			{ name: "Claimed by", type: "TEXT" },
			{ name: "Claimed at", type: "TEXT" },
		]);
	});

	it("lets a claim field be named Priority when the fields map names another priority field", async () => {
		const { calls } = fake({
			rest: {
				[settingsRoute("acme")]: contents(
					settingsFile(
						withPriority("Estimate"),
						roles.replace("claims:\n", "claims:\n  byField: priority\n"),
					),
				),
				"GET /user": userRoute,
			},
			graphql: {
				...boardRoutes(partialBoard()),
				ProjectId: projectReply("PVT_acme4"),
			},
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.conflicts).toEqual([]);
		expect(board.missing.fields).toEqual([
			{ name: "priority", type: "TEXT" },
			{ name: "Claimed at", type: "TEXT" },
		]);
		expect(mutations(calls)).toEqual([]);
	});

	it("reports a field with the right name but the wrong type, and one named in another case", async () => {
		const state = completeBoard();
		state.fields = state.fields
			.filter((entry) => entry.name !== "Claimed at")
			.map((entry) =>
				entry.name === "Priority" ? { ...entry, dataType: "TEXT" } : entry,
			);
		state.fields.push({ id: "F_case", name: "claimed AT", dataType: "TEXT" });
		const { calls } = acmeSetup(state);

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board).toMatchObject({
			needs_setup: false,
			missing: { status_field: false, status_columns: [], fields: [] },
			conflicts: [
				'the board field "claimed AT" differs from "Claimed at" only in case, and the tools need "Claimed at" exactly',
				'the board field "Priority" is TEXT, and it must be NUMBER',
			],
			issue_type: { name: "PBI", state: "present" },
		});
		expect(mutations(calls)).toEqual([]);
	});

	it("warns about enabled status-setting workflows on a new project whose Todo column no state maps, without counting it as setup", async () => {
		const state = completeBoard();
		const status = state.fields.find((entry) => entry.name === "Status");
		status?.options?.push({
			id: "opt-todo",
			name: "Todo",
			color: "GRAY",
			description: "",
		});
		const { calls } = acmeSetup(state);

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.needs_setup).toBe(false);
		expect(board.workflows).toEqual({
			status_setting: newProjectStatusWorkflows,
			unmapped_columns: ["Todo"],
			warning: expect.stringContaining(
				'no state maps the columns "Todo". An item a workflow puts in a column no state maps has no state, so every move of it is refused.',
			),
		});
		expect(
			calls.find((entry) => entry.operation === "BoardWorkflows"),
		).toMatchObject({
			auth: adminToken,
			variables: { owner: "acme", number: 4 },
		});
		expect(mutations(calls)).toEqual([]);
	});

	it("names enabled status-setting workflows without a warning when every Status column maps to a state", async () => {
		const state = completeBoard();
		state.workflows = [
			...newProjectWorkflows,
			{ name: "Pull request linked to issue", enabled: true },
			{ name: "A workflow GitHub adds later", enabled: true },
		];
		acmeSetup(state);

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.workflows).toEqual({
			status_setting: [
				...newProjectStatusWorkflows,
				"Pull request linked to issue",
				"A workflow GitHub adds later",
			],
			unmapped_columns: [],
		});
	});

	it("gives no warning when only the four workflows that set no Status are enabled, even with an unmapped column", async () => {
		const state = partialBoard();
		state.workflows = [
			{ name: "Item added to project", enabled: false },
			{ name: "Auto-add to project", enabled: true },
			{ name: "Auto-add sub-issues to project", enabled: true },
			{ name: "Auto-archive items", enabled: true },
			{ name: "auto-close issue", enabled: true },
		];
		acmeSetup(state);

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.workflows).toEqual({
			status_setting: [],
			unmapped_columns: ["Icebox"],
		});
	});

	it("warns about the workflows when the board's columns cannot be read", async () => {
		acmeSetup(completeBoard(), {
			SetupBoard: { status: 502, body: { message: "Bad Gateway" } },
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.needs_setup).toBeNull();
		expect(board.workflows).toEqual({
			status_setting: newProjectStatusWorkflows,
			unmapped_columns: null,
			warning: expect.stringContaining(
				"by themselves, and the board's Status columns could not be read.",
			),
		});
	});

	it.each([
		[
			"a failed read",
			{ status: 502, body: { message: "Bad Gateway" } },
			"POST /graphql failed with 502: Bad Gateway",
		],
		[
			"more workflows than one answer lists",
			{
				status: 200,
				body: {
					data: {
						repositoryOwner: {
							projectV2: {
								workflows: {
									totalCount: 101,
									nodes: [{ name: "Item closed", enabled: true }],
								},
							},
						},
					},
				},
			},
			"the board acme#4 has more workflows than one answer lists",
		],
		[
			"no project",
			{ status: 200, body: { data: { repositoryOwner: { projectV2: null } } } },
			"GitHub finds no project acme#4 that the setup login can read",
		],
	])(
		"reports the workflows as unknown after %s, and the rest of the board",
		async (_case, reply: Reply, error) => {
			acmeSetup(completeBoard(), { BoardWorkflows: reply });

			const board = (await call("check_setup", { owner: "acme" })).json()
				.boards[0];

			expect(board).toMatchObject({
				needs_setup: false,
				workflows: { status_setting: null, error },
			});
		},
	);

	it("reports a complete board as needing no setup", async () => {
		acmeSetup(completeBoard());

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board).toMatchObject({
			needs_setup: false,
			missing: { status_field: false, status_columns: [], fields: [] },
			conflicts: [],
			issue_type: { name: "PBI", state: "present" },
		});
	});

	it("reports a missing Status field with every column missing, and a disabled issue type", async () => {
		const state = completeBoard();
		state.fields = state.fields.filter((entry) => entry.name !== "Status");
		state.types = [{ id: "IT_pbi", name: "PBI", isEnabled: false }];
		acmeSetup(state);

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board).toMatchObject({
			needs_setup: true,
			missing: {
				status_field: true,
				status_columns: ["Inbox", "In progress", "In review", "Done"],
				fields: [],
			},
			issue_type: { name: "PBI", state: "disabled" },
		});
	});

	it("skips issue types on a user account with a reason", async () => {
		const state = completeBoard();
		state.typename = "User";
		const { calls } = fake({
			rest: {
				[settingsRoute("solo")]: contents(settingsFile(soloBoard)),
				"GET /user": userRoute,
			},
			graphql: { ...boardRoutes(state), ProjectId: projectReply("PVT_solo3") },
		});

		const board = (await call("check_setup", { owner: "solo" })).json()
			.boards[0];

		expect(board).toMatchObject({
			owner_type: "user",
			needs_setup: false,
			conflicts: [],
			issue_type: {
				name: "PBI",
				state: "skipped",
				reason:
					"solo is a user account, and only an organization has issue types",
			},
		});
		expect(calls.map((entry) => entry.operation)).not.toContain(
			"OrganizationIssueTypes",
		);
	});

	it("reports an issue type read that fails, and the rest of the board", async () => {
		acmeSetup(completeBoard(), {
			OrganizationIssueTypes: {
				status: 200,
				body: { errors: [{ type: "FORBIDDEN", message: "Not allowed" }] },
			},
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board).toMatchObject({
			needs_setup: false,
			conflicts: [],
			issue_type: {
				name: "PBI",
				state: null,
				error: "GraphQL request failed: Not allowed",
			},
		});
	});

	it("reports a board with more fields than one answer lists", async () => {
		const state = completeBoard();
		acmeSetup(state, {
			SetupBoard: (entry) => {
				const reply = boardRoutes(state).SetupBoard?.(entry) as {
					status: number;
					body: {
						data: {
							repositoryOwner: {
								projectV2: { fields: { totalCount: number } };
							};
						};
					};
				};
				reply.body.data.repositoryOwner.projectV2.fields.totalCount = 101;
				return reply;
			},
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board).toMatchObject({
			needs_setup: null,
			error: "the board acme#4 has more fields than one answer lists",
		});
	});

	it("reports an owner with more issue types than one answer lists", async () => {
		acmeSetup(completeBoard(), {
			OrganizationIssueTypes: {
				status: 200,
				body: {
					data: {
						organization: {
							id: "O_acme",
							issueTypes: { totalCount: 101, nodes: [] },
						},
					},
				},
			},
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.issue_type).toEqual({
			name: "PBI",
			state: null,
			error: "acme has more issue types than one answer lists",
		});
	});

	it("reports an owner type GitHub disagrees with as a conflict", async () => {
		const state = completeBoard();
		state.typename = "User";
		acmeSetup(state);

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.conflicts).toEqual([
			"the settings say acme is an organization, and GitHub says it is a user",
		]);
	});

	it("reports a board the setup login cannot read, and still checks the roles", async () => {
		acmeSetup(completeBoard(), {
			SetupBoard: {
				status: 200,
				body: {
					data: { repositoryOwner: null },
					errors: [{ type: "NOT_FOUND", message: "Could not resolve" }],
				},
			},
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board).toMatchObject({
			needs_setup: null,
			error: "GitHub finds no project acme#4 that the setup login can read",
			roles: [{ name: "watson", resolves: true, reads_board: true }],
		});
		expect(board).not.toHaveProperty("missing");
	});

	it("reports for each role whether it resolves, reads the board and has its App installed, naming no credential source", async () => {
		const appRoles = `
identities:
  build-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: workbench-board
        account: build-app
      env: BUILD_APP_KEY
  lone-app:
    mode: app
    appId: 1009
    privateKey:
      keychain:
        service: workbench-board
        account: lone-app
      env: LONE_APP_KEY
  build-token:
    mode: token
    env: BUILD_TOKEN
    login: jdoe-build
  ghost-token:
    mode: token
    env: GHOST_TOKEN
    login: ghost-login
roles:
  watson:
    kind: build
    identity: build-app
    fallback: build-token
    transitions: []
  lestrade:
    kind: triage
    identity: lone-app
    fallback: build-token
    transitions: []
  holmes:
    kind: review
    identity: ghost-token
    transitions: []
  gregson:
    kind: triage
    identity: build-token
    transitions: []
claims:
  staleAfterMinutes: 240
`;
		const issuer = (call: Call) =>
			JSON.parse(
				Buffer.from(call.auth?.split(".")[1] ?? "", "base64url").toString(),
			).iss;
		const { calls } = fake({
			commands: {
				...localCommands,
				"security find-generic-password -s workbench-board -a lone-app -w": pem,
			},
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard, appRoles)),
				"GET /user": userRoute,
				"GET /orgs/acme/installation": (entry) =>
					issuer(entry) === 1002
						? { status: 200, body: { id: 42 } }
						: { status: 404, body: { message: "Not Found" } },
				"POST /app/installations/42/access_tokens": {
					status: 201,
					body: {
						token: installationToken,
						expires_at: new Date(Date.now() + 3_600_000).toISOString(),
					},
				},
				"GET /app": { status: 200, body: { slug: "acme-build" } },
			},
			graphql: {
				...boardRoutes(completeBoard()),
				ProjectId: (entry) =>
					projectReply(entry.auth === buildToken ? null : "PVT_acme4"),
			},
		});

		const result = await call("check_setup", { owner: "acme" });

		expect(result.json().boards[0].roles).toEqual([
			{
				name: "watson",
				identity: "build-app",
				resolves: true,
				reads_board: true,
				app_installed: true,
			},
			{
				name: "lestrade",
				identity: "build-token",
				resolves: true,
				reads_board: false,
				app_installed: false,
				read_error: "GitHub finds no project acme#4 that build-token can read",
			},
			{
				name: "holmes",
				identity: null,
				resolves: false,
				reads_board: null,
				app_installed: null,
				app_note: "the role's identity is not an App",
				error: "the identity of holmes is not available",
			},
			{
				name: "gregson",
				identity: "build-token",
				resolves: true,
				reads_board: false,
				app_installed: null,
				app_note: "the role's identity is not an App",
				read_error: "GitHub finds no project acme#4 that build-token can read",
			},
		]);
		expect(
			calls.find(
				(entry) =>
					entry.operation === "ProjectId" && entry.auth === installationToken,
			),
		).toMatchObject({ variables: { owner: "acme", number: 4 } });
		expectNoCredentialSource(result.text);
		expect(result.text).not.toContain("ghost-login");
		expect(result.text).not.toContain("GHOST_TOKEN");
		expect(result.text).not.toContain("lone-app");
	});

	it("names no credential source when an App's key cannot be read", async () => {
		const appRoles = roles
			.replace(
				"identities:",
				`identities:
  build-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: workbench-board
        account: missing-account
      env: BUILD_APP_KEY`,
			)
			.replace(
				"identity: build-token",
				"identity: build-app\n    fallback: build-token",
			);
		fake({
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard, appRoles)),
				"GET /user": userRoute,
			},
			graphql: {
				...boardRoutes(completeBoard()),
				ProjectId: projectReply("PVT_acme4"),
			},
		});

		const result = await call("check_setup", { owner: "acme" });

		expect(result.json().boards[0].roles[0]).toMatchObject({
			name: "watson",
			resolves: false,
			app_installed: null,
			app_error: "the identity of the watson role is not available",
		});
		expectNoCredentialSource(result.text);
		expect(result.text).not.toContain("missing-account");
	});

	it.each([
		["after", ["watson", "holmes"]],
		["before", ["holmes", "watson"]],
	])(
		"reports a role whose App shares its id with another role's but whose own key is missing as not resolving, %s the other role",
		async (_, order) => {
			const roleOf = {
				watson: `  watson:
    kind: build
    identity: build-app
    fallback: build-token
    transitions: []`,
				holmes: `  holmes:
    kind: review
    identity: review-app
    fallback: build-token
    transitions: []`,
			};
			const sharedApp = `
identities:
  build-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: workbench-board
        account: build-app
      env: BUILD_APP_KEY
  review-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: workbench-board
        account: review-app
      env: REVIEW_APP_KEY
  build-token:
    mode: token
    env: BUILD_TOKEN
    login: jdoe-build
roles:
${order.map((role) => roleOf[role as keyof typeof roleOf]).join("\n")}
claims:
  staleAfterMinutes: 240
`;
			const { commands } = fake({
				rest: {
					[settingsRoute("acme")]: contents(settingsFile(acmeBoard, sharedApp)),
					"GET /user": userRoute,
					"GET /orgs/acme/installation": { status: 200, body: { id: 42 } },
					"POST /app/installations/42/access_tokens": {
						status: 201,
						body: {
							token: installationToken,
							expires_at: new Date(Date.now() + 3_600_000).toISOString(),
						},
					},
					"GET /app": { status: 200, body: { slug: "acme-build" } },
				},
				graphql: {
					...boardRoutes(completeBoard()),
					ProjectId: projectReply("PVT_acme4"),
				},
			});

			const result = await call("check_setup", { owner: "acme" });

			const reports = Object.fromEntries(
				result
					.json()
					.boards[0].roles.map((role: { name: string }) => [role.name, role]),
			);
			expect(reports).toEqual({
				watson: {
					name: "watson",
					identity: "build-app",
					resolves: true,
					reads_board: true,
					app_installed: true,
				},
				holmes: {
					name: "holmes",
					identity: null,
					resolves: false,
					reads_board: null,
					app_installed: null,
					app_error: "the identity of the holmes role is not available",
					error: "the identity of holmes is not available",
				},
			});
			expect(commands).toContain(
				"security find-generic-password -s workbench-board -a review-app -w",
			);
			expectNoCredentialSource(result.text);
			expect(result.text).not.toContain("review-app");
		},
	);

	it("refuses settings that name another Keychain service before any Keychain read", async () => {
		const otherService = `
identities:
  build-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: gh:github.com
        account: build-app
      env: BUILD_APP_KEY
  build-token:
    mode: token
    env: BUILD_TOKEN
    login: jdoe-build
roles:
  watson:
    kind: build
    identity: build-app
    fallback: build-token
    transitions: []
claims:
  staleAfterMinutes: 240
`;
		const { commands } = fake({
			commands: {
				...localCommands,
				"security find-generic-password -s gh:github.com -a build-app -w": pem,
			},
			rest: {
				[settingsRoute("acme")]: contents(
					settingsFile(acmeBoard, otherService),
				),
				"GET /user": userRoute,
			},
		});

		const result = await call("check_setup", { owner: "acme" });

		expect(result.text).toContain(
			'identities.build-app.privateKey.keychain.service: workbench-board reads App keys only from the Keychain service "workbench-board". Store the App\'s key there, as init does, and name that service',
		);
		expect(result.text).not.toContain("gh:github.com");
		expect(commands.filter((entry) => entry.startsWith("security"))).toEqual(
			[],
		);
	});
});

describe("setup_board", () => {
	it("adds Status columns sending back every existing option, and creates fields and the issue type", async () => {
		const state = partialBoard();
		const { calls } = acmeSetup(state);

		const result = await call("setup_board", { owner: "acme" });

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			owner: "acme",
			changed: true,
			ok: true,
			message: "setup added what the boards were missing",
			boards: [
				{
					owner: "acme",
					number: 4,
					owner_type: "organization",
					added: {
						status_field: false,
						status_columns: ["In progress", "In review"],
						fields: [
							{ name: "Claimed by", type: "TEXT" },
							{ name: "Claimed at", type: "TEXT" },
							{ name: "Priority", type: "NUMBER" },
						],
					},
					failed: [],
				},
			],
			issue_type: { name: "PBI", result: "created" },
			labels: "none required: no tool reads or writes a label",
		});
		expect(
			mutations(calls).map((entry) => [
				entry.operation,
				entry.variables,
				entry.auth,
			]),
		).toEqual([
			[
				"SetStatusOptions",
				{
					field: "F_status",
					options: [
						...existingOptions,
						{ name: "In progress", color: "GRAY", description: "" },
						{ name: "In review", color: "GRAY", description: "" },
					],
				},
				adminToken,
			],
			[
				"CreateBoardField",
				{ project: "PVT_acme4", name: "Claimed by", type: "TEXT" },
				adminToken,
			],
			[
				"CreateBoardField",
				{ project: "PVT_acme4", name: "Claimed at", type: "TEXT" },
				adminToken,
			],
			[
				"CreateBoardField",
				{ project: "PVT_acme4", name: "Priority", type: "NUMBER" },
				adminToken,
			],
			[
				"CreateIssueType",
				{ owner: "O_acme", name: "PBI", enabled: true },
				adminToken,
			],
		]);
		expect(
			state.fields.find((entry) => entry.name === "Status")?.options,
		).toEqual([
			...existingOptions,
			expect.objectContaining({ name: "In progress" }),
			expect.objectContaining({ name: "In review" }),
		]);
		expectNoCredentialSource(result.text);
	});

	it("changes nothing on a second run and says so", async () => {
		const state = partialBoard();
		const { calls } = acmeSetup(state);
		await call("setup_board", { owner: "acme" });
		const firstRunWrites = mutations(calls).length;

		const second = await call("setup_board", { owner: "acme" });

		expect(firstRunWrites).toBe(5);
		expect(mutations(calls)).toHaveLength(firstRunWrites);
		expect(second.json()).toMatchObject({
			changed: false,
			ok: true,
			message:
				"the boards already have everything setup adds, so nothing changed",
			boards: [
				{
					added: { status_field: false, status_columns: [], fields: [] },
					failed: [],
				},
			],
			issue_type: { name: "PBI", result: "present" },
		});
	});

	it("creates a missing Status field with every column", async () => {
		const state = completeBoard();
		state.fields = state.fields.filter((entry) => entry.name !== "Status");
		const { calls } = acmeSetup(state);

		const result = await call("setup_board", { owner: "acme" });

		expect(result.json().boards[0].added).toEqual({
			status_field: true,
			status_columns: ["Inbox", "In progress", "In review", "Done"],
			fields: [],
		});
		expect(mutations(calls).map((entry) => entry.variables)).toEqual([
			{
				project: "PVT_acme4",
				name: "Status",
				type: "SINGLE_SELECT",
				options: ["Inbox", "In progress", "In review", "Done"].map((name) => ({
					name,
					color: "GRAY",
					description: "",
				})),
			},
		]);
	});

	it("refuses a wrong-typed field and changes nothing", async () => {
		const state = partialBoard();
		state.fields.push({ id: "F_priority", name: "Priority", dataType: "TEXT" });
		const { calls } = acmeSetup(state);

		const result = await call("setup_board", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			'setup changed nothing, because these need a person to resolve them:\nacme#4: the board field "Priority" is TEXT, and it must be NUMBER',
		);
		expect(mutations(calls)).toEqual([]);
		expect(state.fields.find((entry) => entry.name === "Priority")).toEqual({
			id: "F_priority",
			name: "Priority",
			dataType: "TEXT",
		});
	});

	it("refuses a Status field that is not a single select", async () => {
		const state = partialBoard();
		state.fields = state.fields.map((entry) =>
			entry.name === "Status"
				? { id: "F_status", name: "Status", dataType: "TEXT" }
				: entry,
		);
		const { calls } = acmeSetup(state);

		const result = await call("setup_board", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toContain(
			'acme#4: the board field "Status" is TEXT, and it must be SINGLE_SELECT',
		);
		expect(mutations(calls)).toEqual([]);
	});

	it("reports a failed change and still makes the others", async () => {
		const state = partialBoard();
		const routes = boardRoutes(state);
		const { calls } = acmeSetup(state, {
			CreateBoardField: (entry) =>
				entry.variables?.name === "Claimed at"
					? {
							status: 200,
							body: {
								errors: [
									{ type: "FORBIDDEN", message: "Resource not accessible" },
								],
							},
						}
					: (routes.CreateBoardField as Route)(entry),
		});

		const result = (await call("setup_board", { owner: "acme" })).json();

		expect(result).toMatchObject({
			changed: true,
			ok: false,
			message: "some changes applied and some did not. See failed.",
			boards: [
				{
					added: {
						status_columns: ["In progress", "In review"],
						fields: [
							{ name: "Claimed by", type: "TEXT" },
							{ name: "Priority", type: "NUMBER" },
						],
					},
					failed: [
						{
							change: 'create the field "Claimed at"',
							error: "GraphQL request failed: Resource not accessible",
						},
					],
				},
			],
			issue_type: { name: "PBI", result: "created" },
		});
		expect(mutations(calls)).toHaveLength(5);
	});

	it("reports a Status update whose answer drops an existing option as failed", async () => {
		const state = partialBoard();
		acmeSetup(state, {
			SetStatusOptions: () => ({
				status: 200,
				body: {
					data: {
						updateProjectV2Field: {
							projectV2Field: {
								id: "F_status",
								options: [
									{ id: "opt-inbox", name: "Inbox" },
									{ id: "opt-x", name: "In progress" },
									{ id: "opt-y", name: "In review" },
								],
							},
						},
					},
				},
			}),
		});

		const result = (await call("setup_board", { owner: "acme" })).json();

		expect(result.boards[0]).toMatchObject({
			added: { status_columns: [] },
			failed: [
				{
					change: "add the missing Status columns",
					error:
						"GitHub's answer to the Status update does not list every option it should keep and add",
				},
			],
		});
		expect(result).toMatchObject({
			ok: false,
			message:
				"GitHub took a change whose answer does not confirm it, so it may have applied in part. See failed, and run check_setup to see the board as it is now.",
		});
	});

	it("reports a create whose answer is not usable as unconfirmed", async () => {
		const state = completeBoard();
		state.fields = state.fields.filter((entry) => entry.name !== "Priority");
		acmeSetup(state, {
			CreateBoardField: {
				status: 200,
				body: { data: { createProjectV2Field: null } },
			},
		});

		const result = (await call("setup_board", { owner: "acme" })).json();

		expect(result).toMatchObject({
			changed: false,
			ok: false,
			message:
				"GitHub took a change whose answer does not confirm it, so it may have applied in part. See failed, and run check_setup to see the board as it is now.",
			boards: [
				{
					failed: [
						{
							change: 'create the field "Priority"',
							error:
								"GitHub's created field answer is not usable, so the change may or may not have applied",
						},
					],
				},
			],
		});
	});

	it("says no change applied when every change it tried was refused", async () => {
		const state = completeBoard();
		state.fields = state.fields.filter((entry) => entry.name !== "Priority");
		const { calls } = acmeSetup(state, {
			CreateBoardField: {
				status: 200,
				body: { errors: [{ type: "FORBIDDEN", message: "Not allowed" }] },
			},
		});

		const result = (await call("setup_board", { owner: "acme" })).json();

		expect(result).toMatchObject({
			changed: false,
			ok: false,
			message: "no change applied. See failed.",
			issue_type: { name: "PBI", result: "present" },
		});
		expect(mutations(calls)).toHaveLength(1);
	});

	it("skips issue types on a user account with a reason", async () => {
		const state = partialBoard();
		state.typename = "User";
		state.projectId = "PVT_solo3";
		const { calls } = fake({
			rest: {
				[settingsRoute("solo")]: contents(settingsFile(soloBoard)),
				"GET /user": userRoute,
			},
			graphql: boardRoutes(state),
		});

		const result = (await call("setup_board", { owner: "solo" })).json();

		expect(result).toMatchObject({
			changed: true,
			ok: true,
			issue_type: {
				name: "PBI",
				result: "skipped",
				reason:
					"solo is a user account, and only an organization has issue types",
			},
		});
		expect(calls.map((entry) => entry.operation)).not.toContain(
			"OrganizationIssueTypes",
		);
		expect(calls.map((entry) => entry.operation)).not.toContain(
			"CreateIssueType",
		);
	});

	it("leaves a disabled issue type alone and says why", async () => {
		const state = completeBoard();
		state.types = [{ id: "IT_pbi", name: "PBI", isEnabled: false }];
		const { calls } = acmeSetup(state);

		const result = (await call("setup_board", { owner: "acme" })).json();

		expect(result).toMatchObject({
			changed: false,
			ok: true,
			issue_type: {
				name: "PBI",
				result: "disabled",
				reason:
					"acme has the issue type PBI, and it is disabled. Setup changes no existing issue type, so enable it in the organization's settings.",
			},
		});
		expect(mutations(calls)).toEqual([]);
	});

	it("says a read did not succeed when only the issue type read fails", async () => {
		const { calls } = acmeSetup(completeBoard(), {
			OrganizationIssueTypes: {
				status: 200,
				body: { errors: [{ type: "FORBIDDEN", message: "Not allowed" }] },
			},
		});

		const result = (await call("setup_board", { owner: "acme" })).json();

		expect(result).toMatchObject({
			changed: false,
			ok: false,
			message:
				"a read did not succeed before any change, so nothing changed. See issue_type.",
			issue_type: {
				name: "PBI",
				result: "not_read",
				error: "GraphQL request failed: Not allowed",
			},
		});
		expect(mutations(calls)).toEqual([]);
	});

	for (const order of ["fixable first", "conflicting first"] as const) {
		it(`refuses an owner's boards when one conflicts, with the ${order}, sending no write`, async () => {
			const fixable = partialBoard();
			const conflicting = completeBoard();
			conflicting.projectId = "PVT_acme5";
			conflicting.fields = conflicting.fields.map((entry) =>
				entry.name === "Priority" ? { ...entry, dataType: "TEXT" } : entry,
			);
			const boardFive = acmeBoard
				.replace("project: 4", "project: 5")
				.replace("repos: [acme/api]", "repos: [acme/web]");
			const boards =
				order === "fixable first"
					? `${acmeBoard}${boardFive}`
					: `${boardFive}${acmeBoard}`;
			const byNumber = (entry: Call) =>
				entry.variables?.number === 5 ? conflicting : fixable;
			const { calls } = fake({
				rest: {
					[settingsRoute("acme")]: contents(settingsFile(boards)),
					"GET /user": userRoute,
				},
				graphql: {
					...boardRoutes(fixable),
					SetupBoard: (entry) =>
						(boardRoutes(byNumber(entry)).SetupBoard as Route)(entry),
				},
			});

			const result = await call("setup_board", { owner: "acme" });

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				'setup changed nothing, because these need a person to resolve them:\nacme#5: the board field "Priority" is TEXT, and it must be NUMBER',
			);
			expect(
				calls
					.filter((entry) => entry.operation === "SetupBoard")
					.map((entry) => entry.variables?.number)
					.sort(),
			).toEqual([4, 5]);
			expect(
				calls.filter(
					(entry) => entry.method !== "GET" && entry.operation !== "SetupBoard",
				),
			).toEqual([]);
			expect(mutations(calls)).toEqual([]);
		});
	}

	for (const [claims, conflict] of [
		[
			"byField: priority",
			'the claim field "priority" in the settings has the name of the board\'s Priority field',
		],
		[
			"byField: STATUS",
			'the claim field "STATUS" in the settings has the name of the board\'s Status field',
		],
		[
			"byField: Claimed\n  atField: claimed",
			'the claim fields "Claimed" and "claimed" in the settings name one field',
		],
	] as const) {
		it(`reports and refuses claim fields set as ${claims.replace("\n  ", ", ")}`, async () => {
			const state = partialBoard();
			const { calls } = fake({
				rest: {
					[settingsRoute("acme")]: contents(
						settingsFile(
							acmeBoard,
							roles.replace("claims:\n", `claims:\n  ${claims}\n`),
						),
					),
					"GET /user": userRoute,
				},
				graphql: {
					...boardRoutes(state),
					ProjectId: projectReply("PVT_acme4"),
				},
			});

			const checked = (await call("check_setup", { owner: "acme" })).json();
			const setup = await call("setup_board", { owner: "acme" });

			expect(checked.boards[0].conflicts).toEqual([conflict]);
			expect(setup.isError).toBe(true);
			expect(setup.text).toBe(
				`setup changed nothing, because these need a person to resolve them:\nacme#4: ${conflict}`,
			);
			expect(mutations(calls)).toEqual([]);
		});
	}

	it("creates the priority field the fields map names as a number", async () => {
		const state = completeBoard();
		const { calls } = acmeSetup(state, {}, settingsFile(withPriority("WSJF")));

		const result = (await call("setup_board", { owner: "acme" })).json();

		expect(result.boards[0].added.fields).toEqual([
			{ name: "WSJF", type: "NUMBER" },
		]);
		expect(
			mutations(calls)
				.filter((entry) => entry.operation === "CreateBoardField")
				.map((entry) => entry.variables),
		).toEqual([{ project: "PVT_acme4", name: "WSJF", type: "NUMBER" }]);
	});

	it("acts as the gh login it is given", async () => {
		const { calls } = acmeSetup(completeBoard());

		await call("setup_board", { owner: "acme", login: "admin-two" });

		const reads = calls.filter((entry) =>
			["SetupBoard", "OrganizationIssueTypes"].includes(entry.operation ?? ""),
		);
		expect(reads).toHaveLength(2);
		for (const entry of reads) expect(entry.auth).toBe(otherAdminToken);
	});

	it("names no credential source when the gh login has no token", async () => {
		const { calls } = acmeSetup(completeBoard());

		const result = await call("setup_board", {
			owner: "acme",
			login: "nobody-here",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the credentials of the setup login are not available",
		);
		expect(result.text).not.toContain("nobody-here");
		expect(mutations(calls)).toEqual([]);
	});

	it("refuses an owner with no settings file", async () => {
		const { calls } = fake();

		const result = await call("setup_board", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme has no settings file, so it has no board to set up",
		);
		expect(mutations(calls)).toEqual([]);
	});

	it("refuses a board the setup login cannot read, changing nothing", async () => {
		const { calls } = acmeSetup(partialBoard(), {
			SetupBoard: {
				status: 200,
				body: {
					data: {
						repositoryOwner: { __typename: "Organization", projectV2: null },
					},
				},
			},
		});

		const result = await call("setup_board", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub finds no project acme#4 that the setup login can read",
		);
		expect(mutations(calls)).toEqual([]);
	});
});

describe("setup tools in CI", () => {
	for (const [tool, args] of [
		["check_setup", { owner: "acme" }],
		["setup_board", { owner: "acme" }],
	] as const) {
		for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }] as Record<
			string,
			string
		>[]) {
			it(`${tool} refuses with ${Object.keys(env)[0]} set, before any call`, async () => {
				const { calls, commands } = fake({
					env: { ...env, GITHUB_TOKEN: adminToken },
					rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
					graphql: boardRoutes(partialBoard()),
				});

				const result = await call(tool, args);

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"check_setup and setup_board act as the person who runs them, through their own gh login, so they do not run in CI. Run them on your own machine.",
				);
				expect(calls).toEqual([]);
				expect(commands).toEqual([]);
			});
		}
	}
});

describe("check_setup team", () => {
	const allStates = `
  - owner: acme
    ownerType: organization
    project: 4
    repos: [acme/api]
    statuses:
      triage: Inbox
      backlog: Backlog
      ready: Ready
      development: In progress
      review: In review
      approved: Approved
      escalated: Escalated
      done: Done`;

	const teamSection = (reviewIdentity: string) => `
${stringify({
	identities: {
		"build-token": { mode: "token", env: "BUILD_TOKEN", login: "jdoe-build" },
		"review-token": { mode: "token", env: "REVIEW_TOKEN", login: "admin-two" },
	},
	roles: Object.fromEntries(
		Object.entries(teamRoles).map(([name, role]) => [
			name,
			{
				...role,
				identity: role.kind === "review" ? reviewIdentity : "build-token",
			},
		]),
	),
	claims: { staleAfterMinutes: 240 },
})}`;

	const reviewerRoute: Route = (entry) => ({
		status: 200,
		body: {
			login:
				entry.auth === buildToken
					? "jdoe-build"
					: entry.auth === otherAdminToken
						? "reviewer"
						: "admin",
		},
	});

	const team = async (settings: string, user: Route = reviewerRoute) => {
		fake({
			rest: {
				[settingsRoute("acme")]: contents(settings),
				"GET /user": user,
			},
			graphql: {
				...boardRoutes(completeBoard()),
				ProjectId: projectReply("PVT_acme4"),
			},
		});
		const result = await call("check_setup", { owner: "acme" });
		expectNoCredentialSource(result.text);
		return result.json().boards[0].team;
	};

	it("matches settings with the eight states and the proposal's roles, each review role on a login of its own", async () => {
		expect(
			await team(settingsFile(allStates, teamSection("review-token"))),
		).toEqual({ matches: true, differences: [] });
	});

	it("names a review role that acts as the same login as the build and triage roles", async () => {
		expect(
			await team(settingsFile(allStates, teamSection("build-token"))),
		).toEqual({
			matches: false,
			differences: [
				"holmes acts as the same login as lestrade and watson. GitHub refuses a review by a pull request's author, so a review role needs a login of its own.",
			],
		});
	});

	it("names a review role that acts as the gh login that runs the setup", async () => {
		expect(
			await team(
				settingsFile(allStates, teamSection("review-token")),
				userRoute,
			),
		).toEqual({
			matches: false,
			differences: [
				"holmes acts as the gh login that runs the setup. Agents open pull requests with a person's gh login, and GitHub refuses a review by a pull request's author, so a review role needs a login of its own.",
			],
		});
	});

	it("compares no login of a review identity that does not resolve, and reads no setup login for it", async () => {
		const { calls } = fake({
			commands: { [gh]: adminToken, [`${gh} --user jdoe-build`]: buildToken },
			rest: {
				[settingsRoute("acme")]: contents(
					settingsFile(allStates, teamSection("review-token")),
				),
				"GET /user": reviewerRoute,
			},
			graphql: {
				...boardRoutes(completeBoard()),
				ProjectId: projectReply("PVT_acme4"),
			},
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(
			board.roles.find((role: { name: string }) => role.name === "holmes"),
		).toMatchObject({ resolves: false });
		expect(board.team).toEqual({ matches: true, differences: [] });
		expect(
			calls.filter(
				(entry) => entry.path === "/user" && entry.auth === adminToken,
			),
		).toEqual([]);
	});

	it("reports the team beside the error of a board that could not be read", async () => {
		fake({
			rest: {
				[settingsRoute("acme")]: contents(
					settingsFile(allStates, teamSection("build-token")),
				),
				"GET /user": reviewerRoute,
			},
			graphql: {
				...boardRoutes(completeBoard()),
				SetupBoard: { status: 502, body: { message: "Bad Gateway" } },
				ProjectId: projectReply("PVT_acme4"),
			},
		});

		const board = (await call("check_setup", { owner: "acme" })).json()
			.boards[0];

		expect(board.needs_setup).toBeNull();
		expect(board.error).toEqual(expect.any(String));
		expect(board.team.differences).toEqual([
			"holmes acts as the same login as lestrade and watson. GitHub refuses a review by a pull request's author, so a review role needs a login of its own.",
		]);
	});

	it("says when the setup login cannot be read, so the review role was not compared with it", async () => {
		const unreadable: Route = (entry) =>
			entry.auth === adminToken
				? { status: 500, body: { message: "Server Error" } }
				: reviewerRoute(entry);

		expect(
			await team(
				settingsFile(allStates, teamSection("review-token")),
				unreadable,
			),
		).toEqual({
			matches: false,
			differences: [
				"the login of the setup could not be read, so the login of holmes was not compared with it",
			],
		});
	});
});

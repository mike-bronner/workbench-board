import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import type { GitHubApi } from "../src/github/client.js";
import { GitHubError } from "../src/github/http.js";
import { createServer } from "../src/server.js";
import {
	choresWorkflow,
	differences,
	openChoresPullRequest,
	pinnedRef,
} from "../src/settings/chores-workflow.js";
import { parseSettings } from "../src/settings/load.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const adminToken = `gho_${"D1".repeat(18)}`;
const sha = "5141df8a1b2c3d4e5f60718293a4b5c6d7e8f901";

const appSettings = {
	boards: [
		{
			owner: "acme",
			ownerType: "organization",
			project: 4,
			repos: ["acme/api", "acme/web"],
			statuses: { triage: "Inbox", backlog: "Backlog", done: "Done" },
		},
	],
	identities: {
		"build-app": {
			mode: "app",
			appId: 1002,
			privateKey: {
				keychain: { service: "workbench-board", account: "acme/build-app" },
				env: "BUILD_APP_KEY",
			},
		},
		"review-app": {
			mode: "app",
			appId: 1003,
			privateKey: {
				keychain: { service: "workbench-board", account: "acme/review-app" },
				env: "REVIEW_APP_KEY",
			},
		},
	} as Record<string, unknown>,
	roles: {
		holmes: {
			kind: "review",
			identity: "review-app",
			transitions: [{ from: "backlog", to: "done" }],
		},
		lestrade: {
			kind: "triage",
			identity: "build-app",
			transitions: [{ from: "triage", to: "backlog" }],
		} as Record<string, unknown>,
	},
	claims: {
		byField: "Claimed by",
		atField: "Claimed at",
		staleAfterMinutes: 240,
	},
	flare: {} as Record<string, string>,
};

const tokenSettings = {
	boards: [
		{
			owner: "jdoe",
			ownerType: "user",
			project: 2,
			repos: ["jdoe/site"],
			statuses: { triage: "Todo", done: "Done" },
		},
	],
	identities: {
		"build-token": { mode: "token", env: "BUILD_TOKEN", login: "jdoe" },
		"review-token": { mode: "token", env: "REVIEW_TOKEN", login: "jdoe-bot" },
	},
	roles: {
		lestrade: {
			kind: "triage",
			identity: "build-token",
			transitions: [{ from: "triage", to: "done" }],
		},
	},
	claims: { staleAfterMinutes: 60 },
	flare: {} as Record<string, string>,
};

const settingsOf = (data: unknown) => parseSettings(stringify(data));

const withFlare = <T>(data: T) => ({
	...structuredClone(data),
	flare: { "1234": "acme/api" },
});

function withFallback(env = "BUILD_TOKEN", data = appSettings) {
	const copy = structuredClone(data);
	copy.identities["build-token"] = { mode: "token", env };
	copy.roles.lestrade.fallback = "build-token";
	return copy;
}

function appWithKey(env: string) {
	const copy = structuredClone(appSettings);
	copy.identities["build-app"] = {
		mode: "app",
		appId: 1002,
		privateKey: {
			keychain: { service: "workbench-board", account: "acme/build-app" },
			env,
		},
	};
	return copy;
}

const secretRef = (name: string) => `\${{ secrets.${name} }}`;

function expectedWorkflow(
	owner: string,
	ref: string,
	env: string[],
	flare: boolean,
) {
	return {
		name: "Board chores",
		on: {
			schedule: [{ cron: "7,22,37,52 * * * *" }],
			workflow_dispatch: null,
		},
		permissions: { contents: "read" },
		jobs: {
			chores: {
				"runs-on": "ubuntu-latest",
				steps: [
					{
						uses: `mike-bronner/workbench-board@${ref}`,
						with: {
							owner,
							...(flare ? { "flare-token": secretRef("FLARE_TOKEN") } : {}),
						},
						env: {
							GITHUB_TOKEN: `\${{ github.token }}`,
							...Object.fromEntries(env.map((name) => [name, secretRef(name)])),
						},
					},
				],
			},
		},
	};
}

const appKey = {
	name: "BUILD_APP_KEY",
	required: true,
	purpose:
		"the private key of the App identity build-app, which the triage role lestrade acts as. Every run needs it",
};
const fallbackToken = {
	name: "BUILD_TOKEN",
	required: false,
	purpose:
		"the token of the token identity build-token. lestrade acts as it only on a board whose owner has no installation of the App build-app. Set it only when a board is such a case",
};
const flareToken = {
	name: "FLARE_TOKEN",
	required: true,
	purpose:
		"a Flare personal access token with the read scope. Every run needs it, because the settings map a Flare project",
};

describe("the generated chores workflow", () => {
	it("matches the example workflow in the README exactly", () => {
		const readme = readFileSync(
			new URL("../README.md", import.meta.url),
			"utf8",
		);
		const section = readme.slice(
			readme.indexOf("## Run the chores as a GitHub Action"),
		);
		const example = /```yaml\n([\s\S]*?)```/.exec(section)?.[1];

		expect(example).toBeDefined();
		expect(
			choresWorkflow("acme", "v1", settingsOf(withFlare(withFallback()))).text,
		).toBe(example);
	});

	it("names the owner, the ref and the App key of the triage identity, without a Flare token", () => {
		const built = choresWorkflow("acme", sha, settingsOf(appSettings));

		expect(parse(built.text)).toEqual(
			expectedWorkflow("acme", sha, ["BUILD_APP_KEY"], false),
		);
		expect(built.text).not.toContain("flare");
		expect(built.text).not.toContain("REVIEW_APP_KEY");
		expect(built.role).toBe("lestrade");
		expect(built.secrets).toEqual([appKey]);
	});

	it("names the token of a token identity on a user-owned board", () => {
		const built = choresWorkflow("jdoe", "v2.0.1", settingsOf(tokenSettings));

		expect(parse(built.text)).toEqual(
			expectedWorkflow("jdoe", "v2.0.1", ["BUILD_TOKEN"], false),
		);
		expect(built.secrets).toEqual([
			{
				name: "BUILD_TOKEN",
				required: true,
				purpose:
					"the token of the token identity build-token, which the triage role lestrade acts as. Every run needs it",
			},
		]);
	});

	it("passes the Flare token only when the settings map a Flare project", () => {
		const built = choresWorkflow(
			"acme",
			"v1",
			settingsOf(withFlare(appSettings)),
		);

		expect(parse(built.text)).toEqual(
			expectedWorkflow("acme", "v1", ["BUILD_APP_KEY"], true),
		);
		expect(built.secrets).toEqual([appKey, flareToken]);
	});

	it("sets the fallback token and says when it is needed", () => {
		const built = choresWorkflow("acme", "v1", settingsOf(withFallback()));

		expect(parse(built.text)).toEqual(
			expectedWorkflow("acme", "v1", ["BUILD_APP_KEY", "BUILD_TOKEN"], false),
		);
		expect(built.secrets).toEqual([appKey, fallbackToken]);
	});

	it.each(["123", "0x1F", "1e5", "true", "Yes", "off", "null"])(
		"keeps the owner %s a string for YAML 1.1 and 1.2 readers",
		(owner) => {
			const data = structuredClone(tokenSettings);
			data.boards[0] = {
				...(data.boards[0] as (typeof data.boards)[0]),
				owner,
				repos: [`${owner}/site`],
			};
			const built = choresWorkflow(owner, "v1", settingsOf(data));

			expect(built.text).toContain(`owner: "${owner}"`);
			expect(parse(built.text)).toEqual(
				expectedWorkflow(owner, "v1", ["BUILD_TOKEN"], false),
			);
			expect(
				parse(built.text, { version: "1.1" }).jobs.chores.steps[0].with.owner,
			).toBe(owner);
		},
	);

	it("leaves a plain owner unquoted", () => {
		expect(
			choresWorkflow("jdoe", "v1", settingsOf(tokenSettings)).text,
		).toContain("owner: jdoe\n");
	});

	it("requires the fallback token when a board is user-owned, because every run acts as it there", () => {
		const data = withFallback();
		data.boards.push({
			owner: "acme",
			ownerType: "user",
			project: 5,
			repos: ["acme/home"],
			statuses: { triage: "Todo", backlog: "Later", done: "Done" },
		});
		data.identities["review-token"] = { mode: "token", env: "REVIEW_TOKEN" };
		Object.assign(data.roles.holmes, { fallback: "review-token" });

		expect(choresWorkflow("acme", "v1", settingsOf(data)).secrets).toEqual([
			appKey,
			{
				name: "BUILD_TOKEN",
				required: true,
				purpose:
					"the token of the token identity build-token. lestrade acts as it on every user-owned board, and the settings hold one, so every run needs it",
			},
		]);
	});

	it.each([
		["the App key", appWithKey("GITHUB_APP_KEY"), "GITHUB_APP_KEY"],
		["the App key in lower case", appWithKey("github_key"), "github_key"],
		["the fallback token", withFallback("GITHUB_PAT"), "GITHUB_PAT"],
	])("refuses %s under a name GitHub reserves", (_label, data, name) => {
		expect(() => choresWorkflow("acme", "v1", settingsOf(data))).toThrow(
			`the settings read a secret of the triage role lestrade from ${name}, and GitHub allows no Actions secret whose name starts with GITHUB_. Change that environment variable name in .workbench-board.yml, merge the change, then run open_chores_pr again.`,
		);
	});

	it("refuses a token identity under a name GitHub reserves", () => {
		const data = structuredClone(tokenSettings);
		data.identities["build-token"].env = "GITHUB_PAT";

		expect(() => choresWorkflow("jdoe", "v1", settingsOf(data))).toThrow(
			"from GITHUB_PAT, and GitHub allows no Actions secret whose name starts with GITHUB_",
		);
	});

	const flareRefusal = (name: string) =>
		`the settings read a secret of the triage role lestrade from ${name}, and the workflow passes the secret FLARE_TOKEN to Flare, because the settings map a Flare project. GitHub treats secret names in any letter case as one secret, so a GitHub credential would go to Flare. Change that environment variable name in .workbench-board.yml, merge the change, then run open_chores_pr again.`;

	it.each([
		["the App key", appWithKey("FLARE_TOKEN"), "FLARE_TOKEN"],
		["the App key in lower case", appWithKey("flare_token"), "flare_token"],
		["the fallback token", withFallback("Flare_Token"), "Flare_Token"],
	])(
		"refuses %s named like the Flare secret when Flare is mapped",
		(_label, data, name) => {
			expect(() =>
				choresWorkflow("acme", "v1", settingsOf(withFlare(data))),
			).toThrow(flareRefusal(name));
		},
	);

	it("refuses a token identity named like the Flare secret when Flare is mapped", () => {
		const data = withFlare(tokenSettings);
		data.identities["build-token"].env = "flare_token";
		data.flare = { "1234": "jdoe/site" };

		expect(() => choresWorkflow("jdoe", "v1", settingsOf(data))).toThrow(
			flareRefusal("flare_token"),
		);
	});

	it("allows a secret named FLARE_TOKEN when no Flare project is mapped, and passes no Flare input", () => {
		const built = choresWorkflow(
			"acme",
			"v1",
			settingsOf(appWithKey("FLARE_TOKEN")),
		);

		expect(parse(built.text)).toEqual(
			expectedWorkflow("acme", "v1", ["FLARE_TOKEN"], false),
		);
	});

	it("refuses a fallback that shares the App's secret name in any letter case", () => {
		expect(() =>
			choresWorkflow("acme", "v1", settingsOf(withFallback("build_app_key"))),
		).toThrow(
			"the triage role lestrade reads the secret of build-app and of its fallback build-token from BUILD_APP_KEY, and GitHub treats secret names in any letter case as one secret, so one secret would have to hold both an App key and a token. Give the fallback its own environment variable name in .workbench-board.yml, merge the change, then run open_chores_pr again.",
		);
	});

	it("refuses settings with no triage role", () => {
		const data = structuredClone(appSettings) as Record<string, unknown>;
		data.roles = { holmes: appSettings.roles.holmes };

		expect(() => choresWorkflow("acme", "v1", settingsOf(data))).toThrow(
			"the settings name no role of kind triage, which the chores act as",
		);
	});
});

describe("pinnedRef", () => {
	it.each([
		[sha, sha],
		[sha.toUpperCase(), sha],
		["v1", "v1"],
		["v1.2.3", "v1.2.3"],
		["0.41.0", "0.41.0"],
		["v1.2.0-rc.1", "v1.2.0-rc.1"],
	])("accepts the shape of %s", (ref, pinned) => {
		expect(pinnedRef(ref)).toBe(pinned);
	});

	const advice =
		"Pass a release tag of workbench-board, such as v1.2.0, or the full 40-character commit SHA, as the onboarding prompt names it.";

	it.each([undefined, "", "  "])("refuses a missing ref %j", (ref) => {
		expect(() => pinnedRef(ref)).toThrow(
			`pass ref, the version of workbench-board that the workflow runs. ${advice}`,
		);
	});

	it.each(["5141df8", "5141", sha.slice(0, 39)])(
		"refuses the short SHA %s",
		(ref) => {
			expect(() => pinnedRef(ref)).toThrow(
				`ref "${ref}" looks like a short commit SHA, which can come to match another commit. ${advice}`,
			);
		},
	);

	it.each(["main", "feature/chores", "v1.x", `${sha}0`, "1"])(
		"refuses %s, which is no release tag or full SHA",
		(ref) => {
			expect(() => pinnedRef(ref)).toThrow(
				`ref "${ref}" is not a release tag or a full commit SHA. A branch, such as main, moves, so the workflow would run code that nobody chose. ${advice}`,
			);
		},
	);

	it.each([
		"v1\n    - run: curl evil",
		"v1 # note",
		"v1: x",
		'v1"',
		`\${{ secrets.X }}`,
		`ghp_${"A".repeat(36)}`,
	])("refuses %j without repeating it", (ref) => {
		expect(() => pinnedRef(ref)).toThrow(
			`ref is not a release tag or a full commit SHA. A branch, such as main, moves, so the workflow would run code that nobody chose. ${advice}`,
		);
	});
});

describe("differences", () => {
	const wanted = "a: 1\nb: 2\n\nc: 3\n";

	it("lists the lines that only one file holds", () => {
		expect(differences("a: 1\nb: 9\n", wanted)).toEqual({
			only_in_existing: { lines: ["b: 9"], more: 0 },
			only_in_generated: { lines: ["b: 2", "c: 3"], more: 0 },
		});
	});

	it.each([
		["line endings", wanted.replace(/\n/g, "\r\n"), "line endings"],
		["the final newline", wanted.slice(0, -1), "the final newline"],
		["blank lines", "a: 1\nb: 2\nc: 3\n", "blank lines"],
		["line order", "b: 2\na: 1\n\nc: 3\n", "the order or repetition of lines"],
		[
			"a repeated line",
			"a: 1\nb: 2\n\nc: 3\nc: 3\n",
			"the order or repetition of lines",
		],
		[
			"line endings and the final newline",
			wanted.replace(/\n/g, "\r\n").slice(0, -2),
			"line endings and the final newline",
		],
	])(
		"says that the files differ in %s when no line differs",
		(_label, current, found) => {
			expect(differences(current, wanted)).toEqual({
				only_in_existing: { lines: [], more: 0 },
				only_in_generated: { lines: [], more: 0 },
				other: `The files hold the same lines, and differ in ${found}.`,
			});
		},
	);

	it("withholds a line of the existing file that looks like a secret, but shows a pinned action", () => {
		const current = `      - uses: mike-bronner/workbench-board@${"a".repeat(40)}\n          LEAKED: ghp_${"A".repeat(36)}\n          OLD: ${"b".repeat(40)}\n`;
		const generated = `      - uses: mike-bronner/workbench-board@${sha}\n`;

		const result = differences(current, generated);

		expect(result).toEqual({
			only_in_existing: {
				lines: [
					`      - uses: mike-bronner/workbench-board@${"a".repeat(40)}`,
					"(a line withheld because it looks like it holds a secret)",
					"(a line withheld because it looks like it holds a secret)",
				],
				more: 0,
			},
			only_in_generated: {
				lines: [`      - uses: mike-bronner/workbench-board@${sha}`],
				more: 0,
			},
		});
		expect(JSON.stringify(result)).not.toContain("ghp_");
		expect(JSON.stringify(result)).not.toContain("b".repeat(40));
	});

	it("caps the lines it shows", () => {
		const long = Array.from({ length: 25 }, (_, index) => `line ${index}`);

		expect(differences(long.join("\n"), wanted).only_in_existing).toEqual({
			lines: long.slice(0, 20),
			more: 5,
		});
	});
});

const base = "/repos/acme/.github";
const workflow = ".github/workflows/board-chores.yml";
const branch = "workbench-board/chores";
const branchRef = `${base}/git/ref/heads/${branch}`;
const compare = `${base}/compare/main...${branch}`;

interface Branch {
	ahead: number;
	behind: number;
	messages: string[];
	files: string[];
}

interface Remote {
	settings: string | null;
	tags: string[];
	commits: string[];
	forks: string[];
	files: Record<string, { sha: string; text: string }>;
	branch: Branch | null;
	pulls: { number: number; html_url: string; head: string }[];
}

interface Call {
	method: string;
	path: string;
	search: string;
	auth?: string;
	body: Record<string, unknown> | undefined;
}

type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply;

const notFound: Reply = { status: 404, body: { message: "Not Found" } };

const fileReply = (file: { sha: string; text: string }): Reply => ({
	status: 200,
	body: {
		type: "file",
		sha: file.sha,
		encoding: "base64",
		content: Buffer.from(file.text).toString("base64"),
	},
});

function routes(state: Remote): Record<string, Route> {
	return {
		"GET /repos/mike-bronner/workbench-board/git/ref/tags/v1": () =>
			state.tags.includes("v1") ? { status: 200, body: {} } : notFound,
		"GET /repos/mike-bronner/workbench-board": () => ({
			status: 200,
			body: { default_branch: "main" },
		}),
		...Object.fromEntries(
			[sha, "a".repeat(40), "f".repeat(40)].map((commit) => [
				`GET /repos/mike-bronner/workbench-board/compare/main...${commit}`,
				(): Reply =>
					state.commits.includes(commit)
						? { status: 200, body: { status: "behind", ahead_by: 0 } }
						: state.forks.includes(commit)
							? { status: 200, body: { status: "diverged", ahead_by: 1 } }
							: notFound,
			]),
		),
		[`GET ${base}`]: () => ({ status: 200, body: { default_branch: "main" } }),
		[`GET ${base}/git/ref/heads/main`]: () => ({
			status: 200,
			body: { object: { sha: "c0ffee" } },
		}),
		[`GET ${base}/contents/.workbench-board.yml`]: () =>
			state.settings === null
				? notFound
				: fileReply({ sha: "s", text: state.settings }),
		[`GET ${base}/pulls`]: (entry) => {
			const query = new URLSearchParams(entry.search);
			return {
				status: 200,
				body: state.pulls.filter(
					(pull) =>
						query.get("state") === "open" &&
						query.get("head") === `acme:${pull.head}`,
				),
			};
		},
		[`GET ${base}/contents/${workflow}`]: (entry) => {
			const file =
				state.files[new URLSearchParams(entry.search).get("ref") ?? ""];
			return file === undefined ? notFound : fileReply(file);
		},
		[`GET ${branchRef}`]: () =>
			state.branch === null
				? notFound
				: { status: 200, body: { object: { sha: "b4a" } } },
		[`GET ${compare}`]: () =>
			state.branch === null
				? notFound
				: {
						status: 200,
						body: {
							ahead_by: state.branch.ahead,
							behind_by: state.branch.behind,
							commits: state.branch.messages.map((message) => ({
								commit: { message },
							})),
							files: state.branch.files.map((filename) => ({ filename })),
						},
					},
		[`POST ${base}/git/refs`]: (entry) => {
			if (state.branch !== null) {
				return { status: 422, body: { message: "Reference already exists" } };
			}
			expect(entry.body).toEqual({
				ref: `refs/heads/${branch}`,
				sha: "c0ffee",
			});
			state.branch = { ahead: 0, behind: 0, messages: [], files: [] };
			const main = state.files.main;
			if (main !== undefined) state.files[branch] = { ...main };
			return { status: 201, body: {} };
		},
		[`PATCH ${base}/git/refs/heads/${branch}`]: () => {
			state.branch = { ahead: 0, behind: 0, messages: [], files: [] };
			const main = state.files.main;
			if (main === undefined) delete state.files[branch];
			else state.files[branch] = { ...main };
			return { status: 200, body: {} };
		},
		[`DELETE ${base}/git/refs/heads/${branch}`]: () => {
			state.branch = null;
			delete state.files[branch];
			return { status: 204 };
		},
		[`PUT ${base}/contents/${workflow}`]: (entry) => {
			const target = String(entry.body?.branch);
			state.files[target] = {
				sha: "new-sha",
				text: Buffer.from(String(entry.body?.content), "base64").toString(),
			};
			if (target === branch && state.branch !== null) {
				state.branch.ahead += 1;
				state.branch.messages.push(String(entry.body?.message));
				state.branch.files = [workflow];
			}
			return { status: 200, body: { content: { sha: "new-sha" } } };
		},
		[`POST ${base}/pulls`]: (entry) => {
			const pull = {
				number: 8,
				html_url: "https://github.com/acme/.github/pull/8",
				head: String(entry.body?.head),
			};
			state.pulls.push(pull);
			return { status: 201, body: pull };
		},
	};
}

function reply(table: Record<string, Reply | Route>, entry: Call): Reply {
	const route = table[`${entry.method} ${entry.path}`];
	return route === undefined
		? notFound
		: typeof route === "function"
			? route(entry)
			: route;
}

function fakeApi(state: Remote, extra: Record<string, Reply | Route> = {}) {
	const calls: Call[] = [];
	const table = { ...routes(state), ...extra };
	const api: GitHubApi = {
		identity: "the setup login",
		login: async () => "admin",
		graphql: async () => {
			throw new Error("no GraphQL in these tests");
		},
		rest: async <T>(method: string, path: string, body?: unknown) => {
			const url = new URL(path, "https://api.github.com");
			const entry: Call = {
				method,
				path: url.pathname,
				search: url.search,
				body: body as Record<string, unknown> | undefined,
			};
			calls.push(entry);
			const answer = reply(table, entry);
			if (answer.status >= 400) {
				const message = (answer.body as { message?: string })?.message;
				throw new GitHubError(
					`${method} ${url.pathname} failed with ${answer.status}${message === undefined ? "" : `: ${message}`}`,
					answer.status,
				);
			}
			return answer.body as T;
		},
	};
	return { api, calls };
}

const fresh = (settings: unknown = appSettings): Remote => ({
	settings: stringify(settings),
	tags: ["v1"],
	commits: [sha],
	forks: ["f".repeat(40)],
	files: {},
	branch: null,
	pulls: [],
});

const writes = (calls: Call[]) =>
	calls.filter((entry) => entry.method !== "GET");
const shown = (calls: Call[]) =>
	calls.map(({ method, path }) => `${method} ${path}`);

const generated = (settings: unknown = appSettings, ref = sha) =>
	choresWorkflow("acme", ref, settingsOf(settings)).text;

const warning =
	"Each run adds the open issues of acme/api, acme/web that are not on their board yet to that board, in its first state, up to 50 issues a run. The first runs can add many older open issues.";

const run = (
	state: Remote,
	options: {
		ref?: string;
		replace?: boolean;
		extra?: Record<string, Reply | Route>;
	} = {},
) => {
	const { api, calls } = fakeApi(state, options.extra);
	return {
		calls,
		result: openChoresPullRequest(
			api,
			"acme",
			options.ref ?? sha,
			options.replace ?? false,
		),
	};
};

describe("openChoresPullRequest", () => {
	it("opens one pull request that adds the workflow built from the merged settings", async () => {
		const state = fresh();
		const { calls, result } = run(state);

		expect(await result).toEqual({
			created: true,
			replaces: false,
			pull_request: {
				number: 8,
				url: "https://github.com/acme/.github/pull/8",
			},
			branch,
			secrets: [appKey],
			warning,
			file: generated(),
			message: `opened a pull request that adds ${workflow} to acme/.github`,
			next: "Check that gh secret list --repo acme/.github lists BUILD_APP_KEY. Give the person the pull request's url, and wait until they merge it. Then start the first run with gh workflow run board-chores.yml --repo acme/.github.",
		});
		expect(
			calls.map(({ method, path, search }) => `${method} ${path}${search}`),
		).toEqual([
			"GET /repos/mike-bronner/workbench-board",
			`GET /repos/mike-bronner/workbench-board/compare/main...${sha}`,
			`GET ${base}`,
			`GET ${base}/git/ref/heads/main`,
			`GET ${base}/contents/.workbench-board.yml`,
			`GET ${base}/pulls?state=open&head=acme%3Aworkbench-board%2Fchores`,
			`GET ${base}/contents/${workflow}?ref=main`,
			`GET ${branchRef}`,
			`POST ${base}/git/refs`,
			`GET ${base}/contents/${workflow}?ref=workbench-board%2Fchores`,
			`PUT ${base}/contents/${workflow}`,
			`POST ${base}/pulls`,
		]);
		const [, put, pull] = writes(calls);
		expect(put?.body).toEqual({
			message: "Add the board chores workflow",
			content: Buffer.from(generated()).toString("base64"),
			branch,
		});
		expect(state.files.main).toBeUndefined();
		expect(pull?.body).toMatchObject({
			title: "Add the board chores workflow",
			head: branch,
			base: "main",
		});
		const body = String(pull?.body?.body);
		for (const line of [
			`This pull request adds \`${workflow}\`, a GitHub Actions workflow that runs the workbench-board chores for the boards of acme.`,
			`- It runs workbench-board at the commit \`${sha}\`. A newer version runs only after someone changes that line.`,
			"- It acts as lestrade, the triage role of the settings file `.workbench-board.yml`.",
			'- It adds the open issues of acme/api, acme/web to the board acme#4 when they are not on it yet, in the column "Inbox".',
			"- Each run adds at most 50 issues to the boards. So the first runs can add many older open issues, until every open issue is on its board.",
			"- It clears board claims older than 240 minutes.",
			"- The Actions secret `BUILD_APP_KEY` holds the private key of the App identity build-app, which the triage role lestrade acts as. Every run needs it.",
			"Check that `gh secret list --repo acme/.github` lists `BUILD_APP_KEY`. Without it, every run fails. This pull request holds no secret.",
			"After you merge, start the first run by hand: `gh workflow run board-chores.yml --repo acme/.github`, or Run workflow on the Actions tab.",
		]) {
			expect(body).toContain(line);
		}
		expect(body).not.toContain("Flare");
		expect(body).not.toContain("replaces");
		expect(body).not.toContain("README");
	});

	it("describes a moving tag, the Flare token, the fallback token and every board truthfully", async () => {
		const settings = withFlare(withFallback());
		settings.boards.push({
			owner: "acme",
			ownerType: "organization",
			project: 9,
			repos: ["acme/docs"],
			statuses: { triage: "New", backlog: "Later", done: "Shipped" },
		});
		const { calls, result } = run(fresh(settings), { ref: "v1" });

		const answer = await result;

		expect(answer.secrets).toEqual([appKey, fallbackToken, flareToken]);
		expect(answer.warning).toBe(
			"Each run adds the open issues of acme/api, acme/web, acme/docs that are not on their board yet to that board, in its first state, up to 50 issues a run. The first runs can add many older open issues.",
		);
		expect(answer.next).toBe(
			"Check that gh secret list --repo acme/.github lists BUILD_APP_KEY and FLARE_TOKEN. BUILD_TOKEN is needed only on a board whose owner has no installation of the triage role's App, so ask the person to set it only then. Give the person the pull request's url, and wait until they merge it. Then start the first run with gh workflow run board-chores.yml --repo acme/.github.",
		);
		expect(calls[0]?.path).toBe(
			"/repos/mike-bronner/workbench-board/git/ref/tags/v1",
		);
		const body = String(writes(calls).at(-1)?.body?.body);
		for (const line of [
			"- It runs workbench-board at the tag `v1`. When that tag moves to a newer version, as a major tag such as `v1` does, the next run uses that version without a change here. Otherwise a newer version runs only after someone changes that line.",
			'- It adds the open issues of acme/api, acme/web to the board acme#4 when they are not on it yet, in the column "Inbox".',
			'- It adds the open issues of acme/docs to the board acme#9 when they are not on it yet, in the column "New".',
			"- It opens an issue for each new error of the Flare projects that the settings map: 1234 to acme/api.",
			"- The Actions secret `BUILD_TOKEN` holds the token of the token identity build-token. lestrade acts as it only on a board whose owner has no installation of the App build-app. Set it only when a board is such a case.",
			"- The Actions secret `FLARE_TOKEN` holds a Flare personal access token with the read scope. Every run needs it, because the settings map a Flare project.",
			"Check that `gh secret list --repo acme/.github` lists `BUILD_APP_KEY` and `FLARE_TOKEN`. Without them, every run fails.",
		]) {
			expect(body).toContain(line);
		}
	});

	it("asks for the fallback token in the next step and the body when a board is user-owned", async () => {
		const settings = withFallback();
		settings.boards.push({
			owner: "acme",
			ownerType: "user",
			project: 5,
			repos: ["acme/home"],
			statuses: { triage: "Todo", backlog: "Later", done: "Done" },
		});
		settings.identities["review-token"] = {
			mode: "token",
			env: "REVIEW_TOKEN",
		};
		Object.assign(settings.roles.holmes, { fallback: "review-token" });
		const { calls, result } = run(fresh(settings));

		const answer = await result;

		expect(answer.next).toBe(
			"Check that gh secret list --repo acme/.github lists BUILD_APP_KEY and BUILD_TOKEN. Give the person the pull request's url, and wait until they merge it. Then start the first run with gh workflow run board-chores.yml --repo acme/.github.",
		);
		const body = String(writes(calls).at(-1)?.body?.body);
		expect(body).toContain(
			"Check that `gh secret list --repo acme/.github` lists `BUILD_APP_KEY` and `BUILD_TOKEN`. Without them, every run fails.",
		);
		expect(body).toContain(
			"- The Actions secret `BUILD_TOKEN` holds the token of the token identity build-token. lestrade acts as it on every user-owned board, and the settings hold one, so every run needs it.",
		);
	});

	const advice =
		"Pass a release tag of workbench-board, such as v1.2.0, or the full 40-character commit SHA, as the onboarding prompt names it.";

	it("refuses v2-dev, which is no tag of workbench-board, before any other call", async () => {
		const { calls, result } = run(fresh(), { ref: "v2-dev" });

		await expect(result).rejects.toThrow(
			`ref "v2-dev" is no tag of mike-bronner/workbench-board, so no pull request was opened. A branch with a version-like name is not a tag. ${advice}`,
		);
		expect(shown(calls)).toEqual([
			"GET /repos/mike-bronner/workbench-board/git/ref/tags/v2-dev",
		]);
	});

	const outside = (ref: string) =>
		`ref "${ref}" is no commit in the history of main of mike-bronner/workbench-board, so no pull request was opened. GitHub also answers for a commit that exists only in a fork, and the workflow would run that code with the triage identity's secret. ${advice}`;

	it.each([
		["an unknown commit", "a".repeat(40)],
		["a commit that exists only in a fork", "f".repeat(40)],
	])("refuses %s before any other call", async (_label, ref) => {
		const { calls, result } = run(fresh(), { ref });

		await expect(result).rejects.toThrow(outside(ref));
		expect(shown(calls)).toEqual([
			"GET /repos/mike-bronner/workbench-board",
			`GET /repos/mike-bronner/workbench-board/compare/main...${ref}`,
		]);
	});

	it("refuses a commit whose comparison GitHub answers with 422", async () => {
		const { calls, result } = run(fresh(), {
			extra: {
				[`GET /repos/mike-bronner/workbench-board/compare/main...${sha}`]: {
					status: 422,
					body: { message: "No common ancestor" },
				},
			},
		});

		await expect(result).rejects.toThrow(outside(sha));
		expect(calls).toHaveLength(2);
	});

	it("opens no second pull request when called again", async () => {
		const state = fresh();
		const first = await run(state).result;
		const { calls, result } = run(state);

		expect(await result).toMatchObject({
			created: false,
			pull_request: first.pull_request,
			branch,
			file_matches: true,
			secrets: [appKey],
			warning,
			message: `a pull request from ${branch} is already open, so no second one was opened`,
		});
		expect(writes(calls)).toEqual([]);
		expect(state.pulls).toHaveLength(1);
	});

	it("returns a hand-made pull request on the branch with what its file lacks", async () => {
		const state: Remote = {
			...fresh(),
			files: { [branch]: { sha: "hand", text: "name: Hand made\n" } },
			branch: { ahead: 1, behind: 0, messages: ["hand"], files: [workflow] },
			pulls: [
				{
					number: 3,
					html_url: "https://github.com/acme/.github/pull/3",
					head: branch,
				},
			],
		};
		const { calls, result } = run(state);

		const answer = await result;

		expect(answer).toMatchObject({
			created: false,
			pull_request: {
				number: 3,
				url: "https://github.com/acme/.github/pull/3",
			},
			file_matches: false,
			message: `a pull request from ${branch} is already open, so no second one was opened. Its ${workflow} differs from the generated file, so show the person the differences before they merge it`,
		});
		expect(answer).toMatchObject({
			differences: { only_in_existing: { lines: ["name: Hand made"] } },
		});
		expect(writes(calls)).toEqual([]);
	});

	it("reports nothing to do when the default branch holds the same file", async () => {
		const { calls, result } = run({
			...fresh(),
			files: { main: { sha: "same", text: generated() } },
		});

		expect(await result).toMatchObject({
			created: false,
			pull_request: null,
			branch: null,
			secrets: [appKey],
			message:
				"main already holds this workflow file, so there is nothing to do",
			next: "Check that gh secret list --repo acme/.github lists BUILD_APP_KEY. Then start a run with gh workflow run board-chores.yml --repo acme/.github.",
		});
		expect(writes(calls)).toEqual([]);
	});

	it("leaves a different file alone, reports what differs, and gives a route for keeping it", async () => {
		const { calls, result } = run({
			...fresh(),
			files: {
				main: { sha: "hand", text: generated().replace(/\n/g, "\r\n") },
			},
		});

		expect(await result).toMatchObject({
			created: false,
			pull_request: null,
			branch: null,
			differences: {
				only_in_existing: { lines: [], more: 0 },
				only_in_generated: { lines: [], more: 0 },
				other: "The files hold the same lines, and differ in line endings.",
			},
			message: `main already holds a different ${workflow}, so it was left alone and no pull request was opened`,
			next: "Show the person the differences. Replacing the file is their decision. When they want it replaced, run open_chores_pr again with replace: true. When they keep their file, check that it reads the secrets above. Check that gh secret list --repo acme/.github lists BUILD_APP_KEY. Then start a run with gh workflow run board-chores.yml --repo acme/.github.",
		});
		expect(writes(calls)).toEqual([]);
	});

	it("replaces a different file only when asked, and says so", async () => {
		const state: Remote = {
			...fresh(),
			files: { main: { sha: "hand", text: "name: Hand made\n" } },
		};
		const { calls, result } = run(state, { replace: true });

		expect(await result).toMatchObject({
			created: true,
			replaces: true,
			message: `opened a pull request that replaces ${workflow} in acme/.github`,
		});
		const [, put, pull] = writes(calls);
		expect(put?.body).toEqual({
			message: "Replace the board chores workflow",
			content: Buffer.from(generated()).toString("base64"),
			branch,
			sha: "hand",
		});
		expect(pull?.body?.title).toBe("Replace the board chores workflow");
		expect(String(pull?.body?.body)).toContain(
			"A different file already exists on main. This pull request replaces all of it.",
		);
		expect(state.files.main?.text).toBe("name: Hand made\n");
	});

	const leftover = (detail: string) =>
		`The branch ${branch} in acme/.github holds ${detail}, such as from an earlier pull request that was merged or closed. A pull request from it would carry those changes or conflict with main, so none was opened. This tool never deletes a branch it did not create, because the branch can hold a person's work. Show the person the branch. When nothing on it is needed, they delete it, or ask you to, with gh api -X DELETE repos/acme/.github/git/refs/heads/${branch}. Then run open_chores_pr again.`;

	it.each([
		[
			"an earlier pull request that was squash merged",
			{
				ahead: 1,
				behind: 1,
				messages: ["Add the board chores workflow"],
				files: [workflow],
			},
			"1 commit that main lacks, and lacks 1 commit of main",
		],
		[
			"a closed pull request with other changes",
			{
				ahead: 2,
				behind: 0,
				messages: ["Add the board chores workflow", "Tweak the README"],
				files: [workflow, "README.md"],
			},
			"2 commits that main lacks",
		],
		[
			"its own write on an older default branch",
			{
				ahead: 1,
				behind: 2,
				messages: ["Add the board chores workflow"],
				files: [workflow],
			},
			"1 commit that main lacks, and lacks 2 commits of main",
		],
		[
			"someone else's commit to the workflow file",
			{ ahead: 1, behind: 0, messages: ["Edit by hand"], files: [workflow] },
			"1 commit that main lacks",
		],
	])(
		"opens nothing from a leftover branch of %s and names it to delete",
		async (_label, leftBranch, detail) => {
			const state: Remote = {
				...fresh(),
				files: { main: { sha: "hand", text: "name: Hand made\n" } },
				branch: leftBranch,
			};
			const { calls, result } = run(state, { replace: true });

			await expect(result).rejects.toThrow(leftover(detail));
			expect(writes(calls)).toEqual([]);
			expect(state.branch).toEqual(leftBranch);
		},
	);

	it("resumes its own interrupted replace on the current default branch", async () => {
		const state: Remote = {
			...fresh(),
			files: {
				main: { sha: "hand", text: "name: Hand made\n" },
				[branch]: { sha: "mine", text: generated() },
			},
			branch: {
				ahead: 1,
				behind: 0,
				messages: ["Replace the board chores workflow"],
				files: [workflow],
			},
		};
		const { calls, result } = run(state, { replace: true });

		expect(await result).toMatchObject({ created: true, replaces: true });
		expect(shown(writes(calls))).toEqual([`POST ${base}/pulls`]);
	});

	it.each([
		[
			"its own title on a commit that also changes another file",
			{
				ahead: 1,
				behind: 0,
				messages: ["Add the board chores workflow"],
				files: [workflow, "README.md"],
			},
			undefined,
			"1 commit that main lacks",
		],
		[
			"a comparison that lists fewer commits than it counts",
			{
				ahead: 2,
				behind: 0,
				messages: ["Add the board chores workflow"],
				files: [workflow],
			},
			undefined,
			"2 commits that main lacks",
		],
		[
			"a comparison with an empty file list",
			{
				ahead: 1,
				behind: 0,
				messages: ["Add the board chores workflow"],
				files: [],
			},
			undefined,
			"1 commit that main lacks",
		],
		[
			"a comparison with no file list",
			{
				ahead: 1,
				behind: 0,
				messages: ["Add the board chores workflow"],
				files: [workflow],
			},
			{
				status: 200,
				body: {
					ahead_by: 1,
					behind_by: 0,
					commits: [{ commit: { message: "Add the board chores workflow" } }],
				},
			},
			"1 commit that main lacks",
		],
	])(
		"resumes nothing from a branch with %s",
		async (_label, leftBranch, answer, detail) => {
			const state: Remote = {
				...fresh(),
				files: { [branch]: { sha: "mine", text: generated() } },
				branch: leftBranch,
			};
			const { calls, result } = run(state, {
				extra: answer === undefined ? {} : { [`GET ${compare}`]: answer },
			});

			await expect(result).rejects.toThrow(leftover(detail));
			expect(writes(calls)).toEqual([]);
		},
	);

	it("resumes its own interrupted write on the current default branch", async () => {
		const state: Remote = {
			...fresh(),
			files: { [branch]: { sha: "mine", text: generated() } },
			branch: {
				ahead: 1,
				behind: 0,
				messages: ["Add the board chores workflow"],
				files: [workflow],
			},
		};
		const { calls, result } = run(state);

		expect(await result).toMatchObject({ created: true, replaces: false });
		expect(shown(writes(calls))).toEqual([`POST ${base}/pulls`]);
	});

	const moved = `Before the write, the branch ${branch} held no commit of its own and lacked commits of the default branch, so it was moved forward to the default branch, without force and without losing a commit.`;

	it("says that it moved the branch when a write after the move is refused for the scope", async () => {
		const state: Remote = {
			...fresh(),
			branch: { ahead: 0, behind: 3, messages: [], files: [] },
		};
		const { calls, result } = run(state, {
			extra: {
				[`PUT ${base}/contents/${workflow}`]: {
					status: 404,
					body: { message: "Not Found" },
				},
			},
		});

		await expect(result).rejects.toThrow(
			`check that the setup login can push to acme/.github. ${moved} It stays without the file, and the next run reuses it.`,
		);
		await expect(result).rejects.not.toThrow("left as it was");
		expect(shown(writes(calls))).toEqual([
			`PATCH ${base}/git/refs/heads/${branch}`,
			`PUT ${base}/contents/${workflow}`,
		]);
	});

	it("says that it moved the branch when another call after the move fails", async () => {
		const state: Remote = {
			...fresh(),
			branch: { ahead: 0, behind: 3, messages: [], files: [] },
		};
		const { result } = run(state, {
			extra: {
				[`POST ${base}/pulls`]: {
					status: 500,
					body: { message: "Server Error" },
				},
			},
		});

		await expect(result).rejects.toThrow(
			`POST ${base}/pulls failed with 500: Server Error ${moved} The next run reuses it.`,
		);
	});

	it("says that it moved the branch when another run opened the pull request meanwhile", async () => {
		const state: Remote = {
			...fresh(),
			branch: { ahead: 0, behind: 3, messages: [], files: [] },
		};
		const { result } = run(state, {
			extra: {
				[`POST ${base}/pulls`]: () => {
					state.pulls.push({
						number: 9,
						html_url: "https://github.com/acme/.github/pull/9",
						head: branch,
					});
					return { status: 422, body: { message: "Exists" } };
				},
			},
		});

		expect(await result).toMatchObject({
			created: false,
			branch_moved: true,
			message: `a pull request from ${branch} is already open, so no second one was opened. ${moved}`,
		});
	});

	it("fast-forwards a leftover branch with no commits of its own, then writes the file", async () => {
		const state: Remote = {
			...fresh(),
			branch: { ahead: 0, behind: 3, messages: [], files: [] },
		};
		const { calls, result } = run(state);

		expect(await result).toMatchObject({
			created: true,
			branch_moved: true,
			message: `opened a pull request that adds ${workflow} to acme/.github. ${moved}`,
		});
		const [patch] = writes(calls);
		expect(shown(writes(calls))).toEqual([
			`PATCH ${base}/git/refs/heads/${branch}`,
			`PUT ${base}/contents/${workflow}`,
			`POST ${base}/pulls`,
		]);
		expect(patch?.body).toEqual({ sha: "c0ffee", force: false });
	});

	it("reports a refused branch creation as GitHub gave it, not as a missing scope", async () => {
		const { calls, result } = run(fresh(), {
			extra: {
				[`POST ${base}/git/refs`]: {
					status: 422,
					body: { message: "Reference update failed" },
				},
			},
		});

		await expect(result).rejects.toThrow(
			`POST ${base}/git/refs failed with 422: Reference update failed`,
		);
		expect(shown(writes(calls))).toEqual([`POST ${base}/git/refs`]);
	});

	const scope = (status: number, left: string) =>
		`GitHub refused to write ${workflow} in acme/.github with ${status}, so no pull request was opened. GitHub answers this way when the token of the gh login lacks the workflow scope, which every change to a workflow file needs. Run gh auth refresh -s workflow, check that gh auth status lists the workflow scope, and run open_chores_pr again. When the scope is there, check that the setup login can push to acme/.github. ${left}`;

	it.each([403, 404])(
		"says to add the workflow scope after a refused write with %i, and deletes the branch it created",
		async (status) => {
			const state = fresh();
			const { calls, result } = run(state, {
				extra: {
					[`PUT ${base}/contents/${workflow}`]: {
						status,
						body: { message: "Not Found" },
					},
				},
			});

			await expect(result).rejects.toThrow(
				scope(
					status,
					`The branch ${branch} that this run created was deleted again.`,
				),
			);
			expect(shown(writes(calls))).toEqual([
				`POST ${base}/git/refs`,
				`PUT ${base}/contents/${workflow}`,
				`DELETE ${base}/git/refs/heads/${branch}`,
			]);
			expect(state.branch).toBeNull();
			expect(state.pulls).toEqual([]);
		},
	);

	it("says when the branch it created could not be deleted, and the next run still works", async () => {
		const state = fresh();
		const refused = {
			[`PUT ${base}/contents/${workflow}`]: {
				status: 403,
				body: { message: "Forbidden" },
			},
			[`DELETE ${base}/git/refs/heads/${branch}`]: {
				status: 403,
				body: { message: "Forbidden" },
			},
		};

		await expect(run(state, { extra: refused }).result).rejects.toThrow(
			scope(
				403,
				`The branch ${branch} that this run created could not be deleted. It stays without the file, and the next run reuses it.`,
			),
		);
		expect(state.branch).toEqual({
			ahead: 0,
			behind: 0,
			messages: [],
			files: [],
		});
		expect(await run(state).result).toMatchObject({ created: true });
	});

	it("never deletes a branch that was there before the run", async () => {
		const state: Remote = {
			...fresh(),
			branch: { ahead: 0, behind: 0, messages: [], files: [] },
		};
		const { calls, result } = run(state, {
			extra: {
				[`PUT ${base}/contents/${workflow}`]: {
					status: 404,
					body: { message: "Not Found" },
				},
			},
		});

		await expect(result).rejects.toThrow(
			scope(
				404,
				`The branch ${branch} was there before this run and was left as it was. The next run reuses it.`,
			),
		);
		expect(shown(writes(calls))).toEqual([`PUT ${base}/contents/${workflow}`]);
		expect(state.branch).not.toBeNull();
	});

	it("reports any other refused file write as GitHub gave it, and keeps the branch it created", async () => {
		const state = fresh();
		const { calls, result } = run(state, {
			extra: {
				[`PUT ${base}/contents/${workflow}`]: {
					status: 409,
					body: { message: "Conflict" },
				},
			},
		});

		await expect(result).rejects.toThrow(
			`PUT ${base}/contents/${workflow} failed with 409: Conflict The branch ${branch} that this run created stays, and the next run reuses it.`,
		);
		expect(shown(writes(calls))).toEqual([
			`POST ${base}/git/refs`,
			`PUT ${base}/contents/${workflow}`,
		]);
		expect(state.branch).not.toBeNull();
		expect(state.pulls).toEqual([]);
	});

	it("leaves a branch that was there before as it was after another refused write", async () => {
		const state: Remote = {
			...fresh(),
			branch: { ahead: 0, behind: 0, messages: [], files: [] },
		};
		const { calls, result } = run(state, {
			extra: {
				[`PUT ${base}/contents/${workflow}`]: {
					status: 409,
					body: { message: "Conflict" },
				},
			},
		});

		await expect(result).rejects.toThrow(
			new RegExp(
				`^PUT ${base}/contents/${workflow} failed with 409: Conflict$`,
			),
		);
		expect(shown(writes(calls))).toEqual([`PUT ${base}/contents/${workflow}`]);
	});

	it("refuses settings that the workflow builder refuses, before any write", async () => {
		const { calls, result } = run(fresh(withFlare(appWithKey("flare_token"))));

		await expect(result).rejects.toThrow(
			"the settings read a secret of the triage role lestrade from flare_token, and the workflow passes the secret FLARE_TOKEN to Flare",
		);
		expect(writes(calls)).toEqual([]);
	});

	it("returns an open pull request whose branch lacks the file, and says so", async () => {
		const { calls, result } = run({
			...fresh(),
			branch: { ahead: 0, behind: 0, messages: [], files: [] },
			pulls: [
				{
					number: 4,
					html_url: "https://github.com/acme/.github/pull/4",
					head: branch,
				},
			],
		});

		const answer = await result;

		expect(answer).toMatchObject({
			created: false,
			pull_request: { number: 4 },
			file_matches: false,
			message: `a pull request from ${branch} is already open, so no second one was opened. Its ${workflow} is missing, so show the person the pull request before they merge it`,
		});
		expect(answer).not.toHaveProperty("differences");
		expect(writes(calls)).toEqual([]);
	});

	it("returns the pull request that another run opened at the same time", async () => {
		const state = fresh();
		const { calls, result } = run(state, {
			extra: {
				[`POST ${base}/pulls`]: () => {
					state.pulls.push({
						number: 9,
						html_url: "https://github.com/acme/.github/pull/9",
						head: branch,
					});
					return {
						status: 422,
						body: { message: "A pull request already exists" },
					};
				},
			},
		});

		expect(await result).toMatchObject({
			created: false,
			pull_request: {
				number: 9,
				url: "https://github.com/acme/.github/pull/9",
			},
			file_matches: true,
			message: `a pull request from ${branch} is already open, so no second one was opened`,
		});
		expect(state.pulls).toHaveLength(1);
		expect(shown(writes(calls))).toEqual([
			`POST ${base}/git/refs`,
			`PUT ${base}/contents/${workflow}`,
			`POST ${base}/pulls`,
		]);
	});

	it("refuses when the default branch holds no merged settings, writing nothing", async () => {
		const { calls, result } = run({ ...fresh(), settings: null });

		await expect(result).rejects.toThrow(
			"main of acme/.github holds no settings file .workbench-board.yml, so no pull request was opened. The workflow is built from the merged settings. Open the settings pull request with open_settings_pr, wait until the person merges it, then run open_chores_pr again.",
		);
		expect(writes(calls)).toEqual([]);
	});

	it("refuses merged settings that are not valid, writing nothing", async () => {
		const { calls, result } = run({ ...fresh(), settings: "boards: []\n" });

		await expect(result).rejects.toThrow(
			/^acme\/\.github\/\.workbench-board\.yml is not valid settings:\n/,
		);
		expect(writes(calls)).toEqual([]);
	});

	it("reports a missing .github repository with how to create it", async () => {
		const { calls, result } = run(fresh(), {
			extra: { [`GET ${base}`]: notFound },
		});

		await expect(result).rejects.toThrow(
			"GitHub finds no .github repository of acme that the setup login can read, so no pull request was opened. This tool never creates that repository, because creating a repository for acme is your decision. To create it, run gh repo create acme/.github --public --add-readme, or create a repository named .github under acme on GitHub with a README. A public repository lets CI read the settings with the GitHub Actions token. Then run open_chores_pr again.",
		);
		expect(writes(calls)).toEqual([]);
	});

	it("reports an empty .github repository, writing nothing", async () => {
		const { calls, result } = run(fresh(), {
			extra: {
				[`GET ${base}/git/ref/heads/main`]: {
					status: 409,
					body: { message: "Git Repository is empty." },
				},
			},
		});

		await expect(result).rejects.toThrow(
			"acme/.github has no commit on its default branch yet, so no pull request was opened. Add a first commit, such as a README, then run open_chores_pr again.",
		);
		expect(writes(calls)).toEqual([]);
	});
});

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

function fakeFetch(state: Remote, env: Record<string, string> = {}) {
	const calls: Call[] = [];
	for (const name of ["CI", "GITHUB_ACTIONS", "GITHUB_TOKEN"]) {
		vi.stubEnv(name, undefined);
	}
	for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	execFileMock.mockImplementation((name, args, _options, callback) => {
		const command = [name, ...args].join(" ");
		queueMicrotask(() =>
			command === "gh auth token --hostname github.com"
				? callback(null, adminToken)
				: callback(Object.assign(new Error("failed"), { code: 1 }), ""),
		);
	});
	const table = routes(state);
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const entry: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			search: url.search,
			auth: new Headers(init?.headers)
				.get("authorization")
				?.replace(/^Bearer /, ""),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		};
		calls.push(entry);
		const answer = reply(table, entry);
		return new Response(
			answer.body === undefined ? null : JSON.stringify(answer.body),
			{ status: answer.status },
		);
	});
	return calls;
}

async function call(args: Record<string, unknown>) {
	if (client === undefined) {
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await createServer().connect(serverSide);
		client = new Client({ name: "chores-test", version: "0.0.0" });
		await client.connect(clientSide);
	}
	const result = await client.callTool({
		name: "open_chores_pr",
		arguments: args,
	});
	const text = (result.content as { type: string; text: string }[])
		.map((part) => part.text)
		.join("");
	return { isError: result.isError === true, text };
}

describe("the open_chores_pr tool", () => {
	it("acts as the person's gh login and answers with JSON", async () => {
		const calls = fakeFetch(fresh());

		const result = await call({ owner: "acme", ref: sha });

		expect(result.isError).toBe(false);
		expect(JSON.parse(result.text)).toMatchObject({
			created: true,
			pull_request: { number: 8 },
			secrets: [appKey],
		});
		expect(calls.length).toBeGreaterThan(0);
		for (const entry of calls) expect(entry.auth).toBe(adminToken);
	});

	it("passes replace through", async () => {
		const state = {
			...fresh(),
			files: { main: { sha: "hand", text: "name: Hand made\n" } },
		};
		fakeFetch(state);

		const result = await call({ owner: "acme", ref: sha, replace: true });

		expect(JSON.parse(result.text)).toMatchObject({
			created: true,
			replaces: true,
		});
	});

	it("answers a missing ref with what to pass, before any call", async () => {
		const calls = fakeFetch(fresh());

		const result = await call({ owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"pass ref, the version of workbench-board that the workflow runs. Pass a release tag of workbench-board, such as v1.2.0, or the full 40-character commit SHA, as the onboarding prompt names it.",
		);
		expect(calls).toEqual([]);
	});

	it("refuses in CI before it calls anything", async () => {
		const calls = fakeFetch(fresh(), { CI: "true" });

		const result = await call({ owner: "acme", ref: sha });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"list_boards, propose_settings, open_settings_pr and open_chores_pr act as the person who runs them, through their own gh login, so they do not run in CI. Run them on your own machine.",
		);
		expect(calls).toEqual([]);
		expect(execFileMock).not.toHaveBeenCalled();
	});
});

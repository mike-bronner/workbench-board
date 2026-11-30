import { execFile } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitHubClient } from "../src/github/client.js";
import { githubFileReader } from "../src/github/file-reader.js";
import { GitHubError } from "../src/github/http.js";
import { loadSettingsFromGitHub, parseSettings } from "../src/settings/load.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const valid = readFileSync(
	fileURLToPath(new URL("fixtures/settings.yml", import.meta.url)),
	"utf8",
);
const settings = parseSettings(valid);

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pemBody = pem.split("\n")[1] ?? "";
const otherKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherPem = otherKeys.privateKey
	.export({ type: "pkcs1", format: "pem" })
	.toString();

const start = Date.parse("2026-11-30T12:00:00Z");
const hour = 60 * 60_000;
const minute = 60_000;

const ghBuild = `gho_${"B1".repeat(18)}`;
const ghReview = `gho_${"R2".repeat(18)}`;
const ghActive = `gho_${"A3".repeat(18)}`;
const envBuild = `ghp_${"E4".repeat(18)}`;
const installationToken = (label: string, serial = 1) =>
	`ghs_${label}${String(serial).padStart(4, "0")}${"x".repeat(28)}`;

interface Call {
	method: string;
	path: string;
	url: string;
	headers: Record<string, string>;
	body: unknown;
}

type Reply = { status: number; body?: unknown; text?: string };
type Route = (call: Call) => Reply;

const command = (name: string, args: string[]) => [name, ...args].join(" ");

const ghCommand = (user?: string) =>
	command("gh", [
		"auth",
		"token",
		"--hostname",
		"github.com",
		...(user === undefined ? [] : ["--user", user]),
	]);

const keychainCommand = (account: string) =>
	command("security", [
		"find-generic-password",
		"-s",
		"workbench-board",
		"-a",
		account,
		"-w",
	]);

type Failure = { code: string | number };
const exitCode = (code: string | number): Failure => ({ code });

type ExecFileCallback = (error: unknown, stdout: string) => void;
const execFileMock = vi.mocked(
	execFile as unknown as (
		command: string,
		args: string[],
		options: object,
		callback: ExecFileCallback,
	) => void,
);

const namedVariables = [
	"CI",
	"GITHUB_ACTIONS",
	"BUILD_TOKEN",
	"REVIEW_TOKEN",
	"SOLO_TOKEN",
	"TRIAGE_APP_KEY",
	"BUILD_APP_KEY",
	"REVIEW_APP_KEY",
	"TEAM_BUILD_KEY",
	"TEAM_REVIEW_KEY",
];

afterEach(() => {
	vi.useRealTimers();
	execFileMock.mockReset();
});

function fake(
	options: {
		env?: Record<string, string>;
		commands?: Record<string, string | Failure>;
		routes?: Record<string, Route | Reply>;
	} = {},
) {
	const calls: Call[] = [];
	const runs: string[] = [];
	for (const name of namedVariables) vi.stubEnv(name, undefined);
	for (const [name, value] of Object.entries(options.env ?? {})) {
		vi.stubEnv(name, value);
	}
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(start);
	const clock = { set: (at: number) => vi.setSystemTime(at) };

	execFileMock.mockImplementation((name, args, _options, callback) => {
		const key = command(name, args);
		runs.push(key);
		const result = options.commands?.[key] ?? exitCode(1);
		queueMicrotask(() =>
			typeof result === "string"
				? callback(null, result)
				: callback(Object.assign(new Error("failed"), result), ""),
		);
	});

	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			url: url.href,
			headers,
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		};
		calls.push(call);
		const route = options.routes?.[`${call.method} ${call.path}`];
		if (route === undefined) {
			return new Response(JSON.stringify({ message: "Not Found" }), {
				status: 404,
			});
		}
		const reply = typeof route === "function" ? route(call) : route;
		const text =
			reply.text ??
			(reply.body === undefined ? null : JSON.stringify(reply.body));
		return new Response(text, { status: reply.status });
	});
	return { calls, runs, clock };
}

function authOf(call: Call | undefined): string | undefined {
	return call?.headers.authorization?.replace(/^Bearer /, "");
}

function jwtClaims(jwt: string, publicKey = keys.publicKey) {
	const [header = "", payload = "", signature = ""] = jwt.split(".");
	const signed = verify(
		"sha256",
		Buffer.from(`${header}.${payload}`),
		publicKey,
		Buffer.from(signature, "base64url"),
	);
	return {
		signed,
		header: JSON.parse(Buffer.from(header, "base64url").toString()),
		claims: JSON.parse(Buffer.from(payload, "base64url").toString()),
	};
}

function appRoutes(
	installed: Record<string, number>,
	tokens: Record<number, string> = {},
	expiresAt = start + hour,
): Record<string, Route | Reply> {
	const routes: Record<string, Route | Reply> = {
		"POST /graphql": {
			status: 200,
			body: { data: { viewer: { login: "x" } } },
		},
		"GET /repos/acme/api": { status: 200, body: { id: 1 } },
	};
	for (const [owner, id] of Object.entries(installed)) {
		routes[`GET /orgs/${owner}/installation`] = { status: 200, body: { id } };
		routes[`POST /app/installations/${id}/access_tokens`] = {
			status: 201,
			body: {
				token: tokens[id] ?? installationToken(String(id)),
				expires_at: new Date(expiresAt).toISOString(),
			},
		};
	}
	return routes;
}

function perAppRoutes(
	owner: string,
	apps: Record<number, [number, string]>,
): Record<string, Route | Reply> {
	const routes = appRoutes({});
	routes[`GET /orgs/${owner}/installation`] = (call) => {
		const payload = (authOf(call) ?? "").split(".")[1] ?? "";
		const { iss } = JSON.parse(Buffer.from(payload, "base64url").toString());
		const app = apps[iss];
		return app === undefined
			? { status: 404, body: { message: "Not Found" } }
			: { status: 200, body: { id: app[0] } };
	};
	for (const [id, token] of Object.values(apps)) {
		routes[`POST /app/installations/${id}/access_tokens`] = {
			status: 201,
			body: { token, expires_at: new Date(start + hour).toISOString() },
		};
	}
	return routes;
}

function caught(promise: Promise<unknown>): Promise<GitHubError> {
	return promise.then(
		() => {
			throw new Error("the call succeeded");
		},
		(error: unknown) => {
			expect(error).toBeInstanceOf(GitHubError);
			return error as GitHubError;
		},
	);
}

function expectHidden(error: unknown, ...secrets: string[]) {
	const views = [
		String(error),
		JSON.stringify(error),
		inspect(error, { depth: 10, showHidden: true }),
		(error as Error).stack ?? "",
	];
	for (const secret of secrets) {
		for (const view of views) expect(view).not.toContain(secret);
	}
	expect((error as Error).cause).toBeUndefined();
}

const buildToken = {
	mode: "token",
	env: "BUILD_TOKEN",
	login: "jdoe",
} as const;

describe("a token identity", () => {
	it("authenticates from its environment variable in CI, never from gh", async () => {
		const { calls, runs } = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes: appRoutes({}),
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		await github.rest("GET", "/repos/acme/api");

		expect(authOf(calls[0])).toBe(envBuild);
		expect(runs).toEqual([]);
	});

	it("refuses to run in CI when its environment variable is not set", async () => {
		const { calls, runs } = fake({ env: { GITHUB_ACTIONS: "true" } });
		const github = createGitHubClient().forToken("build-token", buildToken);

		const error = await caught(github.rest("GET", "/repos/acme/api"));

		expect(error.message).toBe(
			"build-token: the environment variable BUILD_TOKEN is not set",
		);
		expect(calls).toEqual([]);
		expect(runs).toEqual([]);
	});

	it("uses the gh login it names on a local run, ignoring the environment variable", async () => {
		const { calls, runs } = fake({
			env: { BUILD_TOKEN: envBuild },
			commands: { [ghCommand("jdoe")]: `${ghBuild}\n` },
			routes: appRoutes({}),
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		await github.rest("GET", "/repos/acme/api");

		expect(runs).toEqual([ghCommand("jdoe")]);
		expect(authOf(calls[0])).toBe(ghBuild);
	});

	it("uses the active gh login on a local run when it names no login", async () => {
		const { calls, runs } = fake({
			commands: { [ghCommand()]: ghActive },
			routes: appRoutes({}),
		});
		const github = createGitHubClient().forToken("solo", {
			mode: "token",
			env: "SOLO_TOKEN",
		});

		await github.rest("GET", "/repos/acme/api");

		expect(runs).toEqual([ghCommand()]);
		expect(authOf(calls[0])).toBe(ghActive);
	});

	it("reuses a gh token for a while, then asks gh again", async () => {
		const { runs, clock } = fake({
			commands: { [ghCommand("jdoe")]: ghBuild },
			routes: appRoutes({}),
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		await github.rest("GET", "/repos/acme/api");
		clock.set(start + 4 * minute);
		await github.rest("GET", "/repos/acme/api");
		expect(runs).toHaveLength(1);

		clock.set(start + 6 * minute);
		await github.rest("GET", "/repos/acme/api");
		expect(runs).toHaveLength(2);
	});

	it("keeps the tokens of two gh logins apart", async () => {
		const { calls } = fake({
			commands: {
				[ghCommand("jdoe")]: ghBuild,
				[ghCommand("jdoe-review")]: ghReview,
			},
			routes: appRoutes({}),
		});
		const client = createGitHubClient();

		await client
			.forToken("build-token", buildToken)
			.rest("GET", "/repos/acme/api");
		await client
			.forToken("review-token", {
				mode: "token",
				env: "REVIEW_TOKEN",
				login: "jdoe-review",
			})
			.rest("GET", "/repos/acme/api");

		expect(calls.map(authOf)).toEqual([ghBuild, ghReview]);
	});

	it.each([
		[exitCode("ENOENT"), "build-token: the gh CLI is not installed"],
		[
			exitCode(1),
			"build-token: gh has no token for the login jdoe. Run gh auth login and sign in as jdoe.",
		],
	])("reports a gh failure clearly (%s)", async (failure, message) => {
		const { calls } = fake({
			commands: { [ghCommand("jdoe")]: failure },
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		expect((await caught(github.rest("GET", "/repos/acme/api"))).message).toBe(
			message,
		);
		expect(calls).toEqual([]);
	});

	it("reports that gh has no active login", async () => {
		fake();
		const github = createGitHubClient().forToken("solo", {
			mode: "token",
			env: "SOLO_TOKEN",
		});

		expect((await caught(github.rest("GET", "/x"))).message).toBe(
			"solo: gh has no active login. Run gh auth login.",
		);
	});

	it.each([
		["a newline inside", `${envBuild}\nInjected: yes`],
		["a space inside", `${envBuild} extra`],
	])("refuses a token with %s without repeating it", async (_, token) => {
		const { calls } = fake({
			env: { CI: "true", BUILD_TOKEN: token },
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		const error = await caught(github.rest("GET", "/repos/acme/api"));

		expect(error.message).toBe(
			"build-token: the value of BUILD_TOKEN is not a usable token",
		);
		expectHidden(error, envBuild);
		expect(calls).toEqual([]);
	});
});

describe("an App identity", () => {
	it("mints an installation token from a Keychain key on a local run", async () => {
		const token = installationToken("acme");
		const { calls, runs } = fake({
			commands: { [keychainCommand("build-app")]: `${pem}\n` },
			routes: appRoutes({ acme: 42 }, { 42: token }),
		});
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);

		await github.rest("GET", "/repos/acme/api");

		expect(github.identity).toBe("build-app");
		expect(runs).toEqual([keychainCommand("build-app")]);
		expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			"GET /orgs/acme/installation",
			"POST /app/installations/42/access_tokens",
			"GET /repos/acme/api",
		]);
		const jwt = authOf(calls[0]) ?? "";
		expect(authOf(calls[1])).toBe(jwt);
		expect(jwtClaims(jwt)).toEqual({
			signed: true,
			header: { alg: "RS256", typ: "JWT" },
			claims: {
				iat: start / 1000 - 60,
				exp: start / 1000 + 540,
				iss: 1002,
			},
		});
		expect(authOf(calls[2])).toBe(token);
	});

	it("reads its key from the environment variable in CI, never the Keychain", async () => {
		const { calls, runs } = fake({
			env: { CI: "true", BUILD_APP_KEY: pem },
			routes: appRoutes({ acme: 42 }),
		});
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);

		await github.rest("GET", "/repos/acme/api");

		expect(runs).toEqual([]);
		expect(jwtClaims(authOf(calls[0]) ?? "").signed).toBe(true);
	});

	it.each([
		[
			"hex, as the Keychain prints a multi-line entry",
			Buffer.from(pem).toString("hex"),
		],
		["with escaped line breaks", pem.replace(/\n/g, "\\n")],
	])("accepts a key stored %s", async (_, stored) => {
		const { calls } = fake({
			commands: { [keychainCommand("build-app")]: stored },
			routes: appRoutes({ acme: 42 }),
		});
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);

		await github.rest("GET", "/repos/acme/api");

		expect(jwtClaims(authOf(calls[0]) ?? "").signed).toBe(true);
	});

	it("refuses a key that is not an RSA private key without repeating it", async () => {
		const broken = pem.replace(pemBody, pemBody.split("").reverse().join(""));
		const { calls } = fake({
			env: { CI: "true", BUILD_APP_KEY: broken },
		});

		const error = await caught(
			createGitHubClient().forRole(settings, "watson", "acme"),
		);

		expect(error.message).toBe(
			"build-app: the environment variable BUILD_APP_KEY holds no RSA private key",
		);
		expectHidden(
			error,
			pemBody.slice(0, 24),
			pemBody.split("").reverse().join("").slice(0, 24),
		);
		expect(calls).toEqual([]);
	});

	it.each([
		[
			exitCode(44),
			'build-app: the Keychain entry with service "workbench-board" and account "build-app" could not be read',
		],
		[
			exitCode("ENOENT"),
			"build-app: the macOS Keychain is not available on this machine",
		],
	])("reports a Keychain failure clearly (%s)", async (failure, message) => {
		const { calls } = fake({
			commands: { [keychainCommand("build-app")]: failure },
		});

		const error = await caught(
			createGitHubClient().forRole(settings, "watson", "acme"),
		);

		expect(error.message).toBe(message);
		expect(calls).toEqual([]);
	});

	it("refuses in CI when the key's environment variable is not set", async () => {
		const { runs } = fake({ env: { CI: "true" } });

		const error = await caught(
			createGitHubClient().forRole(settings, "watson", "acme"),
		);

		expect(error.message).toBe(
			"build-app: the environment variable BUILD_APP_KEY is not set",
		);
		expect(runs).toEqual([]);
	});

	it("looks up the installation once per owner and caches it", async () => {
		const { calls, runs } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes: appRoutes({ acme: 42, globex: 77 }),
		});
		const client = createGitHubClient();

		await Promise.all([
			client.forRole(settings, "watson", "acme"),
			client.forRole(settings, "watson", "acme"),
		]);
		await client.forRole(settings, "watson", "ACME");
		await client.forRole(settings, "watson", "globex");
		await client.forRole(settings, "watson", "globex");

		expect(calls.map((call) => call.path)).toEqual([
			"/orgs/acme/installation",
			"/orgs/globex/installation",
		]);
		expect(runs).toHaveLength(1);
	});

	it("reuses an installation token until it nears expiry", async () => {
		let serial = 0;
		const routes = appRoutes({ acme: 42 });
		routes["POST /app/installations/42/access_tokens"] = () => {
			serial += 1;
			return {
				status: 201,
				body: {
					token: installationToken("acme", serial),
					expires_at: new Date(start + serial * hour).toISOString(),
				},
			};
		};
		const { calls, clock } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);
		const used = () =>
			calls.filter((call) => call.path === "/repos/acme/api").map(authOf);

		await Promise.all([
			github.rest("GET", "/repos/acme/api"),
			github.rest("GET", "/repos/acme/api"),
		]);
		clock.set(start + hour - 6 * minute);
		await github.rest("GET", "/repos/acme/api");
		expect(serial).toBe(1);

		clock.set(start + hour - 4 * minute);
		await github.rest("GET", "/repos/acme/api");
		await github.rest("GET", "/repos/acme/api");

		expect(serial).toBe(2);
		expect(used()).toEqual([
			installationToken("acme", 1),
			installationToken("acme", 1),
			installationToken("acme", 1),
			installationToken("acme", 2),
			installationToken("acme", 2),
		]);

		const mints = calls
			.filter((call) => call.path === "/app/installations/42/access_tokens")
			.map((call) => authOf(call) ?? "");
		expect(mints).toHaveLength(2);
		expect(mints[1]).not.toBe(mints[0]);
		const remintedAt = (start + hour - 4 * minute) / 1000;
		expect(jwtClaims(mints[1] ?? "")).toEqual({
			signed: true,
			header: { alg: "RS256", typ: "JWT" },
			claims: { iat: remintedAt - 60, exp: remintedAt + 540, iss: 1002 },
		});
	});

	it.each([
		["an empty body", { status: 200 }],
		["an id of 0", { status: 200, body: { id: 0 } }],
	])(
		"refuses an installation answer with %s, without falling back",
		async (_, reply) => {
			const routes = appRoutes({});
			routes["GET /orgs/acme/installation"] = reply;
			const { calls, runs } = fake({
				commands: {
					[keychainCommand("build-app")]: pem,
					[ghCommand("jdoe")]: ghBuild,
				},
				routes,
			});

			const error = await caught(
				createGitHubClient().forRole(settings, "watson", "acme"),
			);

			expect(error.message).toBe(
				"build-app: GitHub's installation answer for acme has no id",
			);
			expect(calls.map((call) => call.path)).toEqual([
				"/orgs/acme/installation",
			]);
			expect(runs).toEqual([keychainCommand("build-app")]);
		},
	);

	it("caches a not-installed answer per owner", async () => {
		const { calls } = fake({
			commands: {
				[keychainCommand("build-app")]: pem,
				[ghCommand("jdoe")]: ghBuild,
			},
			routes: appRoutes({ acme: 42 }),
		});
		const client = createGitHubClient();

		const first = await client.forRole(settings, "watson", "globex");
		const second = await client.forRole(settings, "watson", "globex");

		expect([first.identity, second.identity]).toEqual([
			"build-token",
			"build-token",
		]);
		expect(calls.map((call) => call.path)).toEqual([
			"/orgs/globex/installation",
		]);
	});

	it("forgets a failed installation lookup, so the next call asks again", async () => {
		let lookups = 0;
		const routes = appRoutes({ acme: 42 });
		routes["GET /orgs/acme/installation"] = () => {
			lookups += 1;
			return lookups === 1
				? { status: 500, body: { message: "Server Error" } }
				: { status: 200, body: { id: 42 } };
		};
		const { calls } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});
		const client = createGitHubClient();

		const error = await caught(client.forRole(settings, "watson", "acme"));
		const github = await client.forRole(settings, "watson", "acme");
		await github.rest("GET", "/repos/acme/api");

		expect(error.status).toBe(500);
		expect(github.identity).toBe("build-app");
		expect(lookups).toBe(2);
		expect(authOf(calls.at(-1))).toBe(installationToken("42"));
	});

	it.each([
		["no token", { expires_at: new Date(start + hour).toISOString() }],
		[
			"no valid expiry",
			{ token: installationToken("acme"), expires_at: "soon" },
		],
	])("refuses an installation token answer with %s", async (_, body) => {
		const routes = appRoutes({ acme: 42 });
		routes["POST /app/installations/42/access_tokens"] = { status: 201, body };
		fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);

		const error = await caught(github.rest("GET", "/repos/acme/api"));

		expect(error.message).toBe(
			"build-app: GitHub's installation token answer is not usable",
		);
		expectHidden(error, installationToken("acme"));
	});

	it("reports a refused JWT without repeating it", async () => {
		const routes = appRoutes({});
		routes["GET /orgs/acme/installation"] = {
			status: 401,
			body: { message: "A JSON web token could not be decoded" },
		};
		const { calls } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});

		const error = await caught(
			createGitHubClient().forRole(settings, "watson", "acme"),
		);

		expect(error.message).toBe(
			"GET /orgs/acme/installation failed with 401: A JSON web token could not be decoded",
		);
		expect(error.status).toBe(401);
		expectHidden(error, authOf(calls[0]) ?? "missing", pemBody);
	});
});

describe("role resolution", () => {
	it("falls back to the role's token identity where its App is not installed", async () => {
		const { calls, runs } = fake({
			commands: {
				[keychainCommand("build-app")]: pem,
				[ghCommand("jdoe")]: ghBuild,
			},
			routes: appRoutes({ acme: 42 }),
		});
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"globex",
		);

		await github.rest("GET", "/repos/acme/api");

		expect(github.identity).toBe("build-token");
		expect(calls.map((call) => call.path)).toEqual([
			"/orgs/globex/installation",
			"/repos/acme/api",
		]);
		expect(authOf(calls[1])).toBe(ghBuild);
		expect(runs).toEqual([keychainCommand("build-app"), ghCommand("jdoe")]);
	});

	it("uses the fallback for a user-owned board without asking for an installation", async () => {
		const userBoard = parseSettings(
			valid
				.replace(
					"  - owner: globex\n    ownerType: organization",
					"  - owner: jdoe\n    ownerType: user",
				)
				.replace("[globex/portal]", "[jdoe/portal]"),
		);
		const { calls, runs } = fake({
			commands: { [ghCommand("jdoe-review")]: ghReview },
			routes: appRoutes({ jdoe: 9 }),
		});
		const github = await createGitHubClient().forRole(
			userBoard,
			"holmes",
			"jdoe",
		);

		await github.rest("GET", "/repos/acme/api");

		expect(github.identity).toBe("review-token");
		expect(calls.map((call) => call.path)).toEqual(["/repos/acme/api"]);
		expect(runs).toEqual([ghCommand("jdoe-review")]);
	});

	it("refuses when the App is not installed and the role names no fallback", async () => {
		const noFallback = parseSettings(
			valid.replace(
				"    identity: build-app\n    fallback: build-token\n",
				"    identity: build-app\n",
			),
		);
		fake({
			commands: { [keychainCommand("build-app")]: pem },
		});

		const error = await caught(
			createGitHubClient().forRole(noFallback, "watson", "acme"),
		);

		expect(error.message).toBe(
			"watson: the App of build-app is not installed for acme, and the role names no token fallback",
		);
	});

	it("passes on an installation lookup failure other than not found", async () => {
		const routes = appRoutes({});
		routes["GET /orgs/acme/installation"] = {
			status: 500,
			body: { message: "Server Error" },
		};
		const { runs } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});

		const error = await caught(
			createGitHubClient().forRole(settings, "watson", "acme"),
		);

		expect(error.status).toBe(500);
		expect(runs).toEqual([keychainCommand("build-app")]);
	});

	it("gives each of three Apps' roles its own identity and token", async () => {
		const { calls } = fake({
			commands: {
				[keychainCommand("triage-app")]: pem,
				[keychainCommand("build-app")]: pem,
				[keychainCommand("review-app")]: pem,
			},
			routes: perAppRoutes("acme", {
				1001: [11, installationToken("triage")],
				1002: [12, installationToken("build")],
				1003: [13, installationToken("review")],
			}),
		});
		const client = createGitHubClient();

		const used: [string, string | undefined][] = [];
		for (const role of ["lestrade", "watson", "holmes"]) {
			const github = await client.forRole(settings, role, "acme");
			await github.rest("GET", "/repos/acme/api");
			used.push([github.identity, authOf(calls.at(-1))]);
		}

		expect(used).toEqual([
			["triage-app", installationToken("triage")],
			["build-app", installationToken("build")],
			["review-app", installationToken("review")],
		]);
	});

	it("gives a two-App team's build and review roles their own installations", async () => {
		const team = parseSettings(`
boards:
  - owner: initech
    ownerType: organization
    project: 1
    repos: [initech/tps]
    statuses: { backlog: Backlog, review: In review }
identities:
  team-build:
    mode: app
    appId: 2001
    privateKey:
      keychain: { service: workbench-board, account: team-build }
      env: TEAM_BUILD_KEY
  team-review:
    mode: app
    appId: 2002
    privateKey:
      keychain: { service: workbench-board, account: team-review }
      env: TEAM_REVIEW_KEY
roles:
  builder:
    kind: build
    identity: team-build
    transitions: [{ from: backlog, to: review }]
  reviewer:
    kind: review
    identity: team-review
    transitions: [{ from: review, to: backlog }]
claims:
  staleAfterMinutes: 60
`);
		const { calls } = fake({
			env: { CI: "true", TEAM_BUILD_KEY: pem, TEAM_REVIEW_KEY: otherPem },
			routes: perAppRoutes("initech", {
				2001: [5, installationToken("build")],
				2002: [6, installationToken("review")],
			}),
		});
		const client = createGitHubClient();

		const builder = await client.forRole(team, "builder", "initech");
		const reviewer = await client.forRole(team, "reviewer", "initech");
		await builder.rest("GET", "/repos/acme/api");
		await reviewer.rest("GET", "/repos/acme/api");

		expect([builder.identity, reviewer.identity]).toEqual([
			"team-build",
			"team-review",
		]);
		expect(
			calls.filter((call) => call.path === "/repos/acme/api").map(authOf),
		).toEqual([installationToken("build"), installationToken("review")]);
		const lookups = calls.filter((call) => call.path.endsWith("/installation"));
		expect(jwtClaims(authOf(lookups[0]) ?? "").signed).toBe(true);
		expect(
			jwtClaims(authOf(lookups[1]) ?? "", otherKeys.publicKey).signed,
		).toBe(true);
	});

	it.each([
		["an unknown role", "moriarty", "acme", "no role is named moriarty"],
		[
			"a role name that is not a name",
			"Mori arty!",
			"acme",
			"the role name is not valid",
		],
		[
			"an owner with no board",
			"watson",
			"initech",
			"initech owns no board in the settings",
		],
		[
			"an owner that is not a login",
			"watson",
			"../acme",
			"the owner is not a GitHub login",
		],
	])("refuses %s before any call", async (_, role, owner, message) => {
		const { calls, runs } = fake();

		const error = await caught(
			createGitHubClient().forRole(settings, role, owner),
		);

		expect(error.message).toBe(message);
		expect(calls).toEqual([]);
		expect(runs).toEqual([]);
	});
});

describe("requests", () => {
	function tokenClient(routes: Record<string, Route | Reply>) {
		const faked = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes,
		});
		return {
			...faked,
			github: createGitHubClient().forToken("build-token", buildToken),
		};
	}

	it("sends GraphQL structured values as variables, never inside the query", async () => {
		const query =
			"mutation($item: ID!, $value: ProjectV2FieldValue!) { updateProjectV2ItemFieldValue(input: { itemId: $item, value: $value }) { clientMutationId } }";
		const variables = {
			item: "PVTI_1",
			value: { text: 'He said "done" } { and left' },
		};
		const { github, calls } = tokenClient({
			"POST /graphql": { status: 200, body: { data: { ok: true } } },
		});

		expect(await github.graphql(query, variables)).toEqual({ ok: true });
		expect(calls).toEqual([
			{
				method: "POST",
				path: "/graphql",
				url: "https://api.github.com/graphql",
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${envBuild}`,
					"content-type": "application/json",
					"user-agent": "workbench-board",
					"x-github-api-version": "2022-11-28",
				},
				body: { query, variables },
			},
		]);
	});

	it.each([
		["a BigInt", { count: 1n }],
		[
			"a cycle",
			(() => {
				const node: Record<string, unknown> = {};
				node.self = node;
				return { node };
			})(),
		],
	])(
		"refuses variables holding %s without blaming GitHub",
		async (_, variables) => {
			const { github, calls } = tokenClient({
				"POST /graphql": { status: 200, body: { data: {} } },
			});

			const error = await caught(
				github.graphql("{ viewer { login } }", variables),
			);

			expect(error.message).toBe(
				"POST /graphql: the request body cannot be sent as JSON",
			);
			expect(error.message).not.toContain("could not be reached");
			expect(calls).toEqual([]);
		},
	);

	it("sends an empty variables object when a query has none", async () => {
		const { github, calls } = tokenClient({
			"POST /graphql": { status: 200, body: { data: { viewer: {} } } },
		});

		await github.graphql("{ viewer { login } }");

		expect(calls[0]?.body).toEqual({
			query: "{ viewer { login } }",
			variables: {},
		});
	});

	it("turns GraphQL errors into one clear error, even beside partial data", async () => {
		const { github } = tokenClient({
			"POST /graphql": {
				status: 200,
				body: {
					data: { node: null },
					errors: [
						{
							message: "Could not resolve to a node with the global id of 'X'",
						},
						{ message: `Bad credentials ${envBuild}` },
					],
				},
			},
		});

		const error = await caught(github.graphql("{ node(id: $id) { id } }"));

		expect(error.message).toBe(
			"GraphQL request failed: Could not resolve to a node with the global id of 'X'; GitHub's message was withheld because it looked like it held a secret",
		);
		expectHidden(error, envBuild);
	});

	it.each([
		["no data", { data: null }, "GraphQL: GitHub's answer has no data"],
		[
			"neither data nor errors shape",
			[],
			"GraphQL: GitHub's answer has no data or errors",
		],
	])("refuses a GraphQL answer with %s", async (_, body, message) => {
		const { github } = tokenClient({ "POST /graphql": { status: 200, body } });

		expect((await caught(github.graphql("{ viewer { login } }"))).message).toBe(
			message,
		);
	});

	it("sends a REST body as JSON and returns the answer", async () => {
		const { github, calls } = tokenClient({
			"PATCH /repos/acme/api/issues/3": { status: 200, body: { number: 3 } },
		});

		expect(
			await github.rest("PATCH", "/repos/acme/api/issues/3", {
				state: "closed",
			}),
		).toEqual({ number: 3 });
		expect(calls[0]?.method).toBe("PATCH");
		expect(calls[0]?.body).toEqual({ state: "closed" });
		expect(calls[0]?.headers["content-type"]).toBe("application/json");
	});

	it("sends no body or content type on a GET, and returns null for no content", async () => {
		const { github, calls } = tokenClient({
			"GET /user/starred/acme/api": { status: 204 },
		});

		expect(await github.rest("GET", "/user/starred/acme/api")).toBeNull();
		expect(calls[0]?.body).toBeUndefined();
		expect(calls[0]?.headers["content-type"]).toBeUndefined();
	});

	it("reports a REST failure with its method, path, status and message", async () => {
		const { github } = tokenClient({
			"GET /repos/acme/secret": {
				status: 403,
				body: { message: "Resource not accessible by integration" },
			},
		});

		const error = await caught(github.rest("GET", "/repos/acme/secret?x=1"));

		expect(error.message).toBe(
			"GET /repos/acme/secret failed with 403: Resource not accessible by integration",
		);
		expect(error.status).toBe(403);
		expectHidden(error, envBuild, "Bearer", "x=1");
	});

	it.each([
		["an echoed token", `Token ${envBuild} is invalid`],
		["a token-shaped value", `Token ghs_${"Q".repeat(36)} expired`],
		[
			"a JWT",
			"jwt eyJhbGciOiJSUzI1.eyJpYXQiOjE3MDA.c2lnbmF0dXJlZGF0YQ rejected",
		],
	])("withholds a failure message holding %s", async (_, message) => {
		const { github } = tokenClient({
			"GET /user": { status: 401, body: { message } },
		});

		const error = await caught(github.rest("GET", "/user"));

		expect(error.message).toBe(
			"GET /user failed with 401: GitHub's message was withheld because it looked like it held a secret",
		);
		expectHidden(error, envBuild);
	});

	it("reports a failure with no message by its status alone", async () => {
		const { github } = tokenClient({
			"GET /user": { status: 502, text: "<html>Bad gateway</html>" },
		});

		expect((await caught(github.rest("GET", "/user"))).message).toBe(
			"GET /user failed with 502",
		);
	});

	it("refuses a success answer that is not JSON", async () => {
		const { github } = tokenClient({
			"GET /user": { status: 200, text: "<html>" },
		});

		expect((await caught(github.rest("GET", "/user"))).message).toBe(
			"GET /user: GitHub's answer is not JSON",
		);
	});

	it("reports an unreachable GitHub without the token or the cause", async () => {
		fake({ env: { CI: "true", BUILD_TOKEN: envBuild } });
		vi.stubGlobal("fetch", async () => {
			throw new TypeError(`fetch failed for Bearer ${envBuild}`);
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		const error = await caught(github.rest("GET", "/user"));

		expect(error.message).toBe("GET /user: GitHub could not be reached");
		expectHidden(error, envBuild);
	});

	it.each([
		"//evil.example/steal",
		"/\\evil.example/steal",
		"https://evil.example/steal",
		"repos/acme/api",
		"",
	])("refuses the path %j before sending the token anywhere", async (path) => {
		const { github, calls } = tokenClient({});

		expect((await caught(github.rest("GET", path))).message).toBe(
			"a GitHub API path must start with a single /",
		);
		expect(calls).toEqual([]);
	});
});

describe("githubFileReader", () => {
	function readerClient(routes: Record<string, Route | Reply>) {
		const faked = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes,
		});
		const github = createGitHubClient().forToken("build-token", buildToken);
		return { ...faked, reader: githubFileReader(github) };
	}

	const dotFile = "GET /repos/acme/.github/contents/.workbench-board.yml";

	it("loads the settings from the owner's .github repository", async () => {
		const { reader, calls } = readerClient({
			[dotFile]: {
				status: 200,
				body: {
					type: "file",
					encoding: "base64",
					content: Buffer.from(valid)
						.toString("base64")
						.replace(/.{60}/g, "$&\n"),
				},
			},
		});

		expect(await loadSettingsFromGitHub("acme", reader)).toEqual(settings);
		expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			dotFile,
		]);
		expect(authOf(calls[0])).toBe(envBuild);
	});

	it("reports a missing dot-file as missing", async () => {
		const { reader } = readerClient({});

		await expect(loadSettingsFromGitHub("acme", reader)).rejects.toMatchObject({
			name: "SettingsError",
			source: "acme/.github/.workbench-board.yml",
			problems: ["the file does not exist"],
		});
	});

	it("passes on a failure other than not found", async () => {
		const { reader } = readerClient({
			[dotFile]: { status: 403, body: { message: "Forbidden" } },
		});

		const error = await caught(
			reader.readFile("acme", ".github", ".workbench-board.yml"),
		);

		expect(error.message).toBe(
			"GET /repos/acme/.github/contents/.workbench-board.yml failed with 403: Forbidden",
		);
	});

	it.each([
		["a directory", [{ type: "file", name: "a" }]],
		[
			"a file too large to return whole",
			{ type: "file", encoding: "none", content: "" },
		],
	])("refuses %s", async (_, body) => {
		const { reader } = readerClient({ [dotFile]: { status: 200, body } });

		expect(
			(await caught(reader.readFile("acme", ".github", ".workbench-board.yml")))
				.message,
		).toBe(
			"acme/.github/.workbench-board.yml is not a file GitHub returns whole",
		);
	});

	it("encodes each path segment", async () => {
		const { reader, calls } = readerClient({});

		await reader.readFile("acme", "docs", "a b/c#d.md");

		expect(calls[0]?.url).toBe(
			"https://api.github.com/repos/acme/docs/contents/a%20b/c%23d.md",
		);
	});

	it.each(["../secrets", "a//b", "./a", "a/"])(
		"refuses the path %j before any call",
		async (path) => {
			const { reader, calls } = readerClient({});

			expect(
				(await caught(reader.readFile("acme", "docs", path))).message,
			).toBe("a file path must name a file inside a repository");
			expect(calls).toEqual([]);
		},
	);
});

import { execFile } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import {
	markBody,
	postComment,
	type ReviewEvent,
	submitReview,
} from "../src/github/authorship.js";
import { createGitHubClient } from "../src/github/client.js";
import { githubFileReader } from "../src/github/file-reader.js";
import { GitHubError } from "../src/github/http.js";
import { loadSettingsFromGitHub, parseSettings } from "../src/settings/load.js";
import { buildProposal } from "../src/settings/propose.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const valid = readFileSync(
	fileURLToPath(new URL("fixtures/settings.yml", import.meta.url)),
	"utf8",
);
const settings = parseSettings(valid);
const acmeOnly = valid.replace(
	/\n {2}- owner: globex[\s\S]*?(?=\n\nidentities:)/,
	"",
);
const acmeSettings = parseSettings(acmeOnly);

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

function unpaddedPem(): string {
	for (;;) {
		const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
		if (key.export({ type: "pkcs1", format: "der" }).length % 3 === 0) {
			return key.export({ type: "pkcs1", format: "pem" }).toString();
		}
	}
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
	it("refuses to look up an App installation for a token identity, without a call", async () => {
		const { calls, runs } = fake();

		await expect(
			createGitHubClient().appInstalled(settings, "build-token", "acme"),
		).rejects.toThrow(new GitHubError("build-token is not an App identity"));
		expect(calls).toEqual([]);
		expect(runs).toEqual([]);
	});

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
			'build-app: the Keychain entry with service "workbench-board" and account "build-app" does not exist',
		],
		[
			exitCode(51),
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

	const pkcs8 = keys.privateKey
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const hexOf = (text: string) => Buffer.from(text, "utf8").toString("hex");
	const unpadded = unpaddedPem();
	const hexLineBeforeEnd = unpadded.replace(
		"\n-----END",
		`\n${"0a1b2c3d4e".repeat(4)}\n-----END`,
	);

	it("builds the hex line rows on a key with no base64 padding, so Node accepts the altered block", () => {
		const body = unpadded.split("\n").slice(1, -2).join("");

		expect(body).not.toContain("=");
		expect(createPrivateKey(unpadded).asymmetricKeyType).toBe("rsa");
		expect(createPrivateKey(hexLineBeforeEnd).asymmetricKeyType).toBe("rsa");
	});

	it.each([
		["PKCS#1 PEM text", pem],
		["PKCS#8 PEM text", pkcs8],
		["hex-encoded PEM text, as init stores it", hexOf(pem)],
		["PEM text with literal \\n line breaks", pem.replace(/\n/g, "\\n")],
		[
			"PEM text with CRLF line breaks and whitespace around",
			`\n  ${pem.replace(/\n/g, "\r\n")}  \n`,
		],
		[
			"PEM text with spaces and tabs after the armor lines",
			pem
				.replace("KEY-----\n", "KEY----- \t\n")
				.replace(/-----\n?$/, "-----  \t"),
		],
	])("signs with a key in CI given as %s", async (_, value) => {
		const { calls } = fake({
			env: { CI: "true", BUILD_APP_KEY: value },
			routes: appRoutes({ acme: 42 }),
		});

		await createGitHubClient().forRole(settings, "watson", "acme");

		expect(jwtClaims(authOf(calls[0]) ?? "").signed).toBe(true);
	});

	it.each([
		["text before the key", `note: build\n${pem}`],
		["text after the key", `${pem}\nghp_${"Q7".repeat(18)}`],
		["a hex line before the END line", hexLineBeforeEnd],
		["a hex line before the END line, hex-encoded", hexOf(hexLineBeforeEnd)],
		["two keys", `${pem}\n${otherPem}`],
		["text before the key, hex-encoded", hexOf(`note: build\n${pem}`)],
		["text after the key, hex-encoded", hexOf(`${pem}trailing`)],
	])("refuses a value with %s, without repeating it", async (_, value) => {
		const { calls, runs } = fake({
			env: { CI: "true", BUILD_APP_KEY: value },
			commands: { [keychainCommand("build-app")]: value },
		});

		const error = await caught(
			createGitHubClient().forRole(settings, "watson", "acme"),
		);
		vi.stubEnv("CI", undefined);
		const local = await caught(
			createGitHubClient().forRole(settings, "watson", "acme"),
		);

		expect(error.message).toBe(
			"build-app: the environment variable BUILD_APP_KEY holds no RSA private key",
		);
		expect(local.message).toBe(
			'build-app: the Keychain entry with service "workbench-board" and account "build-app" holds no RSA private key',
		);
		for (const failure of [error, local]) {
			expectHidden(
				failure,
				pemBody,
				"note: build",
				"trailing",
				"Q7Q7Q7",
				"0a1b2c3d4e",
				unpadded.split("\n")[1] ?? "",
			);
		}
		expect(runs).toEqual([keychainCommand("build-app")]);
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

	it("drops a cached installation when a token mint answers 404, naming the identity and owner", async () => {
		let lookups = 0;
		const routes = appRoutes({ acme: 43 });
		routes["GET /orgs/acme/installation"] = () => {
			lookups += 1;
			return { status: 200, body: { id: lookups === 1 ? 42 : 43 } };
		};
		routes["POST /app/installations/42/access_tokens"] = {
			status: 404,
			body: { message: "Not Found" },
		};
		const { calls } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});
		const client = createGitHubClient();
		const github = await client.forRole(settings, "watson", "acme");

		const error = await caught(github.rest("GET", "/repos/acme/api"));
		const again = await client.forRole(settings, "watson", "acme");
		await again.rest("GET", "/repos/acme/api");

		expect(error.message).toBe(
			"build-app: GitHub found no installation of the App for acme when minting a token, so it may no longer be installed there. The next call looks the installation up again.",
		);
		expect(error.status).toBe(404);
		expectHidden(error, pemBody);
		expect(lookups).toBe(2);
		expect(authOf(calls.at(-1))).toBe(installationToken("43"));
	});

	it.each([
		[500, "Server Error"],
		[403, "API rate limit exceeded for installation ID 42."],
		[403, "This installation has been suspended"],
	])(
		"keeps a cached installation when a token mint answers %s: %s",
		async (status, message) => {
			let lookups = 0;
			let mints = 0;
			const routes = appRoutes({ acme: 42 });
			routes["GET /orgs/acme/installation"] = () => {
				lookups += 1;
				return { status: 200, body: { id: 42 } };
			};
			routes["POST /app/installations/42/access_tokens"] = () => {
				mints += 1;
				return mints === 1
					? { status, body: { message } }
					: {
							status: 201,
							body: {
								token: installationToken("42"),
								expires_at: new Date(start + hour).toISOString(),
							},
						};
			};
			fake({ commands: { [keychainCommand("build-app")]: pem }, routes });
			const client = createGitHubClient();
			const github = await client.forRole(settings, "watson", "acme");

			const error = await caught(github.rest("GET", "/repos/acme/api"));
			await (await client.forRole(settings, "watson", "acme")).rest(
				"GET",
				"/repos/acme/api",
			);

			expect(error.message).toBe(
				`POST /app/installations/42/access_tokens failed with ${status}: ${message}`,
			);
			expect(error.status).toBe(status);
			expect(lookups).toBe(1);
			expect(mints).toBe(2);
		},
	);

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

	it("signs each owner's calls with that owner's own key when one server serves two owners", async () => {
		const proposed = (owner: string, buildAppId: number) =>
			parseSettings(
				stringify(
					buildProposal({
						owner,
						ownerType: "organization",
						boards: [{ project: 1, columns: [], repos: [`${owner}/api`] }],
						identities: "apps",
						buildAppId,
						reviewAppId: buildAppId + 1,
					}).proposal,
				),
			);
		const { calls, runs } = fake({
			commands: {
				[keychainCommand("acme/build-app")]: pem,
				[keychainCommand("globex/build-app")]: otherPem,
			},
			routes: appRoutes({ acme: 42, globex: 43 }),
		});
		const client = createGitHubClient();

		for (const [owner, appId] of [
			["acme", 1002],
			["globex", 2002],
		] as const) {
			const github = await client.forRole(
				proposed(owner, appId),
				"watson",
				owner,
			);
			await github.rest("GET", "/repos/acme/api");
		}

		expect(runs).toEqual([
			keychainCommand("acme/build-app"),
			keychainCommand("globex/build-app"),
		]);
		const lookup = (owner: string) =>
			authOf(calls.find((call) => call.path === `/orgs/${owner}/installation`));
		expect(jwtClaims(lookup("acme") ?? "")).toMatchObject({
			signed: true,
			claims: { iss: 1002 },
		});
		expect(
			jwtClaims(lookup("globex") ?? "", otherKeys.publicKey),
		).toMatchObject({ signed: true, claims: { iss: 2002 } });
		expect(jwtClaims(lookup("globex") ?? "").signed).toBe(false);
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
		[[{ type: "NOT_FOUND" }, { type: "NOT_FOUND" }], 404],
		[[{ type: "NOT_FOUND" }, { type: "FORBIDDEN" }], undefined],
		[[{ type: "NOT_FOUND" }, {}], undefined],
	])("marks GraphQL errors %j as status %s", async (types, status) => {
		const { github } = tokenClient({
			"POST /graphql": {
				status: 200,
				body: {
					data: { node: null },
					errors: types.map((type) => ({ ...type, message: "Missing." })),
				},
			},
		});

		const error = await caught(github.graphql("{ viewer { login } }"));

		expect(error.status).toBe(status);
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
					content: Buffer.from(acmeOnly)
						.toString("base64")
						.replace(/.{60}/g, "$&\n"),
				},
			},
		});

		expect(await loadSettingsFromGitHub("acme", reader)).toEqual(acmeSettings);
		expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			dotFile,
		]);
		expect(calls[0]?.url).toBe(
			"https://api.github.com/repos/acme/.github/contents/.workbench-board.yml",
		);
		expect(authOf(calls[0])).toBe(envBuild);
	});

	it("answers null for a missing dot-file", async () => {
		const { reader } = readerClient({});

		expect(await loadSettingsFromGitHub("acme", reader)).toBeNull();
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

	it("reads the file at a named ref, encoded as a query", async () => {
		const { reader, calls } = readerClient({
			[dotFile]: {
				status: 200,
				body: {
					type: "file",
					encoding: "base64",
					content: Buffer.from(acmeOnly).toString("base64"),
				},
			},
		});

		expect(await loadSettingsFromGitHub("acme", reader, "preview/a+b")).toEqual(
			acmeSettings,
		);
		expect(calls.map((call) => call.url)).toEqual([
			"https://api.github.com/repos/acme/.github/contents/.workbench-board.yml?ref=preview%2Fa%2Bb",
		]);
	});

	it("names the ref when the file at it is not one GitHub returns whole", async () => {
		const { reader } = readerClient({
			[dotFile]: { status: 200, body: [{ type: "file", name: "a" }] },
		});

		expect(
			(
				await caught(
					reader.readFile("acme", ".github", ".workbench-board.yml", "preview"),
				)
			).message,
		).toBe(
			"acme/.github/.workbench-board.yml at ref preview is not a file GitHub returns whole",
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

function appSlugRoute(slugs: Record<number, string>): Route {
	return (call) => {
		const payload = (authOf(call) ?? "").split(".")[1] ?? "";
		const { iss } = JSON.parse(Buffer.from(payload, "base64url").toString());
		const slug = slugs[iss];
		return slug === undefined
			? { status: 404, body: { message: "Not Found" } }
			: { status: 200, body: { slug } };
	};
}

const signedIn = (call: Call) => `${call.method} ${call.path}`;

describe("the acting login", () => {
	it("is the App's bot login, learned with its JWT and cached per App", async () => {
		const routes = appRoutes({ acme: 42, globex: 43 });
		routes["GET /app"] = appSlugRoute({ 1002: "acme-build" });
		const { calls } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});
		const client = createGitHubClient();

		const onAcme = await client.forRole(settings, "watson", "acme");
		const onGlobex = await client.forRole(settings, "watson", "globex");
		const logins = [
			await onAcme.login(),
			await onAcme.login(),
			await onGlobex.login(),
		];

		expect(logins).toEqual([
			"acme-build[bot]",
			"acme-build[bot]",
			"acme-build[bot]",
		]);
		const lookups = calls.filter((call) => call.path === "/app");
		expect(lookups.map(signedIn)).toEqual(["GET /app"]);
		const { signed, claims } = jwtClaims(authOf(lookups[0]) ?? "");
		expect([signed, claims.iss]).toEqual([true, 1002]);
	});

	it("keeps the bot logins of two Apps apart", async () => {
		const routes = appRoutes({ acme: 42 });
		routes["GET /app"] = appSlugRoute({
			1002: "acme-build",
			1003: "acme-review",
		});
		fake({
			commands: {
				[keychainCommand("build-app")]: pem,
				[keychainCommand("review-app")]: pem,
			},
			routes,
		});
		const client = createGitHubClient();

		const build = await client.forRole(settings, "watson", "acme");
		const review = await client.forRole(settings, "holmes", "acme");

		expect([await build.login(), await review.login()]).toEqual([
			"acme-build[bot]",
			"acme-review[bot]",
		]);
	});

	it("is a token identity's user login from GitHub, not from the settings", async () => {
		const { calls } = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes: { "GET /user": { status: 200, body: { login: "jdoe-ci" } } },
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		expect([await github.login(), await github.login()]).toEqual([
			"jdoe-ci",
			"jdoe-ci",
		]);
		expect(calls.map(signedIn)).toEqual(["GET /user"]);
		expect(authOf(calls[0])).toBe(envBuild);
	});

	it("is the fallback's user login where the App is not installed, cached across roles", async () => {
		const routes = appRoutes({ acme: 42 });
		routes["GET /user"] = { status: 200, body: { login: "jdoe" } };
		const { calls } = fake({
			commands: {
				[keychainCommand("build-app")]: pem,
				[keychainCommand("triage-app")]: pem,
				[ghCommand("jdoe")]: ghBuild,
			},
			routes,
		});
		const client = createGitHubClient();

		const github = await client.forRole(settings, "watson", "globex");
		const same = await client.forRole(settings, "lestrade", "globex");

		expect([await github.login(), await same.login()]).toEqual([
			"jdoe",
			"jdoe",
		]);
		const users = calls.filter((call) => call.path === "/user");
		expect(users.map(authOf)).toEqual([ghBuild]);
	});

	it("forgets a failed lookup, so the next call asks again", async () => {
		let answers = 0;
		const { calls } = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes: {
				"GET /user": () =>
					++answers === 1
						? { status: 502, body: { message: "Bad Gateway" } }
						: { status: 200, body: { login: "jdoe" } },
			},
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		expect((await caught(github.login())).status).toBe(502);
		expect(await github.login()).toBe("jdoe");
		expect(calls.map(signedIn)).toEqual(["GET /user", "GET /user"]);
	});

	it.each([
		[{}, "build-token: GitHub's user answer has no login"],
		[{ login: "bad login!" }, "build-token: GitHub's user answer has no login"],
	])("refuses a user answer of %j", async (body, message) => {
		fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes: { "GET /user": { status: 200, body } },
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		expect((await caught(github.login())).message).toBe(message);
	});

	it.each([{}, { slug: "" }, { slug: "../x" }])(
		"refuses an App answer of %j",
		async (body) => {
			const routes = appRoutes({ acme: 42 });
			routes["GET /app"] = { status: 200, body };
			fake({
				commands: { [keychainCommand("build-app")]: pem },
				routes,
			});
			const github = await createGitHubClient().forRole(
				settings,
				"watson",
				"acme",
			);

			expect((await caught(github.login())).message).toBe(
				"build-app: GitHub's App answer has no slug",
			);
		},
	);
});

describe("two App identities that share an App id", () => {
	const sharedId = parseSettings(
		acmeOnly.replace("appId: 1003", "appId: 1002"),
	);
	const sharedSource = parseSettings(
		acmeOnly
			.replace("appId: 1003", "appId: 1002")
			.replace("account: review-app", "account: build-app")
			.replace("env: REVIEW_APP_KEY", "env: BUILD_APP_KEY"),
	);
	const good = { identity: "build-app", role: "watson" };
	const bad = { identity: "review-app", role: "holmes" };
	type Side = typeof good;
	type Client = ReturnType<typeof createGitHubClient>;

	const surfaces: [string, (client: Client, side: Side) => Promise<unknown>][] =
		[
			[
				"a role's calls",
				async (client, side) =>
					(await client.forRole(sharedId, side.role, "acme")).rest(
						"GET",
						"/repos/acme/api",
					),
			],
			["the login", (client, side) => client.loginOf(sharedId, side.identity)],
			[
				"the installation check",
				(client, side) => client.appInstalled(sharedId, side.identity, "acme"),
			],
		];
	const entries: [string, Record<string, string | Failure>, string][] = [
		[
			"does not exist",
			{ [keychainCommand("review-app")]: exitCode(44) },
			"does not exist",
		],
		[
			"cannot be read",
			{ [keychainCommand("review-app")]: exitCode(51) },
			"could not be read",
		],
		[
			"holds no private key",
			{ [keychainCommand("review-app")]: "not a key\n" },
			"holds no RSA private key",
		],
	];
	const cases = surfaces.flatMap(([surface, reach]) =>
		entries.flatMap(([entry, commands, cause]) =>
			(["after", "before"] as const).map(
				(order) => [surface, entry, order, reach, commands, cause] as const,
			),
		),
	);

	it.each(cases)(
		"refuses %s for the identity whose entry %s, %s the other resolves",
		async (_, _entry, order, reach, commands, cause) => {
			const routes = appRoutes({ acme: 42 });
			routes["GET /app"] = appSlugRoute({ 1002: "acme-build" });
			const { runs } = fake({
				commands: { [keychainCommand("build-app")]: pem, ...commands },
				routes,
			});
			const client = createGitHubClient();

			const first = order === "after" ? good : bad;
			const second = order === "after" ? bad : good;
			const outcomes = [];
			for (const side of [first, second, bad]) {
				outcomes.push(
					await reach(client, side).then(
						() => "resolves",
						(error: unknown) => error,
					),
				);
			}

			const failures = outcomes.filter((outcome) => outcome !== "resolves");
			expect(outcomes.filter((outcome) => outcome === "resolves")).toHaveLength(
				1,
			);
			expect(failures).toHaveLength(2);
			for (const error of failures) {
				expect(error).toMatchObject({
					name: "CredentialError",
					identity: "review-app",
					message: `review-app: the Keychain entry with service "workbench-board" and account "review-app" ${cause}`,
				});
				expectHidden(error, pemBody);
			}
			expect(
				runs.filter((run) => run === keychainCommand("review-app")),
			).toEqual([keychainCommand("review-app"), keychainCommand("review-app")]);
		},
	);

	it("names the role whose identity's key is not there", async () => {
		fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes: appRoutes({ acme: 42 }),
		});
		const client = createGitHubClient();
		await (await client.forRole(sharedId, "watson", "acme")).rest(
			"GET",
			"/repos/acme/api",
		);

		const error = await caught(client.forRole(sharedId, "holmes", "acme"));

		expect(error).toMatchObject({ identity: "review-app", role: "holmes" });
	});

	it("refuses in CI the identity whose environment variable is not set, after the other resolved", async () => {
		const { calls, runs } = fake({
			env: { CI: "true", BUILD_APP_KEY: pem },
			routes: appRoutes({ acme: 42 }),
		});
		const client = createGitHubClient();
		await (await client.forRole(sharedId, "watson", "acme")).rest(
			"GET",
			"/repos/acme/api",
		);

		const error = await caught(client.forRole(sharedId, "holmes", "acme"));

		expect(error).toMatchObject({
			identity: "review-app",
			role: "holmes",
			message: "review-app: the environment variable REVIEW_APP_KEY is not set",
		});
		expect(runs).toEqual([]);
		expect(calls.map(signedIn)).toEqual([
			"GET /orgs/acme/installation",
			"POST /app/installations/42/access_tokens",
			"GET /repos/acme/api",
		]);
	});

	it("reuses one key, installation, token and login for identities that share the App id and the key source", async () => {
		const token = installationToken("shared");
		const routes = appRoutes({ acme: 42 }, { 42: token });
		routes["GET /app"] = appSlugRoute({ 1002: "acme-build" });
		const { calls, runs } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});
		const client = createGitHubClient();

		const logins = [];
		for (const role of ["watson", "holmes"]) {
			const github = await client.forRole(sharedSource, role, "acme");
			await github.rest("GET", "/repos/acme/api");
			logins.push(await github.login());
		}
		const installed = [
			await client.appInstalled(sharedSource, "build-app", "acme"),
			await client.appInstalled(sharedSource, "review-app", "acme"),
		];

		expect(logins).toEqual(["acme-build[bot]", "acme-build[bot]"]);
		expect(installed).toEqual([true, true]);
		expect(runs).toEqual([keychainCommand("build-app")]);
		expect(calls.map(signedIn)).toEqual([
			"GET /orgs/acme/installation",
			"POST /app/installations/42/access_tokens",
			"GET /repos/acme/api",
			"GET /app",
			"GET /repos/acme/api",
		]);
		expect(
			calls
				.filter((call) => call.path === "/repos/acme/api")
				.map((call) => authOf(call)),
		).toEqual([token, token]);
	});

	it("shares in CI between identities that read one environment variable, whatever Keychain entry they name", async () => {
		const ciShared = parseSettings(
			acmeOnly
				.replace("appId: 1003", "appId: 1002")
				.replace("env: REVIEW_APP_KEY", "env: BUILD_APP_KEY"),
		);
		const { calls, runs } = fake({
			env: { CI: "true", BUILD_APP_KEY: pem },
			routes: appRoutes({ acme: 42 }),
		});
		const client = createGitHubClient();

		for (const role of ["watson", "holmes"]) {
			await (await client.forRole(ciShared, role, "acme")).rest(
				"GET",
				"/repos/acme/api",
			);
		}

		expect(runs).toEqual([]);
		expect(calls.map(signedIn)).toEqual([
			"GET /orgs/acme/installation",
			"POST /app/installations/42/access_tokens",
			"GET /repos/acme/api",
			"GET /repos/acme/api",
		]);
	});
});

describe("comments and reviews", () => {
	const pull = "/repos/acme/api/pulls/7";

	function teamRoutes(author: string) {
		const routes = perAppRoutes("acme", {
			1002: [12, installationToken("build")],
			1003: [13, installationToken("review")],
		});
		routes["GET /app"] = appSlugRoute({
			1002: "acme-build",
			1003: "acme-review",
		});
		routes[`GET ${pull}`] = { status: 200, body: { user: { login: author } } };
		routes[`POST ${pull}/reviews`] = { status: 200, body: { id: 1 } };
		routes["POST /repos/acme/api/issues/7/comments"] = {
			status: 201,
			body: { id: 2 },
		};
		return routes;
	}

	function team(author: string) {
		return fake({
			commands: {
				[keychainCommand("build-app")]: pem,
				[keychainCommand("review-app")]: pem,
			},
			routes: teamRoutes(author),
		});
	}

	const repoCalls = (calls: Call[]) =>
		calls.filter((call) => call.path.startsWith("/repos/")).map(signedIn);

	it("refuses an approval by the pull request's author before any write", async () => {
		const { calls } = team("acme-build[bot]");
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);

		const error = await caught(
			submitReview(github, "watson", "acme/api", 7, "APPROVE", "Ship it."),
		);

		expect(error.message).toBe(
			"watson: acme-build[bot] wrote acme/api#7, and GitHub lets no author approve or request changes on their own pull request. Review it as a role with another identity.",
		);
		expect(repoCalls(calls)).toEqual([`GET ${pull}`]);
	});

	it("refuses a change request when the author's login differs only in case", async () => {
		const { calls } = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes: {
				"GET /user": { status: 200, body: { login: "jdoe" } },
				[`GET ${pull}`]: { status: 200, body: { user: { login: "JDoe" } } },
			},
		});
		const github = createGitHubClient().forToken("build-token", buildToken);

		const error = await caught(
			submitReview(github, "watson", "acme/api", 7, "REQUEST_CHANGES", "Fix."),
		);

		expect(error.message).toMatch(/^watson: jdoe wrote acme\/api#7, /);
		expect(calls.map(signedIn)).toEqual([`GET ${pull}`, "GET /user"]);
	});

	it("sends a review by another identity with its marked body", async () => {
		const { calls } = team("acme-build[bot]");
		const github = await createGitHubClient().forRole(
			settings,
			"holmes",
			"acme",
		);

		await submitReview(
			github,
			"holmes",
			"acme/api",
			7,
			"REQUEST_CHANGES",
			"Add a test.",
		);

		expect(repoCalls(calls)).toEqual([`GET ${pull}`, `POST ${pull}/reviews`]);
		const review = calls.at(-1);
		expect(authOf(review)).toBe(installationToken("review"));
		expect(review?.body).toEqual({
			event: "REQUEST_CHANGES",
			body: markBody("holmes", "Add a test."),
		});
	});

	it("posts a comment by the pull request's author with its marked body", async () => {
		const { calls } = team("acme-build[bot]");
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);

		await postComment(github, "watson", "acme/api", 7, "Ready for review.");

		expect(repoCalls(calls)).toEqual([
			"POST /repos/acme/api/issues/7/comments",
		]);
		expect(authOf(calls.at(-1))).toBe(installationToken("build"));
		expect(calls.at(-1)?.body).toEqual({
			body: markBody("watson", "Ready for review."),
		});
	});

	it("refuses a review when GitHub's answer names no author", async () => {
		const routes = teamRoutes("x");
		routes[`GET ${pull}`] = { status: 200, body: { user: null } };
		const { calls } = fake({
			commands: { [keychainCommand("review-app")]: pem },
			routes,
		});
		const github = await createGitHubClient().forRole(
			settings,
			"holmes",
			"acme",
		);

		const error = await caught(
			submitReview(github, "holmes", "acme/api", 7, "APPROVE", "Good."),
		);

		expect(error.message).toBe(
			"acme/api#7: GitHub's pull request answer names no author",
		);
		expect(repoCalls(calls)).toEqual([`GET ${pull}`]);
	});

	it("passes on a failed author lookup without sending the review", async () => {
		const routes = teamRoutes("x");
		routes[`GET ${pull}`] = { status: 404, body: { message: "Not Found" } };
		const { calls } = fake({
			commands: { [keychainCommand("review-app")]: pem },
			routes,
		});
		const github = await createGitHubClient().forRole(
			settings,
			"holmes",
			"acme",
		);

		const error = await caught(
			submitReview(github, "holmes", "acme/api", 7, "APPROVE", "Good."),
		);

		expect(error.status).toBe(404);
		expect(repoCalls(calls)).toEqual([`GET ${pull}`]);
	});

	it.each([
		[
			"a body marked for another role",
			["acme/api", 7, "APPROVE", markBody("watson", "Mine.")],
			"holmes: the body is already marked as written by the watson role",
		],
		[
			"a review event that is not formal",
			["acme/api", 7, "COMMENT", "Hm."],
			"the review event must be APPROVE or REQUEST_CHANGES",
		],
		[
			"a repository that is not owner/name",
			["acme/api/../web", 7, "APPROVE", "Good."],
			"the repository is not owner/name",
		],
		[
			"a number that is not a positive whole number",
			["acme/api", 0, "APPROVE", "Good."],
			"the number is not a positive whole number",
		],
	] as const)("refuses %s before any call", async (_, args, message) => {
		const { calls, runs } = fake();
		const github = createGitHubClient().forToken("review-token", {
			mode: "token",
			env: "REVIEW_TOKEN",
		});

		const error = await caught(
			submitReview(
				github,
				"holmes",
				args[0],
				args[1],
				args[2] as ReviewEvent,
				args[3],
			),
		);

		expect(error.message).toBe(message);
		expect(calls).toEqual([]);
		expect(runs).toEqual([]);
	});

	it("refuses a comment marked for another role before any call", async () => {
		const { calls } = fake();
		const github = createGitHubClient().forToken("build-token", buildToken);

		const error = await caught(
			postComment(github, "watson", "acme/api", 7, markBody("holmes", "No.")),
		);

		expect(error.message).toBe(
			"watson: the body is already marked as written by the holmes role",
		);
		expect(calls).toEqual([]);
	});
});

describe("the acting login of a token", () => {
	const soloToken = { mode: "token", env: "SOLO_TOKEN" } as const;
	const reviewToken = { mode: "token", env: "REVIEW_TOKEN" } as const;

	function userRoute(logins: Record<string, string>): Route {
		return (call) => {
			const found = logins[authOf(call) ?? ""];
			return found === undefined
				? { status: 401, body: { message: "Bad credentials" } }
				: { status: 200, body: { login: found } };
		};
	}

	it("refuses a token GitHub gives no user login, and sends no review", async () => {
		const pull = "/repos/acme/api/pulls/7";
		const { calls } = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes: {
				"GET /user": {
					status: 403,
					body: { message: "Resource not accessible by integration" },
				},
				[`GET ${pull}`]: { status: 200, body: { user: { login: "jdoe" } } },
				[`POST ${pull}/reviews`]: { status: 200, body: { id: 1 } },
			},
		});
		const github = createGitHubClient().forToken("build-token", buildToken);
		const message =
			"build-token: GitHub gives this token no user login, as with the GitHub Actions GITHUB_TOKEN. A token identity needs a user token, such as a classic personal access token or a gh OAuth token.";

		const fromLogin = await caught(github.login());
		const fromReview = await caught(
			submitReview(github, "holmes", "acme/api", 7, "APPROVE", "Good."),
		);

		expect([fromLogin.message, fromReview.message]).toEqual([message, message]);
		expect(fromLogin.status).toBe(403);
		expectHidden(fromLogin, envBuild);
		expect(calls.map(signedIn)).not.toContain(`POST ${pull}/reviews`);
	});

	it.each([
		"API rate limit exceeded for user ID 1.",
		"Must have admin rights to Repository.",
	])("passes on a 403 from GET /user as it is: %s", async (message) => {
		fake({
			env: { CI: "true", BUILD_TOKEN: envBuild },
			routes: { "GET /user": { status: 403, body: { message } } },
		});

		const error = await caught(
			createGitHubClient().forToken("build-token", buildToken).login(),
		);

		expect(error.message).toBe(`GET /user failed with 403: ${message}`);
		expect(error.status).toBe(403);
		expectHidden(error, envBuild);
	});

	it("learns the login again when gh's active account gives a new token", async () => {
		const commands: Record<string, string> = { [ghCommand()]: ghBuild };
		const { calls, clock } = fake({
			commands,
			routes: {
				"GET /user": userRoute({ [ghBuild]: "jdoe", [ghActive]: "jroe" }),
			},
		});
		const github = createGitHubClient().forToken("solo", soloToken);

		const before = [await github.login(), await github.login()];
		commands[ghCommand()] = ghActive;
		clock.set(start + 6 * minute);
		const after = await github.login();

		expect(before).toEqual(["jdoe", "jdoe"]);
		expect(after).toBe("jroe");
		expect(calls.map(authOf)).toEqual([ghBuild, ghActive]);
	});

	it("keeps the logins of two token identities apart", async () => {
		const { calls } = fake({
			env: { CI: "true", BUILD_TOKEN: envBuild, REVIEW_TOKEN: ghReview },
			routes: {
				"GET /user": userRoute({ [envBuild]: "jdoe", [ghReview]: "jroe" }),
			},
		});
		const client = createGitHubClient();
		const build = client.forToken("build-token", buildToken);
		const review = client.forToken("review-token", reviewToken);

		expect([
			await build.login(),
			await review.login(),
			await build.login(),
			await review.login(),
		]).toEqual(["jdoe", "jroe", "jdoe", "jroe"]);
		expect(calls.map(signedIn)).toEqual(["GET /user", "GET /user"]);
	});
});

describe("the acting login of an App", () => {
	it("forgets a failed lookup, so the next call asks again", async () => {
		let answers = 0;
		const routes = appRoutes({ acme: 42 });
		routes["GET /app"] = () =>
			++answers === 1
				? { status: 502, body: { message: "Bad Gateway" } }
				: { status: 200, body: { slug: "acme-build" } };
		const { calls } = fake({
			commands: { [keychainCommand("build-app")]: pem },
			routes,
		});
		const github = await createGitHubClient().forRole(
			settings,
			"watson",
			"acme",
		);

		expect((await caught(github.login())).status).toBe(502);
		expect(await github.login()).toBe("acme-build[bot]");
		expect(calls.filter((call) => call.path === "/app").map(signedIn)).toEqual([
			"GET /app",
			"GET /app",
		]);
	});
});

describe("postComment", () => {
	it.each([
		["acme/api/../web", 7, "the repository is not owner/name"],
		["acme/api", 0, "the number is not a positive whole number"],
	])("refuses %s #%i before any call", async (repository, number, message) => {
		const { calls, runs } = fake();
		const github = createGitHubClient().forToken("build-token", buildToken);

		const error = await caught(
			postComment(github, "watson", repository, number, "Hi."),
		);

		expect(error.message).toBe(message);
		expect(calls).toEqual([]);
		expect(runs).toEqual([]);
	});
});

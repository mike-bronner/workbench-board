import { execFile } from "node:child_process";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkKey } from "../src/init/check-key.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs1", format: "pem" })
	.toString();
const hex = Buffer.from(pem, "utf8").toString("hex");
const ecPem = generateKeyPairSync("ec", { namedCurve: "P-256" })
	.privateKey.export({ type: "pkcs8", format: "pem" })
	.toString();
const ghToken = `gho_${"T5".repeat(18)}`;
const hexOf = (text: string) => Buffer.from(text, "utf8").toString("hex");
const otherPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
	.privateKey.export({ type: "pkcs1", format: "pem" })
	.toString();
const hexLine = "0a1b2c3d4e".repeat(4);
function unpaddedPem(): string {
	for (;;) {
		const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
		if (key.export({ type: "pkcs1", format: "der" }).length % 3 === 0) {
			return key.export({ type: "pkcs1", format: "pem" }).toString();
		}
	}
}
const unpadded = unpaddedPem();
const hexLineBeforeEnd = unpadded.replace(
	"\n-----END",
	`\n${hexLine}\n-----END`,
);

type ExecFileCallback = (error: unknown, stdout: string) => void;
const execFileMock = vi.mocked(
	execFile as unknown as (
		command: string,
		args: string[],
		options: object,
		callback: ExecFileCallback,
	) => void,
);

const read = (account: string) =>
	`security find-generic-password -s workbench-board -a ${account} -w`;

afterEach(() => {
	execFileMock.mockReset();
	vi.restoreAllMocks();
});

async function checked(
	args: string[],
	entries: Record<string, string | { code: string | number }> = {},
) {
	const runs: string[] = [];
	execFileMock.mockImplementation((name, commandArgs, _options, callback) => {
		const command = [name, ...commandArgs].join(" ");
		runs.push(command);
		const entry = entries[command] ?? { code: 44 };
		queueMicrotask(() =>
			typeof entry === "string"
				? callback(null, entry)
				: callback(Object.assign(new Error("failed"), entry), ""),
		);
	});
	const out: string[] = [];
	const err: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((text) => {
		out.push(String(text));
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation((text) => {
		err.push(String(text));
		return true;
	});
	const code = await checkKey(args);
	return { code, runs, stdout: out.join(""), stderr: err.join("") };
}

const secretParts = [
	pem.split("\n")[1] ?? "",
	hex.slice(0, 64),
	hex.slice(-64),
	ecPem.split("\n")[1] ?? "",
	ghToken,
];

function expectNoSecret(text: string) {
	for (const part of secretParts) expect(text).not.toContain(part);
}

const noSecret = "Set no Actions secret from it until check-key passes.";
const usage =
	"Usage: npx -y github:mike-bronner/workbench-board#<tag> check-key --owner <owner> --account <owner>/<name>";
const entryOf = (account: string) =>
	`the Keychain entry with service "workbench-board" and account "${account}"`;

describe("check-key", () => {
	it("builds the hex line rows on a key with no base64 padding, so Node accepts the altered block", () => {
		const body = unpadded.split("\n").slice(1, -2).join("");

		expect(body).not.toContain("=");
		expect(createPrivateKey(unpadded).asymmetricKeyType).toBe("rsa");
		expect(createPrivateKey(hexLineBeforeEnd).asymmetricKeyType).toBe("rsa");
	});

	it.each([
		["the PEM form", "acme", `${pem}\n`],
		["the hex form init stores", "acme", `${hex}\n`],
		["the literal \\n form", "acme", pem.replace(/\n/g, "\\n")],
		["an owner given in another letter case", "AcMe", pem],
		["a key with no base64 padding", "acme", unpadded],
		[
			"armor lines with trailing spaces and tabs",
			"acme",
			pem.replace("KEY-----\n", "KEY-----  \t\n"),
		],
	])(
		"accepts the owner's own entry with one App private key in %s",
		async (_, owner, stored) => {
			const result = await checked(
				["--owner", owner, "--account", "acme/build-app"],
				{ [read("acme/build-app")]: stored },
			);

			expect(result).toEqual({
				code: 0,
				runs: [read("acme/build-app")],
				stdout: `${entryOf("acme/build-app")} holds one App private key and nothing else. It can be set as an Actions secret of ${owner}.\n`,
				stderr: "",
			});
		},
	);

	it.each([
		["a gh token", ghToken],
		["an EC private key", ecPem],
		["an empty value", "\n"],
		["text before the key", `ghp_${"Q7".repeat(18)}\n${pem}`],
		["text after the key", `${pem}\n${ghToken}`],
		["text beside the key, hex-encoded", hexOf(`${pem}\n${ghToken}`)],
		["two keys", `${pem}\n${otherPem}`],
		["a hex line before the END line", hexLineBeforeEnd],
		["a hex line before the END line, hex-encoded", hexOf(hexLineBeforeEnd)],
	])(
		"refuses an entry that holds %s, without showing it",
		async (_, stored) => {
			const result = await checked(
				["--owner", "acme", "--account", "acme/build-app"],
				{ [read("acme/build-app")]: stored },
			);

			expect(result).toMatchObject({ code: 1, stdout: "" });
			expect(result.stderr).toBe(
				`workbench-board check-key: ${entryOf("acme/build-app")} does not hold exactly one RSA private key with nothing beside it. ${noSecret} Store only the App's private key in that entry, as init does, then check it again.\n`,
			);
			expectNoSecret(result.stderr);
			expect(result.stderr).not.toContain("Q7Q7");
			expect(result.stderr).not.toContain(hexLine);
			expect(result.stderr).not.toContain(unpadded.split("\n")[1] ?? "");
			expect(result.stderr).not.toContain(otherPem.split("\n")[1] ?? "");
		},
	);

	it.each([
		[
			"an entry that does not exist",
			{ code: 44 },
			`${entryOf("acme/build-app")} does not exist. Create the App and its key with init, or run check-key on the Mac that holds the key. ${noSecret}`,
		],
		[
			"an entry that cannot be read",
			{ code: 51 },
			`${entryOf("acme/build-app")} could not be read, so its key could not be checked. Unlock the login Keychain, allow the access when macOS asks, then check it again. ${noSecret}`,
		],
		[
			"a machine with no Keychain",
			{ code: "ENOENT" },
			`the macOS Keychain is not available on this machine, so ${entryOf("acme/build-app")} could not be checked. Run check-key on the Mac that holds the App's key. ${noSecret}`,
		],
	])("names the cause for %s", async (_, failure, message) => {
		const result = await checked(
			["--owner", "acme", "--account", "acme/build-app"],
			{ [read("acme/build-app")]: failure },
		);

		expect(result).toEqual({
			code: 1,
			runs: [read("acme/build-app")],
			stdout: "",
			stderr: `workbench-board check-key: ${message}\n`,
		});
	});

	it.each([
		[
			"a missing owner",
			["--account", "acme/build-app"],
			`name the board owner's GitHub login with --owner. ${usage}`,
		],
		[
			"an owner that is not a login",
			["--owner", "acme/x", "--account", "acme/build-app"],
			`name the board owner's GitHub login with --owner. ${usage}`,
		],
		[
			"a missing account",
			["--owner", "acme"],
			`name the account with --account, as acme/<name>, such as acme/build-app. ${usage}`,
		],
		[
			"an account that runs a command",
			["--owner", "acme", "--account", "acme/build-app; true"],
			`name the account with --account, as acme/<name>, such as acme/build-app. ${usage}`,
		],
		[
			"an older shared account",
			["--owner", "acme", "--account", "build-app"],
			"the account build-app is an older shared account that belongs to no owner, so check-key passes no key from it for acme. The agent sets no Actions secret from it. When acme has lost that secret, the person sets it in their own terminal, as the README's step 9 says.",
		],
		[
			"another owner's account",
			["--owner", "acme", "--account", "globex/build-app"],
			"the account globex/build-app belongs to the owner globex, not to acme, and another owner's entry holds that owner's App key. Set no Actions secret from it. Use the account acme/build-app, as init stores it for acme.",
		],
		[
			"an unknown option",
			["--owner", "acme", "--account", "acme/build-app", "--service", "gh"],
			`check-key takes only --owner and --account. ${usage}`,
		],
		[
			"an extra positional beside valid inputs",
			["--owner", "acme", "--account", "acme/build-app", "extra"],
			`check-key takes only --owner and --account. ${usage}`,
		],
	])("refuses %s before any Keychain read", async (_, args, message) => {
		const result = await checked(args, { [read("acme/build-app")]: pem });

		expect(result).toEqual({
			code: 1,
			runs: [],
			stdout: "",
			stderr: `workbench-board check-key: ${message}\n`,
		});
	});
});

describe("the README's step 9", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const step = /^9\. \*\*Add the chores workflow[\s\S]*?(?=\n## )/m.exec(
		readme,
	)?.[0];

	it("uploads an App key only through check-key with the owner, from the workbench-board service", () => {
		const uploads = [
			...(step ?? "").matchAll(/`([^`]*\| gh secret set[^`]*)`/g),
		].map((match) => match[1]);

		expect(uploads).toEqual([
			"npx -y github:mike-bronner/workbench-board#<tag> check-key --owner <owner> --account <account> && security find-generic-password -s workbench-board -a <account> -w | gh secret set <secret> --repo <owner>/.github",
			"(KEY=$(security find-generic-password -s workbench-board -a <account> -w) && printf '%s' \"$KEY\" | gh secret set <secret> --repo <owner>/.github)",
		]);
		expect(step).toContain(
			"An owner whose secret was never set must not use the shared entry.",
		);
		expect(step).toContain(
			"Stop when `<owner>` has no App with the App id that the settings give",
		);
		expect(step).toContain(
			"Compare it with the fingerprints under **Private keys** on the App's page. Stop when none matches.",
		);
	});
});

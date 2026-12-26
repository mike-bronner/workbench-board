import { randomBytes, timingSafeEqual } from "node:crypto";
import { parseArgs } from "node:util";
import { GitHubError } from "../github/http.js";
import { isCI, run } from "../github/runtime.js";
import { appIdentity } from "../settings/propose.js";
import { type CreatedApp, convertManifest, installationOf } from "./app.js";
import type { Listener, Reply } from "./listener.js";
import { listen } from "./listener.js";
import { type AppKind, appManifest, createPage, page } from "./manifest.js";
import {
	hasGh,
	InitError,
	keychainHas,
	type SecretTarget,
	secretTargets,
	storeInKeychain,
} from "./store.js";

const waitMinutes = 15;

const login = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const repoName = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const usage =
	"Usage: npx -y github:mike-bronner/workbench-board#<tag> init <build|review> --org <organization> [--name <App name>] [--secret-org-repos <repo,...>] [--secret-repos <repo,...>]";

const say = (line: string) => process.stdout.write(`${line}\n`);
const warn = (line: string) => process.stderr.write(`${line}\n`);

interface Options {
	kind: AppKind;
	org: string;
	name: string;
	orgRepos: string[];
	repos: string[];
}

function repoList(value: string | undefined, flag: string): string[] {
	if (value === undefined) return [];
	const names = value.split(",").map((name) => name.trim());
	if (names.some((name) => !repoName.test(name))) {
		throw new InitError(
			`${flag} takes repository names in the organization, separated by commas`,
		);
	}
	return [...new Set(names)];
}

const parseInit = (args: string[]) =>
	parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: {
			org: { type: "string" },
			name: { type: "string" },
			"secret-org-repos": { type: "string" },
			"secret-repos": { type: "string" },
		},
	});

function options(args: string[]): Options {
	let parsed: ReturnType<typeof parseInit>;
	try {
		parsed = parseInit(args);
	} catch {
		throw new InitError(usage);
	}
	const [kind, ...rest] = parsed.positionals;
	if ((kind !== "build" && kind !== "review") || rest.length > 0) {
		throw new InitError(usage);
	}
	const { org } = parsed.values;
	if (org === undefined || !login.test(org)) {
		throw new InitError(`name the organization with --org. ${usage}`);
	}
	const name = parsed.values.name?.trim() ?? `${org} workbench ${kind}`;
	if (name === "") throw new InitError("--name must not be empty");
	return {
		kind,
		org,
		name,
		orgRepos: repoList(parsed.values["secret-org-repos"], "--secret-org-repos"),
		repos: repoList(parsed.values["secret-repos"], "--secret-repos"),
	};
}

const gone = (): Reply => ({
	status: 410,
	page: page("Finished", "This setup step is finished."),
});

const refused = (text: string): Reply => ({
	status: 400,
	page: page("Refused", text),
});

function sameState(value: string | null, state: string): boolean {
	if (value === null) return false;
	const given = Buffer.from(value);
	const expected = Buffer.from(state);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

async function openBrowser(url: string): Promise<boolean> {
	try {
		await run("open", [url]);
		return true;
	} catch {
		return false;
	}
}

function created(
	listener: Listener,
	settings: Options,
	state: string,
): Promise<CreatedApp | undefined> {
	const manifest = appManifest(
		settings.kind,
		settings.org,
		settings.name,
		listener.origin,
	);
	return new Promise((resolve, reject) => {
		let taken = false;
		const finish = () => {
			clearTimeout(timer);
			listener.routes.set("/", gone);
			listener.routes.set("/created", gone);
		};
		const timer = setTimeout(() => {
			finish();
			resolve(undefined);
		}, waitMinutes * 60_000);
		listener.routes.set("/", () => ({
			status: 200,
			page: createPage(settings.org, state, manifest),
		}));
		listener.routes.set("/created", async (query) => {
			if (taken) return gone();
			if (!sameState(query.get("state"), state)) {
				return refused("The state of this request does not match this setup.");
			}
			const code = query.get("code") ?? "";
			if (!/^[A-Za-z0-9_-]{1,200}$/.test(code)) {
				return refused("This request carries no usable code.");
			}
			taken = true;
			finish();
			try {
				const app = await convertManifest(code);
				if (app.owner.toLowerCase() !== settings.org.toLowerCase()) {
					throw new InitError(
						`GitHub created the App ${app.slug} for ${app.owner}, not for ${settings.org}. Its key was not stored. Delete the App in the App settings of ${app.owner}, and run init again`,
					);
				}
				return {
					status: 200,
					page: page(
						"App created",
						"Return to the terminal. The install page opens next.",
					),
					after: () => resolve(app),
				};
			} catch (error) {
				return {
					status: 502,
					page: page(
						"Failed",
						"The App could not be finished. Return to the terminal.",
					),
					after: () => reject(error),
				};
			}
		});
	});
}

function installed(
	listener: Listener,
	app: CreatedApp,
	org: string,
): Promise<string | undefined> {
	return new Promise((resolve) => {
		let done = false;
		const finish = () => {
			done = true;
			clearTimeout(timer);
			listener.routes.set("/installed", gone);
		};
		const timer = setTimeout(() => {
			finish();
			resolve(undefined);
		}, waitMinutes * 60_000);
		listener.routes.set("/installed", async (query) => {
			if (done) return gone();
			const id = query.get("installation_id") ?? "";
			if (!/^[1-9][0-9]{0,15}$/.test(id)) {
				return refused("This request carries no installation id.");
			}
			let found: { app: number; account: string };
			try {
				found = await installationOf(app, id);
			} catch {
				return refused("GitHub did not confirm this installation.");
			}
			if (
				found.app !== app.id ||
				found.account.toLowerCase() !== org.toLowerCase()
			) {
				return refused(`This is not an installation of this App on ${org}.`);
			}
			if (done) return gone();
			finish();
			return {
				status: 200,
				page: page("App installed", "Return to the terminal."),
				after: () => resolve(id),
			};
		});
	});
}

async function setSecrets(
	targets: SecretTarget[],
	variable: string,
	readKey: string,
	pem: string,
): Promise<boolean> {
	if (targets.length === 0) {
		say(
			`No Actions secret was set. To set ${variable} later without printing the key, replace <tag> with the workbench-board tag that ran this init and <owner>/<repo> with the repository, then run: ${readKey} | gh secret set ${variable} --repo <owner>/<repo>`,
		);
		return true;
	}
	let ok = true;
	for (const target of targets) {
		try {
			await run("gh", ["secret", "set", variable, ...target.args], pem);
			say(`Set the Actions secret ${variable} for ${target.label}.`);
		} catch {
			ok = false;
			warn(
				`The Actions secret ${variable} could not be set for ${target.label}. To set it later without printing the key, replace <tag> with the workbench-board tag that ran this init, then run: ${readKey} | gh secret set ${variable} ${target.args.join(" ")}`,
			);
		}
	}
	return ok;
}

async function createApp(
	settings: Options,
	listener: Listener,
	targets: SecretTarget[],
): Promise<number> {
	const { keychain, env: variable } = appIdentity(
		settings.org,
		`${settings.kind}-app`,
	).privateKey;
	const { service, account } = keychain;
	const readKey = `npx -y "github:mike-bronner/workbench-board#<tag>" check-key --owner ${settings.org} --account ${account} && security find-generic-password -s ${service} -a ${account} -w`;
	const state = randomBytes(32).toString("hex");

	const waiting = created(listener, settings, state);
	waiting.catch(() => {});
	const start = `${listener.origin}/`;
	say(
		`Creating the ${settings.kind} App for ${settings.org}. Click Create GitHub App on the GitHub page that opens.`,
	);
	if (!(await openBrowser(start))) say(`Open ${start} in your browser.`);
	const app = await waiting;
	if (app === undefined) {
		throw new InitError(
			`no App was created within ${waitMinutes} minutes. An App created on the GitHub page after this has no stored key, so delete it in the App settings of ${settings.org} before you run init again`,
		);
	}
	say(`Created the GitHub App ${app.slug} with App id ${app.id}.`);
	say(`Pass ${settings.kind}_app_id ${app.id} to propose_settings.`);

	try {
		await storeInKeychain(service, account, app.pem);
	} catch (error) {
		throw new InitError(
			`${(error as Error).message}. Delete the App ${app.slug} in the App settings of ${settings.org}, and run init again`,
		);
	}
	say(
		`Stored the private key in the Keychain entry with service "${service}" and account "${account}".`,
	);
	const secretsSet = await setSecrets(targets, variable, readKey, app.pem);

	const install = `https://github.com/apps/${app.slug}/installations/new`;
	const waitingInstall = installed(listener, app, settings.org);
	say(
		`Opening the install page. Click Install there. This tool does not install the App for you.`,
	);
	if (!(await openBrowser(install))) say(`Open ${install} in your browser.`);
	const installation = await waitingInstall;
	if (installation === undefined) {
		warn(
			`The install was not seen within ${waitMinutes} minutes. Install the App at ${install}.`,
		);
		return 1;
	}
	say(
		`Installed ${app.slug} on ${settings.org} with installation id ${installation}.`,
	);
	return secretsSet ? 0 : 1;
}

async function runInit(args: string[]): Promise<number> {
	if (isCI()) {
		throw new InitError(
			"init creates a GitHub App in your browser, so it does not run in CI",
		);
	}
	const settings = options(args);
	const { service, account } = appIdentity(settings.org, `${settings.kind}-app`)
		.privateKey.keychain;
	if (await keychainHas(service, account)) {
		throw new InitError(
			`the Keychain already holds an entry with service "${service}" and account "${account}". Keep using its App, or delete the entry with security delete-generic-password -s ${service} -a ${account} and run init again`,
		);
	}
	const targets = secretTargets(
		settings.org,
		settings.orgRepos,
		settings.repos,
	);
	if (targets.length > 0 && !(await hasGh())) {
		throw new InitError(
			"the gh CLI is not installed, so no Actions secret can be set. Install gh, or leave out --secret-org-repos and --secret-repos",
		);
	}
	const listener = await listen();
	try {
		return await createApp(settings, listener, targets);
	} finally {
		await listener.close();
	}
}

export async function init(args: string[]): Promise<number> {
	try {
		return await runInit(args);
	} catch (error) {
		warn(
			`workbench-board init: ${
				error instanceof InitError || error instanceof GitHubError
					? error.message
					: "the setup failed"
			}.`,
		);
		return 1;
	}
}

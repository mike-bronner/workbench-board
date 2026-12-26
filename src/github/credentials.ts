import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import type { Settings } from "../settings/schema.js";
import { GitHubError, usableToken } from "./http.js";
import { CommandError, isCI, run } from "./runtime.js";

export type Identity = Settings["identities"][string];
export type TokenIdentity = Extract<Identity, { mode: "token" }>;
export type AppIdentity = Extract<Identity, { mode: "app" }>;

export class CredentialError extends GitHubError {
	constructor(
		readonly identity: string,
		private readonly detail: string,
		readonly role?: string,
	) {
		super(`${identity}: ${detail}`);
		this.name = "CredentialError";
	}

	forRole(role: string): CredentialError {
		return new CredentialError(this.identity, this.detail, role);
	}
}

function credential(name: string, token: string, source: string): string {
	try {
		return usableToken(token, source);
	} catch {
		throw new CredentialError(name, `${source} is not a usable token`);
	}
}

function fromEnv(name: string, variable: string): string {
	const value = process.env[variable]?.trim();
	if (value === undefined || value === "") {
		throw new CredentialError(
			name,
			`the environment variable ${variable} is not set`,
		);
	}
	return value;
}

function missingTool(error: unknown): boolean {
	return error instanceof CommandError && error.code === "ENOENT";
}

export async function tokenFor(
	name: string,
	identity: TokenIdentity,
): Promise<string> {
	if (isCI()) {
		return credential(
			name,
			fromEnv(name, identity.env),
			`the value of ${identity.env}`,
		);
	}
	const args = ["auth", "token", "--hostname", "github.com"];
	if (identity.login !== undefined) args.push("--user", identity.login);
	let output: string;
	try {
		output = await run("gh", args);
	} catch (error) {
		if (missingTool(error)) {
			throw new CredentialError(name, "the gh CLI is not installed");
		}
		throw new CredentialError(
			name,
			identity.login === undefined
				? "gh has no active login. Run gh auth login."
				: `gh has no token for the login ${identity.login}. Run gh auth login and sign in as ${identity.login}.`,
		);
	}
	return credential(name, output.trim(), "the token gh gave");
}

const keyBlock =
	/^-----BEGIN ((?:RSA )?PRIVATE KEY)-----[ \t]*\r?\n([A-Za-z0-9+/=\s]+)\r?\n-----END \1-----$/;

export function parseKey(text: string): KeyObject | undefined {
	let pem = text.trim();
	if (/^(?:[0-9a-f]{2})+$/i.test(pem)) {
		pem = Buffer.from(pem, "hex").toString("utf8").trim();
	}
	pem = pem.replace(/\\n/g, "\n").trim();
	const block = keyBlock.exec(pem);
	if (block === null) return undefined;
	const [, label, body = ""] = block;
	try {
		const key = createPrivateKey(pem);
		const der = key.export({
			type: label === "PRIVATE KEY" ? "pkcs8" : "pkcs1",
			format: "der",
		});
		return key.asymmetricKeyType === "rsa" &&
			der.toString("base64") === body.replace(/\s/g, "")
			? key
			: undefined;
	} catch {
		return undefined;
	}
}

function parsedKey(name: string, source: string, text: string): KeyObject {
	const key = parseKey(text);
	if (key === undefined) {
		throw new CredentialError(name, `${source} holds no RSA private key`);
	}
	return key;
}

export const keychainEntry = (service: string, account: string) =>
	`the Keychain entry with service "${service}" and account "${account}"`;

export class KeychainError extends Error {
	constructor(readonly reason: "unavailable" | "missing" | "unreadable") {
		super(`the Keychain read failed (${reason})`);
		this.name = "KeychainError";
	}
}

export async function keychainText(
	service: string,
	account: string,
): Promise<string> {
	try {
		return await run("security", [
			"find-generic-password",
			"-s",
			service,
			"-a",
			account,
			"-w",
		]);
	} catch (error) {
		throw new KeychainError(
			missingTool(error)
				? "unavailable"
				: error instanceof CommandError && error.code === "44"
					? "missing"
					: "unreadable",
		);
	}
}

export async function keychainKey(
	name: string,
	keychain: AppIdentity["privateKey"]["keychain"],
): Promise<KeyObject> {
	const source = keychainEntry(keychain.service, keychain.account);
	let text: string;
	try {
		text = await keychainText(keychain.service, keychain.account);
	} catch (error) {
		const reason = error instanceof KeychainError ? error.reason : undefined;
		throw new CredentialError(
			name,
			reason === "unavailable"
				? "the macOS Keychain is not available on this machine"
				: reason === "missing"
					? `${source} does not exist`
					: `${source} could not be read`,
		);
	}
	return parsedKey(name, source, text);
}

export async function privateKeyFor(
	name: string,
	identity: AppIdentity,
): Promise<KeyObject> {
	if (!isCI()) return keychainKey(name, identity.privateKey.keychain);
	const { env } = identity.privateKey;
	return parsedKey(name, `the environment variable ${env}`, fromEnv(name, env));
}

export const keySource = (identity: AppIdentity) =>
	JSON.stringify(
		isCI()
			? [identity.appId, "env", identity.privateKey.env]
			: [
					identity.appId,
					"keychain",
					identity.privateKey.keychain.service,
					identity.privateKey.keychain.account,
				],
	);

export function appJwt(appId: number, key: KeyObject): string {
	const seconds = Math.floor(Date.now() / 1000);
	const encode = (value: object) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
		iat: seconds - 60,
		exp: seconds + 540,
		iss: appId,
	})}`;
	return `${unsigned}.${sign("sha256", Buffer.from(unsigned), key).toString("base64url")}`;
}

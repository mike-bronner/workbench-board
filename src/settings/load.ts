import { parseDocument } from "yaml";
import type { z } from "zod";
import { login, type Settings, settingsSchema } from "./schema.js";
import { secretKinds } from "./secrets.js";

export const settingsRepo = ".github";
export const settingsPath = ".workbench-board.yml";

export interface GitHubFileReader {
	readFile(
		owner: string,
		repo: string,
		path: string,
		ref?: string,
	): Promise<string | null>;
}

const refShape = /^(?!.*\.\.)(?!.*@\{)[^\s\p{Cc}\p{Cf}~^:?*[\\]{1,255}$/u;
const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export function refProblem(ref: string): string | undefined {
	if (!refShape.test(ref)) {
		return `expected a branch, tag or commit of a ${settingsRepo} repository`;
	}
	if (commitId.test(ref)) return undefined;
	const kind = secretKinds(ref)[0];
	return kind === undefined ? undefined : `holds what looks like ${kind}`;
}

export const settingsSource = (owner: string, ref?: string) =>
	`${owner}/${settingsRepo}/${settingsPath}${ref === undefined ? "" : ` at ref ${ref}`}`;

export class SettingsError extends Error {
	constructor(
		readonly source: string,
		readonly problems: string[],
	) {
		super(
			`${source} is not valid settings:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
		);
		this.name = "SettingsError";
	}
}

function shownKey(key: string): string | undefined {
	if (secretKinds(key).length > 0) return undefined;
	if (/^[A-Za-z_][\w-]{0,63}$/.test(key)) return key;
	if (key.length <= 64 && !/\p{Cc}/u.test(key)) return JSON.stringify(key);
	return undefined;
}

function childOf(node: unknown, key: PropertyKey): unknown {
	return node !== null && typeof node === "object" && Object.hasOwn(node, key)
		? (node as Record<PropertyKey, unknown>)[key]
		: undefined;
}

function keyLabel(parent: unknown, key: string, hidden: string): string {
	const shown = shownKey(key);
	if (shown !== undefined) return shown;
	const keys =
		parent !== null && typeof parent === "object" ? Object.keys(parent) : [];
	return `(${hidden}, entry ${keys.indexOf(key) + 1})`;
}

function fieldName(path: PropertyKey[], data: unknown): string {
	let node = data;
	let name = "";
	for (const key of path) {
		if (typeof key === "number") {
			name += `[${key}]`;
		} else {
			const part = keyLabel(node, String(key), "a key not shown");
			name += name === "" ? part : `.${part}`;
		}
		node = childOf(node, key);
	}
	return name || "settings";
}

function issueProblems(issue: z.core.$ZodIssue, data: unknown): string[] {
	const field = fieldName(issue.path, data);
	if (issue.code !== "unrecognized_keys") return [`${field}: ${issue.message}`];
	const parent = issue.path.reduce(childOf, data);
	return issue.keys.map(
		(key) => `${field}: unknown key ${keyLabel(parent, key, "not shown")}`,
	);
}

function stringsIn(
	value: unknown,
	path: PropertyKey[] = [],
): [PropertyKey[], string][] {
	if (typeof value === "string") return [[path, value]];
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => stringsIn(item, [...path, index]));
	}
	if (value !== null && typeof value === "object") {
		return Object.entries(value).flatMap(([key, item]) => [
			[path, key] as [PropertyKey[], string],
			...stringsIn(item, [...path, key]),
		]);
	}
	return [];
}

const advice = "Remove it, and name where the secret comes from instead.";

function secretsInLines(text: string): string[] {
	return text
		.split(/\r?\n/)
		.flatMap((line, index) =>
			secretKinds(line).map(
				(kind) => `line ${index + 1}: holds what looks like ${kind}. ${advice}`,
			),
		);
}

function secretsInValues(data: unknown): string[] {
	return stringsIn(data).flatMap(([path, value]) =>
		secretKinds(value).map(
			(kind) =>
				`${fieldName(path, data)}: holds what looks like ${kind}. ${advice}`,
		),
	);
}

export function parseSettings(text: string, source = "settings"): Settings {
	const lineProblems = secretsInLines(text);
	if (lineProblems.length > 0) throw new SettingsError(source, lineProblems);

	const document = parseDocument(text);
	const yamlProblems = [...document.errors, ...document.warnings].map(
		(error) =>
			`line ${error.linePos?.[0].line ?? "?"}: not valid YAML (${error.code})`,
	);
	if (yamlProblems.length > 0) throw new SettingsError(source, yamlProblems);

	let data: unknown;
	try {
		data = document.toJS();
	} catch {
		throw new SettingsError(source, ["the YAML could not be read"]);
	}

	const valueProblems = secretsInValues(data);
	if (valueProblems.length > 0) throw new SettingsError(source, valueProblems);

	const result = settingsSchema.safeParse(data);
	if (!result.success) {
		throw new SettingsError(
			source,
			result.error.issues.flatMap((issue) => issueProblems(issue, data)),
		);
	}
	return result.data;
}

function ownershipProblems(owner: string, settings: Settings): string[] {
	const owned = (name: string) => name.toLowerCase() === owner.toLowerCase();
	const rule = `must belong to ${owner}, whose ${settingsRepo} repository holds this file`;
	return settings.boards.flatMap((board, index) => [
		...(owned(board.owner)
			? []
			: [`boards[${index}].owner: the board ${rule}`]),
		...board.repos.flatMap((entry, repoIndex) =>
			owned(entry.split("/")[0] ?? "")
				? []
				: [`boards[${index}].repos[${repoIndex}]: the repository ${rule}`],
		),
	]);
}

function accountProblems(owner: string, settings: Settings): string[] {
	const own = owner.toLowerCase();
	return Object.entries(settings.identities).flatMap(([name, identity]) => {
		if (identity.mode !== "app") return [];
		const [prefix, rest] = identity.privateKey.keychain.account.split("/");
		return rest === undefined || prefix === own
			? []
			: [
					`identities.${name}.privateKey.keychain.account: an account that names an owner must name ${own}, whose ${settingsRepo} repository holds this file, because another owner's Keychain entry holds that owner's App key. Use ${own}/<App name>, as init stores it`,
				];
	});
}

export async function loadSettingsFromGitHub(
	owner: string,
	reader: GitHubFileReader,
	ref?: string,
): Promise<Settings | null> {
	if (!login.safeParse(owner).success) {
		throw new SettingsError("settings", [
			"owner: expected a GitHub user or organization login",
		]);
	}
	const badRef = ref === undefined ? undefined : refProblem(ref);
	if (badRef !== undefined) {
		throw new SettingsError("settings", [`ref: ${badRef}`]);
	}
	const source = settingsSource(owner, ref);
	const text = await reader.readFile(owner, settingsRepo, settingsPath, ref);
	if (text === null) {
		if (ref === undefined) return null;
		throw new SettingsError(source, ["the ref or the file does not exist"]);
	}
	const settings = parseSettings(text, source);
	const problems = [
		...ownershipProblems(owner, settings),
		...accountProblems(owner, settings),
	];
	if (problems.length > 0) throw new SettingsError(source, problems);
	return settings;
}

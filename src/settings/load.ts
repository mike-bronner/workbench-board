import { readFile } from "node:fs/promises";
import { parseDocument } from "yaml";
import type { z } from "zod";
import { login, type Settings, settingsSchema } from "./schema.js";
import { secretKinds } from "./secrets.js";

export const settingsRepo = ".github";
export const settingsPath = ".workbench-board.yml";

export interface GitHubFileReader {
	readFile(owner: string, repo: string, path: string): Promise<string | null>;
}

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

export async function loadSettingsFromFile(path: string): Promise<Settings> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
		throw new SettingsError(path, [`the file could not be read (${code})`]);
	}
	return parseSettings(text, path);
}

export async function loadSettingsFromGitHub(
	owner: string,
	reader: GitHubFileReader,
): Promise<Settings> {
	if (!login.safeParse(owner).success) {
		throw new SettingsError("settings", [
			"owner: expected a GitHub user or organization login",
		]);
	}
	const source = `${owner}/${settingsRepo}/${settingsPath}`;
	const text = await reader.readFile(owner, settingsRepo, settingsPath);
	if (text === null) {
		throw new SettingsError(source, ["the file does not exist"]);
	}
	return parseSettings(text, source);
}

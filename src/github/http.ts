import { z } from "zod";
import { secretKinds } from "../settings/secrets.js";

export const apiOrigin = "https://api.github.com";

export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export class GitHubError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "GitHubError";
	}
}

export function usableToken(token: string, source: string): string {
	if (!/^[\x21-\x7e]{1,4096}$/.test(token)) {
		throw new GitHubError(`${source} is not a usable token`);
	}
	return token;
}

function apiUrl(path: string): URL {
	const url = /^\/(?![/\\])/.test(path) ? new URL(path, apiOrigin) : undefined;
	if (url?.origin !== apiOrigin) {
		throw new GitHubError("a GitHub API path must start with a single /");
	}
	return url;
}

function shown(message: string, token: string): string {
	const clipped = message.replace(/\s+/g, " ").trim().slice(0, 500);
	if (clipped === "") return "";
	if (clipped.includes(token) || secretKinds(clipped).length > 0) {
		return "GitHub's message was withheld because it looked like it held a secret";
	}
	return clipped;
}

const failure = z.object({ message: z.string() });

export async function send(
	token: string,
	method: Method,
	path: string,
	body?: unknown,
): Promise<unknown> {
	const url = apiUrl(path);
	const label = `${method} ${url.pathname}`;
	let payload: string | undefined;
	try {
		payload = body === undefined ? undefined : JSON.stringify(body);
	} catch {
		throw new GitHubError(`${label}: the request body cannot be sent as JSON`);
	}
	let status: number;
	let ok: boolean;
	let text: string;
	try {
		const response = await fetch(url, {
			method,
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"User-Agent": "workbench-board",
				"X-GitHub-Api-Version": "2022-11-28",
				...(payload === undefined
					? {}
					: { "Content-Type": "application/json" }),
			},
			body: payload,
		});
		({ status, ok } = response);
		text = await response.text();
	} catch {
		throw new GitHubError(`${label}: GitHub could not be reached`);
	}

	let data: unknown = null;
	if (text.trim() !== "") {
		try {
			data = JSON.parse(text);
		} catch {
			if (ok) {
				throw new GitHubError(`${label}: GitHub's answer is not JSON`, status);
			}
		}
	}
	if (!ok) {
		const parsed = failure.safeParse(data);
		const detail = parsed.success ? shown(parsed.data.message, token) : "";
		throw new GitHubError(
			`${label} failed with ${status}${detail === "" ? "" : `: ${detail}`}`,
			status,
		);
	}
	return data;
}

const graphqlAnswer = z.object({
	data: z.unknown().optional(),
	errors: z
		.array(z.object({ message: z.string(), type: z.string().optional() }))
		.optional(),
});

export async function sendGraphql(
	token: string,
	query: string,
	variables: Record<string, unknown>,
): Promise<unknown> {
	const parsed = graphqlAnswer.safeParse(
		await send(token, "POST", "/graphql", { query, variables }),
	);
	if (!parsed.success) {
		throw new GitHubError("GraphQL: GitHub's answer has no data or errors");
	}
	const { data, errors = [] } = parsed.data;
	if (errors.length > 0) {
		const messages = errors.map((error) => shown(error.message, token));
		throw new GitHubError(
			`GraphQL request failed: ${messages.join("; ")}`,
			errors.every((error) => error.type === "NOT_FOUND") ? 404 : undefined,
		);
	}
	if (data === undefined || data === null) {
		throw new GitHubError("GraphQL: GitHub's answer has no data");
	}
	return data;
}

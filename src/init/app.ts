import { createPrivateKey, type KeyObject } from "node:crypto";
import { z } from "zod";
import { appJwt } from "../github/credentials.js";
import { apiOrigin, GitHubError, send } from "../github/http.js";

const conversion = z.object({
	id: z.int().positive(),
	slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,99})$/),
	pem: z.string(),
	owner: z.object({
		login: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
	}),
});

export interface CreatedApp {
	id: number;
	slug: string;
	owner: string;
	pem: string;
	key: KeyObject;
}

function rsaKey(pem: string): KeyObject | undefined {
	try {
		const key = createPrivateKey(pem);
		return key.asymmetricKeyType === "rsa" ? key : undefined;
	} catch {
		return undefined;
	}
}

export async function convertManifest(code: string): Promise<CreatedApp> {
	const label = "POST /app-manifests/{code}/conversions";
	let status: number;
	let text: string;
	try {
		const response = await fetch(
			new URL(
				`/app-manifests/${encodeURIComponent(code)}/conversions`,
				apiOrigin,
			),
			{
				method: "POST",
				headers: {
					Accept: "application/vnd.github+json",
					"User-Agent": "workbench-board",
					"X-GitHub-Api-Version": "2022-11-28",
				},
			},
		);
		status = response.status;
		text = await response.text();
	} catch {
		throw new GitHubError(`${label}: GitHub could not be reached`);
	}
	if (status !== 201) {
		throw new GitHubError(`${label} failed with ${status}`, status);
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new GitHubError(`${label}: GitHub's answer is not JSON`, status);
	}
	const parsed = conversion.safeParse(data);
	if (!parsed.success) {
		throw new GitHubError(`${label}: GitHub's answer is not a usable App`);
	}
	const key = rsaKey(parsed.data.pem);
	if (key === undefined) {
		throw new GitHubError(`${label}: GitHub's answer holds no RSA private key`);
	}
	return {
		id: parsed.data.id,
		slug: parsed.data.slug,
		owner: parsed.data.owner.login,
		pem: parsed.data.pem,
		key,
	};
}

const installation = z.object({
	id: z.int().positive(),
	app_id: z.int().positive(),
	account: z.object({ login: z.string() }),
});

export async function installationOf(
	app: CreatedApp,
	id: string,
): Promise<{ app: number; account: string }> {
	const parsed = installation.safeParse(
		await send(appJwt(app.id, app.key), "GET", `/app/installations/${id}`),
	);
	if (!parsed.success || String(parsed.data.id) !== id) {
		throw new GitHubError("GitHub's installation answer is not usable");
	}
	return { app: parsed.data.app_id, account: parsed.data.account.login };
}

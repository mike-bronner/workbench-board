import { createHash, type KeyObject } from "node:crypto";
import { z } from "zod";
import { login, type Settings } from "../settings/schema.js";
import {
	type AppIdentity,
	appJwt,
	CredentialError,
	privateKeyFor,
	type TokenIdentity,
	tokenFor,
} from "./credentials.js";
import {
	GitHubError,
	type Method,
	send,
	sendGraphql,
	usableToken,
} from "./http.js";
import { isCI } from "./runtime.js";

export interface GitHubApi {
	readonly identity: string;
	login(): Promise<string>;
	graphql<T = unknown>(
		query: string,
		variables?: Record<string, unknown>,
	): Promise<T>;
	rest<T = unknown>(method: Method, path: string, body?: unknown): Promise<T>;
}

export interface GitHubClient {
	forRole(settings: Settings, role: string, owner: string): Promise<GitHubApi>;
	forToken(name: string, identity: TokenIdentity): GitHubApi;
	loginOf(settings: Settings, identity: string): Promise<string>;
	appInstalled(
		settings: Settings,
		identity: string,
		owner: string,
	): Promise<boolean>;
}

interface Expiring {
	token: string;
	expiresAt: number;
}

const refreshMargin = 5 * 60_000;
const ghTokenLifetime = 10 * 60_000;

const installation = z.object({ id: z.int().positive() });
const accessToken = z.object({ token: z.string(), expires_at: z.string() });
const userAnswer = z.object({ login });
const appAnswer = z.object({
	slug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,99})$/i),
});

export function remember<K, V>(
	cache: Map<K, Promise<V>>,
	key: K,
	make: () => Promise<V>,
): Promise<V> {
	const cached = cache.get(key);
	if (cached !== undefined) return cached;
	const made = make();
	cache.set(key, made);
	made.catch(() => {
		if (cache.get(key) === made) cache.delete(key);
	});
	return made;
}

function asRole(role: string) {
	return (error: unknown): never => {
		throw error instanceof CredentialError ? error.forRole(role) : error;
	};
}

function actingAs(role: string, github: GitHubApi): GitHubApi {
	const guard = asRole(role);
	return {
		identity: github.identity,
		login: () => github.login().catch(guard),
		graphql: <T>(query: string, variables?: Record<string, unknown>) =>
			github.graphql<T>(query, variables).catch(guard),
		rest: <T>(method: Method, path: string, body?: unknown) =>
			github.rest<T>(method, path, body).catch(guard),
	};
}

function own<T>(record: Record<string, T>, key: string): T | undefined {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function createGitHubClient(): GitHubClient {
	const tokens = new Map<string, Promise<Expiring>>();
	const keys = new Map<string, Promise<KeyObject>>();
	const installations = new Map<string, Promise<number | null>>();
	const logins = new Map<string, Promise<string>>();

	async function fresh(
		key: string,
		make: () => Promise<Expiring>,
	): Promise<string> {
		const cached = remember(tokens, key, make);
		const { token, expiresAt } = await cached;
		if (expiresAt - Date.now() > refreshMargin) return token;
		if (tokens.get(key) === cached) tokens.delete(key);
		return (await remember(tokens, key, make)).token;
	}

	function tokenAuth(name: string, identity: TokenIdentity) {
		return () =>
			isCI()
				? tokenFor(name, identity)
				: fresh(`gh:${identity.login ?? ""}`, async () => ({
						token: await tokenFor(name, identity),
						expiresAt: Date.now() + ghTokenLifetime,
					}));
	}

	async function jwtFor(name: string, identity: AppIdentity): Promise<string> {
		const keyId = JSON.stringify([isCI(), identity.appId, identity.privateKey]);
		const key = await remember(keys, keyId, () =>
			privateKeyFor(name, identity),
		);
		return appJwt(identity.appId, key);
	}

	const installationKey = (identity: AppIdentity, owner: string) =>
		`${identity.appId}:${owner.toLowerCase()}`;

	function installationFor(
		name: string,
		identity: AppIdentity,
		owner: string,
	): Promise<number | null> {
		return remember(
			installations,
			installationKey(identity, owner),
			async () => {
				try {
					const answer = installation.safeParse(
						await send(
							await jwtFor(name, identity),
							"GET",
							`/orgs/${owner}/installation`,
						),
					);
					if (!answer.success) {
						throw new GitHubError(
							`${name}: GitHub's installation answer for ${owner} has no id`,
						);
					}
					return answer.data.id;
				} catch (error) {
					if (error instanceof GitHubError && error.status === 404) return null;
					throw error;
				}
			},
		);
	}

	async function mint(
		name: string,
		identity: AppIdentity,
		owner: string,
		id: number,
	): Promise<unknown> {
		try {
			return await send(
				await jwtFor(name, identity),
				"POST",
				`/app/installations/${id}/access_tokens`,
			);
		} catch (error) {
			if (error instanceof GitHubError && error.status === 404) {
				installations.delete(installationKey(identity, owner));
				throw new GitHubError(
					`${name}: GitHub found no installation of the App for ${owner} when minting a token, so it may no longer be installed there. The next call looks the installation up again.`,
					404,
				);
			}
			throw error;
		}
	}

	function appAuth(
		name: string,
		identity: AppIdentity,
		owner: string,
		id: number,
	) {
		return () =>
			fresh(`app:${identity.appId}:${id}`, async () => {
				const answer = accessToken.safeParse(
					await mint(name, identity, owner, id),
				);
				const expiresAt = answer.success
					? Date.parse(answer.data.expires_at)
					: Number.NaN;
				if (!answer.success || Number.isNaN(expiresAt)) {
					throw new GitHubError(
						`${name}: GitHub's installation token answer is not usable`,
					);
				}
				return {
					token: usableToken(
						answer.data.token,
						`${name}: the installation token`,
					),
					expiresAt,
				};
			});
	}

	function tokenLogin(name: string, identity: TokenIdentity) {
		const auth = tokenAuth(name, identity);
		return async () => {
			const token = await auth();
			return remember(
				logins,
				`token:${createHash("sha256").update(token).digest("hex")}`,
				async () => {
					let reply: unknown;
					try {
						reply = await send(token, "GET", "/user");
					} catch (error) {
						if (
							error instanceof GitHubError &&
							error.status === 403 &&
							/resource not accessible by integration/i.test(error.message)
						) {
							throw new GitHubError(
								`${name}: GitHub gives this token no user login, as with the GitHub Actions GITHUB_TOKEN. A token identity needs a user token, such as a classic personal access token or a gh OAuth token.`,
								403,
							);
						}
						throw error;
					}
					const answer = userAnswer.safeParse(reply);
					if (!answer.success) {
						throw new GitHubError(`${name}: GitHub's user answer has no login`);
					}
					return answer.data.login;
				},
			);
		};
	}

	function appLogin(name: string, identity: AppIdentity) {
		return () =>
			remember(logins, `app:${identity.appId}`, async () => {
				const answer = appAnswer.safeParse(
					await send(await jwtFor(name, identity), "GET", "/app"),
				);
				if (!answer.success) {
					throw new GitHubError(`${name}: GitHub's App answer has no slug`);
				}
				return `${answer.data.slug}[bot]`;
			});
	}

	function api(
		identity: string,
		auth: () => Promise<string>,
		actingLogin: () => Promise<string>,
	): GitHubApi {
		return {
			identity,
			login: actingLogin,
			async graphql<T>(query: string, variables = {}) {
				return (await sendGraphql(await auth(), query, variables)) as T;
			},
			async rest<T>(method: Method, path: string, body?: unknown) {
				return (await send(await auth(), method, path, body)) as T;
			},
		};
	}

	async function roleApi(
		settings: Settings,
		roleName: string,
		owner: string,
	): Promise<GitHubApi> {
		if (!login.safeParse(owner).success) {
			throw new GitHubError("the owner is not a GitHub login");
		}
		const role = own(settings.roles, roleName);
		if (role === undefined) {
			throw new GitHubError(
				/^[a-z][a-z0-9-]{0,63}$/.test(roleName)
					? `no role is named ${roleName}`
					: "the role name is not valid",
			);
		}
		const board = settings.boards.find(
			(entry) => entry.owner.toLowerCase() === owner.toLowerCase(),
		);
		if (board === undefined) {
			throw new GitHubError(`${owner} owns no board in the settings`);
		}

		const primary = own(settings.identities, role.identity);
		if (primary === undefined) {
			throw new GitHubError(
				`${roleName}: no identity is named ${role.identity}`,
			);
		}
		if (primary.mode === "token") {
			return api(
				role.identity,
				tokenAuth(role.identity, primary),
				tokenLogin(role.identity, primary),
			);
		}
		if (board.ownerType === "organization") {
			const id = await installationFor(role.identity, primary, board.owner);
			if (id !== null) {
				return api(
					role.identity,
					appAuth(role.identity, primary, board.owner, id),
					appLogin(role.identity, primary),
				);
			}
		}

		const fallback =
			role.fallback === undefined
				? undefined
				: own(settings.identities, role.fallback);
		if (role.fallback === undefined || fallback?.mode !== "token") {
			throw new GitHubError(
				board.ownerType === "user"
					? `${roleName}: an App cannot reach the user-owned board of ${board.owner}, and the role names no token fallback`
					: `${roleName}: the App of ${role.identity} is not installed for ${board.owner}, and the role names no token fallback`,
			);
		}
		return api(
			role.fallback,
			tokenAuth(role.fallback, fallback),
			tokenLogin(role.fallback, fallback),
		);
	}

	return {
		forToken: (name, identity) =>
			api(name, tokenAuth(name, identity), tokenLogin(name, identity)),

		async loginOf(settings, name) {
			const identity = own(settings.identities, name);
			if (identity === undefined) {
				throw new GitHubError(`no identity is named ${name}`);
			}
			return identity.mode === "token"
				? tokenLogin(name, identity)()
				: appLogin(name, identity)();
		},

		async appInstalled(settings, name, owner) {
			const identity = own(settings.identities, name);
			if (identity?.mode !== "app") {
				throw new GitHubError(`${name} is not an App identity`);
			}
			return (await installationFor(name, identity, owner)) !== null;
		},

		async forRole(settings, roleName, owner) {
			return actingAs(
				roleName,
				await roleApi(settings, roleName, owner).catch(asRole(roleName)),
			);
		},
	};
}

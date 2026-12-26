import { z } from "zod";

const name = z.string().regex(/^[a-z][a-z0-9-]*$/, {
	error: "use lowercase letters, digits and hyphens, starting with a letter",
});
const text = z.string().trim().min(1);
export const login = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, {
	error: "expected a GitHub user or organization login",
});
export const repo = z
	.string()
	.regex(
		/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/,
		{
			error: "expected a repository as owner/name",
		},
	);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
	error: "expected an environment variable name",
});
const id = z.int().positive();

export const keychainService = "workbench-board";
export const keychainAccount =
	/^(?:[a-z0-9](?:[a-z0-9-]{0,38})\/)?[a-z][a-z0-9-]{0,63}$/;

const tokenIdentity = z.strictObject({
	mode: z.literal("token"),
	env: envName,
	login: login.optional(),
});

const appIdentity = z.strictObject({
	mode: z.literal("app"),
	appId: id,
	privateKey: z.strictObject({
		keychain: z.strictObject({
			service: z.literal(keychainService, {
				error: `workbench-board reads App keys only from the Keychain service "${keychainService}". Store the App's key there, as init does, and name that service`,
			}),
			account: z.string().regex(keychainAccount, {
				error:
					"expected an account such as <owner>/build-app, with the owner in lowercase, or an older shared account such as build-app",
			}),
		}),
		env: envName,
	}),
});

const identity = z.discriminatedUnion("mode", [tokenIdentity, appIdentity], {
	error: "set mode to token or app",
});

const board = z.strictObject({
	owner: login,
	ownerType: z.enum(["organization", "user"]),
	project: id,
	repos: z.array(repo).min(1),
	statuses: z.record(name, text).refine((map) => Object.keys(map).length > 0, {
		error: "map at least one state to a Status column",
	}),
	fields: z
		.strictObject({
			priority: text.optional(),
			business_value: text.optional(),
			time_criticality: text.optional(),
			risk_reduction: text.optional(),
			job_size: text.optional(),
		})
		.optional(),
});

const role = z.strictObject({
	kind: z.enum(["triage", "build", "review"]),
	identity: name,
	fallback: name.optional(),
	lane: z
		.array(name)
		.min(1, { error: "name at least one state, or leave lane out" })
		.optional(),
	transitions: z.array(z.strictObject({ from: name, to: name })),
});

export const settingsSchema = z
	.strictObject({
		boards: z.array(board).min(1),
		identities: z.record(name, identity),
		roles: z.record(name, role),
		claims: z.strictObject({
			byField: text.default("Claimed by"),
			atField: text.default("Claimed at"),
			staleAfterMinutes: id,
		}),
		flare: z
			.record(z.string().regex(/\S/, { error: "expected a name" }), repo)
			.default({}),
	})
	.superRefine(
		(settings, ctx) => {
			const issue = (path: PropertyKey[], message: string) =>
				ctx.addIssue({ code: "custom", path, message });

			if (Object.keys(settings.roles).length === 0) {
				issue(["roles"], "define at least one role");
			}

			const states = new Set(
				settings.boards.flatMap((entry) => Object.keys(entry.statuses)),
			);
			const served = new Set<string>();
			const seenBoards = new Set<string>();

			settings.boards.forEach((entry, index) => {
				const key = `${entry.owner.toLowerCase()}#${entry.project}`;
				if (seenBoards.has(key)) {
					issue(["boards", index], "this board is already listed");
				}
				seenBoards.add(key);

				for (const state of states) {
					if (!Object.hasOwn(entry.statuses, state)) {
						issue(
							["boards", index, "statuses"],
							`map the state "${state}", which another board maps`,
						);
					}
				}

				const columns = new Set<string>();
				for (const [state, column] of Object.entries(entry.statuses)) {
					if (columns.has(column.toLowerCase())) {
						issue(
							["boards", index, "statuses", state],
							"another state already uses this Status column",
						);
					}
					columns.add(column.toLowerCase());
				}

				const claimFields = [settings.claims.byField, settings.claims.atField];
				const given: Record<string, string> = entry.fields ?? {};
				const fieldNames = new Set(
					given.priority === undefined ? ["priority"] : [],
				);
				for (const [logical, field] of Object.entries(given)) {
					const path = ["boards", index, "fields", logical];
					const folded = field.toLowerCase();
					if (fieldNames.has(folded)) {
						issue(path, "another logical field already names this board field");
					}
					fieldNames.add(folded);
					if (folded === "status") {
						issue(path, "this is the Status field, which move_item sets");
					}
					if (claimFields.some((claim) => claim.toLowerCase() === folded)) {
						issue(
							path,
							"this is a claim field, which only the claim tools write",
						);
					}
				}

				entry.repos.forEach((fullName, repoIndex) => {
					const repoKey = fullName.toLowerCase();
					if (served.has(repoKey)) {
						issue(
							["boards", index, "repos", repoIndex],
							"another board already serves this repository",
						);
					}
					served.add(repoKey);
				});
			});

			const hasUserBoard = settings.boards.some(
				(entry) => entry.ownerType === "user",
			);
			const identityNamed = (key: string) =>
				Object.hasOwn(settings.identities, key)
					? settings.identities[key]
					: undefined;

			for (const [roleName, entry] of Object.entries(settings.roles)) {
				const primary = identityNamed(entry.identity);
				if (primary === undefined) {
					issue(["roles", roleName, "identity"], "no identity has this name");
				}

				if (entry.fallback !== undefined) {
					const fallback = identityNamed(entry.fallback);
					const path = ["roles", roleName, "fallback"];
					if (fallback === undefined) {
						issue(path, "no identity has this name");
					} else if (fallback.mode !== "token") {
						issue(path, "a fallback must be a token identity");
					} else if (primary?.mode === "token") {
						issue(path, "a role with a token identity needs no fallback");
					}
				} else if (primary?.mode === "app" && hasUserBoard) {
					issue(
						["roles", roleName, "fallback"],
						"name a token identity, because an App cannot reach a user-owned board",
					);
				}

				entry.lane?.forEach((state, index) => {
					if (!states.has(state)) {
						issue(
							["roles", roleName, "lane", index],
							"no board maps this state",
						);
					}
				});

				entry.transitions.forEach((transition, index) => {
					for (const end of ["from", "to"] as const) {
						if (!states.has(transition[end])) {
							issue(
								["roles", roleName, "transitions", index, end],
								"no board maps this state",
							);
						}
					}
				});
			}

			for (const [project, fullName] of Object.entries(settings.flare)) {
				if (!served.has(fullName.toLowerCase())) {
					issue(["flare", project], "no board serves this repository");
				}
			}
		},
		{ when: (payload) => payload.issues.length === 0 },
	);

export type Settings = z.output<typeof settingsSchema>;

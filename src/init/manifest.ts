export type AppKind = "build" | "review";

const shared = {
	metadata: "read",
	contents: "read",
	issues: "write",
	organization_projects: "write",
} as const;

export const appPermissions = {
	build: { ...shared, pull_requests: "read" },
	review: { ...shared, pull_requests: "write" },
} as const;

export function appManifest(
	kind: AppKind,
	org: string,
	name: string,
	origin: string,
) {
	return {
		name,
		url: `https://github.com/${org}`,
		redirect_url: `${origin}/created`,
		setup_url: `${origin}/installed`,
		setup_on_update: false,
		public: false,
		default_permissions: appPermissions[kind],
		default_events: [],
	};
}

const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0)};`);

export function page(title: string, text: string): string {
	return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>
</html>
`;
}

export function createPage(
	org: string,
	state: string,
	manifest: object,
): string {
	const action = `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?${new URLSearchParams({ state })}`;
	return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Create the GitHub App</title>
<form id="create" method="post" action="${escapeHtml(action)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<button type="submit">Continue to GitHub</button>
</form>
<script>document.getElementById("create").submit();</script>
</html>
`;
}

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Manifest = {
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	bundleDependencies?: string[];
};
type Entry = Manifest & {
	version?: string;
	resolved?: string;
	integrity?: string;
	dev?: boolean;
	inBundle?: boolean;
};
type Shrinkwrap = { packages: Record<string, Entry> };

const root = new URL("../", import.meta.url);
const readJson = <T>(name: string) =>
	JSON.parse(readFileSync(new URL(name, root), "utf8")) as T;

const disagreements = (pkg: Manifest, shrinkwrap: Shrinkwrap) => {
	const { "": top = {}, ...installed } = shrinkwrap.packages;
	const found: string[] = [];
	for (const field of [
		"dependencies",
		"devDependencies",
		"bundleDependencies",
	] as const) {
		if (JSON.stringify(pkg[field]) !== JSON.stringify(top[field])) {
			found.push(`${field} differ`);
		}
	}
	if (
		JSON.stringify([...(pkg.bundleDependencies ?? [])].sort()) !==
		JSON.stringify(Object.keys(pkg.dependencies ?? {}).sort())
	) {
		found.push("bundleDependencies do not list every dependency");
	}
	for (const [name, version] of Object.entries({
		...pkg.dependencies,
		...pkg.devDependencies,
	})) {
		if (installed[`node_modules/${name}`]?.version !== version) {
			found.push(`${name} is not pinned at ${version}`);
		}
	}
	for (const [path, entry] of Object.entries(installed)) {
		if (!entry.version || !entry.resolved || !entry.integrity) {
			found.push(`${path} has no pinned version, source and integrity`);
		}
		if (!entry.dev && !entry.inBundle) {
			found.push(`${path} is a runtime package outside the bundle`);
		}
	}
	return found;
};

const pinned = (): { pkg: Manifest; shrinkwrap: Shrinkwrap } => ({
	pkg: {
		dependencies: { yaml: "2.9.1" },
		devDependencies: { vitest: "5.1.2" },
		bundleDependencies: ["yaml"],
	},
	shrinkwrap: {
		packages: {
			"": {
				dependencies: { yaml: "2.9.1" },
				devDependencies: { vitest: "5.1.2" },
				bundleDependencies: ["yaml"],
			},
			"node_modules/yaml": {
				version: "2.9.1",
				resolved: "https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz",
				integrity: "sha512-yaml",
				inBundle: true,
			},
			"node_modules/vitest": {
				version: "5.1.2",
				resolved: "https://registry.npmjs.org/vitest/-/vitest-5.1.2.tgz",
				integrity: "sha512-vitest",
				dev: true,
			},
		},
	},
});

describe("the pinned dependency tree", () => {
	it("keeps npm-shrinkwrap.json as the only lockfile", () => {
		expect(existsSync(new URL("npm-shrinkwrap.json", root))).toBe(true);
		expect(existsSync(new URL("package-lock.json", root))).toBe(false);
	});

	it("matches package.json and bundles every runtime package", () => {
		expect(
			disagreements(
				readJson<Manifest>("package.json"),
				readJson<Shrinkwrap>("npm-shrinkwrap.json"),
			),
		).toEqual([]);
	});

	it("finds no disagreement in a pinned fixture", () => {
		const { pkg, shrinkwrap } = pinned();
		expect(disagreements(pkg, shrinkwrap)).toEqual([]);
	});

	it("reports a dependency that package.json and the shrinkwrap pin apart", () => {
		const { pkg, shrinkwrap } = pinned();
		pkg.dependencies = { yaml: "2.9.2" };
		expect(disagreements(pkg, shrinkwrap)).toEqual([
			"dependencies differ",
			"yaml is not pinned at 2.9.2",
		]);
	});

	it("reports a dev dependency that only package.json names", () => {
		const { pkg, shrinkwrap } = pinned();
		pkg.devDependencies = { vitest: "5.1.2", typescript: "7.0.2" };
		expect(disagreements(pkg, shrinkwrap)).toEqual([
			"devDependencies differ",
			"typescript is not pinned at 7.0.2",
		]);
	});

	it("reports a dependency left out of bundleDependencies", () => {
		const { pkg, shrinkwrap } = pinned();
		pkg.bundleDependencies = [];
		shrinkwrap.packages[""] = { ...shrinkwrap.packages[""], ...pkg };
		expect(disagreements(pkg, shrinkwrap)).toEqual([
			"bundleDependencies do not list every dependency",
		]);
	});

	it("accepts a bundle list in another order than the dependencies", () => {
		const { pkg, shrinkwrap } = pinned();
		pkg.dependencies = { yaml: "2.9.1", zod: "4.6.7" };
		pkg.bundleDependencies = ["zod", "yaml"];
		shrinkwrap.packages[""] = { ...shrinkwrap.packages[""], ...pkg };
		shrinkwrap.packages["node_modules/zod"] = {
			version: "4.6.7",
			resolved: "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz",
			integrity: "sha512-zod",
			inBundle: true,
		};
		expect(disagreements(pkg, shrinkwrap)).toEqual([]);
	});

	it("reports a bundle list that package.json and the shrinkwrap disagree on", () => {
		const { pkg, shrinkwrap } = pinned();
		shrinkwrap.packages[""] = {
			...shrinkwrap.packages[""],
			bundleDependencies: [],
		};
		expect(disagreements(pkg, shrinkwrap)).toEqual([
			"bundleDependencies differ",
		]);
	});

	it("reports a runtime package outside the bundle", () => {
		const { pkg, shrinkwrap } = pinned();
		shrinkwrap.packages["node_modules/yaml"] = {
			...shrinkwrap.packages["node_modules/yaml"],
			inBundle: false,
		};
		expect(disagreements(pkg, shrinkwrap)).toEqual([
			"node_modules/yaml is a runtime package outside the bundle",
		]);
	});

	it("reports a package with no integrity", () => {
		const { pkg, shrinkwrap } = pinned();
		shrinkwrap.packages["node_modules/vitest"] = {
			...shrinkwrap.packages["node_modules/vitest"],
			integrity: undefined,
		};
		expect(disagreements(pkg, shrinkwrap)).toEqual([
			"node_modules/vitest has no pinned version, source and integrity",
		]);
	});
});

import { REGISTRY_INDEX } from "./registry-data"

/** npm packages that aren't registry components, so the registry has no title for them. */
const NPM_PACKAGES: Readonly<Record<string, { readonly title: string; readonly pkg: string }>> = {
  cli: { title: "CLI", pkg: "@usehyper/cli" },
  "create-hyper": { title: "Project scaffolder", pkg: "create-hyper" },
}

const TITLES = new Map(REGISTRY_INDEX.components.map((c) => [c.name, c.title ?? c.name]))

/** Display name, e.g. `JWT auth`. Set through `hyper.title` in the package's package.json. */
export function packageTitle(name: string): string {
  return NPM_PACKAGES[name]?.title ?? TITLES.get(name) ?? name
}

/** Name used in imports and install commands, e.g. `@hyper/auth-jwt`. */
export function packageId(name: string): string {
  if (name === "agent-rules") return name
  return NPM_PACKAGES[name]?.pkg ?? `@hyper/${name}`
}

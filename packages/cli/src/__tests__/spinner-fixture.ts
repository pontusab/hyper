import { createUI, resolveMode } from "../ui/index.ts"

const ui = createUI(resolveMode({}))
if (!ui.mode.interactive) {
  console.error(JSON.stringify(ui.mode))
  process.exit(2)
}

const spinner = ui.spinner()
spinner.start("Installing core, log, cors, rate-limit, health, openapi, auth-jwt, agent-rules…")
await Bun.sleep(350)
spinner.stop("Added components")

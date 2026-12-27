# Agent Guidelines

## Dev Server

- Do **not** start `pnpm dev` as a background command inside an agent shell tool. Idle provider sessions are reaped by BB after ~30 minutes, which kills child processes.
- Start long-lived dev servers in an environment-scoped persistent BB terminal instead:
  - Check existing terminals first: `bb terminal list --environment "$BB_ENVIRONMENT_ID"`
  - Create one if needed: `bb terminal create --environment "$BB_ENVIRONMENT_ID" --title "fontsnap dev" --command "pnpm dev"`
  - Expose port 5173 with `bb connect expose 5173`.
- Keep `server.host: '127.0.0.1'` in `vite.config.ts` so `bb connect` (which connects to `127.0.0.1:5173`) does not hit IPv6-only `[::1]` bind mismatches.

## Deployment

- Do **not** run `wrangler deploy` manually from local/agent shells.
- Production (`fontsnap.mugisus.me`) is deployed automatically via Cloudflare Workers Builds on `git push` to `main`.

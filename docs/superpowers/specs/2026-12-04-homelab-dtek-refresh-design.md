# Homelab DTEK refresh (`dtek-refresh` stack)

Status: approved 2026-12-04

## Why

DTEK's Imperva WAF blocks datacenter IPs (Vercel, Cloudflare). Live building status
now goes Vercel → homelab `dtek-proxy` (nginx) → DTEK from the home static IP. An
Imperva session must only be used from the IP that created it: replaying the GitHub
runner's (Azure) session cookies from the home IP got the home IP banned on
2026-12-04. So the refresh that creates the session, cookies and CSRF token has to run
from home too. The GitHub `Refresh DTEK Data` workflow is disabled.

## Goals

- Refresh all regions' data (cities, streets, schedules, session) into the same Redis
  keys every ~20 min, from the home IP.
- Near-zero idle footprint on the mini PC.
- Code changes pushed to `better-dtek` `main` go live without touching the homelab.
- Gentle with DTEK: never hammer it after a failure.

## Non-goals

- A browser kept open between refreshes.
- Any change to the dtek app for this part (a separate change makes the app gentler:
  no retries on 403, cooldown, Redis status cache).

## Approaches considered

- **A. One container, timer inside (chosen).** Idle cost is a `sh` + `sleep` (~1–2 MB),
  Node and Chromium exist only during a run. Normal homelab stack: compose +
  `restart.sh`, auto-deploy, Loki logs, `ContainerDown` alert.
- B. Tiny scheduler (e.g. Ofelia) starting a job container: needs the Docker socket
  (root-equivalent), job logs and alerts are scattered. Rejected.
- C. Host systemd timer running `docker compose run --rm`: outside the stack pattern and
  auto-deploy. Rejected.
- Runtime: Bun rejected; Playwright officially supports Node, and with a `sh` main
  process the runtime's idle size no longer matters.
- Code delivery: pull the public repo at runtime (chosen) over publishing an image,
  which would need a homelab redeploy for every script change.

## Design

Stack `dtek-refresh/` in the homelab repo:

- Image `mcr.microsoft.com/playwright:v1.57.0-noble`, matching the locked
  `playwright@1.57.0` (Node + Chromium included).
- Main process: a POSIX `sh` loop. Each cycle:
  1. Shallow clone, or fetch + hard reset, `https://github.com/alex-popov-tech/better-dtek`
     `main` into a named volume.
  2. `npm ci` (dev dependencies included: Playwright is a devDependency) only when
     `package-lock.json` changed since the last install; then
     `npx playwright install chromium` so a Playwright bump never drifts from its browser.
  3. `timeout 600 npx tsx scripts/refresh-dtek-data.ts` (all regions, one after another,
     each attempt in a fresh browser context; a failing region does not stop the others).
  4. Sleep 20 min + random 0–3 min jitter after a run, failed or not, unless Imperva
     blocked a region (the script exits 3): then 1 h, 2 h, then 4 h for each blocked run
     in a row, back to 20 min after a run with no block (since 2026-12-09, after the home
     IP got blocked again on 2026-12-08). The streak and next run time live in the state
     dir, so a restart (every deploy) does not cut a backoff short.
     Runs are sequential, so they never overlap. The first run starts right after
     container start.
- Telegram (`alert.cjs`, per-region streaks in the state dir): sent only when a region
  fails 2+ runs in a row (a one-off failure is usually DTEK or Imperva flaking) or one
  that did recovers, but then as a short summary of the whole run (since 2026-12-10):
  "3/5 succeeded", the regions that worked, and per failed region its URL, "Imperva
  block" or the error's first line, and an `ssh … docker exec … cat` command for its
  screenshot (and video, for non-block failures). A run that dies before writing its
  summary (timeout, git, npm) is tracked the same way. Same bot as `deploy.sh`.
- Container: non-root `pwuser`, `shm_size: 1gb`, `mem_limit: 1g`,
  `restart: unless-stopped`, homelab network not needed (no inbound traffic, no Traefik
  labels).
- Config in the stack's gitignored `.env`: `REDIS_URL`, `TG_BOT_TOKEN`, `TG_CHAT_ID`;
  `.env.example` committed.

## Rollout

1. Deploy the stack; watch the first run in Loki (`{container="dtek-refresh"}`).
2. Verify prod `/api/status` for a street in each region.
3. Delete `.github/workflows/refresh-dtek-data.yml` (done 2026-12-04).

## Left to the builder

Exact log format, where the loop keeps its state (lock hash, failure count), and
`restart.sh` details (follow the other stacks).

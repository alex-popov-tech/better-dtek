# Homelab DTEK Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A homelab Docker stack that runs `scripts/refresh-dtek-data.ts` from the home IP every ~20 min, replacing the disabled GitHub workflow.

**Architecture:** One container from the Playwright image whose main process is a POSIX `sh` loop (`run.sh`). Each cycle updates a shallow clone of the public `better-dtek` repo, installs dependencies only when the lockfile changed, runs the refresh under a timeout, then sleeps. Failures lengthen the sleep and, after three in a row, alert on Telegram.

**Tech Stack:** POSIX sh, Docker Compose, `mcr.microsoft.com/playwright:v1.57.0-noble`, Node/npm/npx, git, curl (Telegram Bot API).

**Spec:** `docs/superpowers/specs/2026-12-04-homelab-dtek-refresh-design.md` (dtek repo)

**Repos:** the stack lives in the homelab repo at `/Users/alex/me/pet/homelab/dtek-refresh/`; this plan and the spec live in the dtek repo. Pushing the homelab repo auto-deploys to the mini PC: never push without the user's go-ahead.

## Global Constraints

- Image `mcr.microsoft.com/playwright:v1.57.0-noble` (matches locked `playwright@1.57.0`).
- Repo `https://github.com/alex-popov-tech/better-dtek`, branch `main`, public (no credentials).
- Sleep 20 min + random 0–3 min jitter after success; 60 min after a failure. First run right after container start. Runs never overlap.
- Refresh command: `timeout 600 npx --yes tsx scripts/refresh-dtek-data.ts` (all regions).
- `npm ci` (dev dependencies included) only when `package-lock.json` changed since the last successful install, then `npx playwright install chromium`.
- Telegram: one alert after 3 consecutive failures, one "recovered" message on the next success; same bot as homelab `deploy.sh` (`TG_BOT_TOKEN`, `TG_CHAT_ID`).
- Container: user `pwuser`, `shm_size: 1gb`, `mem_limit: 1g`, `restart: unless-stopped`, no Traefik labels, no `homelab` network.
- `.env` (gitignored by the homelab root `.gitignore`): `REDIS_URL`, `TG_BOT_TOKEN`, `TG_CHAT_ID`; `.env.example` committed.
- Every real refresh hits DTEK from the home IP: run it for real at most once per verification step.

## Review Focus

- GitHub unreachable while a checkout already exists → log it and refresh with the existing code (counts as success if the refresh succeeds). No checkout yet → the cycle fails.
- `npm ci` fails → the lockfile hash is not recorded, so the next cycle installs again; the cycle counts as a failure.
- The refresh hangs (Chromium stuck on a challenge) → `timeout 600` kills it and the cycle counts as a failure.
- `TG_BOT_TOKEN`/`TG_CHAT_ID` unset, or Telegram unreachable → alerts are skipped with a log line; the loop never exits because of them.
- Container restarted mid failure streak → the count restarts at 0 (state is in memory only); accepted, the first run happens immediately anyway.

Each line is pinned by a case in Task 1's test.

---

### Task 1: The refresh loop (`run.sh`) with a stubbed test

**Files:**

- Create: `/Users/alex/me/pet/homelab/dtek-refresh/run.sh`
- Test: `/Users/alex/me/pet/homelab/dtek-refresh/test/run.test.sh`

**Interfaces:**

- Produces: `run.sh`, POSIX sh, executable, configured only by environment variables:
  - `REPO_URL` (default `https://github.com/alex-popov-tech/better-dtek`), `REPO_BRANCH` (default `main`), `APP_DIR` (default `/data/better-dtek`), `STATE_DIR` (default `/data/state`)
  - `SUCCESS_SLEEP` (default `1200`), `JITTER_MAX` (default `180`), `FAILURE_SLEEP` (default `3600`), `REFRESH_TIMEOUT` (default `600`), `ALERT_AFTER` (default `3`)
  - `MAX_CYCLES` (default empty = forever; test hook), `SLEEP_CMD` (default `sleep`; test hook)
  - `TG_BOT_TOKEN`, `TG_CHAT_ID` (optional)
- Log lines (stdout, one per event, prefixed `[dtek-refresh] `): `cycle N start`, `git update failed, using existing checkout`, `npm ci (lockfile changed)`, `refresh ok in Ns`, `refresh failed (exit E) in Ns, failures=F`, `sleeping S s`, `telegram not configured, skipping alert`.
- Lockfile hash stored in `$STATE_DIR/lock.sha256` only after `npm ci` and `npx playwright install chromium` both succeed.

- [ ] **Step 1: Write the failing test**

`test/run.test.sh` builds a temp dir per case. It puts stub `git`, `npm`, `npx`, `curl` and `timeout` scripts first on `PATH`. Each stub appends its argv to `$CALLS` and exits with a code read from an env var (`GIT_EXIT`, `NPM_EXIT`, `REFRESH_EXIT`). It runs `run.sh` with `MAX_CYCLES` set, `SLEEP_CMD=echo-sleep` (a stub that records the seconds), and `APP_DIR`/`STATE_DIR` inside the temp dir. Cases and assertions:

1. `fresh_success`: `MAX_CYCLES=1`, no checkout → `CALLS` has `git clone --depth 1 --branch main`, then `npm ci`, then `npx playwright install chromium`, then `npx --yes tsx scripts/refresh-dtek-data.ts` wrapped by `timeout 600`; the recorded sleep is between 1200 and 1380; `lock.sha256` exists.
2. `lock_unchanged_skips_install`: `MAX_CYCLES=2` → `npm ci` appears exactly once.
3. `npm_ci_fails`: `NPM_EXIT=1`, `MAX_CYCLES=2` → no `lock.sha256`; `npm ci` appears twice; the refresh never runs; both sleeps are 3600.
4. `git_fails_with_checkout`: existing checkout, `GIT_EXIT=1` → log contains `git update failed, using existing checkout` and the refresh still runs.
5. `git_fails_without_checkout`: no checkout, `GIT_EXIT=1` → the refresh never runs; sleep is 3600.
6. `alert_after_three`: `REFRESH_EXIT=1`, `MAX_CYCLES=4`, TG vars set → exactly one `curl` call containing `sendMessage`, made in cycle 3.
7. `recovered_message`: refresh fails 3 times then succeeds (stub reads `REFRESH_EXITS="1 1 1 0"`), `MAX_CYCLES=4` → two `curl` calls; the second contains `recovered`.
8. `no_telegram_config`: `REFRESH_EXIT=1`, `MAX_CYCLES=3`, TG vars unset → no `curl` call; log contains `telegram not configured, skipping alert`; exit status 0.
9. `timeout_counts_as_failure`: `REFRESH_EXIT=124` → log contains `refresh failed (exit 124)`; sleep 3600.

The test prints `PASS <case>`/`FAIL <case>: <reason>` and exits non-zero if any case fails.

- [ ] **Step 2: Run it to verify it fails**

Run: `sh /Users/alex/me/pet/homelab/dtek-refresh/test/run.test.sh`
Expected: every case `FAIL` (run.sh missing), non-zero exit.

- [ ] **Step 3: Implement `run.sh`**

`set -u` (not `-e`: the loop must survive any failing command). Git: `clone --depth 1 --branch $REPO_BRANCH` when `$APP_DIR/.git` is missing, else `fetch --depth 1 origin $REPO_BRANCH` + `reset --hard FETCH_HEAD`. Jitter: `awk 'BEGIN{srand(); print int(rand()*('$JITTER_MAX'+1))}'` (no `$RANDOM` in POSIX sh). Lock hash: `sha256sum package-lock.json`. Telegram: `curl -s -m 10 -X POST https://api.telegram.org/bot$TG_BOT_TOKEN/sendMessage --data-urlencode chat_id=... --data-urlencode text=...`, with failures ignored. Alert text: `❌ dtek-refresh: 3 failed runs in a row (last exit E). Next try in 60 min.`; recovery: `✅ dtek-refresh recovered`. `trap 'exit 0' TERM INT` so `docker stop` is immediate.

- [ ] **Step 4: Run the test to verify it passes**

Run: `sh /Users/alex/me/pet/homelab/dtek-refresh/test/run.test.sh`
Expected: 9 × `PASS`, exit 0. Also run `sh -n run.sh` and, if available, `shellcheck -s sh run.sh test/run.test.sh` with no warnings.

- [ ] **Step 5: Commit (homelab repo, do not push)**

```bash
cd /Users/alex/me/pet/homelab
git add dtek-refresh/run.sh dtek-refresh/test/run.test.sh
git commit -m "Add dtek-refresh loop: refresh DTEK data from home every ~20 min"
```

### Task 2: Stack files and one real run

**Files:**

- Create: `/Users/alex/me/pet/homelab/dtek-refresh/docker-compose.yml`, `restart.sh`, `.env.example`
- Modify: `/Users/alex/me/pet/homelab/README.md` (Services table: add the `dtek-refresh` row)

**Interfaces:**

- Consumes: `run.sh` from Task 1, mounted read-only at `/opt/dtek-refresh/run.sh` and used as the `command` (`sh /opt/dtek-refresh/run.sh`).
- Produces: container `dtek-refresh`, named volume `dtek-refresh-data` mounted at `/data`.

- [ ] **Step 1: Write the compose file, `restart.sh` and `.env.example`**

Compose follows `dtek-proxy/docker-compose.yml`, with the Global Constraints container settings. `env_file: .env` is not used; pass `REDIS_URL=${REDIS_URL:?set REDIS_URL in dtek-refresh/.env}`, `TG_BOT_TOKEN=${TG_BOT_TOKEN:-}` and `TG_CHAT_ID=${TG_CHAT_ID:-}` under `environment`. The volume must be writable by `pwuser`: set `user: pwuser`, and have `run.sh` create its dirs under `/data`. `restart.sh` is the same as `whoami/restart.sh` but ends with `docker compose up -d --force-recreate`, so a changed `run.sh` is picked up.

- [ ] **Step 2: Validate config**

Run: `cd /Users/alex/me/pet/homelab/dtek-refresh && REDIS_URL=redis://x docker compose config --quiet && echo ok`
Expected: `ok`. Without `REDIS_URL`, it fails with `set REDIS_URL in dtek-refresh/.env`.

- [ ] **Step 3: One real run on this Mac (same home IP as the mini PC)**

Run: `docker compose run --rm -e MAX_CYCLES=1 -e SUCCESS_SLEEP=0 -e JITTER_MAX=0 -e REDIS_URL="$REDIS_URL" dtek-refresh` from `/Users/alex/me/pet/homelab/dtek-refresh`, with `REDIS_URL` loaded from the dtek repo's `.env`.
Expected: the log shows the clone, `npm ci (lockfile changed)`, a per-region `OK: …` from the script, and `refresh ok`. This is the one real DTEK refresh for this task.

- [ ] **Step 4: Verify the data**

Run the dtek repo's `/private/tmp/claude-501/s/620951941663/scratchpad/proxy-check.mjs`. Expected: `extractedAt` within the last few minutes and `HTTP 200` with building data.

- [ ] **Step 5: Commit (homelab repo, do not push)**

```bash
git add dtek-refresh/docker-compose.yml dtek-refresh/restart.sh dtek-refresh/.env.example README.md
git commit -m "Add dtek-refresh stack"
```

### Task 3: Deploy and hand-over

- [ ] **Step 1: Ask the user to push the homelab repo, or push on their go-ahead.** The deploy will fail until `.env` exists (same as `dtek-proxy`). The user then creates `~/homelab/dtek-refresh/.env` from `.env.example` (the Telegram values are in `~/homelab/.env.deploy`) and runs `bash ~/homelab/dtek-refresh/restart.sh`.
- [ ] **Step 2: Verify on the mini PC** with Loki `{container="dtek-refresh"}`: the first cycle logs `refresh ok`, then `sleeping` with a value of 1200–1380.
- [ ] **Step 3: Verify prod:** `/api/status` returns 200 for one street in each region: kem (`м. Київ`/`вул. Хрещатик`), plus one city/street per other region taken from `/api/cities` and `/api/streets`.
- [ ] **Step 4: File the follow-up** in the dtek repo: `bd create "Delete the GitHub refresh workflow after a clean day of homelab dtek-refresh"`.

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

### Development

- `npm run dev` - Start development server
- `npm run build` - Production build
- `npm run preview` - Preview production build

### Testing

- `npm run test` - Run unit tests (Vitest)
- `npm run test:watch` - Unit tests in watch mode

### Code Quality

- `npm run check` - Svelte type checking
- `npm run lint` - ESLint
- `npm run lint:fix` - ESLint with auto-fix
- `npm run format` - Prettier formatting

## Issue Tracking

This project uses **bd** (beads) for issue tracking. Run `bd onboard` to get started.

### Quick Reference

- `bd ready` - Find available work
- `bd show <id>` - View issue details
- `bd update <id> --status in_progress` - Claim work
- `bd close <id>` - Complete work
- `bd sync` - Sync with git

### Session Completion

When ending a work session, complete ALL steps:

1. **File issues** - Create issues for remaining/follow-up work
2. **Run quality gates** - Tests, linters, builds (if code changed)
3. **Update issues** - Close finished work, update in-progress items
4. **Clean up** - Clear stashes, prune remote branches
5. **Verify** - All changes committed
6. **Hand off** - Provide context for next session

## Architecture

This is a SvelteKit application for tracking DTEK (Ukrainian power company) power outages. Users save addresses and see real-time outage status with traffic light indicators.

### Server-Side DTEK Integration (`src/lib/server/dtek/`)

- **DtekService** - Facade reading from Redis (Upstash; data refreshed every ~20min by the homelab `dtek-refresh` stack)
- **client.ts** - HTTP client with cookie jar for real-time building status; goes through the homelab `dtek-proxy` when `DTEK_PROXY_URL`/`DTEK_PROXY_SECRET` are set
- **cache.ts** - Simple TTL cache for status responses

### Public Dashboards (`src/lib/server/dashboards/`)

Named, server-stored address lists with a short permanent URL (`/<id>`). Anyone with the link can edit; there are no accounts and dashboards cannot be deleted.

- **repository.ts** - One Redis hash per dashboard (`meta` field + one `addr:<uuid>` field per address), no TTL
- **keys.ts** - Id generation and key prefix: `dashboard:` on Vercel production, `dashboard-dev:` everywhere else (local dev shares the production database)
- **http.ts** - Shared response helpers for the API routes

### Data Pipeline (`scripts/`)

- **refresh-dtek-data.ts** - Playwright script extracts DTEK data, stores in Redis
- Runs every ~20 minutes on the homelab (`dtek-refresh` stack in the homelab repo), which pulls this repo's `main` each cycle. DTEK's Imperva WAF blocks datacenter IPs and bans an IP that replays a session created on another IP, so the refresh and the live status calls (via `dtek-proxy`) both come from the home IP. See `docs/superpowers/specs/2026-12-04-homelab-dtek-refresh-design.md`

### Client-Side Stores (`src/lib/stores/`)

- **addressesStore** - Saved addresses persisted to localStorage
- **addressStatusStore** - Building status cache (5min TTL) with loading states
- **scheduleCacheStore** - Global schedule data by group ID
- **citiesStore** - Available cities
- **dashboardsStore** - Dashboards this device has opened, persisted to localStorage
- **createDashboardStore** - One open dashboard; same add/update/remove as addressesStore but via the API
- **theme** - Dark/light mode

### Component Pattern (`src/lib/components/`)

- **atomic/** - Reusable UI components (Select, TrafficLight, ScheduleList)
- **composite/** - Feature components (AddressList, AddressCard, AddressForm, AddressModal, DashboardView, DashboardsMenu)
- **layout/** - AppShell, ThemeToggle

### API Routes (`src/routes/api/`)

- `GET /api/cities` - List all cities
- `GET /api/streets?city=` - Streets for a city
- `GET /api/status?region=&city=&street=[&building=]` - Building statuses with schedules; `building` narrows the response to one building (404 if it is not on the street)
- `GET /api/a/[code]` - One shared address (the `/a/<code>` link's code) as JSON: group, active outage, today/tomorrow schedule with `fact` (DTEK's published schedule vs the weekly plan)
- `POST /api/dashboards` - Create a dashboard
- `GET|PATCH /api/dashboards/[id]` - Read / rename
- `POST /api/dashboards/[id]/addresses`, `PUT|DELETE /api/dashboards/[id]/addresses/[addressId]` - Edit addresses

### Pages

- `/` - Personal address list (localStorage) plus the dashboards menu
- `/[id=dashboardId]` - Public dashboard; the param matcher only accepts 10-char `[a-z0-9]` ids

## Key Patterns

### Error Handling

Uses `Result<T, E>` type for explicit error handling instead of exceptions. See `src/lib/types/result.ts`.

### UI Language

All UI text is in Ukrainian. Constants are in `src/lib/constants/ui-text.ts`.

## Tech Stack

- SvelteKit + Svelte 5
- Tailwind CSS + Skeleton Labs UI
- Upstash Redis (via `REDIS_URL`, ioredis) for cached DTEK data and dashboards; eviction must stay off
- Playwright (data extraction on the homelab)
- Vitest
- Deployed to Vercel (Frankfurt region)

# Agentisk valgomat

A valgomat where a voter talks with an AI agent for about 20 minutes instead of filling in a questionnaire. The agent works out what this voter cares about and why, matches them against the Norwegian parties' 2025–2029 programmes with quotes and page numbers, and keeps their profile as a "voting agent" that can later be asked new policy questions on their behalf.

- [DESIGN.md](DESIGN.md): how it works and the open decisions
- [CONSTITUTION.md](CONSTITUTION.md): the public rules the interview agent follows (Norwegian)

## Run locally

Requires Node 24+ (runs TypeScript directly, no build step).

```bash
npm install
cp .env.example .env     # set ADMIN_TOKEN; ANTHROPIC_API_KEY for production
npm start                # http://localhost:3000, admin at /admin.html
```

Without `ANTHROPIC_API_KEY`, the app uses the local `claude` CLI (whoever is logged in to Claude Code on this machine). That is only for development: it's slower and not meant for real users.

## Party data

```bash
node scripts/extract-text.ts                  # PDFs in data/sources/pdf → text with page markers
node scripts/extract-positions.ts [party...]  # Claude codes each programme on data/issues.json
node scripts/extract-positions.ts --verify-only
```

Sources are listed in `data/sources/sources.json`. Each party file records the PDF's sha256, page count and download date, and every position carries a verbatim quote and page number that is checked against the text.

## Calibration

```bash
node scripts/simulate.ts [persona...] --turns=12
```

Simulated voters with a known "home" party go through the full interview; the script reports whether the match lands where expected. Transcripts are written to `data/simulations/`.

## Deploy

- **Landing page** (`public/index.html`): `.github/workflows/pages.yml` publishes it to GitHub Pages on every push to main. Enable once under Settings → Pages → Source: GitHub Actions. Set the repository variable `VALGOMAT_URL` to the backend's address to point the big button at the live valgomat; until then it shows a "snart" page.
- **Valgomat backend** (Node + SQLite): `Dockerfile` and `fly.toml` deploy it to Fly.io in Stockholm with a volume for the database. Needs `ANTHROPIC_API_KEY` and `ADMIN_TOKEN` as secrets.

Locally the landing page is at `/` and the valgomat at `/valgomat.html`.

# Wellfound Job Discovery & Assisted Application Bot

A local Node.js + Playwright tool that helps you **discover Wellfound jobs, score them against your preferences, prepare truthful applications, and (optionally) submit supported on-site applications with explicit confirmation**.

> **Important:** This project is designed for *assisted* automation. It does **not** bypass CAPTCHAs, rate limits, login protections, or other anti-bot controls. It only supports Wellfound's on-site application flow and stops when human review is required.

## What this does

- Uses a **persistent Playwright browser profile** so you can log in manually once.
- Discovers Wellfound job listings from role/search pages.
- Extracts job details (company, title, location, salary text, description, tags, URL).
- Scores jobs from **0–100** against your `config.json` and candidate profile.
- Prioritizes internship/fresher/junior roles (configurable).
- Generates a **truthful** cover letter/note using your real profile data (template by default; optional OpenAI-compatible LLM).
- Fills supported Wellfound application fields and flags unknown/sensitive questions.
- Tracks jobs/applications in a local **SQLite** database and prevents duplicates.
- Provides a local **dashboard** for status and history.

## Safety & compliance (read this)

- **No password storage.** You log in manually in the opened browser.
- **No CAPTCHA/anti-bot bypass.** If a CAPTCHA/blocker appears, the bot stops and records the block.
- **No fabricated answers.** The bot only fills values from your candidate profile/default answers. Unknown/sensitive questions are flagged for manual review.
- **No duplicate submissions.** The SQLite DB tracks application status per job.
- **Rate limiting.** Configurable delays, per-run caps, and daily submission limits.
- **Submission is not assumed to be allowed.** Automated submission is disabled by default (`application.autoSubmit=false`). The tool verifies the flow is a supported Wellfound on-site modal before attempting submission.
- **Human confirmation required by default.** Even when auto-submit is enabled, it prompts before clicking "Send Application" unless you explicitly disable confirmation.
- **External ATS/company-site applications are not auto-submitted.** They are marked as blocked/manual.

You are responsible for using this tool in a way that complies with Wellfound's terms and applicable laws.

## Project structure

```text
.
├── config.json
├── data/
│   ├── candidate-profile.example.json
│   └── wellfound.sqlite            (created at runtime)
├── profiles/                       (Playwright persistent profile)
├── resumes/                        (put your resume PDF here)
├── src/
│   ├── index.js                    (CLI entry point)
│   ├── config.js                   (config/profile loading + validation)
│   ├── browser/
│   │   └── browser.js              (Playwright persistent context + login checks)
│   ├── discovery/
│   │   └── wellfound.js            (Wellfound job discovery/extraction)
│   ├── matching/
│   │   └── matcher.js              (0-100 scoring and eligibility rules)
│   ├── application/
│   │   ├── coverLetter.js          (truthful note generation)
│   │   ├── formFiller.js           (form inspection/filling/safety checks)
│   │   └── apply.js                (prepare/confirm/submit orchestration)
│   ├── db/
│   │   └── store.js                (SQLite schema + queries)
│   ├── dashboard/
│   │   ├── server.js               (local dashboard API/server)
│   │   └── public/                 (HTML/CSS/JS dashboard)
│   └── utils/
│       ├── helpers.js
│       └── logger.js
└── tests/
```

## Requirements

- Node.js 20+ (tested with Node 24; uses built-in `node:sqlite`)
- Windows/macOS/Linux
- Chrome/Chromium (Playwright can use installed Chrome channel; falls back to bundled Chromium)

## Setup

1. **Install dependencies**

```bash
npm install
```

2. **Install Playwright browser (recommended)**

```bash
npx playwright install chromium
```

3. **Create your candidate profile**

Copy the example and fill in real details:

```bash
# Windows PowerShell
Copy-Item .\data\candidate-profile.example.json .\data\candidate-profile.json
```

Edit `data/candidate-profile.json` with truthful information. The bot will refuse to run if placeholder values remain.

4. **Add your resume PDF**

Place your resume at the path configured in `config.json` (default: `./resumes/resume.pdf`).

5. **Review `config.json`**

Set job titles, locations, skills, limits, and application mode.

## Configuration (`config.json`)

Key fields:

- `jobTitles`: target role titles/keywords
- `locations`: preferred locations (also matches "Remote" text when present)
- `remotePreference`: `remote | onsite | hybrid | any`
- `experienceLevel`: `internship | fresher | junior | internship_or_fresher | any`
- `skills`: skills to match against job text
- `minimumSalary`: numeric minimum (0 disables strict salary rejection)
- `minimumMatchScore`: minimum score to mark eligible
- `dailyApplicationLimit`: max submissions per day (safety cap)
- `search.delayMinMs` / `search.delayMaxMs`: human-like pacing
- `application.mode`: `assisted` (default), `dry-run`, or `review`
- `application.autoSubmit`: **default `false`** (when true, bot may click submit on supported flows)
- `application.requireManualConfirmation`: **default `true`**
- `browser.userDataDir`: persistent browser profile directory
- `candidate.profilePath` / `candidate.resumePath`: your profile and resume

### Optional LLM cover letters

By default, cover letters are generated from a local template (no external API). To enable an OpenAI-compatible provider:

1. Set in `config.json`:
   - `llm.enabled`: `true`
   - `llm.baseUrl`: e.g. `https://api.openai.com/v1`
   - `llm.model`: model name
2. Set environment variable (see `.env.example`):

```bash
# PowerShell
$env:OPENAI_API_KEY="your_key_here"
```

The LLM is instructed to use only your provided profile facts and not invent qualifications.

## Usage

### 1. Login (manual, one-time/session)

```bash
npm run login
```

A browser window opens. Log into Wellfound manually. The session is stored in the persistent profile directory (`profiles/wellfound`).

### 2. Discover jobs

```bash
npm run discover
```

This visits configured Wellfound role pages, collects job links, extracts details, and stores them in SQLite.

### 3. Score/match jobs

```bash
npm run match
```

Scores stored jobs against your config/profile and marks eligible jobs.

### 4. Prepare applications (recommended)

```bash
npm run prepare:jobs
```

For top eligible jobs, the bot opens the job page, opens the Wellfound apply modal (if present), fills the note and supported fields, and **does not submit**. Unknown/sensitive questions are flagged and recorded.

### 5. Assisted apply (optional)

```bash
npm run apply -- --dry-run
```

To allow actual submission clicks, you must explicitly set in `config.json`:

```json
"application": {
  "mode": "assisted",
  "autoSubmit": true,
  "requireManualConfirmation": true
}
```

Then run:

```bash
npm run apply
```

The bot will:
- only proceed on supported Wellfound on-site apply flows
- refuse if not logged in
- refuse if unknown/sensitive questions are detected
- prompt for confirmation before clicking submit (by default)
- record the result in the database

### 6. Run the full pipeline

```bash
npm run run
```

Runs discover → match → prepare/apply (depending on config). Use `--dry-run` to force no submission:

```bash
npm run run -- --dry-run
```

### 7. Dashboard

```bash
npm run dashboard
```

Open `http://127.0.0.1:3141` to view stats, matching jobs, application history, and recent events.

### CLI options

```bash
node src/index.js --help
node src/index.js run --dry-run --limit 2 --config ./config.json
```

## How matching works

Each job is scored 0–100:

- **Title match (0–35):** match against configured target titles
- **Skill overlap (0–25):** configured/profile skills found in job text
- **Experience fit (0–20):** prioritizes internships/freshers/juniors; penalizes senior/high-years roles
- **Location/remote fit (0–10):** based on `remotePreference` and `locations`
- **Practical/salary fit (0–10):** minimum salary check when available

Jobs are rejected when they are clearly irrelevant, too senior for fresher/intern mode, below minimum salary (when known), or below `minimumMatchScore`.

## Database

SQLite file: `data/wellfound.sqlite`

Tables:
- `jobs` - discovered job listings (deduped by `job_key`)
- `job_scores` - score, eligibility, reasons
- `applications` - application status and prepared payload
- `application_events` - audit/event log
- `runs` - command run history

## Testing

Run unit tests (no browser/network required):

```bash
npm test
```

Included tests cover:
- job scoring/matching behavior
- duplicate prevention in the SQLite store
- config/profile validation guardrails
- cover-letter generation safety (template mode)

Browser workflow tests are intentionally not fully automated against live Wellfound because that would require real credentials and may violate platform restrictions. For manual workflow verification:
1. `npm run login`
2. `npm run discover`
3. `npm run match`
4. `npm run prepare:jobs -- --dry-run`
5. Confirm the dashboard and DB records.

## Troubleshooting

- **"Candidate profile still contains placeholder values"**: edit `data/candidate-profile.json` with real details.
- **No jobs discovered**: make sure you are logged in, and adjust `jobTitles` to match Wellfound role slugs (e.g. "frontend engineer", "software engineer").
- **CAPTCHA / blocked / rate-limited**: stop running, wait, reduce limits/delays, and continue manually.
- **Apply button not found / external flow**: the listing may not support Wellfound on-site apply; the bot will mark it blocked/manual.
- **Chrome channel not found**: install Chrome or run `npx playwright install chromium` (the bot falls back to bundled Chromium).

## Notes on Wellfound automation

Wellfound's terms restrict automated access/scraping and high-load bot behavior. This project defaults to low-volume, human-paced, manual-login, confirmation-gated operation and is best used as a discovery + preparation assistant rather than unattended mass submission.

# Auto Apply

A local, human-reviewed job application assistant. The [Wellfound client](wellfound-auto-apply/README.md) ranks listings and passes job descriptions to the [Python résumé pipeline](apply/README.md). The pipeline evaluates fit, prepares documents and records a manifest. The [WhatsApp controller](whatsapp-controller/README.md) is optional.

## Verify a clean checkout

Use Bash, Python 3.14 and Node.js 24 or newer. Run from the repository root. These checks use synthetic candidate data and local browser fixtures.

```bash
python -m venv apply/.venv
source apply/.venv/bin/activate
python -m pip install -r apply/requirements-dev.txt
(cd apply && python scripts/ci.py)
(cd wellfound-auto-apply && npm ci && npx playwright install chromium --only-shell && npm run lint && npm test)
(cd whatsapp-controller && npm ci && npm run build && npm run lint && npm test)
bash scripts/smoke.sh
```

The smoke test runs the real Node adapter and Python graph in mock mode in a temporary directory. It verifies the generated DOCX path and cache reuse. A SKIP decision is expected for the minimal test résumé.

## Configure a private workspace

1. Copy `wellfound-auto-apply/data/candidate-profile.example.json` to `candidate-profile.json` in the same directory and replace the example details. Review the skills, job filters and limits in `config.json`.
2. Set `paths.base_resume` in `apply/config.yaml` to your master LaTeX résumé. The default points into the ignored root `resume/` directory. Put your upload PDF at `wellfound-auto-apply/resumes/resume.pdf`.
3. Keep the virtual environment active or set `APPLY_PYTHON` to its absolute Python executable. The client defaults to mock mode. When invoking Python directly, pass `--mock` for offline use. Live mode sends inputs to the configured provider.
4. The interactive browser defaults to installed Google Chrome. Follow the client guide for login and discovery. Use `npm run prepare:jobs -- --dry-run` from the client directory to inspect preparation. Keep manual confirmation enabled and inspect the selected file before submitting.

After changing the master résumé, generation settings or model, regenerate with `--force` to bypass cached assessments. Keep profiles, session state, reports and application documents private. Ignore rules do not remove files from earlier Git history.

## Local AI and Linux services

Ollama mode uses the installed `llama3.2:3b` model on `127.0.0.1:11434`. It does not use OpenRouter keys or switch to a hosted provider. Start Ollama and install the model locally before choosing this mode. To test a job description against your master résumé, run the following from the repository root.

```bash
(cd apply && .venv/bin/python main.py --ollama --jd samples/sample_jd.txt --out data/review)
```

Local inference uses one generation pass by default to fit the CPU time budget. Set `pipeline.ollama_revisions` in `apply/config.yaml` to allow extra revision passes. Validation and sanitization run even when revisions are disabled.

The pipeline returns 0 for APPLY, 3 for SKIP, 5 for STRETCH and 6 for a blocked draft. Review the report, the submitted facts, and every generated document. The manifest records model calls and any fallback roles. PDF output requires a working LaTeX installation with the template's fonts and packages. The compiler can be on PATH or beside the virtual environment's Python executable.

Set `APPLY_MODE=ollama` in the Wellfound client's private `.env` to use local AI for generation. An explicit `--mode` overrides this preference. To explore listings without submitting, run the following in `wellfound-auto-apply/`.

```bash
npm run login
npm run discover
npm run match
node src/index.js stats
# Replace 2 with the chosen job ID from the dashboard.
node src/index.js generate-resume --job-id 2 --mode ollama --force
```

The optional Linux launcher uses systemd user services, rootless Docker, slirp4netns and the standalone Docker Compose executable. It searches `whatsapp-controller/.runtime/bin` and PATH. Configure the [private bridge and gateway](whatsapp-controller/docs/WELLFOUND_BRIDGE.md) first. Build the controller after each source change. Services run in the current user session.

```bash
bash scripts/local.sh start
bash scripts/local.sh status
bash scripts/local.sh stop
```

The dashboard is at http://127.0.0.1:3141. The controller's /health checks SQLite. Its /ready endpoint returns HTTP 503 until the bridge responds, WhatsApp is paired and outbound messaging is enabled. View service logs with `journalctl --user -u autoapply-dashboard -u autoapply-controller -u autoapply-engine`. Logs and browser profiles may contain personal data.

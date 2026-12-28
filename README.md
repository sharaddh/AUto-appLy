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

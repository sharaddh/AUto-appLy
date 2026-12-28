#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/resume" "$work/apply"
cp -R apply/{main.py,config.yaml,app} "$work/apply/"
python - "$work/resume/SharadRathore_Resume.tex" <<'PY'
import runpy, sys
sys.path.insert(0, "apply")
from pathlib import Path
Path(sys.argv[1]).write_text(runpy.run_path("apply/tests/test_parser_integrity.py")["RESUME"])
PY
node --input-type=module - "$work" <<'JS'
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { runResumePipelineForJob } from './wellfound-auto-apply/src/integrations/resumePipeline.js';
const job = { id: 1, title: 'Software Engineer', company: 'Example', description: fs.readFileSync('apply/samples/sample_jd.txt', 'utf8') };
const options = { job, rootDir: process.argv[2], config: { resumePipeline: { dir: 'apply' } }, mode: 'mock' };
const result = await runResumePipelineForJob(options);
assert.ok(result.ok, [result.error, result.stderr, result.stdout].join('\n'));
assert.ok(result.paths.resumeDocxPath);
assert.equal((await runResumePipelineForJob(options)).reused, true);
console.log('Offline assessment and cache verified', result.fitVerdict);
JS

# Wellfound resume mechanisms (file upload vs profile resume)

Wellfound on-site applications attach a resume in different ways depending on
the employer flow. The automation detects the mechanism from the **exposed
form DOM only** (`detectResumeMechanism` in `src/application/formFiller.js`,
scoped to dialog/modal/form containers so job-description text cannot count
as evidence):

| Source | Positive indicators | Upload attempted? | Verification |
|---|---|---|---|
| `file-upload` | Visible `input[type=file]`, or a visible resume-upload/attach button | Yes — existing PDF-preferred/DOCX fallback, never LaTeX | `verified` only when the upload succeeds; otherwise `failed` (blocker) |
| `profile-resume` | Visible form/modal text such as “your resume”, “resume on file”, “existing/attached resume”, optionally with a resume filename (`*.pdf`/`*.docx`) | **No** — never attempts a nonexistent upload, never claims one happened (`uploaded=false`) | `verified` only if an exposed filename matches the intended locally selected resume (basename, case-insensitive); phrase-without-filename = `unverified`; different filename = `mismatch`. Non-verified blocks submission (`pending_manual`) |
| `unknown` | No file input, no upload button, no profile-resume indicator in the exposed DOM | No | `unverified` — submission blocked with an explicit reason |

Unknown `formOpen=external` flows also record `source: unknown, verification: unverified`.

## Recorded fields

Every preparation report (`answers.report` in the application record, exposed
via `/api/applications` and rendered in the dashboard application history)
records:

```json
{
  "resumeSelection": {
    "source": "file-upload | profile-resume | unknown",
    "verification": "verified | unverified | mismatch | failed",
    "intendedResumePath": "...", "intendedResumeName": "...",
    "profileResumeName": "... | null",
    "evidence": ["visible text lines that matched"],
    "uploaded": true/false, "usedPath": "... | null"
  },
  "resumeSource": "...", "resumeVerification": "..."
}
```

`resumeUpload.uploaded` stays truthful: it is `true` only after an actual
file-input/file-chooser attachment. Profile flows record `uploaded=false`
even when verified. Submission remains gated by the existing unconditional
human confirmation, assisted-mode/`autoSubmit` checks, and `canSubmit`.

## Limitation (live job #61, SalesDuo)

The live SalesDuo modal exposed one optional question plus a
“Send application” button, with **no resume text, filename, or file input
anywhere in the DOM** (verified in the debug snapshot). That flow therefore
classifies as `unknown` and blocks for manual review. This is intentional:
the automation must not assume a profile resume exists, nor that it matches
the locally selected resume. A human reviewer can inspect the Wellfound
profile/application UI in the browser session and submit manually if the
profile resume is acceptable.

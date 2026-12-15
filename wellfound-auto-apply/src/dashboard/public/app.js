async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  return await res.json();
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function _fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function relTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}

function scoreClass(score) {
  if (score >= 75) return 'good';
  if (score >= 55) return 'mid';
  return 'bad';
}

function statusClass(status) {
  return String(status || '').toLowerCase().replace(/[^a-z_]/g, '');
}

function shortReason(job) {
  const reasons = Array.isArray(job.reasons) ? job.reasons : [];
  // Skip the "Score X/100" first entry, show the next meaningful ones
  const meaningful = reasons.filter(r => !r.startsWith('Score '));
  if (!meaningful.length) return '—';
  return meaningful.slice(0, 2).join(' · ');
}

function renderStats(stats) {
  document.getElementById('stat-total').textContent = stats.total_jobs ?? 0;
  document.getElementById('stat-matching').textContent = stats.matching_jobs ?? 0;
  document.getElementById('stat-submitted').textContent = stats.submitted ?? 0;
  document.getElementById('stat-pending').textContent = stats.pending ?? 0;
  document.getElementById('stat-rejected').textContent = stats.rejected ?? 0;
  document.getElementById('stat-today').textContent = stats.submitted_today ?? 0;
}

function renderJobs(jobs) {
  const tbody = document.getElementById('jobs-body');
  if (!jobs.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty">No jobs found. Run <code>npm run discover</code> then <code>npm run match</code>.</td></tr>';
    return;
  }
  tbody.innerHTML = jobs.map((job) => {
    const score = job.score == null ? null : Number(job.score);
    const scoreHtml = score == null
      ? '<span class="badge neutral">—</span>'
      : `<span class="badge score ${scoreClass(score)}">${score}</span>`;
    const status = job.application_status || (job.eligible === 1 ? 'eligible' : job.eligible === 0 ? 'not_eligible' : 'new');
    const statusLabel = status.replace(/_/g, ' ');
    const _reason = shortReason(job);
    const location = [job.location, job.remote_type].filter(Boolean).join(' · ') || '—';
    const tags = (job.tags || []).slice(0, 3);
    const tagsHtml = tags.length ? `<div class="tags">${tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : '';
    const verdict = job.artifact_fit_verdict ? ` [${esc(job.artifact_fit_verdict)}]` : '';
    const hashAssoc = job.artifact_jd_hash ? (job.artifact_jd_matches_current ? 'JD hash matches' : 'JD hash STALE') : 'no artifact JD hash';
    const artifactTitle = `JD hash: ${job.artifact_jd_hash || '—'} | ${hashAssoc}${job.artifact_selection_reason ? ` | ${job.artifact_selection_reason}` : ''}${(job.artifact_fit_reasons || []).length ? ` | ${(job.artifact_fit_reasons || []).join(' ')}` : ''}`;
    const artifact = job.artifact_source_type || job.artifact_fit_verdict ? `${job.artifact_source_type === 'reused_existing' ? 'Reused' : 'Generated'}${verdict}: ${esc(job.artifact_selected_resume_name || job.artifact_selected_resume_path || '—')}` : '—';
    const blockReason = job.application_error ? String(job.application_error).slice(0, 90) : '';
    const artifactStatus = job.artifact_status ? `${job.artifact_status} (${job.artifact_selected_resume_format || 'n/a'})${job.artifact_fit_verdict ? ` / ${esc(job.artifact_fit_verdict)}` : ''}` : (blockReason ? esc(blockReason) : '—');
    return `
      <tr>
        <td>${scoreHtml}</td>
        <td>
          <div class="job-title">${esc(job.title || 'Untitled role')}</div>
          ${tagsHtml}
        </td>
        <td class="company">${esc(job.company_name || '—')}</td>
        <td class="muted small">${esc(location)}</td>
        <td><span class="badge status ${statusClass(status)}">${esc(statusLabel)}${job.artifact_fit_verdict ? ` · ${esc(job.artifact_fit_verdict)}` : ''}</span>${blockReason ? `<div class="muted small" title="${esc(job.application_error || '')}">${esc(blockReason)}</div>` : ''}</td>
        <td class="muted small" title="${esc(artifactTitle)}">${artifact}</td>
        <td class="muted small" title="${esc(artifactTitle)}">${artifactStatus}</td>
        <td>${job.url ? `<a class="link" href="${esc(job.url)}" target="_blank" rel="noreferrer noopener">Open ↗</a>` : '<span class="muted">—</span>'}</td>
      </tr>
    `;
  }).join('');
}

function renderApplications(apps) {
  const tbody = document.getElementById('apps-body');
  if (!apps.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty">No application records yet.</td></tr>';
    return;
  }
  tbody.innerHTML = apps.map((app) => {
    const status = app.status || 'unknown';
    const statusLabel = status.replace(/_/g, ' ');
    const _score = app.score == null ? '—' : app.score;
    const resume = app.artifact_selected_resume_name || (app.resume_path ? app.resume_path.split(/[\\/]/).pop() : '—');
    const mode = app.artifact_source_type ? (app.artifact_source_type === 'reused_existing' ? 'Reused' : 'Generated') : (app.artifact_fit_verdict ? `Verdict ${app.artifact_fit_verdict}` : '—');
    const err = app.error ? String(app.error).slice(0, 120) : '';
    const fitReasons = (app.artifact_fit_reasons || []).slice(0, 2).join(' ');
    const resumeReport = (app.answers && app.answers.report) || {};
    const resumeSource = resumeReport.resumeSource || resumeReport.resumeSelection?.source || null;
    const resumeVerification = resumeReport.resumeVerification || resumeReport.resumeSelection?.verification || null;
    const resumeMeta = resumeSource ? `${resumeSource}${resumeVerification ? ` · ${resumeVerification}` : ''}${resumeReport.resumeSelection?.uploaded ? ' · uploaded' : ''}${resumeReport.resumeSelection?.profileResumeName ? ` · profile: ${resumeReport.resumeSelection.profileResumeName}` : ''}` : '';
    return `
      <tr>
        <td class="muted small">${esc(relTime(app.updated_at))}</td>
        <td><div class="job-title">${esc(app.title || 'Untitled role')}</div></td>
        <td class="company">${esc(app.company_name || '—')}</td>
        <td><span class="badge status ${statusClass(status)}">${esc(statusLabel)}</span>${app.artifact_fit_verdict ? ` <span class="badge neutral">${esc(app.artifact_fit_verdict)}</span>` : ''}</td>
        <td class="muted small">${esc(mode)}</td>
        <td class="muted small" title="${esc(app.artifact_selection_reason || app.error || app.resume_path || '')}">${esc(resume)}${resumeMeta ? `<div class="muted small">${esc(resumeMeta)}</div>` : ''}${err ? `<div class="muted small">${esc(err)}</div>` : ''}${fitReasons ? `<div class="muted small">${esc(fitReasons)}</div>` : ''}</td>
      </tr>
    `;
  }).join('');
}

function renderEvents(events) {
  const el = document.getElementById('events-list');
  if (!events.length) {
    el.innerHTML = '<div class="empty">No events yet.</div>';
    return;
  }
  el.innerHTML = events.slice(0, 50).map((ev) => {
    const label = [ev.company_name, ev.title].filter(Boolean).join(' — ');
    return `
      <div class="event">
        <div class="event-top">
          <span class="badge status ${statusClass(ev.event_type)}">${esc((ev.event_type || 'event').replace(/_/g, ' '))}</span>
          <span class="muted small">${esc(relTime(ev.created_at))}</span>
        </div>
        <div class="event-msg">${esc(ev.message || '')}</div>
        ${label ? `<div class="muted small">${esc(label)}</div>` : ''}
      </div>
    `;
  }).join('');
}

function renderArtifacts(artifacts) {
  const tbody = document.getElementById('artifacts-body');
  if (!tbody) return;
  if (!artifacts.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty">No resume artifacts yet. Run <code>node src/index.js generate-resume --job-id &lt;id&gt;</code>.</td></tr>';
    return;
  }
  tbody.innerHTML = artifacts.map((a) => {
    const files = (a.available_files || []).map((f) => `${f.type}:${String(f.path || '').split(/[\\/]/).pop()}`).join(', ');
    const selected = a.selected_resume_path ? `${a.selected_resume_path.split(/[\\/]/).pop()} (${a.selected_resume_format || '?'})` : '—';
    const source = a.source_type === 'reused_existing' ? 'Reused' : (a.source_type === 'generated' ? 'Generated' : (a.source_type || '—'));
    const verdict = a.fit_verdict || '—';
    const fitReasons = (a.fit_reasons || []).slice(0, 2).join(' ');
    const reason = a.selection_reason || a.error || '';
    return `
      <tr>
        <td class="muted small">${esc(relTime(a.updated_at))}</td>
        <td><div class="job-title">${esc(a.title || 'Untitled')}</div><div class="muted small">${esc(a.company_name || '')}</div></td>
        <td><span class="badge status ${statusClass(a.status)}">${esc((a.status || '').replace(/_/g,' '))}</span></td>
        <td class="muted small">${esc(source)}</td>
        <td class="muted small" title="${esc(fitReasons)}">${esc(verdict)}${fitReasons ? `<div class="muted small">${esc(fitReasons)}</div>` : ''}</td>
        <td class="muted small" title="${esc(reason)}">${esc(selected)}</td>
        <td class="muted small" title="${esc(files)}">${esc(files || '—')}</td>
        <td class="muted small" title="${esc(`JD hash: ${a.jd_hash || '—'}${a.output_dir ? ` | ${a.output_dir}` : ''}${a.source_resume_path ? ` | ${a.source_resume_path}` : ''}`)}">${esc((a.output_dir || a.source_resume_path || '—').split(/[\\/]/).slice(-2).join('/'))}</td>
      </tr>`;
  }).join('');
}

async function refresh() {
  const btn = document.getElementById('refresh-btn');
  btn.disabled = true;
  btn.textContent = 'Refreshing…';
  document.getElementById('status-pill').textContent = 'Refreshing…';
  try {
    const eligibleOnly = document.getElementById('eligible-only').checked;
    const [statsRes, jobsRes, appsRes, eventsRes, artifactsRes] = await Promise.all([
      fetchJson('/api/stats'),
      fetchJson(`/api/jobs?limit=200&eligible=${eligibleOnly ? '1' : '0'}`),
      fetchJson('/api/applications?limit=100'),
      fetchJson('/api/events?limit=100'),
      fetchJson('/api/artifacts?limit=100')
    ]);
    renderStats(statsRes.stats || {});
    renderJobs(jobsRes.jobs || []);
    renderApplications(appsRes.applications || []);
    renderEvents(eventsRes.events || []);
    renderArtifacts(artifactsRes.artifacts || []);
    document.getElementById('status-pill').textContent = 'Live';
    document.getElementById('last-refresh').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    console.error(err);
    document.getElementById('status-pill').textContent = 'Error';
    document.getElementById('last-refresh').textContent = `Error: ${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
}

document.getElementById('refresh-btn').addEventListener('click', refresh);
document.getElementById('eligible-only').addEventListener('change', refresh);
refresh();
setInterval(refresh, 15000);

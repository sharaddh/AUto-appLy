export function generateTemplateCoverLetter(profile, job) {
  const name = profile.name || 'Candidate';
  const company = job.company || 'your team';
  const title = job.title || 'this role';
  const skills = (profile.skills || []).slice(0, 6).join(', ');
  const project = (profile.projects || [])[0];
  const projectLine = project
    ? `Recently, I worked on ${project.name}${project.description ? `, where ${project.description.replace(/\.$/, '')}` : ''}.`
    : `I have been building hands-on projects using ${skills || 'modern web technologies'}.`;
  const locationLine = job.location ? `I noticed the role is based in ${job.location}${job.remoteType ? ` (${job.remoteType})` : ''}. ` : '';

  return [
    `Dear Hiring Team at ${company},`,
    '',
    `I am applying for the ${title} position. ${locationLine}I am an entry-level software engineer with hands-on experience in ${skills || 'software development'} and a strong interest in building useful products in fast-moving teams.`,
    '',
    `${projectLine} This experience helped me strengthen my fundamentals in problem-solving, writing clean code, and learning quickly from feedback.`,
    '',
    `I am particularly interested in ${company} because the role aligns well with my skills and my goal of growing as a software engineer. I would value the opportunity to contribute, learn from the team, and take ownership of real product work.`,
    '',
    'Thank you for your time and consideration.',
    '',
    'Sincerely,',
    name,
    [profile.email, profile.phone, profile.links?.linkedin || profile.links?.github || profile.links?.portfolio].filter(Boolean).join(' | ')
  ].join('\n');
}

export async function generateCoverLetter({ profile, job, config, logger = null }) {
  // Keep the implementation deterministic and honest by default.
  // Optional LLM hook is isolated and can be enabled later.
  const llm = config.llm || {};
  if (llm.enabled && llm.provider === 'openai_compatible') {
    try {
      const { generateWithOpenAICompatible } = await import('./llm.js');
      const text = await generateWithOpenAICompatible({ profile, job, config });
      if (text && text.trim()) return { text: text.trim(), provider: 'llm' };
    } catch (err) {
      // Fall through to template. Do not fail the whole run because of LLM.
      if (logger?.warn) logger.warn('LLM cover letter generation failed; using template.', { error: err.message });
    }
  }
  return { text: generateTemplateCoverLetter(profile, job), provider: 'template' };
}

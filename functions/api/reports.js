import { readSession } from '../_lib/auth.js';
import { json, readJson, requireSameOrigin } from '../_lib/http.js';
import { normalizeSavedReport } from '../_lib/reportValidation.js';

async function authenticatedUser(request, env) {
  try {
    return { user: await readSession(request, env, env.DB) };
  } catch (error) {
    return { response: json({ error: error.message }, 500) };
  }
}

export async function onRequestGet({ request, env }) {
  const auth = await authenticatedUser(request, env);
  if (auth.response) return auth.response;
  if (!auth.user) return json({ error: 'Sign in to view saved scans.' }, 401);

  const { results } = await env.DB.prepare(
    `SELECT id, project_name, score, grade, category, summary, recommendations, created_at
     FROM saved_reports WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
  ).bind(auth.user.id).all();
  return json({
    reports: results.map((row) => ({
      id: row.id,
      projectName: row.project_name,
      score: row.score,
      grade: row.grade,
      category: row.category,
      summary: row.summary,
      recommendations: JSON.parse(row.recommendations),
      createdAt: row.created_at,
    })),
  });
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const auth = await authenticatedUser(request, env);
  if (auth.response) return auth.response;
  if (!auth.user) return json({ error: 'Sign in to save a scan.' }, 401);

  let report;
  try {
    report = normalizeSavedReport(await readJson(request));
  } catch (error) {
    return json({ error: error.message }, error instanceof RangeError ? 413 : 400);
  }

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO saved_reports
     (id, user_id, project_name, score, grade, category, summary, recommendations, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      auth.user.id,
      report.projectName,
      report.score,
      report.grade,
      report.category,
      report.summary,
      JSON.stringify(report.recommendations),
      createdAt,
    )
    .run();

  return json({ id, createdAt }, 201);
}

function requiredText(value, label, maxLength) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new TypeError(`${label} must be a non-empty string of at most ${maxLength} characters.`);
  }
  return value.trim();
}

export function normalizeSavedReport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('A scan summary is required.');
  }
  if (!Number.isInteger(input.score) || input.score < 0 || input.score > 100) {
    throw new TypeError('Score must be a whole number from 0 to 100.');
  }
  if (!Array.isArray(input.recommendations) || input.recommendations.length > 5) {
    throw new TypeError('Provide no more than five recommendations.');
  }

  return {
    projectName: requiredText(input.projectName, 'Project name', 100),
    score: input.score,
    grade: requiredText(input.grade, 'Grade', 40),
    category: requiredText(input.category, 'Category', 80),
    summary: requiredText(input.summary, 'Summary', 250),
    recommendations: input.recommendations.map((item) => requiredText(item, 'Recommendation', 180)),
  };
}

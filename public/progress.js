export function applyLessonCompletion(completed, lessonId, complete) {
  const nextComplete = Boolean(complete);
  const isComplete = Boolean(completed[lessonId]);
  if (isComplete === nextComplete) return false;

  if (nextComplete) completed[lessonId] = true;
  else delete completed[lessonId];

  return true;
}

// Sums course video time: finished lessons count in full, unfinished ones by their saved position.
export function summarizeCourseTime(lessons, { completed, positions, durationOf }) {
  let total = 0;
  let watched = 0;
  let unknown = 0;
  for (const lesson of lessons) {
    if (!lesson.video) continue;
    const duration = Number(durationOf(lesson));
    if (!Number.isFinite(duration) || duration <= 0) {
      unknown += 1;
      continue;
    }
    total += duration;
    if (completed[lesson.id]) {
      watched += duration;
    } else {
      const position = Number(positions[lesson.id]);
      if (Number.isFinite(position) && position > 0) watched += Math.min(position, duration);
    }
  }
  return { total, watched, remaining: Math.max(0, total - watched), unknown };
}

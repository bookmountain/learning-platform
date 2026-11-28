import assert from "node:assert/strict";
import test from "node:test";

import { applyLessonCompletion, summarizeCourseTime } from "../public/progress.js";
import { formatDuration, formatTime } from "../public/time.js";

test("formatTime renders transcript-style timestamps", () => {
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(65.9), "1:05");
  assert.equal(formatTime(3661), "1:01:01");
});

test("formatDuration hides missing durations and formats known durations", () => {
  assert.equal(formatDuration(null), "");
  assert.equal(formatDuration(Number.NaN), "");
  assert.equal(formatDuration(0), "");
  assert.equal(formatDuration(185), "3:05");
});

test("applyLessonCompletion only mutates when the completion state changes", () => {
  const completed = { lessonA: true };

  assert.equal(applyLessonCompletion(completed, "lessonA", true), false);
  assert.deepEqual(completed, { lessonA: true });

  assert.equal(applyLessonCompletion(completed, "lessonB", true), true);
  assert.deepEqual(completed, { lessonA: true, lessonB: true });

  assert.equal(applyLessonCompletion(completed, "lessonB", false), true);
  assert.deepEqual(completed, { lessonA: true });
});

test("summarizeCourseTime counts completed lessons fully and others by position", () => {
  const lessons = [
    { id: "a", video: {} },
    { id: "b", video: {} },
    { id: "c", video: {} },
    { id: "d", video: {} },
    { id: "doc" },
  ];
  const durations = { a: 600, b: 300, c: 1200 };
  const summary = summarizeCourseTime(lessons, {
    completed: { a: true, doc: true },
    positions: { b: 120, c: 5000 },
    durationOf: (lesson) => durations[lesson.id],
  });
  assert.deepEqual(summary, { total: 2100, watched: 600 + 120 + 1200, remaining: 180, unknown: 1 });
});

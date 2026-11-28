import { createFileViewer, isViewableResource } from "./file-viewer.js";
import { applyLessonCompletion, summarizeCourseTime } from "./progress.js";
import { formatDuration, formatTime } from "./time.js";

const legacyProgressKey = "learning-platform-progress-v2";
const layoutKey = "learning-platform-layout-v1";
const themeKey = "learning-platform-theme-v1";
const seekStepSeconds = 5;
const spaceBoostDelayMs = 1000;
const spaceBoostRate = 2;
const durationProbeConcurrency = 2;
const durationProbeDelayMs = 80;
const durationProbeTimeoutMs = 12000;
const temporaryRateChanges = new WeakMap();
const wideLayoutQuery = window.matchMedia("(min-width: 981px)");
const state = {
  library: null,
  activeItem: null,
  lessons: [],
  currentId: null,
  progress: defaultProgress(),
  progressKey: null,
  progressUser: null,
  theme: initialTheme(),
  wideVideo: localStorage.getItem(layoutKey) === "wide-video",
  transcript: [],
  activeCueIndex: -1,
  saveTimer: null,
  serverSaveTimer: null,
  serverSaveInFlight: false,
  serverSavePending: false,
  lastSavedAt: 0,
  autoPlayCurrentVideo: false,
  advanceTimer: null,
  advanceRemaining: 0,
  playbackBoost: null,
  spacePress: null,
  durationProbeQueue: [],
  durationProbeQueued: new Set(),
  durationProbeActive: 0,
  tutorialRenderVersion: 0,
  tutorialScrollSaveTimer: null,
  tutorialScrollRestoring: false,
  progressTimeFrame: null,
};

const els = {
  courseMenu: document.querySelector("#courseMenu"),
  tutorialMenu: document.querySelector("#tutorialMenu"),
  courseLibraryList: document.querySelector("#courseLibraryList"),
  tutorialLibraryList: document.querySelector("#tutorialLibraryList"),
  activeType: document.querySelector("#activeType"),
  activeTitle: document.querySelector("#activeTitle"),
  allResources: document.querySelector("#allResources"),
  courseMain: document.querySelector("#courseMain"),
  tutorialMain: document.querySelector("#tutorialMain"),
  tutorialMeta: document.querySelector("#tutorialMeta"),
  tutorialTitle: document.querySelector("#tutorialTitle"),
  tutorialContent: document.querySelector("#tutorialContent"),
  tutorialPrev: document.querySelector("#tutorialPrev"),
  tutorialNext: document.querySelector("#tutorialNext"),
  tutorialComplete: document.querySelector("#tutorialComplete"),
  sectionList: document.querySelector("#sectionList"),
  courseSearch: document.querySelector("#courseSearch"),
  wideSectionList: document.querySelector("#wideSectionList"),
  playlistCount: document.querySelector("#playlistCount"),
  overallPercent: document.querySelector("#overallPercent"),
  overallCount: document.querySelector("#overallCount"),
  overallBar: document.querySelector("#overallBar"),
  overallTime: document.querySelector("#overallTime"),
  viewer: document.querySelector("#viewer"),
  playbackControls: document.querySelector("#playbackControls"),
  playbackRate: document.querySelector("#playbackRate"),
  lessonMeta: document.querySelector("#lessonMeta"),
  lessonTitle: document.querySelector("#lessonTitle"),
  prevLesson: document.querySelector("#prevLesson"),
  wideMode: document.querySelector("#wideMode"),
  fullscreenButton: document.querySelector("#fullscreenButton"),
  topbar: document.querySelector(".topbar"),
  nextLesson: document.querySelector("#nextLesson"),
  markComplete: document.querySelector("#markComplete"),
  resourceStrip: document.querySelector("#resourceStrip"),
  supportTitle: document.querySelector("#supportTitle"),
  transcriptList: document.querySelector("#transcriptList"),
  transcriptSearch: document.querySelector("#transcriptSearch"),
  themeToggle: document.querySelector("#themeToggle"),
  logoutButton: document.querySelector("#logoutButton"),
};

const fileViewer = createFileViewer(
  {
    filePanel: document.querySelector("#filePanel"),
    fileTabs: document.querySelector("#fileTabs"),
    fileDownload: document.querySelector("#fileDownload"),
    fileClose: document.querySelector("#fileClose"),
    fileTree: document.querySelector("#fileTree"),
    filePath: document.querySelector("#filePath"),
    fileCopy: document.querySelector("#fileCopy"),
    fileMessage: document.querySelector("#fileMessage"),
    fileCode: document.querySelector("#fileCode"),
    fileImage: document.querySelector("#fileImage"),
  },
  { encodePath }
);

applyTheme(state.theme);
trackTopbarHeight();
init();

function trackTopbarHeight() {
  const update = () =>
    document.documentElement.style.setProperty("--topbar-height", `${Math.ceil(els.topbar.getBoundingClientRect().height)}px`);
  update();
  if ("ResizeObserver" in window) new ResizeObserver(update).observe(els.topbar);
  else window.addEventListener("resize", update);
}

async function init() {
  try {
    const { user, canMigrateLegacyProgress } = await fetchJson("/auth/status");
    state.progressUser = encodeURIComponent(user);
    state.progressKey = `${legacyProgressKey}:${state.progressUser}`;
    state.progress = await loadProgress({ migrateLegacy: canMigrateLegacyProgress });
    state.library = await fetchJson("/api/library");
    bindEvents();
    renderLibrary();
    if (!state.library.items.length) {
      renderEmptyLibrary();
      return;
    }
    const rememberedItem =
      state.library.items.find((item) => item.id === state.progress.lastItemId) || state.library.items[0];
    selectItem(rememberedItem?.id);
  } catch (error) {
    if (error.status === 401 || error.status === 409) {
      window.location.href = "/login";
      return;
    }
    console.error(error);
    els.viewer.className = "viewer error";
    els.viewer.textContent = "The library could not be loaded.";
  }
}

function bindEvents() {
  els.courseSearch.addEventListener("input", renderSidebar);
  els.transcriptSearch.addEventListener("input", renderTranscript);
  els.prevLesson.addEventListener("click", () => moveLesson(-1, { autoplay: true }));
  els.nextLesson.addEventListener("click", () => moveLesson(1, { autoplay: true }));
  els.wideMode.addEventListener("click", () => setWideVideo(!state.wideVideo));
  wideLayoutQuery.addEventListener("change", () => applyWideVideo());
  els.fullscreenButton.addEventListener("click", () => enterVideoFullscreen());
  els.playbackRate.addEventListener("change", () => setPersistentPlaybackRate(els.playbackRate.value));
  els.themeToggle.addEventListener("click", () => toggleTheme());
  els.tutorialPrev.addEventListener("click", () => moveLesson(-1));
  els.tutorialNext.addEventListener("click", () => moveLesson(1));
  els.tutorialComplete.addEventListener("click", () => {
    const lesson = currentLesson();
    if (!lesson) return;
    setComplete(lesson.id, !state.progress.completed[lesson.id]);
  });
  els.markComplete.addEventListener("click", () => {
    const lesson = currentLesson();
    if (!lesson) return;
    setComplete(lesson.id, !state.progress.completed[lesson.id]);
  });
  els.logoutButton.addEventListener("click", async () => {
    await fetch("/auth/logout", { method: "POST" });
    window.location.href = "/login";
  });
  for (const menu of [els.courseMenu, els.tutorialMenu]) {
    menu.addEventListener("toggle", () => {
      if (!menu.open) return;
      for (const otherMenu of [els.courseMenu, els.tutorialMenu]) {
        if (otherMenu !== menu) otherMenu.open = false;
      }
    });
  }
  document.addEventListener("click", (event) => {
    if (![els.courseMenu, els.tutorialMenu].some((menu) => menu.contains(event.target))) closeCategoryMenus();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeCategoryMenus();
  });
  document.addEventListener("keydown", handleMediaShortcutKeydown, true);
  document.addEventListener("keyup", handleMediaShortcutKeyup, true);
  els.tutorialMain.addEventListener("scroll", handleTutorialScroll, { passive: true });
  window.addEventListener("scroll", handleTutorialScroll, { passive: true });
  window.addEventListener("pagehide", flushProgressForPageExit);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) window.location.reload();
  });
}

function selectItem(itemId, preferredLessonId = null) {
  rememberCurrentTutorialScroll();
  const item = state.library.items.find((candidate) => candidate.id === itemId);
  if (!item) return;

  state.activeItem = item;
  state.progress.lastItemId = item.id;
  state.lessons = item.sections.flatMap((section) =>
    section.lectures.map((lesson) => ({ ...lesson, section, item }))
  );

  const preferred = state.lessons.find((lesson) => lesson.id === preferredLessonId);
  const progressLesson = preferred || progressTargetLesson();

  renderLibrary();
  renderItemHeader();
  renderProgress();
  renderSidebar();
  selectLesson(progressLesson?.id, { scrollFromTop: true });
  queueVideoDurationsForLessons(state.lessons, { skipLessonId: progressLesson?.id });
}

function selectLesson(lessonId, options = {}) {
  if (!lessonId) return;
  const lesson = state.lessons.find((candidate) => candidate.id === lessonId);
  if (!lesson) return;

  rememberCurrentTutorialScroll();
  stopAdvanceCountdown();
  state.autoPlayCurrentVideo = Boolean(options.autoplay && lesson.video);
  state.currentId = lesson.id;
  state.progress.lastLessonId = lesson.id;
  state.progress.lastLessonByItem[lesson.item.id] = lesson.id;
  saveProgress();

  renderLesson(lesson);
  renderSidebar();
  scrollActiveLessonIntoPlaylists({ fromTop: Boolean(options.scrollFromTop) });
  renderProgress();
}

function renderLibrary() {
  const openFolders = new Set(
    [...els.courseLibraryList.querySelectorAll(".library-folder[open]")].map((folder) => folder.dataset.folder)
  );
  els.courseLibraryList.innerHTML = "";
  els.tutorialLibraryList.innerHTML = "";
  const courseFolders = new Map();
  let courseCount = 0;
  let tutorialCount = 0;

  for (const item of state.library.items) {
    const button = document.createElement("button");
    const isActive = state.activeItem?.id === item.id;
    button.type = "button";
    button.className = ["library-option", isActive ? "is-active" : ""].filter(Boolean).join(" ");
    button.innerHTML = `
      <strong>${escapeHtml(item.title)}</strong>
      <small>${item.counts.lessons} lessons${item.counts.videos ? ` / ${item.counts.videos} videos` : ""}</small>
    `;
    button.addEventListener("click", () => {
      selectItem(item.id);
      closeCategoryMenus();
    });

    if (item.type === "tutorial") {
      tutorialCount += 1;
      els.tutorialLibraryList.append(button);
    } else {
      courseCount += 1;
      const folderName = item.path.startsWith("neetcode/") ? "NeetCode" :
        /^Udemy\b/i.test(item.folder) ? "Udemy" : "Other courses";
      if (!courseFolders.has(folderName)) {
        const folder = document.createElement("details");
        folder.className = "library-folder";
        folder.dataset.folder = folderName;
        folder.open = openFolders.has(folderName);
        const summary = document.createElement("summary");
        const label = document.createElement("span");
        label.textContent = folderName;
        const count = document.createElement("small");
        const children = document.createElement("div");
        children.className = "library-folder-items";
        summary.append(label, count);
        folder.append(summary, children);
        els.courseLibraryList.append(folder);
        courseFolders.set(folderName, { folder, children, count });
      }
      const group = courseFolders.get(folderName);
      group.children.append(button);
      group.count.textContent = String(group.children.childElementCount);
      group.folder.classList.toggle("is-active", Boolean(group.children.querySelector(".is-active")));
    }
  }

  els.courseMenu.hidden = courseCount === 0;
  els.tutorialMenu.hidden = tutorialCount === 0;
  els.courseMenu.classList.toggle("is-active", state.activeItem?.type !== "tutorial");
  els.tutorialMenu.classList.toggle("is-active", state.activeItem?.type === "tutorial");
}

function renderEmptyLibrary() {
  state.activeItem = null;
  state.lessons = [];
  state.currentId = null;
  document.body.classList.remove("tutorial-mode", "wide-video-mode", "video-lesson-mode", "document-lesson-mode");
  document.body.classList.add("course-mode");
  els.courseMain.hidden = false;
  els.tutorialMain.hidden = true;
  els.activeType.textContent = "No materials";
  els.activeTitle.textContent = "Nothing found";
  els.allResources.hidden = true;
  els.overallPercent.textContent = "0%";
  els.overallCount.textContent = "No lessons scanned";
  els.overallBar.style.width = "0%";
  els.overallTime.hidden = true;
  els.sectionList.innerHTML = `<p class="empty-state">No courses or tutorials were found in the mounted resources folder.</p>`;
  els.viewer.className = "viewer error";
  els.viewer.innerHTML = `<p>No learning materials found.</p>`;
  els.lessonMeta.textContent = "Ready";
  els.lessonTitle.textContent = "No lesson selected";
  els.resourceStrip.hidden = true;
  fileViewer.hide();
  els.transcriptList.innerHTML = `<p class="empty-state">Mount a folder containing courses/, neetcode/, or tutorials/ into /app/resources.</p>`;
  els.playlistCount.textContent = "0 lessons";
  els.wideSectionList.innerHTML = "";
}

function closeCategoryMenus() {
  els.courseMenu.open = false;
  els.tutorialMenu.open = false;
}

function initialTheme() {
  try {
    const stored = localStorage.getItem(themeKey);
    if (stored === "dark" || stored === "light") return stored;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

function toggleTheme() {
  applyTheme(state.theme === "dark" ? "light" : "dark", { persist: true });
}

function applyTheme(theme, options = {}) {
  state.theme = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.style.colorScheme = state.theme;
  if (options.persist) {
    try {
      localStorage.setItem(themeKey, state.theme);
    } catch {
      // The visual theme still changes even if storage is unavailable.
    }
  }
  updateThemeToggle();
  applyArticleFrameTheme(els.viewer?.querySelector(".article-frame"));
}

function updateThemeToggle() {
  if (!els.themeToggle) return;
  const isDark = state.theme === "dark";
  els.themeToggle.setAttribute("aria-pressed", String(isDark));
  const label = isDark ? "Switch to light theme" : "Switch to dark theme";
  els.themeToggle.setAttribute("aria-label", label);
  els.themeToggle.title = label;
}

function renderItemHeader() {
  const item = state.activeItem;
  document.body.classList.toggle("tutorial-mode", item.type === "tutorial");
  document.body.classList.toggle("course-mode", item.type !== "tutorial");
  els.courseMain.hidden = item.type === "tutorial";
  els.tutorialMain.hidden = item.type !== "tutorial";
  applyWideVideo();
  els.activeType.textContent = item.type === "tutorial" ? "Text tutorial" : "Video course";
  els.activeTitle.textContent = item.title;
  els.allResources.hidden = !item.allResourcesUrl;
  if (item.allResourcesUrl) els.allResources.href = item.allResourcesUrl;
  els.courseSearch.value = "";
}

function setWideVideo(enabled) {
  state.wideVideo = enabled;
  localStorage.setItem(layoutKey, enabled ? "wide-video" : "standard");
  applyWideVideo();
}

function applyWideVideo() {
  // Wide view only re-arranges the desktop two-column layout; small screens are already single-column.
  const activeForCourse = state.wideVideo && wideLayoutQuery.matches && state.activeItem?.type !== "tutorial";
  document.body.classList.toggle("wide-video-mode", activeForCourse);
  els.wideMode.textContent = activeForCourse ? "Standard view" : "Wide view";
  els.wideMode.setAttribute("aria-pressed", String(activeForCourse));
  els.wideMode.title = activeForCourse ? "Restore the sidebar layout" : "Hide the sidebar and widen the video";
  if (activeForCourse) scrollActiveLessonIntoPlaylists();
}

function renderProgress() {
  const completed = state.lessons.filter((lesson) => state.progress.completed[lesson.id]).length;
  const total = state.lessons.length || 1;
  const percent = Math.round((completed / total) * 100);
  els.overallPercent.textContent = `${percent}%`;
  els.overallCount.textContent = `${completed} of ${state.lessons.length} lessons complete`;
  els.overallBar.style.width = `${percent}%`;
  renderProgressTime();
}

function renderProgressTime() {
  state.progressTimeFrame = null;
  const time = summarizeCourseTime(state.lessons, {
    completed: state.progress.completed,
    positions: state.progress.positions,
    durationOf: lessonDuration,
  });
  els.overallTime.hidden = !time.total;
  if (!time.total) return;
  els.overallTime.textContent = `${formatTime(time.watched)} / ${formatTime(time.total)}`;
  els.overallTime.title = `${formatTime(time.remaining)} left`;
}

// Durations and playback positions change often (probes, timeupdate); batch redraws per frame.
function scheduleProgressTimeRender() {
  if (state.progressTimeFrame) return;
  state.progressTimeFrame = window.requestAnimationFrame(renderProgressTime);
}

function renderSidebar() {
  const query = els.courseSearch.value.trim().toLowerCase();
  renderSectionList(els.sectionList, { query, showResources: true });
  renderWidePlaylist();
}

function renderWidePlaylist() {
  els.playlistCount.textContent = `${state.lessons.length} lesson${state.lessons.length === 1 ? "" : "s"}`;
  renderSectionList(els.wideSectionList, { query: "", showResources: false, scrollToViewer: true });
}

function renderSectionList(container, options = {}) {
  const { query = "", showResources = true, scrollToViewer = false } = options;
  container.innerHTML = "";

  for (const section of state.activeItem.sections) {
    const matchingLessons = section.lectures.filter((lesson) => lessonMatches(lesson, section, query));
    const sectionMatches = !query || section.title.toLowerCase().includes(query);
    if (query && !matchingLessons.length && !sectionMatches) continue;

    const sectionNode = document.createElement("section");
    sectionNode.className = "section-block";

    const completed = section.lectures.filter((lesson) => state.progress.completed[lesson.id]).length;
    const header = document.createElement("div");
    header.className = "section-header";
    header.innerHTML = `
      <div>
        <span class="section-number">${String(section.index).padStart(2, "0")}</span>
        <h2>${escapeHtml(section.title)}</h2>
      </div>
      <span class="section-progress">${completed}/${section.lectures.length}</span>
    `;
    sectionNode.append(header);

    if (showResources && section.resourceCount > 0 && section.downloadUrl) {
      const resourceRow = document.createElement("div");
      resourceRow.className = "section-resource-row";
      resourceRow.innerHTML = `
        <span>${section.resourceCount} resource${section.resourceCount === 1 ? "" : "s"}</span>
        <a href="${section.downloadUrl}">Download resources</a>
      `;
      sectionNode.append(resourceRow);
    }

    const list = document.createElement("div");
    list.className = "lesson-list";
    const lessonsToRender = query && !sectionMatches ? matchingLessons : section.lectures;
    for (const lesson of lessonsToRender) {
      const durationLabel = lesson.video ? formatDuration(lessonDuration(lesson)) : "";
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.lessonId = lesson.id;
      button.className = [
        "lesson-item",
        lesson.id === state.currentId ? "is-active" : "",
        state.progress.completed[lesson.id] ? "is-complete" : "",
      ]
        .filter(Boolean)
        .join(" ");
      button.innerHTML = `
        <span class="lesson-status" aria-hidden="true"></span>
        <span class="lesson-copy">
          <span class="lesson-name">${String(lesson.number).padStart(3, "0")} ${escapeHtml(lesson.title)}</span>
          <span class="lesson-meta-line">
            <span class="lesson-kind">${lesson.type}${lesson.resourceCount ? ` / ${lesson.resourceCount} resources` : ""}</span>
            <span class="lesson-duration" data-duration-lesson-id="${escapeHtml(lesson.id)}"${
              durationLabel ? "" : " hidden"
            }>${durationLabel}</span>
          </span>
        </span>
      `;
      button.addEventListener("click", () => {
        selectLesson(lesson.id, { autoplay: Boolean(lesson.video) });
        if (scrollToViewer && state.wideVideo) {
          els.courseMain.scrollTo({ top: 0, behavior: "smooth" });
        }
      });
      list.append(button);
    }
    sectionNode.append(list);
    container.append(sectionNode);
  }
}

function scrollActiveLessonIntoPlaylists(options = {}) {
  if (options.fromTop) {
    els.sectionList.scrollTop = 0;
    els.wideSectionList.scrollTop = 0;
  }

  const run = () => {
    scrollActiveLessonInto(els.sectionList);
    scrollActiveLessonInto(els.wideSectionList);
  };

  window.requestAnimationFrame(run);
  window.setTimeout(run, 120);
  window.setTimeout(run, 320);
}

function scrollActiveLessonInto(container) {
  const selector = state.currentId ? `.lesson-item[data-lesson-id="${cssAttributeValue(state.currentId)}"]` : "";
  const active = (selector && container.querySelector(selector)) || container.querySelector(".lesson-item.is-active");
  if (!active || container.scrollHeight <= container.clientHeight) return;

  const activeRect = active.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  const targetTop =
    container.scrollTop + activeRect.top - containerRect.top - (container.clientHeight - activeRect.height) / 2;
  container.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
}

function cssAttributeValue(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function queueVideoDurationsForLessons(lessons, options = {}) {
  for (const lesson of lessons) {
    if (!lesson.video?.mediaUrl || lesson.id === options.skipLessonId) continue;
    if (knownDuration(lesson.id) || state.durationProbeQueued.has(lesson.id)) continue;

    state.durationProbeQueued.add(lesson.id);
    state.durationProbeQueue.push({
      lessonId: lesson.id,
      mediaUrl: lesson.video.mediaUrl,
    });
  }

  runDurationProbeQueue();
}

function runDurationProbeQueue() {
  while (state.durationProbeActive < durationProbeConcurrency && state.durationProbeQueue.length) {
    const task = state.durationProbeQueue.shift();
    state.durationProbeActive += 1;

    loadVideoMetadataDuration(task.mediaUrl)
      .then((duration) => {
        rememberLessonDuration(task.lessonId, duration, { save: "later" });
      })
      .finally(() => {
        state.durationProbeActive -= 1;
        window.setTimeout(runDurationProbeQueue, durationProbeDelayMs);
      });
  }
}

function loadVideoMetadataDuration(mediaUrl) {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    let settled = false;
    let timeout = null;

    const finish = (duration = null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      video.removeEventListener("loadedmetadata", handleMetadata);
      video.removeEventListener("error", handleError);
      video.removeAttribute("src");
      video.load();
      resolve(duration);
    };

    const handleMetadata = () => finish(video.duration);
    const handleError = () => finish(null);

    timeout = window.setTimeout(() => finish(null), durationProbeTimeoutMs);
    video.preload = "metadata";
    video.muted = true;
    video.addEventListener("loadedmetadata", handleMetadata);
    video.addEventListener("error", handleError);
    video.src = mediaUrl;
    video.load();
  });
}

function lessonDuration(lesson) {
  return validDuration(state.progress.durations[lesson.id]) ?? validDuration(lesson.video?.duration);
}

function knownDuration(lessonId) {
  return validDuration(state.progress.durations[lessonId]) !== null;
}

function rememberLessonDuration(lessonId, duration, options = {}) {
  const nextDuration = validDuration(duration);
  if (nextDuration === null) return false;

  const currentDuration = validDuration(state.progress.durations[lessonId]);
  if (currentDuration !== null && Math.abs(currentDuration - nextDuration) < 0.5) return false;

  state.progress.durations[lessonId] = nextDuration;
  updateLessonDurationInRenderedLists(lessonId);
  scheduleProgressTimeRender();

  if (options.save === "now") saveProgress();
  else if (options.save !== false) throttledSave();

  return true;
}

function updateLessonDurationInRenderedLists(lessonId) {
  const lesson = state.lessons.find((candidate) => candidate.id === lessonId);
  if (!lesson?.video) return;

  const label = formatDuration(lessonDuration(lesson));
  const selector = `.lesson-duration[data-duration-lesson-id="${cssAttributeValue(lessonId)}"]`;
  for (const container of [els.sectionList, els.wideSectionList]) {
    for (const node of container.querySelectorAll(selector)) {
      node.textContent = label;
      node.hidden = !label;
    }
  }
}

function validDuration(value) {
  const duration = Number(value);
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function progressTargetLesson() {
  if (!state.lessons.length) return null;

  let latestCompletedIndex = -1;
  state.lessons.forEach((lesson, index) => {
    if (state.progress.completed[lesson.id]) latestCompletedIndex = Math.max(latestCompletedIndex, index);
  });

  if (latestCompletedIndex === -1) return state.lessons[0];

  const nextLesson = state.lessons
    .slice(latestCompletedIndex + 1)
    .find((lesson) => !state.progress.completed[lesson.id]);
  return nextLesson || state.lessons[latestCompletedIndex] || state.lessons[0];
}

function renderLesson(lesson) {
  const isCourseLesson = lesson.item.type !== "tutorial";
  document.body.classList.toggle("video-lesson-mode", isCourseLesson && Boolean(lesson.video));
  document.body.classList.toggle("document-lesson-mode", isCourseLesson && !lesson.video);

  if (lesson.item.type === "tutorial") {
    renderTutorialLesson(lesson);
    return;
  }

  state.tutorialRenderVersion += 1;
  state.tutorialScrollRestoring = false;
  renderCourseLesson(lesson);
}

function renderCourseLesson(lesson) {
  const index = state.lessons.findIndex((candidate) => candidate.id === lesson.id);
  const sectionLabel = state.activeItem.type === "tutorial" ? "Chapter" : "Section";
  els.lessonMeta.textContent = `${sectionLabel} ${String(lesson.section.index).padStart(2, "0")} / ${lesson.type}`;
  els.lessonTitle.textContent = lesson.title;
  els.prevLesson.disabled = index <= 0;
  els.nextLesson.disabled = index >= state.lessons.length - 1;
  updateMarkButton();
  renderResources(lesson);
  renderViewer(lesson);
  loadTranscript(lesson);
}

async function renderTutorialLesson(lesson) {
  const renderVersion = ++state.tutorialRenderVersion;
  state.tutorialScrollRestoring = true;
  const index = state.lessons.findIndex((candidate) => candidate.id === lesson.id);
  els.tutorialMeta.textContent = `${lesson.item.title} / chapter ${String(lesson.number).padStart(2, "0")}`;
  els.tutorialTitle.textContent = lesson.title;
  els.tutorialPrev.disabled = index <= 0;
  els.tutorialNext.disabled = index >= state.lessons.length - 1;
  updateMarkButton();

  els.tutorialContent.innerHTML = `<p class="empty-state">Loading article...</p>`;
  try {
    const response = await fetch(lesson.article.articleUrl || lesson.article.mediaUrl);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const html = await response.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const articleMain = doc.querySelector("main") || doc.body;
    const firstHeading = articleMain?.querySelector("h1");
    if (firstHeading && firstHeading.textContent.trim() === lesson.title.trim()) {
      firstHeading.remove();
    }
    if (renderVersion !== state.tutorialRenderVersion || state.currentId !== lesson.id) return;
    els.tutorialContent.innerHTML = articleMain?.innerHTML || html;
    enhanceTutorialTables();
    restoreTutorialScroll(lesson.id, renderVersion);
  } catch (error) {
    if (renderVersion !== state.tutorialRenderVersion || state.currentId !== lesson.id) return;
    console.error(error);
    els.tutorialContent.innerHTML = `<p class="empty-state">This article could not be loaded.</p>`;
    restoreTutorialScroll(lesson.id, renderVersion);
  }
}

function enhanceTutorialTables() {
  const tables = [...els.tutorialContent.querySelectorAll("table")];
  tables.forEach((table, index) => {
    for (const header of table.querySelectorAll("thead th")) header.scope = "col";
    let wrapper = table.parentElement;
    if (!wrapper?.classList.contains("table-scroll")) {
      wrapper = document.createElement("div");
      wrapper.className = "table-scroll";
      table.before(wrapper);
      wrapper.append(table);
    }
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", `Scrollable data table ${index + 1}`);
  });
}

function handleTutorialScroll() {
  if (state.tutorialScrollRestoring || state.activeItem?.type !== "tutorial") return;
  window.clearTimeout(state.tutorialScrollSaveTimer);
  state.tutorialScrollSaveTimer = window.setTimeout(() => {
    rememberCurrentTutorialScroll();
    saveProgress();
  }, 180);
}

function rememberCurrentTutorialScroll() {
  if (state.tutorialScrollRestoring || state.activeItem?.type !== "tutorial" || !state.currentId) return;
  state.progress.tutorialScroll[state.currentId] = currentTutorialScrollTop();
}

function currentTutorialScrollTop() {
  if (window.matchMedia("(max-width: 980px)").matches) {
    const mainTop = els.tutorialMain.getBoundingClientRect().top + window.scrollY;
    return Math.max(0, Math.round(window.scrollY - mainTop));
  }
  return Math.max(0, Math.round(els.tutorialMain.scrollTop));
}

function restoreTutorialScroll(lessonId, renderVersion) {
  const savedTop = Math.max(0, Number(state.progress.tutorialScroll[lessonId]) || 0);
  const applyPosition = () => {
    if (renderVersion !== state.tutorialRenderVersion || state.currentId !== lessonId) return false;
    if (window.matchMedia("(max-width: 980px)").matches) {
      const mainTop = els.tutorialMain.getBoundingClientRect().top + window.scrollY;
      window.scrollTo({ top: mainTop + savedTop, behavior: "auto" });
    } else {
      els.tutorialMain.scrollTo({ top: savedTop, behavior: "auto" });
    }
    return true;
  };

  applyPosition();
  window.requestAnimationFrame(() => {
    if (!applyPosition()) return;
    window.requestAnimationFrame(() => {
      if (renderVersion === state.tutorialRenderVersion && state.currentId === lessonId) {
        state.tutorialScrollRestoring = false;
      }
    });
  });
}

function flushProgressForPageExit() {
  rememberCurrentTutorialScroll();
  const progress = normalizeProgress(state.progress);
  localStorage.setItem(state.progressKey, JSON.stringify(progress));
  fetch("/api/progress", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Learning-User": state.progressUser },
    body: JSON.stringify({ progress }),
    keepalive: true,
  }).catch(() => {});
}

function renderViewer(lesson) {
  clearPendingSpacePress();
  endPlaybackBoost({ restore: false });
  state.activeCueIndex = -1;
  els.viewer.innerHTML = "";
  els.viewer.className = "viewer";
  setPlaybackControlsVisible(Boolean(lesson.video));

  if (lesson.video) {
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.src = lesson.video.mediaUrl;
    applyPlaybackPreferences(video);

    if (lesson.caption) {
      const track = document.createElement("track");
      track.kind = "subtitles";
      track.label = "English";
      track.srclang = "en";
      track.src = captionUrl(lesson.caption.path);
      track.default = captionsEnabled();
      video.append(track);
      track.addEventListener("load", () => applyCaptionPreference(video));
    }

    const handleLoadedMetadata = () => {
      applyPlaybackPreferences(video);
      applyCaptionPreference(video);
      const savedTime = state.progress.positions[lesson.id] || 0;
      if (savedTime > 3 && savedTime < video.duration - 8) video.currentTime = savedTime;
      rememberLessonDuration(lesson.id, video.duration, { save: "now" });
      if (state.autoPlayCurrentVideo) playSelectedVideo(video);
    };
    video.addEventListener("loadedmetadata", handleLoadedMetadata);

    video.addEventListener("ratechange", () => {
      const rate = normalizePlaybackRate(video.playbackRate);
      updatePlaybackRateControl(rate);
      if (shouldSuppressTemporaryRateChange(video, rate) || state.playbackBoost?.video === video) return;
      state.progress.playback.rate = rate;
      saveProgress();
    });

    video.addEventListener("volumechange", () => {
      state.progress.playback.volume = clamp(video.volume, 0, 1);
      state.progress.playback.muted = Boolean(video.muted);
      saveProgress();
    });

    video.addEventListener("timeupdate", () => {
      if (!Number.isFinite(video.currentTime)) return;
      state.progress.positions[lesson.id] = video.currentTime;
      scheduleProgressTimeRender();
      if (Number.isFinite(video.duration)) {
        rememberLessonDuration(lesson.id, video.duration, { save: "later" });
        if (video.duration > 0 && video.currentTime / video.duration >= 0.95) {
          setComplete(lesson.id, true, { quiet: true });
        }
      }
      throttledSave();
      updateActiveCue(video.currentTime);
    });

    video.addEventListener("play", () => {
      state.autoPlayCurrentVideo = false;
      stopAdvanceCountdown();
    });
    video.addEventListener("ended", () => {
      setComplete(lesson.id, true);
      startAdvanceCountdown();
    });
    els.viewer.append(video);
    if (state.autoPlayCurrentVideo) playSelectedVideo(video);
    if (video.readyState >= 1) handleLoadedMetadata();
    return;
  }

  if (lesson.article) {
    els.viewer.classList.add("document-viewer");
    const iframe = document.createElement("iframe");
    iframe.className = "article-frame";
    iframe.title = lesson.title;
    iframe.sandbox = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";
    iframe.addEventListener("load", () => {
      applyArticleFrameTheme(iframe);
      state.progress.positions[lesson.id] = 1;
      saveProgress();
    });
    iframe.src = lesson.article.articleUrl || lesson.article.mediaUrl;
    els.viewer.append(iframe);
    return;
  }

  const resourcePanel = document.createElement("div");
  resourcePanel.className = "resource-viewer";
  resourcePanel.innerHTML = `<h3>${escapeHtml(lesson.title)}</h3><div class="resource-list-inline"></div>`;
  renderResourceLinks([lesson.resources[0]].filter(Boolean), resourcePanel.querySelector(".resource-list-inline"));
  els.viewer.append(resourcePanel);
}

function renderResources(lesson) {
  const resources = lesson.resources || [];
  els.resourceStrip.innerHTML = "";
  els.resourceStrip.hidden = resources.length === 0;
  fileViewer.showLesson(lesson);
  if (!resources.length) return;

  const title = document.createElement("strong");
  title.textContent = "Attached resources";
  els.resourceStrip.append(title);
  renderResourceLinks(resources, els.resourceStrip);
}

function renderResourceLinks(resources, container) {
  for (const resource of resources) {
    const item = document.createElement("span");
    item.className = "resource-chip";
    item.innerHTML = `<span>${escapeHtml(resource.name)}</span>`;

    if (isViewableResource(resource.ext)) {
      const view = document.createElement("button");
      view.type = "button";
      view.textContent = "View";
      view.addEventListener("click", () => fileViewer.showResource(resource));
      item.append(view);
    } else if (isOpenable(resource.ext)) {
      const open = document.createElement("a");
      open.href = resource.mediaUrl;
      open.target = "_blank";
      open.rel = "noreferrer";
      open.textContent = "Open";
      item.append(open);
    }

    const download = document.createElement("a");
    download.href = resource.downloadUrl;
    download.textContent = "Download";
    item.append(download);
    container.append(item);
  }
}

function applyArticleFrameTheme(iframe) {
  if (!iframe) return;

  try {
    const doc = iframe.contentDocument;
    if (!doc?.documentElement || !doc.body) return;
    const styles = getComputedStyle(document.documentElement);
    const background = styles.getPropertyValue("--article-surface").trim() || "#ffffff";
    const color = styles.getPropertyValue("--article-ink").trim() || "#171a1f";
    const codeBackground = styles.getPropertyValue("--code-surface").trim() || "#f5f7f9";
    const codeColor = styles.getPropertyValue("--code-ink").trim() || "#171a1f";
    const codeBorder = styles.getPropertyValue("--code-border").trim() || "#d8dee6";
    const codeBlockBackground = styles.getPropertyValue("--code-block-surface").trim() || "#111827";
    const codeBlockColor = styles.getPropertyValue("--code-block-ink").trim() || "#eef2f7";
    doc.documentElement.style.colorScheme = state.theme;
    doc.documentElement.style.background = background;
    doc.body.style.background = background;
    doc.body.style.color = color;
    let themeStyle = doc.querySelector("#learning-platform-article-theme");
    if (!themeStyle) {
      themeStyle = doc.createElement("style");
      themeStyle.id = "learning-platform-article-theme";
      (doc.head || doc.documentElement).append(themeStyle);
    }
    themeStyle.textContent = `
      code {
        background: ${codeBackground} !important;
        border-color: ${codeBorder} !important;
        color: ${codeColor} !important;
      }
      pre {
        background: ${codeBlockBackground} !important;
        color: ${codeBlockColor} !important;
      }
      pre code {
        background: transparent !important;
        border-color: transparent !important;
        color: inherit !important;
      }
    `;
  } catch {
    // Cross-origin documents still keep the iframe element's themed background.
  }
}

async function loadTranscript(lesson) {
  state.transcript = [];
  els.transcriptSearch.value = "";
  els.supportTitle.textContent = lesson.video ? "Transcript" : "Reading";
  els.transcriptSearch.hidden = !lesson.video;

  if (!lesson.video) {
    els.transcriptList.innerHTML = `<p class="empty-state">Use the course index on the left to move between documents.</p>`;
    return;
  }

  if (!lesson.caption) {
    els.transcriptList.innerHTML = `<p class="empty-state">No subtitles were found for this lesson.</p>`;
    return;
  }

  els.transcriptList.innerHTML = `<p class="empty-state">Loading transcript...</p>`;
  try {
    state.transcript = await fetchJson(transcriptUrl(lesson.caption.path));
    renderTranscript();
  } catch (error) {
    console.error(error);
    els.transcriptList.innerHTML = `<p class="empty-state">The transcript could not be loaded.</p>`;
  }
}

function renderTranscript() {
  const query = els.transcriptSearch.value.trim().toLowerCase();
  const cues = query
    ? state.transcript.filter((cue) => cue.text.toLowerCase().includes(query))
    : state.transcript;

  if (!cues.length) {
    els.transcriptList.innerHTML = `<p class="empty-state">No transcript matches.</p>`;
    return;
  }

  els.transcriptList.innerHTML = "";
  for (const cue of cues) {
    const originalIndex = state.transcript.indexOf(cue);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cue";
    button.dataset.cueIndex = String(originalIndex);
    button.innerHTML = `<span>${formatTime(cue.start)}</span><p>${escapeHtml(cue.text)}</p>`;
    button.addEventListener("click", () => seekTo(cue.start));
    els.transcriptList.append(button);
  }
}

function updateActiveCue(time) {
  if (!state.transcript.length) return;
  const nextIndex = state.transcript.findIndex((cue) => time >= cue.start && time <= cue.end);
  if (nextIndex === state.activeCueIndex) return;

  const previous = els.transcriptList.querySelector(".cue.is-active");
  if (previous) previous.classList.remove("is-active");

  state.activeCueIndex = nextIndex;
  if (nextIndex >= 0) {
    const next = els.transcriptList.querySelector(`[data-cue-index="${nextIndex}"]`);
    if (next) next.classList.add("is-active");
  }
}

function activeVideo() {
  return els.viewer.querySelector("video");
}

async function enterVideoFullscreen() {
  const video = activeVideo();
  if (!video) return;
  try {
    if (video.requestFullscreen) {
      await video.requestFullscreen();
    } else if (video.webkitEnterFullscreen) {
      // iPhone has no element Fullscreen API; only the native video player can go fullscreen.
      video.webkitEnterFullscreen();
      return;
    } else if (video.webkitRequestFullscreen) {
      video.webkitRequestFullscreen();
    } else {
      return;
    }
    await screen.orientation?.lock?.("landscape").catch(() => {});
  } catch (error) {
    if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    else console.error(error);
  }
}

function seekTo(seconds) {
  const video = activeVideo();
  if (!video) return;
  video.currentTime = seconds;
  video.play().catch(() => {});
}

function seekActiveVideoBy(seconds) {
  const video = activeVideo();
  if (!video || !Number.isFinite(video.currentTime)) return;

  const maxTime = Number.isFinite(video.duration) ? video.duration : Number.POSITIVE_INFINITY;
  const nextTime = clamp(video.currentTime + seconds, 0, maxTime);
  video.currentTime = nextTime;
  state.progress.positions[state.currentId] = nextTime;
  throttledSave();
  updateActiveCue(nextTime);
}

function playSelectedVideo(video) {
  if (!video.paused) {
    state.autoPlayCurrentVideo = false;
    return;
  }
  video.play().catch(() => {
    // Browser autoplay rules can still block playback outside a direct click.
  });
}

function toggleSelectedVideo(video) {
  if (video.paused) {
    playSelectedVideo(video);
    return;
  }

  video.pause();
}

function captionsEnabled() {
  return state.progress.playback?.captions !== false;
}

function captionTracks(video) {
  return Array.from(video.textTracks || []).filter((track) => ["captions", "subtitles"].includes(track.kind));
}

function applyCaptionPreference(video) {
  const tracks = captionTracks(video);
  if (!tracks.length) return;

  const showCaptions = captionsEnabled();
  tracks.forEach((track, index) => {
    track.mode = showCaptions && index === 0 ? "showing" : "disabled";
  });
}

function toggleCaptions(video) {
  const tracks = captionTracks(video);
  if (!tracks.length) return;

  state.progress.playback.captions = !captionsEnabled();
  applyCaptionPreference(video);
  saveProgress();
}

function handleMediaShortcutKeydown(event) {
  if (shouldIgnoreMediaShortcut(event) || event.altKey || event.ctrlKey || event.metaKey) return;

  const video = activeVideo();
  if (!video) return;

  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    event.stopPropagation();
    seekActiveVideoBy(event.key === "ArrowRight" ? seekStepSeconds : -seekStepSeconds);
    return;
  }

  if (isCaptionKey(event)) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) toggleCaptions(video);
    return;
  }

  if (isSpaceKey(event)) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) beginSpacePress(video);
  }
}

function handleMediaShortcutKeyup(event) {
  if (!isSpaceKey(event) || shouldIgnoreMediaShortcut(event)) return;

  event.preventDefault();
  event.stopPropagation();
  finishSpacePress();
}

function shouldIgnoreMediaShortcut(event) {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, button, [contenteditable='true']"));
}

function isSpaceKey(event) {
  return event.code === "Space" || event.key === " " || event.key === "Spacebar";
}

function isCaptionKey(event) {
  return event.key?.toLowerCase() === "c";
}

function beginSpacePress(video) {
  clearPendingSpacePress();
  state.spacePress = {
    video,
    boosted: false,
    timer: window.setTimeout(() => {
      if (!state.spacePress || state.spacePress.video !== video) return;
      state.spacePress.boosted = true;
      beginPlaybackBoost(video);
    }, spaceBoostDelayMs),
  };
}

function finishSpacePress() {
  const press = state.spacePress;
  if (!press) {
    endPlaybackBoost();
    return;
  }

  clearPendingSpacePress();
  if (press.boosted || state.playbackBoost?.video === press.video) {
    endPlaybackBoost();
    return;
  }

  toggleSelectedVideo(press.video);
}

function clearPendingSpacePress() {
  if (!state.spacePress) return;
  window.clearTimeout(state.spacePress.timer);
  state.spacePress = null;
}

function beginPlaybackBoost(video) {
  if (state.playbackBoost?.video === video) return;

  state.playbackBoost = {
    video,
    previousRate: normalizePlaybackRate(video.playbackRate),
  };
  setTemporaryPlaybackRate(video, spaceBoostRate);
  updatePlaybackRateControl(spaceBoostRate);
  video.play().catch(() => {});
}

function endPlaybackBoost(options = {}) {
  const boost = state.playbackBoost;
  if (!boost) return;

  state.playbackBoost = null;
  if (options.restore === false || !boost.video.isConnected) return;

  boost.video.playbackRate = boost.previousRate;
  updatePlaybackRateControl(boost.previousRate);
}

function setTemporaryPlaybackRate(video, rate) {
  const normalizedRate = normalizePlaybackRate(rate);
  temporaryRateChanges.set(video, normalizedRate);
  video.playbackRate = normalizedRate;
}

function shouldSuppressTemporaryRateChange(video, rate) {
  if (!temporaryRateChanges.has(video)) return false;

  const temporaryRate = temporaryRateChanges.get(video);
  temporaryRateChanges.delete(video);
  return Math.abs(rate - temporaryRate) < 0.001;
}

function setPersistentPlaybackRate(value) {
  const rate = normalizePlaybackRate(value);
  const video = activeVideo();

  endPlaybackBoost({ restore: false });
  state.progress.playback.rate = rate;
  if (video) {
    video.defaultPlaybackRate = rate;
    video.playbackRate = rate;
  }
  updatePlaybackRateControl(rate);
  saveProgress();
}

function setPlaybackControlsVisible(visible) {
  els.playbackControls.hidden = !visible;
  if (visible) updatePlaybackRateControl(activeVideo()?.playbackRate ?? state.progress.playback.rate);
}

function updatePlaybackRateControl(rate) {
  const normalizedRate = normalizePlaybackRate(rate);
  const option = Array.from(els.playbackRate.options).find(
    (candidate) => Number(candidate.value) === normalizedRate
  );
  if (option) els.playbackRate.value = option.value;
}

function startAdvanceCountdown() {
  const index = state.lessons.findIndex((lesson) => lesson.id === state.currentId);
  const next = state.lessons[index + 1];
  if (!next) return;

  stopAdvanceCountdown();
  state.advanceRemaining = 3;

  const overlay = document.createElement("div");
  overlay.className = "advance-overlay";
  overlay.innerHTML = `
    <div class="advance-card" role="status" aria-live="polite">
      <p class="eyebrow">Up next</p>
      <h3>${escapeHtml(next.title)}</h3>
      <p class="advance-count">Next lesson in <strong>${state.advanceRemaining}</strong></p>
      <button type="button">Next now</button>
    </div>
  `;
  overlay.querySelector("button").addEventListener("click", () => moveLesson(1, { autoplay: true }));
  els.viewer.append(overlay);

  const count = overlay.querySelector(".advance-count strong");
  state.advanceTimer = window.setInterval(() => {
    state.advanceRemaining -= 1;
    if (state.advanceRemaining <= 0) {
      moveLesson(1, { autoplay: true });
      return;
    }
    count.textContent = String(state.advanceRemaining);
  }, 1000);
}

function stopAdvanceCountdown() {
  if (state.advanceTimer) {
    window.clearInterval(state.advanceTimer);
    state.advanceTimer = null;
  }
  state.advanceRemaining = 0;
  els.viewer.querySelector(".advance-overlay")?.remove();
}

function moveLesson(direction, options = {}) {
  const index = state.lessons.findIndex((lesson) => lesson.id === state.currentId);
  const next = state.lessons[index + direction];
  if (next) selectLesson(next.id, options);
}

function setComplete(lessonId, complete, options = {}) {
  const changed = applyLessonCompletion(state.progress.completed, lessonId, complete);
  if (!changed) return;

  saveProgress();
  renderProgress();
  renderSidebarPreservingScroll();
  updateMarkButton();
}

function renderSidebarPreservingScroll() {
  const positions = [
    [els.sectionList, els.sectionList.scrollTop],
    [els.wideSectionList, els.wideSectionList.scrollTop],
  ];

  renderSidebar();
  restoreSidebarScroll(positions);
  window.requestAnimationFrame(() => restoreSidebarScroll(positions));
}

function restoreSidebarScroll(positions) {
  for (const [container, scrollTop] of positions) {
    container.scrollTop = scrollTop;
  }
}

function updateMarkButton() {
  const lesson = currentLesson();
  const complete = lesson ? state.progress.completed[lesson.id] : false;
  els.markComplete.textContent = complete ? "Completed" : "Mark complete";
  els.markComplete.classList.toggle("is-complete", Boolean(complete));
  els.tutorialComplete.textContent = complete ? "Completed" : "Mark complete";
  els.tutorialComplete.classList.toggle("is-complete", Boolean(complete));
}

function lessonMatches(lesson, section, query) {
  if (!query) return true;
  return `${section.title} ${lesson.title} ${lesson.type}`.toLowerCase().includes(query);
}

function currentLesson() {
  return state.lessons.find((lesson) => lesson.id === state.currentId);
}

function throttledSave() {
  const now = Date.now();
  if (now - state.lastSavedAt < 1200) return;
  state.lastSavedAt = now;
  saveProgress();
}

async function loadProgress({ migrateLegacy }) {
  const localProgress = loadLocalProgress({ migrateLegacy });
  try {
    const payload = await fetchJson("/api/progress", { headers: { "X-Learning-User": state.progressUser } });
    if (payload.progress) {
      const progress = normalizeProgress(payload.progress);
      localStorage.setItem(state.progressKey, JSON.stringify(progress));
      return progress;
    }

    await saveProgressToServer(localProgress);
    return localProgress;
  } catch (error) {
    if (error.status === 401 || error.status === 409) throw error;
    console.warn("Server progress could not be loaded; using this browser's local progress.", error);
    return localProgress;
  }
}

function loadLocalProgress({ migrateLegacy }) {
  try {
    const saved = localStorage.getItem(state.progressKey) ??
      (migrateLegacy ? localStorage.getItem(legacyProgressKey) : null);
    return normalizeProgress(JSON.parse(saved || "{}"));
  } catch {
    return defaultProgress();
  }
}

function defaultProgress() {
  return {
    completed: {},
    positions: {},
    tutorialScroll: {},
    durations: {},
    notes: {},
    playback: {
      rate: 1,
      volume: 1,
      muted: false,
      captions: true,
    },
    lastItemId: null,
    lastLessonId: null,
    lastLessonByItem: {},
  };
}

function normalizeProgress(saved = {}) {
  const defaults = defaultProgress();
  return {
    ...defaults,
    ...saved,
    completed: saved.completed || defaults.completed,
    positions: saved.positions || defaults.positions,
    tutorialScroll: saved.tutorialScroll || defaults.tutorialScroll,
    durations: saved.durations || defaults.durations,
    notes: saved.notes || defaults.notes,
    playback: {
      ...defaults.playback,
      ...(saved.playback || {}),
      rate: normalizePlaybackRate(saved.playback?.rate ?? defaults.playback.rate),
      volume: clamp(Number(saved.playback?.volume ?? defaults.playback.volume), 0, 1),
      muted: Boolean(saved.playback?.muted ?? defaults.playback.muted),
      captions: saved.playback?.captions !== false,
    },
    lastLessonByItem: saved.lastLessonByItem || defaults.lastLessonByItem,
  };
}

function applyPlaybackPreferences(video) {
  const preferences = state.progress.playback || defaultProgress().playback;
  video.defaultPlaybackRate = normalizePlaybackRate(preferences.rate);
  video.playbackRate = normalizePlaybackRate(preferences.rate);
  video.volume = clamp(Number(preferences.volume ?? 1), 0, 1);
  video.muted = Boolean(preferences.muted);
  applyCaptionPreference(video);
}

function normalizePlaybackRate(value) {
  const rate = Number(value);
  return Number.isFinite(rate) ? clamp(rate, 0.25, 4) : 1;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function saveProgress() {
  localStorage.setItem(state.progressKey, JSON.stringify(state.progress));
  queueServerProgressSave();
}

function queueServerProgressSave() {
  window.clearTimeout(state.serverSaveTimer);
  state.serverSaveTimer = window.setTimeout(() => {
    saveProgressToServer(state.progress);
  }, 300);
}

async function saveProgressToServer(progress) {
  if (state.serverSaveInFlight) {
    state.serverSavePending = true;
    return;
  }

  state.serverSaveInFlight = true;
  try {
    const response = await fetch("/api/progress", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Learning-User": state.progressUser },
      body: JSON.stringify({ progress: normalizeProgress(progress) }),
    });
    if (response.status === 401 || response.status === 409) {
      window.location.href = "/login";
      return;
    }
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  } catch (error) {
    console.warn("Server progress could not be saved.", error);
  } finally {
    state.serverSaveInFlight = false;
    if (state.serverSavePending) {
      state.serverSavePending = false;
      saveProgressToServer(state.progress);
    }
  }
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const error = new Error(`${response.status} ${response.statusText}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function captionUrl(relativePath) {
  return `/caption/${encodePath(relativePath)}`;
}

function transcriptUrl(relativePath) {
  return `/api/transcript/${encodePath(relativePath)}`;
}

function encodePath(value) {
  return value.split("/").map(encodeURIComponent).join("/");
}

function isOpenable(ext) {
  return [".html", ".htm", ".pdf", ".txt", ".sql", ".csv", ".json", ".md", ".markdown"].includes(ext);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

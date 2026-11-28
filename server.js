import { createReadStream, mkdirSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseMarkdownImage } from "./markdown-image.js";
import { inlineMarkdown } from "./markdown-inline.js";
import { parseMarkdownTable } from "./markdown-table.js";
import { listZipEntries, readZipEntry } from "./zip-reader.js";

const appRoot = path.dirname(fileURLToPath(import.meta.url));
const publicRoot = path.join(appRoot, "public");
const resourcesRoot = path.join(appRoot, "resources");
const neetcodeCollection = "neetcode";
const coursesRoot = path.join(resourcesRoot, "courses");
const tutorialsRoot = path.join(resourcesRoot, "tutorials");
const dataRoot = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(appRoot, "data");
const progressDbPath = process.env.PROGRESS_DB_PATH
  ? path.resolve(process.env.PROGRESS_DB_PATH)
  : path.join(dataRoot, "progress.sqlite3");
const port = Number(process.env.PORT || process.argv[2] || 5177);
const host = process.env.HOST || "127.0.0.1";

const authUser = process.env.LEARN_USERNAME || "bookm";
const authPassword = process.env.LEARN_PASSWORD || "learn-local";
const passwordCost = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const derivePassword = promisify(scrypt);
const ownerSalt = randomBytes(16);
const ownerAccount = {
  salt: ownerSalt,
  hash: scryptSync(authPassword, ownerSalt, 32, passwordCost),
};
const accounts = new Map([[authUser, ownerAccount]]);
const neetcodeUser = process.env.LEARN_NEETCODE_USERNAME;
const neetcodePasswordHash = process.env.LEARN_NEETCODE_PASSWORD_HASH;
if (neetcodeUser || neetcodePasswordHash) {
  const encoded = /^([a-f0-9]{32}):([a-f0-9]{64})$/i.exec(neetcodePasswordHash || "");
  if (!neetcodeUser || neetcodeUser === authUser || !encoded) {
    throw new Error("Set a distinct LEARN_NEETCODE_USERNAME and a valid LEARN_NEETCODE_PASSWORD_HASH");
  }
  accounts.set(neetcodeUser, {
    salt: Buffer.from(encoded[1], "hex"),
    hash: Buffer.from(encoded[2], "hex"),
  });
}
let pendingLogins = 0;
const cookieSecure = process.env.COOKIE_SECURE === "true";
const sessionCookie = "lp_session";
const sessionTtlMs = Number(process.env.SESSION_TTL_HOURS || 168) * 60 * 60 * 1000;
const sessions = new Map();
const progressDb = openProgressDatabase();

const videoExts = new Set([".mp4", ".m4v", ".webm", ".mkv", ".mov"]);
const captionExts = new Set([".srt", ".vtt"]);
const tutorialExts = new Set([".md", ".markdown", ".html", ".htm"]);
const zipPreviewMaxBytes = 2 * 1024 * 1024;
const resourceExts = new Set([
  ".html",
  ".htm",
  ".pdf",
  ".zip",
  ".sql",
  ".txt",
  ".csv",
  ".json",
  ".xls",
  ".xlsx",
  ".doc",
  ".docx",
  ".ppt",
  ".pptx",
  ".cpp",
  ".java",
  ".js",
  ".py",
]);

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".markdown", "text/markdown; charset=utf-8"],
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".mkv", "video/x-matroska"],
  [".mov", "video/quicktime"],
  [".vtt", "text/vtt; charset=utf-8"],
  [".srt", "application/x-subrip; charset=utf-8"],
  [".pdf", "application/pdf"],
  [".zip", "application/zip"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".sql", "text/plain; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
]);

const resourceRoutes = [
  ["/api/transcript/", (_req, res, file) => sendTranscript(res, file)],
  ["/caption/", (_req, res, file) => sendCaption(res, file)],
  ["/article/", (_req, res, file) => sendArticle(res, file)],
  ["/media/", (req, res, file) => serveFile(req, res, resourcesRoot, file, { download: false })],
  ["/download/", (req, res, file) => serveFile(req, res, resourcesRoot, file, { download: true })],
  ["/download-section/", (_req, res, file) => sendSectionZip(res, file)],
  ["/api/zip/", (_req, res, file) => sendZipListing(res, file)],
  ["/zip-entry/", (req, res, file) => sendZipEntry(res, file, new URL(req.url || "/", "http://localhost").searchParams.get("entry") || "")],
];

createServer(async (req, res) => {
  try {
    if (!["GET", "HEAD", "POST"].includes(req.method || "")) {
      sendText(res, 405, "Method not allowed");
      return;
    }

    const requestUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = requestUrl.pathname;

    if (cookieSecure && req.headers["x-forwarded-proto"] === "http") {
      const secureUrl = new URL(`https://${req.headers.host || "localhost"}`);
      secureUrl.pathname = pathname;
      secureUrl.search = requestUrl.search;
      sendRedirect(res, secureUrl.href);
      return;
    }

    if (pathname === "/login" || pathname === "/login.html") {
      if (getSession(req)) {
        sendRedirect(res, "/");
        return;
      }
      await serveFile(req, res, publicRoot, "login.html", { download: false });
      return;
    }

    if (pathname === "/styles.css") {
      await serveFile(req, res, publicRoot, "styles.css", { download: false });
      return;
    }

    if (pathname === "/auth/login" && req.method === "POST") {
      await handleLogin(req, res);
      return;
    }

    if (pathname === "/auth/logout" && req.method === "POST") {
      handleLogout(req, res);
      return;
    }

    const session = getSession(req);
    if (!session) {
      requireLogin(req, res);
      return;
    }

    if (pathname === "/auth/status") {
      sendJson(res, { authenticated: true, user: session.user, canMigrateLegacyProgress: session.user === authUser });
      return;
    }

    if (pathname === "/api/library" || pathname === "/api/course") {
      sendJson(res, await scanLibrary());
      return;
    }

    if (pathname === "/api/progress" && (req.method === "GET" || req.method === "POST")) {
      const expectedUser = req.headers["x-learning-user"];
      if ((expectedUser !== undefined || (session.user !== authUser && req.method === "POST")) &&
          expectedUser !== encodeURIComponent(session.user)) {
        sendJson(res, { ok: false, message: "The signed-in account changed" }, 409);
      } else if (req.method === "GET") {
        sendJson(res, readStoredProgress(session.user));
      } else {
        await handleProgressSave(req, res, session.user);
      }
      return;
    }

    const resourceRoute = resourceRoutes.find(([prefix]) => pathname.startsWith(prefix));
    if (resourceRoute) {
      const [prefix, handler] = resourceRoute;
      const requestedPath = routeRemainder(pathname, prefix);
      const file = toPosix(path.relative(resourcesRoot, safeResolve(resourcesRoot, requestedPath)));
      if ((prefix === "/article/" || prefix === "/media/") && file.startsWith(`${neetcodeCollection}/`)) {
        res.setHeader("Content-Security-Policy", "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox");
      }
      await handler(req, res, file);
      return;
    }

    if (pathname.startsWith("/download-all-resources/")) {
      await sendAllResourcesZip(res, routeRemainder(pathname, "/download-all-resources/"));
      return;
    }

    if (await servePublic(req, res, pathname)) {
      return;
    }

    sendText(res, 404, "Not found");
  } catch (error) {
    console.error(error);
    sendText(res, error.statusCode || 500, error.message || "Server error");
  }
}).listen(port, host, () => {
  console.log(`Learning platform running at http://${host}:${port}`);
  console.log(`Resources folder: ${resourcesRoot}`);
  if (!process.env.LEARN_PASSWORD) {
    console.log("Using development login: bookm / learn-local");
    console.log("Set LEARN_USERNAME and LEARN_PASSWORD before exposing this.");
  }
});

async function handleLogin(req, res) {
  const body = await readRequestBody(req, 8 * 1024);
  const contentType = req.headers["content-type"] || "";
  let data;
  try {
    data = contentType.includes("application/json")
      ? JSON.parse(body || "{}")
      : Object.fromEntries(new URLSearchParams(body));
  } catch {
    sendJson(res, { ok: false, message: "Invalid login payload" }, 400);
    return;
  }

  const { username, password } = data || {};
  if (typeof username !== "string" || typeof password !== "string") {
    sendJson(res, { ok: false, message: "Invalid username or password" }, 401);
    return;
  }
  if (pendingLogins >= 2) {
    sendJson(res, { ok: false, message: "Too many login requests. Try again shortly." }, 429);
    return;
  }

  const account = accounts.get(username);
  const { salt, hash } = account || ownerAccount;
  pendingLogins += 1;
  let matches;
  try {
    matches = timingSafeEqual(await derivePassword(password, salt, hash.length, passwordCost), hash);
  } finally {
    pendingLogins -= 1;
  }
  if (!account || !matches) {
    sendJson(res, { ok: false, message: "Invalid username or password" }, 401);
    return;
  }

  const sessionId = randomBytes(32).toString("base64url");
  sessions.set(sessionId, { user: username, expiresAt: Date.now() + sessionTtlMs });
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Set-Cookie": makeSessionCookie(sessionId),
  });
  res.end(JSON.stringify({ ok: true }));
}

function handleLogout(req, res) {
  const cookies = parseCookies(req.headers.cookie || "");
  if (cookies[sessionCookie]) sessions.delete(cookies[sessionCookie]);
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Set-Cookie": clearSessionCookie(),
  });
  res.end(JSON.stringify({ ok: true }));
}

function getSession(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  const sessionId = cookies[sessionCookie];
  if (!sessionId) return false;

  const session = sessions.get(sessionId);
  if (!session) return false;
  if (session.expiresAt < Date.now()) {
    sessions.delete(sessionId);
    return false;
  }

  session.expiresAt = Date.now() + sessionTtlMs;
  return session;
}

function requireLogin(req, res) {
  const acceptsHtml = (req.headers.accept || "").includes("text/html");
  if (req.method === "GET" && acceptsHtml) {
    sendRedirect(res, "/login");
    return;
  }
  sendJson(res, { ok: false, message: "Login required" }, 401);
}

async function handleProgressSave(req, res, user) {
  const body = await readRequestBody(req, 5 * 1024 * 1024);
  let data;
  try {
    data = JSON.parse(body || "{}");
  } catch {
    sendJson(res, { ok: false, message: "Invalid progress payload" }, 400);
    return;
  }
  const progress = normalizeStoredProgress(data?.progress ?? data);
  const saved = writeStoredProgress(user, progress);
  sendJson(res, { ok: true, updatedAt: saved.updatedAt });
}

function openProgressDatabase() {
  mkdirSync(path.dirname(progressDbPath), { recursive: true });
  const database = new DatabaseSync(progressDbPath);
  database.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS user_progress (
      user TEXT PRIMARY KEY,
      progress_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return database;
}

function readStoredProgress(user) {
  const row = progressDb
    .prepare("SELECT progress_json, updated_at FROM user_progress WHERE user = ?")
    .get(user);
  if (!row) {
    return { ok: true, progress: null, updatedAt: null };
  }

  try {
    return {
      ok: true,
      progress: normalizeStoredProgress(JSON.parse(row.progress_json)),
      updatedAt: row.updated_at,
    };
  } catch {
    return { ok: true, progress: null, updatedAt: row.updated_at };
  }
}

function writeStoredProgress(user, progress) {
  const normalized = normalizeStoredProgress(progress);
  const updatedAt = new Date().toISOString();
  progressDb
    .prepare(
      `INSERT INTO user_progress (user, progress_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user) DO UPDATE SET
         progress_json = excluded.progress_json,
         updated_at = excluded.updated_at`
    )
    .run(user, JSON.stringify(normalized), updatedAt);
  return { progress: normalized, updatedAt };
}

function normalizeStoredProgress(progress) {
  if (!progress || typeof progress !== "object" || Array.isArray(progress)) return {};
  return progress;
}

async function scanLibrary() {
  const items = [];

  for (const folder of await readChildDirs(coursesRoot)) {
    const course = await scanVideoCourse(folder);
    if (course) items.push(course);
  }

  if ((await readChildDirs(resourcesRoot)).includes(neetcodeCollection)) {
    for (const folder of await readChildDirs(path.join(resourcesRoot, neetcodeCollection))) {
      const course = await scanVideoCourse(folder, neetcodeCollection);
      if (course) items.push(course);
    }
  }

  for (const folder of await readChildDirs(tutorialsRoot)) {
    const tutorial = await scanTutorial(folder);
    if (tutorial) items.push(tutorial);
  }

  const counts = items.reduce(
    (acc, item) => {
      acc.items += 1;
      acc.sections += item.counts.sections || 0;
      acc.lessons += item.counts.lessons || 0;
      acc.videos += item.counts.videos || 0;
      acc.captions += item.counts.captions || 0;
      acc.resources += item.counts.resources || 0;
      return acc;
    },
    { items: 0, sections: 0, lessons: 0, videos: 0, captions: 0, resources: 0 }
  );

  return {
    title: "Learning Platform",
    generatedAt: new Date().toISOString(),
    counts,
    items,
  };
}

async function scanVideoCourse(courseFolder, collection = "courses") {
  const isNeetcode = collection === neetcodeCollection;
  const courseRel = toPosix(path.join(collection, courseFolder));
  const coursePath = path.join(resourcesRoot, courseRel);
  const childDirs = await readChildDirs(coursePath);
  const sectionDirs = childDirs.filter(isNumberedSectionFolder);
  if (isNeetcode && !sectionDirs.length) sectionDirs.push("", ...childDirs);

  if (!sectionDirs.length) return null;

  const sections = [];
  let totalVideos = 0;
  let totalCaptions = 0;
  let totalResources = 0;

  for (const sectionFolder of sectionDirs) {
    const parsedSection = isNumberedSectionFolder(sectionFolder)
      ? parseSectionName(sectionFolder)
      : { index: sections.length + 1, title: "Lessons" };
    const sectionRel = toPosix(path.join(courseRel, sectionFolder));
    const sectionPath = path.join(resourcesRoot, sectionRel);
    const fileEntries = (await readdir(sectionPath, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => !isIgnored(name))
      .sort(naturalCompare);

    const assets = await Promise.all(
      fileEntries.map((fileName) => makeAsset(toPosix(path.join(sectionRel, fileName))))
    );

    const groups = new Map();
    const unnumberedResources = [];

    for (const asset of assets) {
      if (asset.number === null) {
        if (isResource(asset)) unnumberedResources.push(asset);
        continue;
      }

      if (!groups.has(asset.number)) {
        groups.set(asset.number, {
          number: asset.number,
          videos: [],
          captions: [],
          resources: [],
        });
      }

      const group = groups.get(asset.number);
      if (videoExts.has(asset.ext)) group.videos.push(asset);
      else if (captionExts.has(asset.ext)) group.captions.push(asset);
      else if (isResource(asset)) group.resources.push(asset);
    }

    const lectures = [...groups.values()]
      .sort((a, b) => a.number - b.number)
      .map((group) => makeLecture(parsedSection, group))
      .filter(Boolean);

    const sectionResources = assets.filter(isResource);
    if (isNeetcode && !lectures.length) continue;
    totalVideos += assets.filter((asset) => videoExts.has(asset.ext)).length;
    totalCaptions += assets.filter((asset) => captionExts.has(asset.ext)).length;
    totalResources += sectionResources.length;

    sections.push({
      id: base64Url(sectionRel),
      index: parsedSection.index,
      title: parsedSection.title,
      folder: sectionFolder,
      path: sectionRel,
      resourceCount: sectionResources.length,
      resources: sectionResources,
      unnumberedResources,
      lectures,
      downloadUrl: `/download-section/${encodePath(sectionRel)}`,
    });
  }

  if (!sections.length) return null;

  const folderLabel = folderTitle(courseFolder);
  const title = isNeetcode
    ? folderLabel.replace(/^Neetcode\b/i, "NeetCode")
    : await readCourseTitle(coursePath, folderLabel);
  const id = base64Url(`${isNeetcode ? neetcodeCollection : "course"}:${courseFolder}`);
  return {
    id,
    type: "course",
    title,
    folder: courseFolder,
    path: courseRel,
    allResourcesUrl: `/download-all-resources/${id}.zip`,
    counts: {
      sections: sections.length,
      lessons: sections.reduce((sum, section) => sum + section.lectures.length, 0),
      videos: totalVideos,
      captions: totalCaptions,
      resources: totalResources,
    },
    sections,
  };
}

async function scanTutorial(tutorialFolder) {
  const tutorialRel = toPosix(path.join("tutorials", tutorialFolder));
  const tutorialPath = path.join(resourcesRoot, tutorialRel);
  const sections = await scanTutorialSections(tutorialRel, tutorialPath);

  if (!sections.length) return null;

  const lessonCount = sections.reduce((sum, section) => sum + section.lectures.length, 0);

  const id = base64Url(`tutorial:${tutorialFolder}`);
  return {
    id,
    type: "tutorial",
    title: folderTitle(tutorialFolder),
    folder: tutorialFolder,
    path: tutorialRel,
    allResourcesUrl: null,
    counts: {
      sections: sections.length,
      lessons: lessonCount,
      videos: 0,
      captions: 0,
      resources: 0,
    },
    sections,
  };
}

async function scanTutorialSections(tutorialRel, tutorialPath) {
  const explicitSectionsPath = path.join(tutorialPath, "sections");
  if (await directoryExists(explicitSectionsPath)) {
    const sections = await scanTutorialSectionDirs(
      toPosix(path.join(tutorialRel, "sections")),
      explicitSectionsPath
    );
    if (sections.length) return sections;
  }

  const markdownPath = path.join(tutorialPath, "markdown");
  if (await directoryExists(markdownPath)) {
    const markdownRel = toPosix(path.join(tutorialRel, "markdown"));
    const sections = await scanTutorialSectionDirs(markdownRel, markdownPath);
    if (sections.length) return sections;

    const flat = await scanTutorialFlatSection(markdownRel, markdownPath, {
      index: 1,
      title: "Articles",
      idSeed: `${tutorialRel}:articles`,
    });
    return flat ? [flat] : [];
  }

  const flat = await scanTutorialFlatSection(tutorialRel, tutorialPath, {
    index: 1,
    title: "Articles",
    idSeed: `${tutorialRel}:articles`,
  });
  if (flat) return [flat];

  return scanTutorialSectionDirs(tutorialRel, tutorialPath);
}

async function scanTutorialSectionDirs(parentRel, parentPath) {
  const sections = [];
  const childDirs = await readChildDirs(parentPath);

  for (const [fallbackIndex, sectionFolder] of childDirs.entries()) {
    if (isAssetDirectory(sectionFolder)) continue;
    const sectionPath = path.join(parentPath, sectionFolder);
    const sectionRel = toPosix(path.join(parentRel, sectionFolder));
    const parsed = parseTutorialSectionName(sectionFolder, fallbackIndex + 1);
    const section = await scanTutorialFlatSection(sectionRel, sectionPath, {
      index: parsed.index,
      title: parsed.title,
      folder: sectionFolder,
      idSeed: sectionRel,
    });
    if (section) sections.push(section);
  }

  return sections.sort((a, b) => a.index - b.index || naturalCompare(a.title, b.title));
}

async function scanTutorialFlatSection(sectionRel, sectionPath, section) {
  const fileEntries = (await readdir(sectionPath, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => !isIgnored(name) && tutorialExts.has(path.extname(name).toLowerCase()))
    .filter((name) => name.toLowerCase() !== "index.html")
    .sort(naturalCompare);

  if (!fileEntries.length) return null;

  const assets = await Promise.all(
    fileEntries.map((fileName) => makeAsset(toPosix(path.join(sectionRel, fileName))))
  );

  const sectionId = base64Url(section.idSeed || sectionRel);
  const lectures = assets.map((asset, index) => ({
    id: base64Url(asset.path),
    sectionId,
    sectionIndex: section.index,
    number: asset.number ?? index + 1,
    title: asset.title,
    type: "document",
    video: null,
    article: asset,
    caption: null,
    captions: [],
    resources: [],
    resourceCount: 0,
  }));

  return {
    id: sectionId,
    index: section.index,
    title: section.title,
    folder: section.folder || path.basename(sectionRel),
    path: sectionRel,
    resourceCount: 0,
    resources: [],
    unnumberedResources: [],
    lectures,
    downloadUrl: null,
  };
}

async function makeAsset(relativePath) {
  const absolutePath = path.join(resourcesRoot, relativePath);
  const stats = await stat(absolutePath);
  const ext = path.extname(relativePath).toLowerCase();
  const fileName = path.basename(relativePath);
  const stem = path.basename(fileName, ext);
  const parsed = parseLectureFileName(stem);

  return {
    id: base64Url(relativePath),
    name: fileName,
    title: parsed.title,
    number: parsed.number,
    path: relativePath,
    ext,
    size: stats.size,
    sizeLabel: formatBytes(stats.size),
    mediaUrl: `/media/${encodePath(relativePath)}`,
    articleUrl: `/article/${encodePath(relativePath)}`,
    downloadUrl: `/download/${encodePath(relativePath)}`,
  };
}

function makeLecture(section, group) {
  const videos = group.videos.sort((a, b) => naturalCompare(a.name, b.name));
  const captions = group.captions.sort((a, b) => naturalCompare(a.name, b.name));
  const resources = group.resources.sort((a, b) => naturalCompare(a.name, b.name));
  const htmlResources = resources.filter((asset) => asset.ext === ".html" || asset.ext === ".htm");
  const primaryVideo = videos[0] || null;
  const primaryArticle = !primaryVideo ? htmlResources[0] || null : null;
  const primaryResource = !primaryVideo && !primaryArticle ? resources[0] || null : null;

  if (!primaryVideo && !primaryArticle && !primaryResource) return null;

  const caption = primaryVideo ? chooseCaption(primaryVideo, captions) : null;
  const title = primaryVideo?.title || primaryArticle?.title || primaryResource?.title || `Lesson ${group.number}`;
  const attachedResources = primaryArticle
    ? resources.filter((asset) => asset.path !== primaryArticle.path)
    : resources;
  const idSeed = primaryVideo?.path || primaryArticle?.path || primaryResource?.path;

  return {
    id: base64Url(idSeed),
    sectionId: base64Url(`${String(section.index).padStart(2, "0")} - ${section.title}`),
    sectionIndex: section.index,
    number: group.number,
    title,
    type: primaryVideo ? "video" : primaryArticle ? "article" : "resource",
    video: primaryVideo,
    article: primaryArticle,
    caption,
    captions,
    resources: attachedResources,
    resourceCount: attachedResources.length,
  };
}

function chooseCaption(video, captions) {
  if (!captions.length) return null;
  const videoStem = normalizeStem(path.basename(video.name, video.ext));
  return (
    captions.find((caption) => normalizeStem(path.basename(caption.name, caption.ext)) === videoStem) ||
    captions.find((caption) => normalizeStem(path.basename(caption.name, caption.ext)).startsWith(videoStem)) ||
    captions[0]
  );
}

async function servePublic(req, res, pathname) {
  const relPath = pathname === "/" ? "index.html" : pathname.slice(1);
  if (!["index.html", "app.js", "file-viewer.js", "highlight.js", "progress.js", "styles.css", "time.js"].includes(relPath)) return false;
  await serveFile(req, res, publicRoot, relPath, { download: false });
  return true;
}

async function serveFile(req, res, root, requestedPath, options) {
  const absolutePath = safeResolve(root, requestedPath);
  let stats;
  try {
    stats = await stat(absolutePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      sendText(res, 404, "Not found");
      return;
    }
    throw error;
  }

  if (!stats.isFile()) {
    sendText(res, 404, "Not found");
    return;
  }

  const ext = path.extname(absolutePath).toLowerCase();
  const headers = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Type": mimeTypes.get(ext) || "application/octet-stream",
  };

  if (options.download) {
    headers["Content-Disposition"] = contentDisposition(path.basename(absolutePath));
  }

  const range = req.headers.range;
  if (range) {
    const parsedRange = parseRange(range, stats.size);
    if (!parsedRange) {
      res.writeHead(416, { "Content-Range": `bytes */${stats.size}` });
      res.end();
      return;
    }

    headers["Content-Length"] = parsedRange.end - parsedRange.start + 1;
    headers["Content-Range"] = `bytes ${parsedRange.start}-${parsedRange.end}/${stats.size}`;
    res.writeHead(206, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(absolutePath, parsedRange).pipe(res);
    return;
  }

  headers["Content-Length"] = stats.size;
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(absolutePath).pipe(res);
}

async function sendCaption(res, requestedPath) {
  const absolutePath = safeResolve(resourcesRoot, requestedPath);
  const ext = path.extname(absolutePath).toLowerCase();
  const text = await readFile(absolutePath, "utf8");
  const body = ext === ".srt" ? srtToVtt(text) : text;
  res.writeHead(200, {
    "Content-Type": "text/vtt; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.end(body);
}

async function sendArticle(res, requestedPath) {
  const absolutePath = safeResolve(resourcesRoot, requestedPath);
  const ext = path.extname(absolutePath).toLowerCase();
  if (![".html", ".htm", ".md", ".markdown"].includes(ext)) {
    sendText(res, 404, "Article not found");
    return;
  }

  const text = await readFile(absolutePath, "utf8");
  const articleDir = toPosix(path.dirname(requestedPath.replace(/\\/g, "/")));
  const title = path.basename(absolutePath, ext);
  const body =
    ext === ".md" || ext === ".markdown"
      ? wrapMarkdownDocument(text, title, articleDir)
      : /<html[\s>]/i.test(text)
        ? renderQuizAssignmentDocument(text, title, articleDir) || rewriteArticleAssetUrls(text, articleDir)
        : wrapArticleFragment(rewriteArticleAssetUrls(text, articleDir), title);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.end(body);
}

async function sendTranscript(res, requestedPath) {
  const absolutePath = safeResolve(resourcesRoot, requestedPath);
  const ext = path.extname(absolutePath).toLowerCase();
  const text = await readFile(absolutePath, "utf8");
  const cues = ext === ".srt" ? parseSrt(text) : parseVtt(text);
  sendJson(res, cues);
}

async function sendZipListing(res, requestedPath) {
  const absolutePath = safeResolve(resourcesRoot, requestedPath);
  if (path.extname(absolutePath).toLowerCase() !== ".zip") {
    sendText(res, 404, "Archive not found");
    return;
  }

  const entries = (await listZipEntries(absolutePath))
    .filter((entry) => !entry.directory && !isIgnoredZipEntry(entry.name))
    .map((entry) => ({ name: entry.name, size: entry.size, previewable: !entry.encrypted && entry.size <= zipPreviewMaxBytes }))
    .sort((a, b) => naturalCompare(a.name, b.name));
  sendJson(res, { entries, maxPreviewBytes: zipPreviewMaxBytes });
}

async function sendZipEntry(res, requestedPath, entryName) {
  const absolutePath = safeResolve(resourcesRoot, requestedPath);
  if (path.extname(absolutePath).toLowerCase() !== ".zip" || !entryName) {
    sendText(res, 404, "Archive entry not found");
    return;
  }

  const data = await readZipEntry(absolutePath, entryName, zipPreviewMaxBytes);
  res.writeHead(200, {
    "Cache-Control": "private, no-store",
    "Content-Type": "application/octet-stream",
    "Content-Length": data.length,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}

function isIgnoredZipEntry(name) {
  return name.split("/").some((part) => part === "__MACOSX" || part === ".DS_Store" || part.startsWith("._"));
}

async function sendSectionZip(res, sectionRel) {
  const sectionPath = safeResolve(resourcesRoot, sectionRel);
  const stats = await stat(sectionPath);
  if (!stats.isDirectory()) {
    sendText(res, 404, "Section not found");
    return;
  }

  const files = await resourceEntriesForDirectory(sectionRel, path.basename(sectionRel));
  if (!files.length) {
    sendText(res, 404, "No resources in this section");
    return;
  }

  await sendZip(res, `${path.basename(sectionRel)} resources.zip`, files);
}

async function sendAllResourcesZip(res, archiveIdWithExt) {
  const archiveId = archiveIdWithExt.replace(/\.zip$/i, "");
  const library = await scanLibrary();
  const item = library.items.find((candidate) => candidate.id === archiveId);
  if (!item || item.type !== "course") {
    sendText(res, 404, "Course not found");
    return;
  }

  const files = [];
  for (const section of item.sections) {
    files.push(...(await resourceEntriesForDirectory(section.path, toPosix(path.join(item.folder, section.folder)))));
  }

  if (!files.length) {
    sendText(res, 404, "No resources found");
    return;
  }

  await sendZip(res, `${item.title} resources.zip`, files);
}

async function resourceEntriesForDirectory(relativeDir, zipFolder) {
  const directory = path.join(resourcesRoot, relativeDir);
  const fileNames = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => !isIgnored(name) && resourceExts.has(path.extname(name).toLowerCase()))
    .sort(naturalCompare);

  return fileNames.map((fileName) => ({
    absolutePath: path.join(directory, fileName),
    zipPath: toPosix(path.join(zipFolder, fileName)),
  }));
}

async function sendZip(res, archiveName, entries) {
  const zipBuffer = await buildZip(entries);
  res.writeHead(200, {
    "Cache-Control": "private, no-store",
    "Content-Type": "application/zip",
    "Content-Disposition": contentDisposition(archiveName),
    "Content-Length": zipBuffer.length,
  });
  res.end(zipBuffer);
}

async function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const data = await readFile(entry.absolutePath);
    const stats = await stat(entry.absolutePath);
    const name = Buffer.from(entry.zipPath, "utf8");
    const crc = crc32(data);
    const { dosTime, dosDate } = toDosDateTime(stats.mtime);
    const localHeader = Buffer.alloc(30);

    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, name, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, name);
    offset += localHeader.length + name.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const localDirectory = Buffer.concat(localParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localDirectory.length, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([localDirectory, centralDirectory, end]);
}

async function readChildDirs(root) {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => !isIgnored(name))
      .sort(naturalCompare);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function directoryExists(directory) {
  try {
    return (await stat(directory)).isDirectory();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function readCourseTitle(coursePath, fallback) {
  try {
    const readme = await readFile(path.join(coursePath, "Readme.txt"), "utf8");
    const firstLine = readme
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return firstLine || fallback;
  } catch {
    return fallback;
  }
}

function isNumberedSectionFolder(folderName) {
  return /^\d+[\s._)-]+/.test(folderName);
}

function parseSectionName(folderName) {
  const match = folderName.match(/^(\d+)(?:\s*[-.)]\s*|[\s._-]+)(.+)$/);
  return {
    index: match ? Number(match[1]) : 0,
    title: match ? humanTitle(match[2]) : folderName,
  };
}

function parseTutorialSectionName(folderName, fallbackIndex) {
  const match = folderName.match(/^(\d+)[\s._-]+(.+)$/);
  return {
    index: match ? Number(match[1]) : fallbackIndex,
    title: humanTitle(match ? match[2] : folderName),
  };
}

function parseLectureFileName(stem) {
  const match = stem.trimStart().match(/^(\d{1,4})[.\s_-]+(.+)$/);
  return {
    number: match ? Number(match[1]) : null,
    title: humanTitle(match ? match[2] : stem),
  };
}

function normalizeStem(stem) {
  return stem.replace(/_en$/i, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function isIgnored(name) {
  return name === "node_modules" || name.startsWith(".") || name.startsWith("._");
}

function isAssetDirectory(name) {
  return ["asset", "assets", "image", "images", "img", "media", "static", "styles", "css", "js"].includes(
    name.toLowerCase()
  );
}

function isResource(asset) {
  return resourceExts.has(asset.ext);
}

function srtToVtt(srt) {
  const normalized = srt.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return `WEBVTT\n\n${normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")}`;
}

function wrapArticleFragment(fragment, title) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body {
        color: #171a1f;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 17px;
        line-height: 1.6;
        margin: 0;
        padding: 34px;
      }
      main {
        max-width: 880px;
      }
      a {
        color: #0b5f58;
        font-weight: 700;
      }
      code {
        background: #f5f7f9;
        border: 1px solid #d8dee6;
        border-radius: 6px;
        padding: 0.1rem 0.3rem;
      }
      p,
      ul,
      ol {
        margin: 0 0 1rem;
      }
      h1 {
        font-size: 34px;
        line-height: 1.15;
        margin: 0 0 24px;
      }
      h2 {
        border-top: 1px solid #d8dee6;
        font-size: 24px;
        line-height: 1.2;
        margin: 30px 0 14px;
        padding-top: 22px;
      }
      h1 + h2 {
        border-top: 0;
        margin-top: 0;
        padding-top: 0;
      }
      h3 {
        font-size: 18px;
        margin: 22px 0 10px;
      }
      pre {
        background: #f5f7f9;
        border: 1px solid #d8dee6;
        border-radius: 8px;
        color: #171a1f;
        font-size: 14px;
        line-height: 1.55;
        margin: 0 0 18px;
        overflow: auto;
        padding: 16px;
      }
      pre code,
      code pre {
        background: transparent;
        border: 0;
        color: inherit;
        padding: 0;
      }
      .article-muted {
        color: #667085;
        font-style: italic;
      }
    </style>
  </head>
  <body>
    <main>${fragment}</main>
  </body>
</html>`;
}

function renderQuizAssignmentDocument(html, fallbackTitle, articleDir) {
  const quizData = parseQuizData(html);
  if (!quizData) return null;

  const title = String(quizData.title || fallbackTitle);
  const parts = [`<h1>${escapeHtml(title)}</h1>`];

  parts.push("<h2>Instructions</h2>");
  parts.push(renderAssignmentHtmlSection(quizData.instructions, quizData.hasInstructions, articleDir));

  parts.push("<h2>Test(s)</h2>");
  parts.push(renderAssignmentCodeItems(quizData.tests, quizData.hasTests, "Test"));

  parts.push("<h2>Solution(s)</h2>");
  parts.push(renderAssignmentCodeItems(quizData.solutions, quizData.hasSolutions, "Solution"));

  return wrapArticleFragment(parts.join("\n"), title);
}

function parseQuizData(html) {
  const declaration = html.search(/\b(?:const|let|var)\s+quizData\s*=/);
  if (declaration === -1) return null;

  const start = html.indexOf("{", declaration);
  const json = extractBalancedObject(html, start);
  if (!json) return null;

  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function extractBalancedObject(text, start) {
  if (start < 0) return null;

  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];

    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = "";
      }
      continue;
    }

    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }

    if (character === "{") depth += 1;
    if (character === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }

  return null;
}

function renderAssignmentHtmlSection(value, hasContent, articleDir) {
  const content = String(value || "");
  if (!hasContent) return `<p class="article-muted">${escapeHtml(content)}</p>`;
  return `<div>${rewriteArticleAssetUrls(content, articleDir)}</div>`;
}

function renderAssignmentCodeItems(value, hasContent, titlePrefix) {
  if (!hasContent) return `<p class="article-muted">${escapeHtml(String(value || ""))}</p>`;
  const items = Array.isArray(value) ? value : [value].filter(Boolean);
  return items
    .map((item, index) => {
      const content = typeof item === "string" ? item : item?.content || JSON.stringify(item, null, 2);
      return `<section><h3>${titlePrefix} ${index + 1}</h3><pre><code>${escapeHtml(content)}</code></pre></section>`;
    })
    .join("\n");
}

function wrapMarkdownDocument(markdown, title, articleDir) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body {
        background: #ffffff;
        color: #171a1f;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 17px;
        line-height: 1.7;
        margin: 0;
      }
      main {
        margin: 0 auto;
        max-width: 940px;
        padding: 42px 34px 64px;
      }
      h1, h2, h3 {
        line-height: 1.2;
      }
      h1 {
        font-size: 40px;
        margin: 0 0 24px;
      }
      h2 {
        border-top: 1px solid #e2e8f0;
        font-size: 28px;
        margin: 38px 0 14px;
        padding-top: 28px;
      }
      h3 {
        font-size: 22px;
        margin: 28px 0 12px;
      }
      p, ul, ol, pre, figure {
        margin: 0 0 18px;
      }
      ul, ol {
        padding-left: 26px;
      }
      li {
        margin: 7px 0;
      }
      a {
        color: #0b5f58;
        font-weight: 700;
      }
      code {
        background: #f5f7f9;
        border: 1px solid #d8dee6;
        border-radius: 6px;
        font-size: 0.9em;
        padding: 0.1rem 0.3rem;
      }
      pre {
        background: #111827;
        border-radius: 8px;
        color: #eef2f7;
        overflow: auto;
        padding: 16px;
      }
      pre code {
        background: transparent;
        border: 0;
        color: inherit;
        padding: 0;
      }
      figure {
        text-align: center;
      }
      img {
        border: 1px solid #d8dee6;
        border-radius: 8px;
        height: auto;
        max-width: 100%;
      }
      figcaption {
        color: #667085;
        font-size: 14px;
        margin-top: 8px;
      }
      blockquote {
        border-left: 4px solid #0f766e;
        color: #475467;
        margin: 0 0 18px;
        padding: 6px 0 6px 16px;
      }
      .table-scroll {
        margin: 0 0 22px;
        max-width: 100%;
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
      }
      table {
        border-collapse: collapse;
        min-width: 100%;
        width: max-content;
      }
      th, td {
        border: 1px solid #d8dee6;
        padding: 10px 13px;
        text-align: left;
        vertical-align: top;
      }
      th {
        background: #f5f7f9;
        font-weight: 700;
      }
      tbody tr:nth-child(even) {
        background: #fbfcfd;
      }
      @media (max-width: 680px) {
        main {
          padding: 28px 18px 48px;
        }
        h1 {
          font-size: 30px;
        }
        h2 {
          font-size: 23px;
        }
      }
    </style>
  </head>
  <body>
    <main>${markdownToHtml(markdown, articleDir)}</main>
  </body>
</html>`;
}

function markdownToHtml(markdown, articleDir = "") {
  const lines = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const html = [];
  let paragraph = [];
  let listType = null;
  let inCode = false;
  let code = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    html.push(`<p>${inlineMarkdown(paragraph.join(" "))}</p>`);
    paragraph = [];
  };

  const closeList = () => {
    if (!listType) return;
    html.push(`</${listType}>`);
    listType = null;
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (line.startsWith("```")) {
      if (inCode) {
        html.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
        code = [];
        inCode = false;
      } else {
        flushParagraph();
        closeList();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      code.push(line);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }

    const table = parseMarkdownTable(lines, lineIndex);
    if (table) {
      flushParagraph();
      closeList();
      const headerCells = table.headers
        .map((cell, index) => `<th scope="col" style="text-align: ${table.alignments[index]}">${inlineMarkdown(cell)}</th>`)
        .join("");
      const bodyRows = table.rows
        .map(
          (row) =>
            `<tr>${row
              .map((cell, index) => `<td style="text-align: ${table.alignments[index]}">${inlineMarkdown(cell)}</td>`)
              .join("")}</tr>`
        )
        .join("");
      html.push(
        `<div class="table-scroll" role="region" aria-label="Scrollable data table" tabindex="0"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`
      );
      lineIndex = table.nextIndex - 1;
      continue;
    }

    const image = parseMarkdownImage(lines, lineIndex);
    if (image) {
      flushParagraph();
      closeList();
      const alt = image.alt;
      const src = resolveArticleAssetUrl(markdownLinkTarget(image.target), articleDir);
      html.push(
        `<figure><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy" />${
          alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ""
        }</figure>`
      );
      lineIndex = image.nextIndex - 1;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = Math.min(heading[1].length, 3);
      html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }

    const unordered = line.match(/^\s*[-*]\s+(.+)$/);
    if (unordered) {
      flushParagraph();
      if (listType !== "ul") {
        closeList();
        listType = "ul";
        html.push("<ul>");
      }
      html.push(`<li>${inlineMarkdown(unordered[1])}</li>`);
      continue;
    }

    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ordered) {
      flushParagraph();
      if (listType !== "ol") {
        closeList();
        listType = "ol";
        html.push("<ol>");
      }
      html.push(`<li>${inlineMarkdown(ordered[1])}</li>`);
      continue;
    }

    if (line.startsWith(">")) {
      flushParagraph();
      closeList();
      html.push(`<blockquote>${inlineMarkdown(line.replace(/^>\s?/, ""))}</blockquote>`);
      continue;
    }

    paragraph.push(line.trim());
  }

  if (inCode) html.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
  flushParagraph();
  closeList();
  return html.join("\n");
}

function rewriteArticleAssetUrls(html, articleDir) {
  return html.replace(/\b(src)=("([^"]*)"|'([^']*)')/gi, (_match, attribute, quoted, doubleValue, singleValue) => {
    const value = doubleValue ?? singleValue ?? "";
    const quote = quoted.startsWith("'") ? "'" : '"';
    return `${attribute}=${quote}${escapeHtml(resolveArticleAssetUrl(value, articleDir))}${quote}`;
  });
}

function resolveArticleAssetUrl(value, articleDir) {
  const target = markdownLinkTarget(value);
  if (!target || isExternalUrl(target)) return target;
  if (target.startsWith("/")) return target;

  const normalized = path.posix.normalize(path.posix.join(articleDir, target));
  if (normalized.startsWith("../")) return target;
  return `/media/${encodePath(normalized)}`;
}

function markdownLinkTarget(value) {
  const trimmed = String(value || "").trim().replace(/^<(.+)>$/, "$1");
  const match = trimmed.match(/^([^"' \t]+)(?:\s+["'][^"']*["'])?$/);
  return match ? match[1] : trimmed;
}

function isExternalUrl(value) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value);
}

function isMissingPathError(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function parseSrt(srt) {
  const normalized = srt.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized) return [];

  return normalized
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block.split("\n").filter(Boolean);
      const timingIndex = lines.findIndex((line) => line.includes("-->"));
      if (timingIndex === -1) return null;
      const [startRaw, endRaw] = lines[timingIndex].split("-->").map((value) => value.trim());
      return {
        start: captionTimeToSeconds(startRaw),
        end: captionTimeToSeconds(endRaw),
        text: lines.slice(timingIndex + 1).join(" ").replace(/<[^>]*>/g, "").trim(),
      };
    })
    .filter((cue) => cue && Number.isFinite(cue.start) && cue.text);
}

function parseVtt(vtt) {
  return parseSrt(
    vtt
      .replace(/^\uFEFF?WEBVTT.*?(\n\n|\r\n\r\n)/s, "")
      .replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, "$1,$2")
  );
}

function captionTimeToSeconds(value) {
  const clean = value.split(/\s+/)[0].replace(",", ".");
  const match = clean.match(/(?:(\d{2}):)?(\d{2}):(\d{2})\.(\d{3})/);
  if (!match) return Number.NaN;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const milliseconds = Number(match[4]);
  return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
}

function parseRange(rangeHeader, size) {
  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;

  let start;
  let end;

  if (match[1] === "" && match[2] === "") return null;
  if (match[1] === "") {
    const suffixLength = Number(match[2]);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

async function readRequestBody(req, limit = 1024 * 1024) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) {
      const error = new Error("Request body too large");
      error.statusCode = 413;
      throw error;
    }
  }
  return body;
}

function safeResolve(root, requestedPath) {
  const decoded = requestedPath.replace(/\\/g, "/");
  const resolved = path.resolve(root, decoded);
  const rootWithSeparator = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (resolved !== root && !resolved.startsWith(rootWithSeparator)) {
    const error = new Error("Invalid path");
    error.statusCode = 400;
    throw error;
  }
  return resolved;
}

function routeRemainder(pathname, prefix) {
  return decodeURIComponent(pathname.slice(prefix.length));
}

function sendJson(res, value, statusCode = 200) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.end(JSON.stringify(value));
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

function sendRedirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function parseCookies(cookieHeader) {
  return Object.fromEntries(
    cookieHeader
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        return index === -1
          ? [part, ""]
          : [decodeURIComponent(part.slice(0, index)), decodeURIComponent(part.slice(index + 1))];
      })
  );
}

function makeSessionCookie(sessionId) {
  const secure = cookieSecure ? "; Secure" : "";
  return `${sessionCookie}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(
    sessionTtlMs / 1000
  )}${secure}`;
}

function clearSessionCookie() {
  const secure = cookieSecure ? "; Secure" : "";
  return `${sessionCookie}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}

function contentDisposition(fileName) {
  const fallback = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function encodePath(value) {
  return value.split("/").map(encodeURIComponent).join("/");
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function base64Url(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function folderTitle(folder) {
  return humanTitle(folder)
    .replace(/[-_]+/g, " ")
    .replace(/\b(sql)\b/gi, "SQL")
    .replace(/\b(postgresql)\b/gi, "PostgreSQL")
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .trim();
}

function humanTitle(value) {
  const title = String(value)
    .replace(/_en$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return title === title.toLowerCase() ? title.replace(/\b\w/g, (letter) => letter.toUpperCase()) : title;
}

function formatBytes(bytes) {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const amount = bytes / 1024 ** exponent;
  return `${amount >= 10 || exponent === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[exponent]}`;
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function toDosDateTime(date) {
  const year = Math.max(date.getFullYear(), 1980);
  return {
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

const crcTable = new Uint32Array(256).map((_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

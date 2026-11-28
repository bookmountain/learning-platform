import { highlightLines } from "./highlight.js";

const panelKey = "learning-platform-file-panel-v1";
const preferredExtKey = "learning-platform-file-ext-v1";
const textResourceExts = new Set([".txt", ".sql", ".csv", ".json", ".md", ".markdown"]);
const imageExts = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
]);
const collapsedFolders = new Set([
  "node_modules",
  "bin",
  "obj",
  ".git",
  ".vs",
  ".idea",
  ".vscode",
  "packages",
  "dist",
  "build",
  "target",
  "__pycache__",
]);
const largeTreeEntryCount = 150;
const sourceExts = [
  ".py", ".js", ".ts", ".jsx", ".tsx", ".java", ".cs", ".cpp", ".cc", ".c", ".h", ".hpp", ".go", ".rs",
  ".kt", ".swift", ".rb", ".php", ".scala", ".sql", ".sh", ".dart", ".vue", ".svelte",
];
const urlPattern = /https?:\/\/[^\s<>"')\]]+/g;

export function isViewableResource(ext) {
  return ext === ".zip" || textResourceExts.has(ext) || sourceExts.includes(ext);
}

export function fileExt(name) {
  const base = name.split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function looksBinary(bytes) {
  const sample = bytes.subarray(0, 8000);
  return sample.includes(0);
}

export function buildFileTree(entries) {
  const root = { name: "", path: "", folders: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.name.split("/").filter(Boolean);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.folders.has(part)) {
        node.folders.set(part, {
          name: part,
          path: node.path ? `${node.path}/${part}` : part,
          folders: new Map(),
          files: [],
        });
      }
      node = node.folders.get(part);
    }
    node.files.push({ ...entry, label: parts.at(-1) || entry.name });
  }
  return root;
}

function isInCollapsedFolder(name) {
  return name.split("/").slice(0, -1).some((part) => collapsedFolders.has(part));
}

export function pickDefaultEntry(entries, preferredExt) {
  const candidates = entries.filter((entry) => entry.previewable !== false && !isInCollapsedFolder(entry.name));
  const pool = candidates.length ? candidates : entries;
  if (preferredExt) {
    const preferred = pool.find((entry) => fileExt(entry.name) === preferredExt);
    if (preferred) return preferred;
  }
  return (
    pool.find((entry) => sourceExts.includes(fileExt(entry.name))) ||
    pool.find((entry) => !imageExts.has(fileExt(entry.name)) && fileExt(entry.name) !== "") ||
    pool[0] ||
    null
  );
}

export function createFileViewer(els, { encodePath }) {
  const viewer = {
    lesson: null,
    resources: [],
    activeResource: null,
    activeEntry: null,
    entries: [],
    requestVersion: 0,
    objectUrl: null,
    open: localStorage.getItem(panelKey) !== "closed",
  };

  els.fileClose.addEventListener("click", () => {
    setOpen(false);
    hide();
  });

  els.fileCopy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(els.fileCode.textContent);
      flashCopy("Copied");
    } catch {
      flashCopy("Copy failed");
    }
  });

  function flashCopy(label) {
    els.fileCopy.textContent = label;
    setTimeout(() => {
      els.fileCopy.textContent = "Copy";
    }, 1400);
  }

  function setOpen(open) {
    viewer.open = open;
    localStorage.setItem(panelKey, open ? "open" : "closed");
  }

  function hide() {
    viewer.requestVersion += 1;
    els.filePanel.hidden = true;
  }

  function showLesson(lesson) {
    viewer.lesson = lesson;
    viewer.resources = (lesson?.resources || []).filter((resource) => isViewableResource(resource.ext));
    if (!viewer.open || !viewer.resources.length) {
      hide();
      return;
    }
    const firstArchive = viewer.resources.find((resource) => resource.ext === ".zip");
    showResource(firstArchive || viewer.resources[0], { scroll: false });
  }

  function showResource(resource, { scroll = true } = {}) {
    if (!viewer.resources.some((candidate) => candidate.path === resource.path)) {
      viewer.resources = [resource];
    }
    setOpen(true);
    viewer.activeResource = resource;
    els.filePanel.hidden = false;
    renderTabs();
    if (scroll) els.filePanel.scrollIntoView({ behavior: "smooth", block: "start" });

    if (resource.ext === ".zip") {
      loadArchive(resource);
    } else {
      els.filePanel.classList.add("no-tree");
      els.fileTree.innerHTML = "";
      els.fileDownload.href = resource.downloadUrl;
      loadContent(resource.name, resource.mediaUrl);
    }
  }

  function renderTabs() {
    els.fileTabs.innerHTML = "";
    for (const resource of viewer.resources) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "file-tab";
      tab.textContent = resource.name;
      tab.title = resource.name;
      tab.setAttribute("aria-pressed", String(resource.path === viewer.activeResource?.path));
      tab.addEventListener("click", () => showResource(resource, { scroll: false }));
      els.fileTabs.append(tab);
    }
  }

  async function loadArchive(resource) {
    const version = ++viewer.requestVersion;
    els.filePanel.classList.remove("no-tree");
    els.fileDownload.href = resource.downloadUrl;
    els.fileTree.innerHTML = `<p class="file-note">Reading archive...</p>`;
    setMessage("");

    try {
      const response = await fetch(`/api/zip/${encodePath(resource.path)}`);
      if (!response.ok) throw new Error(await response.text());
      const { entries } = await response.json();
      if (version !== viewer.requestVersion) return;

      viewer.entries = entries;
      if (!entries.length) {
        els.fileTree.innerHTML = "";
        setMessage("This archive is empty.");
        return;
      }

      const entry = pickDefaultEntry(entries, localStorage.getItem(preferredExtKey));
      els.filePanel.classList.toggle("no-tree", entries.length === 1);
      renderTree(entry);
      selectEntry(entry, { remember: false });
    } catch (error) {
      if (version !== viewer.requestVersion) return;
      els.fileTree.innerHTML = "";
      setMessage(`Could not read archive: ${error.message}`);
    }
  }

  function renderTree(selected) {
    const tree = buildFileTree(viewer.entries);
    const large = viewer.entries.length > largeTreeEntryCount;
    const selectedPath = selected?.name || "";
    els.fileTree.innerHTML = "";
    els.fileTree.append(renderFolder(tree, 0, large, selectedPath));
  }

  function renderFolder(node, depth, large, selectedPath) {
    const list = document.createElement("ul");
    list.className = "file-tree-list";

    for (const folder of node.folders.values()) {
      const item = document.createElement("li");
      const details = document.createElement("details");
      const onSelectedPath = selectedPath.startsWith(`${folder.path}/`);
      details.open = onSelectedPath || (!collapsedFolders.has(folder.name) && (!large || depth === 0));
      const summary = document.createElement("summary");
      summary.textContent = folder.name;
      details.append(summary);
      // Render children lazily so archives with huge vendored folders stay fast.
      const fill = () => {
        if (details.dataset.filled) return;
        details.dataset.filled = "true";
        details.append(renderFolder(folder, depth + 1, large, selectedPath));
      };
      if (details.open) fill();
      else details.addEventListener("toggle", fill, { once: true });
      item.append(details);
      list.append(item);
    }

    for (const file of node.files) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "file-tree-file";
      button.dataset.entry = file.name;
      button.textContent = file.label;
      button.title = file.name;
      button.setAttribute("aria-current", String(file.name === selectedPath));
      button.addEventListener("click", () => selectEntry(file, { remember: true }));
      item.append(button);
      list.append(item);
    }

    return list;
  }

  function selectEntry(entry, { remember }) {
    if (!entry || !viewer.activeResource) return;
    viewer.activeEntry = entry;
    for (const button of els.fileTree.querySelectorAll(".file-tree-file")) {
      button.setAttribute("aria-current", String(button.dataset.entry === entry.name));
    }
    const ext = fileExt(entry.name);
    if (remember && ext && !imageExts.has(ext)) localStorage.setItem(preferredExtKey, ext);

    if (entry.previewable === false) {
      els.filePath.textContent = entry.name;
      setMessage("This file is too large to preview. Download the archive to open it.");
      return;
    }
    const url = `/zip-entry/${encodePath(viewer.activeResource.path)}?entry=${encodeURIComponent(entry.name)}`;
    loadContent(entry.name, url);
  }

  async function loadContent(name, url) {
    const version = ++viewer.requestVersion;
    els.filePath.textContent = name;
    setMessage("Loading...");

    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(await response.text());
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (version !== viewer.requestVersion) return;

      const imageType = imageExts.get(fileExt(name));
      if (imageType) {
        showImage(new Blob([bytes], { type: imageType }), name);
        return;
      }
      if (looksBinary(bytes)) {
        setMessage("Binary file. Download the resource to open it.");
        return;
      }
      showCode(new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, ""), fileExt(name));
    } catch (error) {
      if (version !== viewer.requestVersion) return;
      setMessage(`Could not load file: ${error.message}`);
    }
  }

  function releaseObjectUrl() {
    if (viewer.objectUrl) URL.revokeObjectURL(viewer.objectUrl);
    viewer.objectUrl = null;
  }

  function setMessage(message) {
    releaseObjectUrl();
    els.fileCode.hidden = true;
    els.fileCopy.hidden = true;
    els.fileImage.hidden = true;
    els.fileMessage.hidden = !message;
    els.fileMessage.textContent = message;
  }

  function showCode(text, ext) {
    setMessage("");
    const lines = highlightLines(text.replace(/\r\n?/g, "\n").replace(/\n$/, ""), ext);
    const fragment = document.createDocumentFragment();
    lines.forEach((tokens, index) => {
      const row = document.createElement("span");
      row.className = "code-line";
      for (const token of tokens) {
        if (token.type === "plain") {
          appendLinkified(row, token.text);
        } else {
          const span = document.createElement("span");
          span.className = `tok-${token.type}`;
          appendLinkified(span, token.text);
          row.append(span);
        }
      }
      if (index < lines.length - 1) row.append("\n");
      fragment.append(row);
    });
    els.fileCode.replaceChildren(fragment);
    els.fileCode.style.setProperty("--gutter-digits", String(String(lines.length).length));
    els.fileCode.scrollTop = 0;
    els.fileCode.hidden = false;
    els.fileCopy.hidden = false;
  }

  function appendLinkified(row, text) {
    let cursor = 0;
    for (const match of text.matchAll(urlPattern)) {
      row.append(text.slice(cursor, match.index));
      const link = document.createElement("a");
      link.href = match[0];
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = match[0];
      row.append(link);
      cursor = match.index + match[0].length;
    }
    row.append(text.slice(cursor));
  }

  function showImage(blob, name) {
    setMessage("");
    viewer.objectUrl = URL.createObjectURL(blob);
    els.fileImage.src = viewer.objectUrl;
    els.fileImage.alt = name;
    els.fileImage.hidden = false;
  }

  return { showLesson, showResource, hide };
}

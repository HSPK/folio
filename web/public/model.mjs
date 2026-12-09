// Generated from frontend/models/index.ts; do not edit.

// frontend/models/authentication.ts
function accountIdentity(user) {
  return user ? JSON.stringify([user.scope ?? "", user.id ?? user.username]) : null;
}

// frontend/models/paths.ts
function normalizeNotePath(path) {
  return path.replace(/\\/g, "/");
}
function parentDirectory(path) {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}
function noteName(path) {
  const name = normalizeNotePath(path).split("/").at(-1) ?? "";
  return name.replace(/\.(?:md|markdown)$/i, "") || name;
}
function isReservedFileName(name) {
  return /^(con|prn|aux|nul|clock\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(name.split(".")[0].trimEnd());
}
function validatePortablePath(value, emptyMessage) {
  const path = normalizeNotePath(value.trim());
  if (!path) throw new Error(emptyMessage);
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) throw new Error("Use a path relative to the notes folder.");
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Remove empty, . or .. path segments.");
  }
  if (parts.some((part) => /[<>:"|?*\u0000-\u001F]/u.test(part) || /[. ]$/.test(part))) {
    throw new Error("Remove reserved characters and trailing spaces or periods.");
  }
  if (parts.some(isReservedFileName)) throw new Error("Reserved name, such as CON or NUL.");
  return { path, parts };
}
function validateNewNotePath(value) {
  const { path, parts } = validatePortablePath(value, "Enter a note path.");
  if (!/\.(md|markdown)$/i.test(parts.at(-1) ?? "")) throw new Error("Use .md or .markdown.");
  return path;
}
function validateNewDirectoryPath(value) {
  const { path, parts } = validatePortablePath(value, "Enter a folder path.");
  const forbidden = /* @__PURE__ */ new Set(["node_modules", "target", "venv", "__pycache__", "build", "dist"]);
  if (parts.some((part) => part.startsWith(".") || forbidden.has(part.toLowerCase()))) {
    throw new Error("Hidden and dependency folders cannot be created.");
  }
  return path;
}
function entryDestination(path, directory, replacementName = path.slice(path.lastIndexOf("/") + 1)) {
  const target = normalizeNotePath(directory).replace(/^\/+|\/+$/g, "");
  return target ? `${target}/${replacementName}` : replacementName;
}
function parseHiddenPatterns(value) {
  const patterns = [
    ...new Set(
      String(value ?? "").split(/\r\n|\r|\n/).map((line) => normalizeNotePath(line.trim())).filter((line) => line && !line.startsWith("#"))
    )
  ];
  if (patterns.length > 100 || patterns.some(
    (pattern) => pattern.length > 200 || pattern.startsWith("/") || pattern.split("/").some((part) => part === "..") || /[\u0000-\u001f\u007f]/u.test(pattern)
  )) {
    throw new Error("Use at most 100 relative hide patterns of up to 200 characters.");
  }
  return patterns;
}
function createHiddenPathMatcher(patterns) {
  const expressions = patterns.map((pattern) => {
    const base = pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
    const source = base.split("/").map((part, index, parts) => {
      const last = index === parts.length - 1;
      if (part === "**") return last ? ".*" : "(?:[^/]+/)*";
      return part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]") + (last ? "" : "/");
    }).join("");
    const suffix = "(?:/.*)?";
    return new RegExp(base.includes("/") ? `^${source}${suffix}$` : `(?:^|/)${source}${suffix}$`, "i");
  });
  return (value) => {
    const path = normalizeNotePath(value);
    return expressions.some((expression) => expression.test(path));
  };
}

// frontend/models/page-links.ts
var compact = /^[A-Za-z0-9_-]{21}[AQgw]$/;
var eight = /^[A-Za-z0-9_-]{8}$/;
var ids = /* @__PURE__ */ new Map();
var codes = /* @__PURE__ */ new Map();
function rememberPageCode(kind, id, code) {
  if (typeof code !== "string" || !eight.test(code)) return;
  ids.set(`${kind}/${code}`, id);
  codes.set(`${kind}/${id}`, code);
}
function clearPageCodes() {
  ids.clear();
  codes.clear();
}
var unresolvedPage = (url) => /^\/[np]\/[A-Za-z0-9_-]{8}$/.test(url.pathname);
function shortId(hex) {
  if (!/^[a-f0-9]{32}$/i.test(hex)) throw new Error("Invalid link identity.");
  return btoa(String.fromCharCode(...Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function expandId(id) {
  if (!compact.test(id)) throw new Error("Invalid short link.");
  return Array.from(
    atob(id.replace(/-/g, "+").replace(/_/g, "/") + "=="),
    (char) => char.charCodeAt(0).toString(16).padStart(2, "0")
  ).join("");
}
var isPublicPage = (path) => path === "/share" || path.startsWith("/s/");
var isShareId = (id) => eight.test(id) || compact.test(id) || /^[a-f0-9]{64}$/i.test(id);
var shortShareId = (token) => eight.test(token) || compact.test(token) ? token : shortId(token.slice(0, 32));
var shareIdFromUrl = (url) => url.pathname === "/share" ? url.searchParams.get("share") : url.pathname.startsWith("/s/") ? url.pathname.slice(3) : null;
function expandedPageUrl(value) {
  const url = new URL(value);
  if (unresolvedPage(url)) {
    const id = ids.get(url.pathname.slice(1));
    if (!id) return url;
    url.searchParams.set(url.pathname[1] === "n" ? "document" : "project", id);
    url.pathname = "/";
  } else if (url.pathname.startsWith("/n/") && compact.test(url.pathname.slice(3))) {
    const hex = expandId(url.pathname.slice(3));
    url.searchParams.set(
      "document",
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    );
    url.pathname = "/";
  } else if (url.pathname.startsWith("/p/") && (url.pathname === "/p/default" || compact.test(url.pathname.slice(3)))) {
    const id = url.pathname.slice(3);
    url.searchParams.set("project", id === "default" ? id : expandId(id));
    url.pathname = "/";
  }
  return url;
}
function compactPageUrl(value) {
  const url = new URL(value);
  const document = url.searchParams.get("document");
  const project = url.searchParams.get("project");
  if (isPublicPage(url.pathname)) {
    const token = shareIdFromUrl(url);
    if (token && isShareId(token)) {
      url.pathname = `/s/${shortShareId(token)}`;
      url.searchParams.delete("share");
    }
  } else if (url.pathname === "/" || url.pathname === "/index.html") {
    if (document) url.pathname = `/n/${codes.get("n/" + document) ?? shortId(document.replaceAll("-", ""))}`;
    else if (project)
      url.pathname = `/p/${project === "default" ? project : codes.get("p/" + project) ?? shortId(project)}`;
  } else return url;
  url.searchParams.delete("project");
  url.searchParams.delete("document");
  return url;
}

// frontend/models/navigation.ts
var resourceIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
var isResourceId = (value) => typeof value === "string" && resourceIdPattern.test(value);
function noteDisplayTitle(document) {
  return document.title?.trim() || noteName(document.path);
}
function browserDocumentTitle(document, modified = false) {
  if (!document) return "Folio";
  const title = noteDisplayTitle(document);
  return `${title}${modified ? " *" : ""} \u2014 Folio`;
}
function readLaunchUrl(value) {
  const url = new URL(value);
  const ordinaryFragments = [];
  let token = null;
  for (const part of url.hash.slice(1).split("&")) {
    const match = /^token=([a-f0-9]+)$/i.exec(part);
    if (match) token ??= match[1];
    else ordinaryFragments.push(part);
  }
  if (token !== null) url.hash = ordinaryFragments.join("&");
  return { url, token };
}
function readNoteRoute(value) {
  const url = expandedPageUrl(value);
  if (/^\/[np]\//.test(url.pathname)) throw new Error("Invalid short link.");
  if (url.searchParams.has("file") || url.searchParams.has("path"))
    throw new Error("Path-based document URLs are no longer supported.");
  const id = url.searchParams.get("document");
  if (id !== null && !isResourceId(id)) throw new Error("Use a UUID v7 document URL.");
  return { id, hash: url.hash };
}
function makeNoteUrl(value, id, hash2 = "") {
  if (id != null && !isResourceId(id)) throw new Error("A document URL requires a UUID v7.");
  const url = expandedPageUrl(value);
  url.searchParams.delete("file");
  url.searchParams.delete("asset");
  url.searchParams.delete("path");
  if (id && !isPublicPage(url.pathname)) url.searchParams.set("document", id);
  else url.searchParams.delete("document");
  url.hash = hash2;
  return url;
}
var RequestGate = class {
  #ticket = null;
  next() {
    return this.#ticket = /* @__PURE__ */ Symbol("folio-request");
  }
  isCurrent(ticket) {
    return ticket === this.#ticket;
  }
  invalidate() {
    this.#ticket = null;
  }
};

// frontend/models/document.ts
var MAX_MARKDOWN_BYTES = 4 * 1024 * 1024;
var encoder = new TextEncoder();
function normalizeEditorText(text) {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}
function createDocumentModel(document) {
  const raw = document.bom && !document.content.startsWith("\uFEFF") ? `\uFEFF${document.content}` : document.content;
  const bom = raw.startsWith("\uFEFF");
  const source = bom ? raw.slice(1) : raw;
  const counts = /* @__PURE__ */ new Map();
  let lineEnding = null;
  for (let index = 0; index < source.length; index += 1) {
    let ending;
    if (source[index] === "\r") {
      ending = source[index + 1] === "\n" ? "\r\n" : "\r";
      if (ending === "\r\n") index += 1;
    } else if (source[index] === "\n") ending = "\n";
    else continue;
    lineEnding ??= ending;
    counts.set(ending, (counts.get(ending) ?? 0) + 1);
  }
  for (const [ending, count] of counts) if (count > (counts.get(lineEnding ?? "") ?? 0)) lineEnding = ending;
  return {
    id: document.id,
    project: document.project,
    path: document.path,
    content: raw,
    html: document.html,
    version: document.version,
    title: typeof document.title === "string" ? document.title : null,
    text: normalizeEditorText(source),
    format: { bom, lineEnding: lineEnding ?? "\n", mixed: counts.size > 1 }
  };
}
function isDirty(document, editorText) {
  return Boolean(document && normalizeEditorText(editorText) !== document.text);
}
function serializeEditorText(document, editorText) {
  const text = normalizeEditorText(editorText);
  if (text === document.text) return document.content;
  const bom = document.format.bom ? "\uFEFF" : "";
  if (!document.format.mixed)
    return bom + (document.format.lineEnding === "\n" ? text : text.replace(/\n/g, document.format.lineEnding));
  let from = 0;
  while (from < document.text.length && from < text.length && document.text[from] === text[from]) from += 1;
  let oldTo = document.text.length;
  let newTo = text.length;
  while (oldTo > from && newTo > from && document.text[oldTo - 1] === text[newTo - 1]) {
    oldTo--;
    newTo--;
  }
  const source = bom ? document.content.slice(1) : document.content;
  let raw = 0;
  let normalized = 0;
  const [rawFrom, rawTo] = [from, oldTo].map((target) => {
    while (normalized < target) {
      raw += source[raw] === "\r" && source[raw + 1] === "\n" ? 2 : 1;
      normalized++;
    }
    return raw;
  });
  const prefix = source.slice(0, rawFrom);
  const suffix = source.slice(rawTo);
  let changed = text.slice(from, newTo).replace(/\n/g, document.format.lineEnding);
  if (!changed && prefix.endsWith("\r") && suffix.startsWith("\n")) changed = "\r";
  else if (changed) {
    if (prefix.endsWith("\r") && changed.startsWith("\n")) changed = "\r" + changed;
    if (changed.endsWith("\r") && suffix.startsWith("\n")) changed += "\n";
  }
  return bom + prefix + changed + suffix;
}
function createSaveSnapshot(document, editorText) {
  return Object.freeze({
    id: document.id,
    path: document.path,
    version: document.version,
    text: normalizeEditorText(editorText),
    content: serializeEditorText(document, editorText)
  });
}
function reconcileSave(snapshot, response, currentEditorText) {
  if (!isResourceId(snapshot.id) || response.id !== snapshot.id)
    throw new Error("The service returned a different note after saving.");
  const document = createDocumentModel(response);
  const currentText = normalizeEditorText(currentEditorText);
  const text = currentText === snapshot.text ? document.text : currentText;
  return { document, text, dirty: isDirty(document, text) };
}
function markdownByteLength(content) {
  return encoder.encode(content).byteLength;
}
function formatByteCount(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

// shared/objects.ts
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// frontend/models/drafts.ts
var hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
var position = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function decodedSelection(value) {
  if (value === null) return null;
  if (!isRecord(value) || !position(value.from) || !position(value.to))
    throw new Error("This local recovery selection is invalid.");
  return Object.freeze({ from: value.from, to: value.to });
}
function decodedDraftIdentity(value) {
  if (!value.scope || !hash(value.secret)) throw new Error("Recovery key unavailable. Reconnect before closing.");
  return Object.freeze({ scope: value.scope, secret: value.secret });
}
function decodedDraft(value) {
  if (!isRecord(value) || value.project !== null && typeof value.project !== "string" || !isResourceId(value.document) || typeof value.path !== "string" || typeof value.source !== "string" || typeof value.version !== "string" || !value.version || value.room !== null && typeof value.room !== "string" || typeof value.updates !== "string" || value.updates.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.updates) || typeof value.unmerged !== "boolean" || typeof value.tab !== "string" || !value.tab || typeof value.keep !== "boolean")
    throw new Error("This local recovery record is invalid.");
  return Object.freeze({
    project: value.project,
    document: value.document,
    path: value.path,
    source: value.source,
    version: value.version,
    room: value.room,
    updates: value.updates,
    unmerged: value.unmerged,
    selection: decodedSelection(value.selection),
    tab: value.tab,
    keep: value.keep
  });
}
function decodedEncryptedDraft(value) {
  if (!isRecord(value) || !hash(value.key) || !hash(value.document) || !hash(value.owner) || typeof value.generation !== "string" || !/^[a-f0-9]{32}$/i.test(value.generation) || typeof value.updated !== "number" || !Number.isFinite(value.updated) || value.updated < 0 || !(value.iv instanceof Uint8Array) || value.iv.byteLength !== 12 || typeof value.compressed !== "boolean" || !(value.payload instanceof ArrayBuffer) && !(value.payload instanceof Blob))
    throw new Error("This encrypted recovery record is invalid.");
  return {
    key: value.key,
    document: value.document,
    owner: value.owner,
    generation: value.generation,
    updated: value.updated,
    iv: new Uint8Array(value.iv),
    compressed: value.compressed,
    payload: value.payload
  };
}

// frontend/models/folder-permissions.ts
function nearestRule(project, directory) {
  for (let path = directory; path; path = parentDirectory(path)) {
    if (Object.hasOwn(project.folders, path)) return path;
  }
  return null;
}
function folderAccess(project, directory) {
  const path = nearestRule(project, directory);
  return path === null ? project.owned ? project.shared : project.access : project.folders[path];
}
function fileAccess(project, path) {
  return Object.hasOwn(project.pages, path) ? project.pages[path] : folderAccess(project, parentDirectory(path));
}
function canCreateInFolder(scope, directory) {
  return typeof scope === "boolean" ? scope : scope.owned || folderAccess(scope, directory) === "edit";
}
function hasRuleAtOrBelow(project, path) {
  return [project.pages, project.folders].some(
    (rules) => Object.keys(rules).some((entry) => entry === path || entry.startsWith(`${path}/`))
  );
}
function canCreateAt(scope, path) {
  return typeof scope === "boolean" ? scope : scope.owned || canCreateInFolder(scope, parentDirectory(path)) && !hasRuleAtOrBelow(scope, path);
}
function movableSource(project, path, kind) {
  return project.owned || canCreateInFolder(project, parentDirectory(path)) && (kind === "directory" ? folderAccess(project, path) : fileAccess(project, path)) === "edit" && !hasRuleAtOrBelow(project, path);
}
function movableEntry(project, path, kind, destination) {
  return movableSource(project, path, kind) && !hasRuleAtOrBelow(project, destination) && (project.owned || canCreateInFolder(project, parentDirectory(destination)) && nearestRule(project, parentDirectory(path)) === nearestRule(project, parentDirectory(destination)));
}

// frontend/models/library.ts
function fileLabel(file) {
  return file.title?.trim() || noteName(file.name);
}
var noteSearchCache = /* @__PURE__ */ new WeakMap();
function filterNotes(files, query) {
  const needle = normalizeNotePath(query.trim()).toLowerCase();
  if (!needle) return files;
  return files.filter((file) => {
    let searchable = noteSearchCache.get(file);
    if (!searchable || searchable.path !== file.path || searchable.name !== file.name || searchable.title !== file.title) {
      searchable = {
        path: file.path,
        name: file.name,
        title: file.title,
        normalizedPath: file.path.toLowerCase(),
        normalizedName: file.name.toLowerCase(),
        normalizedTitle: file.title?.toLowerCase() ?? ""
      };
      noteSearchCache.set(file, searchable);
    }
    return searchable.normalizedPath.includes(needle) || searchable.normalizedName.includes(needle) || searchable.normalizedTitle.includes(needle);
  });
}
function sameTreeStructure(left, right) {
  return left.length === right.length && left.every((entry, index) => {
    const other = right[index];
    return other && (entry.id ?? null) === (other.id ?? null) && entry.path === other.path && entry.name === other.name;
  });
}
function sameTreeEntries(left, right) {
  return sameTreeStructure(left, right) && left.every((entry, index) => (entry.title ?? null) === (right[index].title ?? null));
}
var treeCollator = new Intl.Collator(void 0, { numeric: true, sensitivity: "base" });
function buildFileTree(files, directories = [], includeEmpty = true) {
  const root = { name: "", title: null, path: "", directories: /* @__PURE__ */ new Map(), files: [] };
  const matchingDirectories = includeEmpty ? null : /* @__PURE__ */ new Map();
  const ensureChild = (parent, name) => {
    let child = parent.directories.get(name);
    if (!child) {
      child = {
        name,
        title: null,
        path: parent.path ? `${parent.path}/${name}` : name,
        directories: /* @__PURE__ */ new Map(),
        files: []
      };
      parent.directories.set(name, child);
      matchingDirectories?.set(child.path, child);
    }
    return child;
  };
  const ensurePath = (path, includeLeaf) => {
    const normalized = normalizeNotePath(path);
    let parent = root;
    let start = 0;
    while (start < normalized.length) {
      const slash = normalized.indexOf("/", start);
      if (slash < 0) return includeLeaf ? ensureChild(parent, normalized.slice(start)) : parent;
      parent = ensureChild(parent, normalized.slice(start, slash));
      start = slash + 1;
    }
    return parent;
  };
  for (const file of files) ensurePath(file.path, false).files.push(file);
  for (const directory of directories) {
    const branch = matchingDirectories ? matchingDirectories.get(normalizeNotePath(directory.path)) : ensurePath(directory.path, true);
    if (!branch) continue;
    branch.id = directory.id;
    if (directory.title) branch.title = directory.title;
  }
  const compare = (a, b) => treeCollator.compare(a.title ?? a.name, b.title ?? b.name);
  const finish = (branch) => ({
    id: branch.id,
    name: branch.name,
    title: branch.title,
    path: branch.path,
    directories: [...branch.directories.values()].sort(compare).map(finish),
    files: [...branch.files].sort(compare)
  });
  return finish(root);
}

// frontend/models/preferences.ts
function createPreferenceDefaults() {
  return {
    imageDirectory: "assets/images",
    imageCompression: "original",
    imageMaxEdge: 0,
    imageQuality: 85,
    autoSaveDelayMs: 1e3,
    defaultView: "live",
    sourceLineWrap: true,
    spellcheck: true,
    fontSizePx: 17,
    lineHeightPercent: 175,
    density: "comfortable",
    defaultSidebar: "files",
    sidebarOpen: true,
    hiddenPatterns: [],
    treeRefreshSeconds: 0,
    largeDocumentThresholdKib: 768,
    previewDelayMs: 300,
    outlineDelayMs: 75,
    reducedMotion: false,
    highContrast: false,
    strongFocus: true
  };
}

// frontend/models/projects.ts
function projectSharing(value) {
  if (value !== "private" && value !== "read" && value !== "edit") throw new Error("Choose valid project permissions.");
  return value;
}
function documentSharing(value) {
  if (value === "publicRead" || value === "publicEdit") return value;
  return folderSharing(value);
}
var folderSharing = (value) => value === "inherit" ? value : projectSharing(value);
function projectSource(value) {
  if (value !== "new" && value !== "folder") throw new Error("Choose new or folder as the project source.");
  return value;
}
function ownedProjectChange(value) {
  return value.action === "document" ? Object.freeze({
    ...value,
    publicOptions: value.publicOptions ? Object.freeze({ ...value.publicOptions }) : void 0
  }) : Object.freeze({ ...value });
}

// frontend/models/word-count.ts
function createWordCounter(segmenter = new Intl.Segmenter(void 0, { granularity: "word" })) {
  let lines = null;
  let counts = [];
  let total = 0;
  const countLine = (line) => {
    let count = 0;
    for (const word of segmenter.segment(line)) if (word.isWordLike) count++;
    return count;
  };
  return {
    count(source) {
      source = String(source);
      const nextLines = source.split("\n");
      if (lines === null) {
        counts = new Array(nextLines.length).fill(0);
        let line = 0;
        let lineEnd = nextLines[0]?.length ?? 0;
        for (const word of segmenter.segment(source)) {
          if (!word.isWordLike) continue;
          while (word.index > lineEnd && line + 1 < nextLines.length) {
            line++;
            lineEnd += nextLines[line].length + 1;
          }
          counts[line]++;
          total++;
        }
        lines = nextLines;
        return total;
      }
      const nextCounts = new Array(nextLines.length);
      let prefix = 0;
      while (prefix < lines.length && prefix < nextLines.length && lines[prefix] === nextLines[prefix]) {
        nextCounts[prefix] = counts[prefix];
        prefix++;
      }
      let oldEnd = lines.length;
      let nextEnd = nextLines.length;
      while (oldEnd > prefix && nextEnd > prefix && lines[oldEnd - 1] === nextLines[nextEnd - 1]) {
        oldEnd--;
        nextEnd--;
      }
      for (let index = prefix; index < oldEnd; index++) total -= counts[index];
      for (let index = prefix; index < nextEnd; index++) {
        nextCounts[index] = countLine(nextLines[index]);
        total += nextCounts[index];
      }
      for (let offset = 0; oldEnd + offset < lines.length; offset++)
        nextCounts[nextEnd + offset] = counts[oldEnd + offset];
      lines = nextLines;
      counts = nextCounts;
      return total;
    }
  };
}

// frontend/models/workspace-lists.ts
function sameWorkspaceNote(note, project, id) {
  return note.project === project && note.id === id;
}
function restoredWorkspaceNote(workspace, requested, saved) {
  const recent = workspace.recent.filter((note) => !requested || note.project === requested);
  return [...recent, ...workspace.favorites].find(
    (note) => saved && (!requested || note.project === requested) && sameWorkspaceNote(note, saved.project, saved.id)
  ) ?? recent[0] ?? null;
}
export {
  MAX_MARKDOWN_BYTES,
  RequestGate,
  accountIdentity,
  browserDocumentTitle,
  buildFileTree,
  canCreateAt,
  canCreateInFolder,
  clearPageCodes,
  compactPageUrl,
  createDocumentModel,
  createHiddenPathMatcher,
  createPreferenceDefaults,
  createSaveSnapshot,
  createWordCounter,
  decodedDraft,
  decodedDraftIdentity,
  decodedEncryptedDraft,
  documentSharing,
  entryDestination,
  expandedPageUrl,
  fileAccess,
  fileLabel,
  filterNotes,
  folderAccess,
  folderSharing,
  formatByteCount,
  isDirty,
  isPublicPage,
  isReservedFileName,
  isResourceId,
  isShareId,
  makeNoteUrl,
  markdownByteLength,
  movableEntry,
  movableSource,
  normalizeEditorText,
  normalizeNotePath,
  noteDisplayTitle,
  noteName,
  ownedProjectChange,
  parentDirectory,
  parseHiddenPatterns,
  projectSharing,
  projectSource,
  readLaunchUrl,
  readNoteRoute,
  reconcileSave,
  rememberPageCode,
  restoredWorkspaceNote,
  sameTreeEntries,
  sameTreeStructure,
  sameWorkspaceNote,
  serializeEditorText,
  shareIdFromUrl,
  shortShareId,
  unresolvedPage,
  validateNewDirectoryPath,
  validateNewNotePath
};

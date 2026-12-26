import { MAX_ATTACHMENT_BYTES, MAX_THUMBNAIL_CHARS, UPLOAD_CHUNK_BYTES } from "../shared/attachments";
import type { Theme } from "./ui";

/**
 * The page inside the editor's upload frame. It talks to the host component with
 * `window.parent.postMessage`, every message an object with a `taskbook` field:
 *
 * - page → host: `call` `{ req, method, input }` with method `begin`, `chunk`, `finish` or `abort`,
 *   which the host forwards to the plugin's RPCs; `uploaded` `{ name }`; `failed` `{ name, error }`.
 * - host → page: `reply` `{ req, ok, result | error }` for each call. The page only answers
 *   replies, so it needs no handshake.
 *
 * Files come from two pickers (images, any file), a drop anywhere on the page, or a paste. An image
 * is re-encoded as WebP (JPEG where WebP is missing) at quality 0.85 with its long side at most
 * 2560 px, unless it is already under 1 MB and within 2560 px or the re-encode is not smaller. Every
 * decodable image also gets a 256 px preview. Files go one at a time, in chunks of
 * UPLOAD_CHUNK_BYTES, each call awaited. `window.__taskbookUploads` collects each file's outcome,
 * for headless tests.
 */

/** A theme colour fit to put into CSS; anything unexpected becomes `fallback`. */
function cssColor(value: string, fallback: string): string {
  return /^[#a-zA-Z0-9(),.%\s-]+$/.test(value) ? value : fallback;
}

/** True for a light foreground colour, that is a dark theme. Only `#rgb` and `#rrggbb` are read. */
function isDark(foreground: string): boolean | null {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(foreground.trim())?.[1];
  if (!hex) return null;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const channel = (i: number) => Number.parseInt(full.slice(i, i + 2), 16);
  const [r, g, b] = [channel(0), channel(2), channel(4)];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 128;
}

export function uploadPage(theme: Theme): string {
  const c = theme.colors;
  const dark = isDark(c.foreground);
  const config = {
    maxBytes: MAX_ATTACHMENT_BYTES,
    chunkBytes: UPLOAD_CHUNK_BYTES,
    maxThumbnailChars: MAX_THUMBNAIL_CHARS,
  };
  // `<` escaped so no value can close the script element.
  const configJson = JSON.stringify(config).replace(/</g, "\\u003c");
  return `<!doctype html>
<html><head><meta charset="utf-8">
<style>
  :root {
    color-scheme: ${dark === null ? "light dark" : dark ? "dark" : "light"};
    --fg: ${cssColor(c.foreground, "CanvasText")};
    --muted: ${cssColor(c.foregroundMuted, "GrayText")};
    --border: ${cssColor(c.border, "GrayText")};
    --surface: ${cssColor(c.surface1, "Canvas")};
    --surface2: ${cssColor(c.surface2, "Canvas")};
    --accent: ${cssColor(c.accent, "Highlight")};
    --danger: ${cssColor(c.statusDanger, "red")};
    --success: ${cssColor(c.statusSuccess, "green")};
    font: 13px/1.4 system-ui, sans-serif;
  }
  html, body { margin: 0; background: var(--surface); color: var(--fg); }
  #zone { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px; border: 1px dashed var(--border);
    border-radius: 6px; background: var(--surface); }
  #zone.over { border: 1px solid var(--accent); }
  label.btn { padding: 6px 12px; border-radius: 6px; background: var(--surface2); font-weight: 600; cursor: pointer; white-space: nowrap; }
  label.btn input { display: none; }
  #paste { flex: 1 1 140px; min-height: 18px; padding: 5px 8px; border: 1px solid transparent; border-radius: 6px;
    color: var(--muted); outline: none; cursor: text; }
  #paste:focus { border-color: var(--accent); }
  #status div { margin-top: 4px; overflow-wrap: anywhere; color: var(--muted); }
  #status .ok { color: var(--success); }
  #status .err { color: var(--danger); }
</style></head><body>
<div id="zone">
  <label class="btn">Image&hellip;<input id="pickImage" type="file" accept="image/*" multiple></label>
  <label class="btn">File&hellip;<input id="pickAny" type="file" multiple></label>
  <div id="paste" contenteditable="true" inputmode="none" role="textbox" aria-label="Paste files here"></div>
</div>
<div id="status"></div>
<script>
(function () {
  var CONFIG = ${configJson};
  var MAX_SIDE = 2560, SMALL = 1024 * 1024, QUALITY = 0.85, THUMB_SIDE = 256, THUMB_QUALITY = 0.8, LINES = 5;
  var touch = /^(android|ios)$/.test(document.documentElement.dataset.paseoPlatform || "");
  var HINT = touch ? "Tap here, then paste" : "Drop files here, or click and paste";
  var paste = document.getElementById("paste"), zone = document.getElementById("zone"), statusEl = document.getElementById("status");
  var outcomes = (window.__taskbookUploads = []);
  paste.textContent = HINT;

  function sizeText(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
    if (n >= 1024) return Math.round(n / 1024) + " KB";
    return n + " B";
  }
  function tooLarge(name, size) {
    return name + " is " + sizeText(size) + "; an attachment may be at most " + sizeText(CONFIG.maxBytes) + ".";
  }
  function line(text, cls) {
    var el = document.createElement("div");
    el.textContent = text;
    el.className = cls || "";
    statusEl.prepend(el);
    while (statusEl.children.length > LINES) statusEl.lastChild.remove();
    return {
      set: function (t, cls) { el.textContent = t; el.className = cls || ""; },
    };
  }

  // Requests to the host, which forwards them to the plugin; one reply per request.
  var nextReq = 1, pending = {};
  function post(message) { window.parent.postMessage(message, "*"); }
  function call(method, input) {
    return new Promise(function (resolve, reject) {
      var req = nextReq++;
      pending[req] = { resolve: resolve, reject: reject };
      post({ taskbook: "call", req: req, method: method, input: input });
    });
  }
  window.addEventListener("message", function (event) {
    var m = event.data;
    if (!m || typeof m !== "object" || m.taskbook !== "reply" || !pending[m.req]) return;
    var p = pending[m.req];
    delete pending[m.req];
    if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
  });

  function toBlob(canvas, type, quality) {
    return new Promise(function (resolve) { canvas.toBlob(resolve, type, quality); });
  }
  function draw(bmp, scale) {
    var canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    var ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return canvas;
  }
  // JPEG has no transparency: paint white behind the image first.
  function flatten(canvas) {
    var ctx = canvas.getContext("2d");
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  function thumbnail(bmp) {
    var canvas = draw(bmp, Math.min(1, THUMB_SIDE / Math.max(bmp.width, bmp.height)));
    var url = canvas.toDataURL("image/webp", THUMB_QUALITY);
    if (url.indexOf("data:image/webp") !== 0) { flatten(canvas); url = canvas.toDataURL("image/jpeg", THUMB_QUALITY); }
    return url.length <= CONFIG.maxThumbnailChars ? url : null;
  }
  function renamed(name, ext) { return (name || "image").replace(/\\.[^.]*$/, "") + "." + ext; }

  // The blob to send, its name, and a preview for images the page can decode.
  async function prepare(file) {
    var type = file.type || "";
    if (type.indexOf("image/") !== 0) return { blob: file, name: file.name, thumb: null };
    var bmp;
    try { bmp = await createImageBitmap(file); } catch (e) { return { blob: file, name: file.name, thumb: null }; }
    var thumb = thumbnail(bmp);
    var shrinkable = /^image\\/(png|jpeg|webp|bmp|avif|heic|heif)$/.test(type);
    var scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    if (!shrinkable || (scale === 1 && file.size <= SMALL)) return { blob: file, name: file.name, thumb: thumb };
    var canvas = draw(bmp, scale);
    var blob = await toBlob(canvas, "image/webp", QUALITY), ext = "webp";
    if (!blob || blob.type !== "image/webp") { flatten(canvas); blob = await toBlob(canvas, "image/jpeg", QUALITY); ext = "jpg"; }
    if (!blob || (scale === 1 && blob.size >= file.size)) return { blob: file, name: file.name, thumb: thumb };
    return { blob: blob, name: renamed(file.name, ext), thumb: thumb };
  }

  function base64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { var s = String(reader.result); resolve(s.slice(s.indexOf(",") + 1)); };
      reader.onerror = function () { reject(reader.error); };
      reader.readAsDataURL(blob);
    });
  }

  async function upload(file) {
    var name = file.name || "file";
    var status = line(name + ": preparing\\u2026");
    try {
      var p = await prepare(file);
      name = p.name || name;
      if (p.blob.size > CONFIG.maxBytes) throw new Error(tooLarge(name, p.blob.size));
      var begun = await call("begin", { name: name, mime: p.blob.type || "application/octet-stream", size: p.blob.size });
      var chunks = Math.max(1, Math.ceil(p.blob.size / CONFIG.chunkBytes)), done;
      try {
        for (var i = 0; i < chunks; i++) {
          status.set(name + ": sending " + Math.round((i / chunks) * 100) + "%");
          var data = await base64(p.blob.slice(i * CONFIG.chunkBytes, (i + 1) * CONFIG.chunkBytes));
          await call("chunk", { uploadId: begun.uploadId, seq: i, data: data });
        }
        status.set(name + ": saving\\u2026");
        done = await call("finish", { uploadId: begun.uploadId, thumbnail: p.thumb });
      } catch (e) {
        call("abort", { uploadId: begun.uploadId }).catch(function () {});
        throw e;
      }
      status.set("Attached " + done.name + " (" + sizeText(done.size) + ")", "ok");
      outcomes.push({ ok: true, name: done.name, size: done.size, sha256: done.sha256, chunks: chunks, thumbnail: !!p.thumb });
      post({ taskbook: "uploaded", name: done.name });
    } catch (e) {
      var error = String((e && e.message) || e);
      status.set(name + ": " + error, "err");
      outcomes.push({ ok: false, name: name, error: error });
      post({ taskbook: "failed", name: name, error: error });
    }
  }

  // One file at a time, in the order they came, across pickers, drops and pastes.
  var queue = Promise.resolve();
  function enqueue(files) {
    files.forEach(function (file) { queue = queue.then(function () { return upload(file); }); });
  }

  ["pickImage", "pickAny"].forEach(function (id) {
    var input = document.getElementById(id);
    input.addEventListener("change", function () {
      var files = Array.from(input.files || []);
      input.value = "";
      enqueue(files);
    });
  });

  document.addEventListener("dragover", function (e) { e.preventDefault(); zone.classList.add("over"); });
  document.addEventListener("dragleave", function () { zone.classList.remove("over"); });
  document.addEventListener("drop", function (e) {
    e.preventDefault();
    zone.classList.remove("over");
    enqueue(Array.from((e.dataTransfer && e.dataTransfer.files) || []));
  });

  document.addEventListener("paste", function (e) {
    e.preventDefault();
    var cd = e.clipboardData, files = Array.from((cd && cd.files) || []);
    if (!files.length && cd) {
      Array.from(cd.items || []).forEach(function (item) {
        var f = item.kind === "file" ? item.getAsFile() : null;
        if (f) files.push(f);
      });
    }
    if (!files.length) { line("The clipboard holds no file or image.", "err"); return; }
    // A pasted screenshot often has no name.
    enqueue(files.map(function (f, i) {
      return f.name ? f : new File([f], "pasted-" + (i + 1) + "." + ((f.type.split("/")[1] || "bin").replace(/\\W.*$/, "")), { type: f.type });
    }));
  });
  // The paste box takes no typing: whatever lands there is replaced by the hint.
  paste.addEventListener("input", function () { paste.textContent = HINT; });
})();
</script></body></html>`;
}

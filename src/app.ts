
import 'vlitejs/vlite.css';

// @ts-ignore -- vLite.js may not expose compatible declarations under TypeScript 7.
import Vlitejs from 'vlitejs';
// @ts-ignore -- plugin declarations may be missing; the plugin is runtime-compatible.
import VlitejsVolumeBar from 'vlitejs/plugins/volume-bar.js';

type Tone = "info" | "error" | "success";
type ResultState = "empty" | "loading" | "ready";

const MAX_IMAGE_BYTES = 100 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 500;
const MAX_HISTORY_ITEMS = 8;
const HF_SPACE = new URL("https://cbensimon-wan2-2-fp8da-aoti-preview2.hf.space");

const rawWorkerUrl = (import.meta.env.PUBLIC_WORKER_URL as string | undefined)?.trim();

if (!rawWorkerUrl) {
  throw new Error("Falta PUBLIC_WORKER_URL en el build. Configura la URL del Worker en Cloudflare Pages.");
}

const workerUrl = rawWorkerUrl.replace(/\/+$/, "");
const generateUrl = `${workerUrl}/generate`;

const q = <T>(selector: string): T => {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`Elemento no encontrado en la página: ${selector}`);
  return element as T;
};

const dropzone = q<HTMLLabelElement>("[data-dropzone]");
const fileInput = q<HTMLInputElement>("[data-file-input]");
const dropzoneEmpty = q<HTMLElement>("[data-dropzone-empty]");
const preview = q<HTMLImageElement>("[data-dropzone-preview]");
const promptInput = q<HTMLTextAreaElement>("[data-prompt]");
const promptCount = q<HTMLElement>("[data-prompt-count]");
const modelInput = q<HTMLSelectElement>("[data-model]");
const modelTrigger = q<HTMLButtonElement>("[data-model-trigger]");
const modelMenu = q<HTMLElement>("[data-model-menu]");
const modelCurrent = q<HTMLElement>("[data-model-current]");
const modelBadge = q<HTMLElement>("[data-model-badge]");
const modelNsfwBadge = q<HTMLElement>("[data-model-nsfw]");
const modelSafetyNote = q<HTMLElement>("[data-model-safety]");
const modelOptions = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-model-option]"));
const fpsControl = q<HTMLElement>("[data-fps-control]");
const fpsInput = q<HTMLSelectElement>("[data-fps]");
const fpsValue = q<HTMLElement>("[data-fps-value]");
const fpsHelp = q<HTMLElement>("[data-fps-help]");

const modelNames: Record<string, string> = {
  wan22: "Wan 2.2",
  ltx23: "LTX-2.3",
  wan22i2v: "Wan 2.2 I2V",
  svd: "SVD",
  cogvideox: "CogVideoX-5B",
  hunyuan15: "HunyuanVideo 1.5",
  minimaxh3: "MiniMax H3",
  minimaxh3turbo: "MiniMax H3 Turbo",
  test: "Test",
};

function syncModelPicker(): void {
  const audio = modelInput.value === "ltx23" || modelInput.value === "minimaxh3";
  const isTest = modelInput.value === "test";
  const supportsFpsControl = modelInput.value !== "test";
  const isWan22 = modelInput.value === "wan22";

  fpsControl.hidden = !supportsFpsControl;
  if (isWan22) {
    fpsInput.innerHTML = `
      <option value="16">16 FPS · Nativos</option>
      <option value="32">32 FPS · RIFE 2×</option>
      <option value="64">64 FPS · RIFE 4×</option>
      <option value="128">128 FPS · RIFE 8×</option>`;
    if (!["16", "32", "64", "128"].includes(fpsInput.value)) fpsInput.value = "16";
    fpsHelp.textContent = "Wan 2.2 genera a 16 FPS. Los valores superiores usan RIFE para interpolar fotogramas.";
  } else {
    fpsInput.innerHTML = `
      <option value="auto">Automático · FPS nativos</option>
      <option value="8">8 FPS</option>
      <option value="12">12 FPS</option>
      <option value="16">16 FPS</option>
      <option value="24">24 FPS</option>
      <option value="30">30 FPS</option>
      <option value="60">60 FPS</option>`;
    fpsInput.value = "auto";
    fpsHelp.textContent = "La selección se aplicará si el Space del modelo admite configurar los FPS. Si no ofrece ese parámetro, se conservará su valor nativo y se indicará el motivo.";
  }
  fpsValue.textContent = fpsInput.value === "auto" ? "Automático" : `${fpsInput.value} FPS`;
  modelCurrent.textContent = modelNames[modelInput.value] ?? modelInput.value;
  modelBadge.textContent = isTest ? "PRUEBA" : audio ? "CON AUDIO" : "SIN AUDIO";
  modelBadge.classList.toggle("audio", audio && !isTest);

  const nsfwStatuses: Record<string, { label: string; className: string; note: string }> = {
    wan22: {
      label: "NSFW",
      className: "high",
      note: "Wan 2.2 es el candidato más prometedor de los modelos revisados: sus pesos base no muestran un filtro de seguridad conocido. El comportamiento del Space alojado no está verificado.",
    },
    ltx23: {
      label: "NSFW",
      className: "medium",
      note: "Pruebas externas indican que LTX-2.3 puede admitir escenas adultas moderadas, pero suele atenuar o no reproducir escenas explícitas.",
    },
    minimaxh3: {
      label: "NSFW",
      className: "low",
      note: "Su Space incorpora protección NCII para solicitudes de edición con imagen de referencia; PrivDark no intenta desactivarla.",
    },
    test: {
      label: "PRUEBA",
      className: "unknown",
      note: "Modelo de prueba local; no representa las capacidades ni los filtros de los modelos externos.",
    },
  };
  const nsfwStatus = nsfwStatuses[modelInput.value] ?? {
    label: "SIN DATOS",
    className: "unknown",
    note: "Compatibilidad NSFW sin verificar. No hay pruebas suficientes para afirmar que el modelo permita o bloquee contenido adulto.",
  };
  modelNsfwBadge.textContent = nsfwStatus.label;
  modelNsfwBadge.className = `model-nsfw-tag ${nsfwStatus.className}`;
  modelNsfwBadge.hidden = isTest;
  modelSafetyNote.textContent = nsfwStatus.note;

  for (const option of modelOptions) {
    const selected = option.dataset.modelOption === modelInput.value;
    option.classList.toggle("selected", selected);
    option.setAttribute("aria-selected", String(selected));
  }
}

modelTrigger.addEventListener("click", () => {
  const open = modelMenu.hidden;
  modelMenu.hidden = !open;
  modelTrigger.setAttribute("aria-expanded", String(open));
});

for (const option of modelOptions) {
  option.addEventListener("click", () => {
    modelInput.value = option.dataset.modelOption ?? "wan22";
    syncModelPicker();
    updateOutputMeta();
    modelMenu.hidden = true;
    modelTrigger.setAttribute("aria-expanded", "false");
  });
}

document.addEventListener("click", (event) => {
  if (!(event.target instanceof Node) || !event.target.parentElement?.closest("[data-model-picker]")) {
    modelMenu.hidden = true;
    modelTrigger.setAttribute("aria-expanded", "false");
  }
});

syncModelPicker();

const stepsInput = q<HTMLInputElement>("[data-steps]");
const stepsValue = q<HTMLElement>("[data-steps-value]");
const durationInput = q<HTMLInputElement>("[data-duration]");
const durationValue = q<HTMLElement>("[data-duration-value]");
const outputMeta = q<HTMLElement>("[data-output-meta]");
const generateButton = q<HTMLButtonElement>("[data-generate]");
const cancelGenerationButton = q<HTMLButtonElement>("[data-cancel-generation]");
const buttonLabel = q<HTMLElement>("[data-button-label]");
const spinner = q<HTMLElement>("[data-spinner]");
const statusMessage = q<HTMLElement>("[data-status]");
const emptyResult = q<HTMLElement>("[data-result-empty]");
const loadingResult = q<HTMLElement>("[data-result-loading]");
const loadingMessage = q<HTMLElement>("[data-loading-message]");
const progressTrack = q<HTMLElement>("[data-generation-progress]");
const progressFill = q<HTMLElement>("[data-generation-progress-fill]");
const resultVideo = q<HTMLVideoElement>("[data-result-video]");
const resultFrame = q<HTMLElement>(".result-frame");
const downloadLink = q<HTMLAnchorElement>("[data-download]");

Vlitejs.registerPlugin("volume-bar", VlitejsVolumeBar);

const player = new Vlitejs(resultVideo, {
  options: {
    controls: true,
    fullscreen: true,
    playPause: true,
    progressBar: true,
    time: true,
    volume: true,
    autoHide: false,
    playsinline: true,
  },
  plugins: ["volume-bar"],
});

const vliteContainer = q<HTMLElement>(".result-frame .v-vlite");
const historyWrap = q<HTMLElement>("[data-history-wrap]");
const historyList = q<HTMLUListElement>("[data-history]");

let selectedFile: File | null = null;
let previewUrl: string | null = null;
let currentDownloadUrl: string | null = null;
let isGenerating = false;
let activeGenerationController: AbortController | null = null;
let cancellationRequested = false;

/** Cooldown realista tras agotar cuota ZeroGPU (no inventamos intentos restantes). */
const QUOTA_COOLDOWN_MS = 30 * 60 * 1000;
const QUOTA_COOLDOWN_KEY = "privdark_quota_cooldown_until";
let quotaCooldownUntil = 0;
let quotaCooldownTimer: number | null = null;

function isQuotaLimitMessage(message: string): boolean {
  return /excedido el l[ií]mite|zero\s*gpu|cuota.*agotad|l[ií]mite de generaci[oó]n/i.test(message);
}

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function clearQuotaCooldownTimer(): void {
  if (quotaCooldownTimer !== null) {
    window.clearInterval(quotaCooldownTimer);
    quotaCooldownTimer = null;
  }
}

function startQuotaCooldown(fromMs = QUOTA_COOLDOWN_MS): void {
  quotaCooldownUntil = Date.now() + fromMs;
  try {
    sessionStorage.setItem(QUOTA_COOLDOWN_KEY, String(quotaCooldownUntil));
  } catch {
  }
  tickQuotaCooldown();
  clearQuotaCooldownTimer();
  quotaCooldownTimer = window.setInterval(tickQuotaCooldown, 1000);
}

function tickQuotaCooldown(): void {
  const remaining = quotaCooldownUntil - Date.now();
  if (remaining <= 0) {
    quotaCooldownUntil = 0;
    clearQuotaCooldownTimer();
    try {
      sessionStorage.removeItem(QUOTA_COOLDOWN_KEY);
    } catch {
    }
    if (!isGenerating) {
      setStatus("Ya puedes volver a generar.");
    }
    updateGenerateButton();
    return;
  }
  setStatus(
    `Se ha excedido el límite de generación de vídeos. Reintento en ${formatCountdown(remaining)}.`,
    "error",
  );
  updateGenerateButton();
}

function restoreQuotaCooldown(): void {
  try {
    const raw = sessionStorage.getItem(QUOTA_COOLDOWN_KEY);
    if (!raw) return;
    const until = Number(raw);
    if (!Number.isFinite(until) || until <= Date.now()) {
      sessionStorage.removeItem(QUOTA_COOLDOWN_KEY);
      return;
    }
    quotaCooldownUntil = until;
    tickQuotaCooldown();
    clearQuotaCooldownTimer();
    quotaCooldownTimer = window.setInterval(tickQuotaCooldown, 1000);
  } catch {
  }
}

function setGenerationProgress(message: string, progress?: number | null): void {
  loadingMessage.textContent = message;
  if (typeof progress === "number" && Number.isFinite(progress)) {
    const percentage = Math.max(0, Math.min(100, progress <= 1 ? progress * 100 : progress));
    progressTrack.classList.remove("indeterminate");
    progressFill.style.width = `${percentage}%`;
    progressTrack.setAttribute("aria-valuenow", String(Math.round(percentage)));
  } else {
    progressTrack.classList.add("indeterminate");
    progressFill.style.width = "35%";
    progressTrack.removeAttribute("aria-valuenow");
  }
}

function updateFromGradioEvent(raw: string): void {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("event:")) eventName = line.slice(6).trim().toLowerCase();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (!dataLines.length) return;

  const data = dataLines.join("\n");
  let payload: unknown;
  try { payload = JSON.parse(data); } catch { payload = data; }
  const record = isRecord(payload) ? payload : null;

  if (eventName === "status" || eventName === "queue") {
    const status = String(record?.status ?? record?.stage ?? record?.state ?? payload).toLowerCase();
    if (/queue|pending|waiting|in_queue/.test(status)) {
      const rank = record?.rank ?? record?.queue_position ?? record?.position;
      const queueMessage = typeof rank === "number" && rank > 0 ? `En cola · posición ${rank}` : "En cola, esperando GPU…";
      setGenerationProgress(queueMessage);
      setStatus(queueMessage);
    } else if (/process|running|start|active/.test(status)) {
      setGenerationProgress("Generando vídeo…");
      setStatus("Generando vídeo…");
    } else if (/finish|complete|success/.test(status)) {
      setGenerationProgress("Procesando resultado…");
      setStatus("Procesando resultado…");
    }
    return;
  }

  if (eventName === "progress") {
    let progress: number | null = null;
    if (record) {
      if (typeof record.progress === "number") progress = record.progress;
      else if (typeof record.percentage === "number") progress = record.percentage;
      else if (typeof record.current === "number" && typeof record.total === "number" && record.total > 0) progress = record.current / record.total;
      else if (typeof record.completed === "number" && typeof record.total === "number" && record.total > 0) progress = record.completed / record.total;
    }
    const message = typeof record?.message === "string" && record.message.trim()
      ? record.message.trim()
      : "Generando vídeo…";
    setGenerationProgress(message, progress);
    setStatus(message);
  }
}

function setStatus(message: string, tone: Tone = "info"): void {
  statusMessage.textContent = message;
  statusMessage.className = `status-msg${tone === "error" ? " error" : tone === "success" ? " success" : ""}`;
}

function updateGenerateButton(): void {
  const inCooldown = quotaCooldownUntil > Date.now();
  generateButton.disabled = !(selectedFile && promptInput.value.trim() && !isGenerating && !inCooldown);
}

function setResultState(state: ResultState): void {
  const hasVideo = state === "ready";

  emptyResult.classList.toggle("hide", state !== "empty");
  loadingResult.classList.toggle("hide", state !== "loading");

  vliteContainer.classList.toggle("hide", !hasVideo);
  resultFrame.classList.toggle("has-video", hasVideo);
  downloadLink.classList.toggle("show", hasVideo);

  emptyResult.hidden = state !== "empty";
  loadingResult.hidden = state !== "loading";
}

resultVideo.addEventListener("error", () => {
  if (!resultVideo.currentSrc && !resultVideo.src) return;

  setStatus(
    "El vídeo no se ha podido cargar o reproducir. Prueba a descargarlo.",
    "error",
  );
});

resultVideo.addEventListener("loadedmetadata", () => {
  resultFrame.classList.add("has-video");
  if (Number.isFinite(resultVideo.duration) && resultVideo.duration > 0) {
    updateOutputMeta(resultVideo.duration.toFixed(1));
  }
});

function clearSelectedImage(): void {
  selectedFile = null;

  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  preview.removeAttribute("src");
  preview.classList.remove("show");
  dropzoneEmpty.classList.remove("hide");
  updateGenerateButton();
}

function selectImage(file: File): void {
  const supportedType = /^image\/(png|jpeg|webp)$/i.test(file.type);
  const supportedName = /\.(png|jpe?g|webp)$/i.test(file.name);

  if (!supportedType && !supportedName) {
    clearSelectedImage();
    setStatus("Formato no válido. Solo PNG, JPG o WEBP.", "error");
    return;
  }

  if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
    clearSelectedImage();

    setStatus(
      file.size
        ? "La imagen supera los 100 MB. Elige una más ligera."
        : "El archivo está vacío. Elige otra imagen.",
      "error",
    );

    return;
  }

  selectedFile = file;

  if (previewUrl) URL.revokeObjectURL(previewUrl);

  previewUrl = URL.createObjectURL(file);
  preview.src = previewUrl;
  preview.classList.add("show");
  dropzoneEmpty.classList.add("hide");

  updateGenerateButton();
  setStatus("Imagen cargada. Ya puedes generar.", "success");
}

function formatDuration(value: string): string {
  return Number(value).toFixed(1);
}

function selectedFpsDescription(): string {
  if (modelInput.value === "wan22") {
    const fps = Number(fpsInput.value) || 16;
    return fps === 16 ? "16 FPS nativos" : `${fps} FPS · RIFE ${fps / 16}×`;
  }
  return fpsInput.value === "auto" ? "FPS automáticos" : `${fpsInput.value} FPS solicitados`;
}

function updateOutputMeta(duration = formatDuration(durationInput.value)): void {
  const fpsInfo = modelInput.value !== "test" ? ` · ${selectedFpsDescription()}` : "";
  outputMeta.textContent = `MP4 · ${duration} s${fpsInfo}`;
}

updateOutputMeta();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toVideoUrl(value: unknown): string | null {
  let candidate: unknown = value;

  if (isRecord(value)) {
    candidate = typeof value.url === "string" && value.url
      ? value.url
      : value.path;
  }

  if (typeof candidate !== "string" || !candidate.trim()) return null;

  const path = candidate.trim();

  if (/^https?:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      return url.protocol === "https:" || url.protocol === "http:"
        ? url.href
        : null;
    } catch {
      return null;
    }
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const encodedPath = normalizedPath.split("/").map(encodeURIComponent).join("/");

  return new URL(`/gradio_api/file=${encodedPath}`, HF_SPACE).href;
}

function parseSseEvent(raw: string, onProgress?: (event: string) => void): string | null {
  let event = "message";
  const dataLines: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim() || "message";
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }

  if (dataLines.length === 0) return null;

  const data = dataLines.join("\n");
  if (event !== "complete" && event !== "error") onProgress?.(raw);

  if (event === "error") {
    let message = data;

    try {
      const parsed: unknown = JSON.parse(data);

      if (typeof parsed === "string") {
        message = parsed;
      } else if (isRecord(parsed)) {
        for (const key of ["message", "error", "detail"]) {
          if (typeof parsed[key] === "string" && parsed[key]) {
            message = parsed[key];
            break;
          }
        }
      }
    } catch {
    }

    throw new Error(
      message || "Error del modelo en Hugging Face. Revisa el prompt o inténtalo más tarde.",
    );
  }

  if (event !== "complete") return null;

  let payload: unknown;

  try {
    payload = JSON.parse(data);
  } catch {
    throw new Error("Hugging Face terminó la generación, pero devolvió una respuesta no válida.");
  }

  const url = toVideoUrl(Array.isArray(payload) ? payload[0] : null);

  if (!url) {
    throw new Error("La generación terminó sin devolver un vídeo. Prueba a reducir duración o pasos.");
  }

  return url;
}

function createAbortError(): DOMException {
  return new DOMException("La generación se ha cancelado.", "AbortError");
}

async function readSseStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;

  const cancelReader = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", cancelReader, { once: true });

  try {
    while (true) {
      if (signal.aborted) throw createAbortError();
      const { value, done } = await reader.read();

      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let separator = /\r?\n\r?\n/.exec(buffer);

      while (separator && separator.index !== undefined) {
        const event = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);

        const videoUrl = parseSseEvent(event, updateFromGradioEvent);

        if (videoUrl) {
          completed = true;
          return videoUrl;
        }

        separator = /\r?\n\r?\n/.exec(buffer);
      }
    }

    buffer += decoder.decode();

    if (buffer.trim()) {
      const videoUrl = parseSseEvent(buffer, updateFromGradioEvent);
      if (videoUrl) {
        completed = true;
        return videoUrl;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancelReader);
    if (!completed) await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // The reader can already be released after an abort.
    }
  }

  throw new Error(
    "La conexión se cerró antes de recibir el vídeo (timeout o Space no disponible). Inténtalo más tarde.",
  );
}

async function getResponseError(response: Response): Promise<string> {
  const body = (await response.text().catch(() => "")).trim();

  if (body) {
    try {
      const parsed: unknown = JSON.parse(body);

      if (isRecord(parsed)) {
        for (const key of ["error", "message", "detail"]) {
          if (typeof parsed[key] === "string" && parsed[key]) {
            return parsed[key];
          }
        }
      }
    } catch {
      // Se devuelve el cuerpo original.
    }

    return body;
  }

  return `El servidor respondió con error ${response.status} (${response.statusText || "sin detalle"}).`;
}

function setDownloadUrl(url: string): void {
  currentDownloadUrl = url;
  downloadLink.href = url;
}

downloadLink.addEventListener("click", async (event) => {
  const url = currentDownloadUrl;
  event.preventDefault();

  if (!url) return;

  try {
    const response = await fetch(url, {
      mode: "cors",
      credentials: "omit",
    });

    if (!response.ok) {
      throw new Error(`No se pudo descargar el MP4 (código ${response.status}).`);
    }

    const blob = await response.blob();

    if (!blob.size) {
      throw new Error("El servidor de vídeo devolvió un archivo vacío.");
    }

    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");

    anchor.href = objectUrl;
    anchor.download = `privdark-${Date.now()}.mp4`;
    anchor.style.display = "none";

    document.body.appendChild(anchor);
    anchor.click();
    anchor.parentNode?.removeChild(anchor);

    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  } catch (error: unknown) {
    setStatus(
      error instanceof Error
        ? error.message
        : "No se pudo descargar el vídeo. Prueba a abrir el enlace directamente.",
      "error",
    );

    window.location.assign(url);
  }
});

function openHistoryVideo(url: string): void {
  player.player.pause();
  player.player.setSource(url);

  setDownloadUrl(url);
  setResultState("ready");
}

function addHistoryItem(url: string): void {
  historyWrap.classList.add("show");

  const item = document.createElement("li");

  item.className = "history-item";
  item.tabIndex = 0;
  item.setAttribute("role", "button");
  item.setAttribute("aria-label", "Reproducir vídeo generado");

  const video = document.createElement("video");

  video.src = url;
  video.muted = true;
  video.loop = false;
  video.playsInline = true;
  video.preload = "auto";

  item.appendChild(video);

  const playPreview = () => {
    if (!video.ended && video.paused) {
      void video.play().catch(() => undefined);
    }
  };

  video.addEventListener("loadeddata", playPreview, { once: true });

  const previewObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        playPreview();
      } else {
        video.pause();
      }
    }
  }, { threshold: 0.15 });

  previewObserver.observe(item);

  item.addEventListener("click", () => openHistoryVideo(url));

  item.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openHistoryVideo(url);
    }
  });

  historyList.insertBefore(item, historyList.firstChild);

  while (historyList.childElementCount > MAX_HISTORY_ITEMS) {
    const oldest = historyList.lastElementChild;

    if (!oldest) break;

    const oldVideo = oldest.querySelector("video");

    if (oldVideo) {
      oldVideo.pause();
      oldVideo.removeAttribute("src");
      oldVideo.load();
    }

    oldest.parentNode?.removeChild(oldest);
  }
}

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];

  if (file) selectImage(file);

  fileInput.value = "";
});

for (const eventName of ["dragenter", "dragover"] as const) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.dataset.active = "true";
  });
}

for (const eventName of ["dragleave", "drop"] as const) {
  dropzone.addEventListener(eventName, () => {
    dropzone.dataset.active = "false";
  });
}

dropzone.addEventListener("drop", (event) => {
  event.preventDefault();

  const file = (event as DragEvent).dataTransfer?.files[0];

  if (file) selectImage(file);
});

window.addEventListener("paste", (event: ClipboardEvent) => {
  const file = event.clipboardData?.files[0];

  if (file) selectImage(file);
});

promptInput.maxLength = MAX_PROMPT_LENGTH;

promptInput.addEventListener("input", () => {
  promptCount.textContent = `${promptInput.value.length} / ${MAX_PROMPT_LENGTH}`;
  updateGenerateButton();
});

stepsInput.addEventListener("input", () => {
  stepsValue.textContent = stepsInput.value;
});

fpsInput.addEventListener("change", () => {
  fpsValue.textContent = fpsInput.value === "auto" ? "Automático" : `${fpsInput.value} FPS`;
  updateOutputMeta();
});

durationInput.addEventListener("input", () => {
  const duration = formatDuration(durationInput.value);

  durationValue.textContent = duration;
  updateOutputMeta(duration);
});


/** Crea un vídeo corto estático a partir de la imagen (modelo Test). */
async function createStaticVideoFromImage(
  file: File,
  durationSec: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) throw createAbortError();
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    throw new Error("No se pudo preparar el lienzo para el vídeo de prueba.");
  }

  const fps = 15;
  const stream = canvas.captureStream(fps);
  const mimeCandidates = [
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
    "video/mp4",
  ];
  const mimeType = mimeCandidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? "";
  if (!mimeType) {
    bitmap.close();
    stream.getTracks().forEach((track) => track.stop());
    throw new Error("Este navegador no permite grabar un vídeo de prueba desde la imagen.");
  }

  let recorder: MediaRecorder | null = null;
  let stopPromise: Promise<void> | null = null;
  let recorderStarted = false;
  try {
    if (signal.aborted) throw createAbortError();

    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };

    stopPromise = new Promise<void>((resolve, reject) => {
      recorder!.onstop = () => resolve();
      recorder!.onerror = () => reject(new Error("Error al grabar el vídeo de prueba."));
    });

    const draw = () => ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    draw();
    recorder.start(100);
    recorderStarted = true;

    const started = performance.now();
    await new Promise<void>((resolve, reject) => {
      let frameId = 0;
      const cleanup = () => signal.removeEventListener("abort", abort);
      const abort = () => {
        cancelAnimationFrame(frameId);
        cleanup();
        if (recorder && recorder.state !== "inactive") recorder.stop();
        reject(createAbortError());
      };
      const tick = () => {
        if (signal.aborted) {
          abort();
          return;
        }
        draw();
        if (performance.now() - started >= durationSec * 1000) {
          cleanup();
          resolve();
          return;
        }
        frameId = requestAnimationFrame(tick);
      };

      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else frameId = requestAnimationFrame(tick);
    });

    if (recorder.state !== "inactive") recorder.stop();
    await stopPromise;
    if (signal.aborted) throw createAbortError();
    if (!chunks.length) throw new Error("No se generó ningún fotograma en el vídeo de prueba.");

    const blob = new Blob(chunks, { type: mimeType.split(";")[0] });
    return URL.createObjectURL(blob);
  } catch (error: unknown) {
    if (recorder && recorder.state !== "inactive") recorder.stop();
    if (recorderStarted && stopPromise) await stopPromise.catch(() => undefined);
    throw error;
  } finally {
    bitmap.close();
    stream.getTracks().forEach((track) => track.stop());
  }
}

cancelGenerationButton.addEventListener("click", () => {
  if (!isGenerating || !activeGenerationController || cancellationRequested) return;

  cancellationRequested = true;
  cancelGenerationButton.disabled = true;
  cancelGenerationButton.textContent = "Cancelando…";
  setStatus("Cancelando la generación y deteniendo el trabajo remoto…");
  activeGenerationController.abort();
});

generateButton.addEventListener("click", async () => {
  const prompt = promptInput.value.trim();

  if (!selectedFile || !prompt || isGenerating || quotaCooldownUntil > Date.now()) return;

  isGenerating = true;
  cancellationRequested = false;
  const controller = new AbortController();
  activeGenerationController = controller;

  generateButton.setAttribute("aria-busy", "true");
  spinner.classList.add("show");
  buttonLabel.textContent = "Generando...";
  cancelGenerationButton.hidden = false;
  cancelGenerationButton.disabled = false;
  cancelGenerationButton.textContent = "Cancelar generación";

  updateGenerateButton();

  player.player.pause();
  setResultState("loading");
  setStatus(
    modelInput.value === "test"
      ? "Preparando vídeo de prueba con tu imagen..."
      : "Enviando imagen y parámetros al Worker...",
  );

  setGenerationProgress(modelInput.value === "test" ? "Preparando vídeo de prueba…" : "Enviando imagen y parámetros…");

  try {
    let url: string;

    if (modelInput.value === "test") {
      setStatus("Creando vídeo de prueba con tu imagen...");
      setGenerationProgress("Montando fotogramas de prueba…");
      const duration = Math.max(1, Number(durationInput.value) || 3);
      url = await createStaticVideoFromImage(selectedFile, duration, controller.signal);
      setStatus("Vídeo de prueba listo (imagen estática). Comprueba el reproductor.", "success");
    } else {
      const form = new FormData();

      form.append("image", selectedFile, selectedFile.name);

      const requestedFps = modelInput.value === "wan22" ? Number(fpsInput.value) || 16 : fpsInput.value;
      const fpsDescription = selectedFpsDescription();
      form.append("params", JSON.stringify({
        prompt,
        model: modelInput.value,
        steps: Number(stepsInput.value),
        duration: Number(durationInput.value),
        fps: requestedFps,
      }));

      if (modelInput.value !== "test") {
        setStatus(`Enviando a ${modelNames[modelInput.value] ?? modelInput.value} · ${fpsDescription}…`);
        setGenerationProgress(`Generando con ${modelNames[modelInput.value] ?? modelInput.value} · ${fpsDescription}…`);
      }

      const response = await fetch(generateUrl, {
        method: "POST",
        body: form,
        cache: "no-store",
        credentials: "omit",
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(await getResponseError(response));
      }

      setGenerationProgress("Conectando con Hugging Face y esperando estado del trabajo…");
      url = await readSseStream(response.body, controller.signal);
      const generatedFpsInfo = modelInput.value !== "test" ? ` · ${selectedFpsDescription()}` : "";
      const usedSpace = response.headers.get("X-PrivDark-Space");
      const usedSpaceInfo = usedSpace ? ` · Space: ${usedSpace}` : "";
      setStatus(`Vídeo generado${generatedFpsInfo}${usedSpaceInfo}. Ya puedes reproducirlo o descargarlo.`, "success");
      updateOutputMeta();
    }

    if (controller.signal.aborted) throw createAbortError();

    player.player.setSource(url);

    setDownloadUrl(url);
    setResultState("ready");

    addHistoryItem(url);
  } catch (error: unknown) {
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      setStatus("Generación cancelada.");
    } else {
      const message = error instanceof Error
        ? error.message
        : `Error inesperado: ${String(error)}`;
      setStatus(message, "error");
      if (isQuotaLimitMessage(message)) {
        startQuotaCooldown();
      }
    }

    setResultState("empty");
  } finally {
    isGenerating = false;
    activeGenerationController = null;
    cancellationRequested = false;
    progressTrack.classList.remove("indeterminate");
    progressFill.style.width = "0%";
    progressTrack.removeAttribute("aria-valuenow");

    generateButton.removeAttribute("aria-busy");
    spinner.classList.remove("show");
    buttonLabel.textContent = "Generar";
    cancelGenerationButton.hidden = true;
    cancelGenerationButton.disabled = true;
    cancelGenerationButton.textContent = "Cancelar generación";

    updateGenerateButton();
  }
});

window.addEventListener("pagehide", (event) => {
  if (!event.persisted && previewUrl) {
    URL.revokeObjectURL(previewUrl);
  }
}, { once: true });

setResultState("empty");
restoreQuotaCooldown();
updateGenerateButton();

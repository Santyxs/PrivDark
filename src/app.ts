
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
  generateButton.disabled = !(selectedFile && promptInput.value.trim() && !isGenerating);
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

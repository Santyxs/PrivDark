/// <reference types="@cloudflare/workers-types" />

/**
 * PrivDark API Worker.
 * Receives an image and prompt, submits one Gradio job and streams its result.
 * Generation (job submission) requests are never retried automatically to protect GPU quota.
 * Read-only and idempotent upstream calls — API discovery, image upload and the result
 * stream — are retried with exponential backoff so transient 5xx responses do not surface as errors to the client.
 */

export interface Env {
  readonly ALLOWED_ORIGINS: string;
  readonly HF_SPACE_BASE: string;
  readonly HF_TOKEN?: string;
}

const MAX_IMAGE_BYTES = 100 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 500;
const MAX_UPSTREAM_DETAIL_LENGTH = 700;
const DEFAULT_DURATION = 5;
const MIN_DURATION = 1;
const MAX_DURATION = 10;
const DEFAULT_STEPS = 3;
const MIN_STEPS = 2;
const MAX_STEPS = 12;
const DEFAULT_WAN22_FPS = 16;
const WAN22_SAFE_MODE = false;
const WAN22_ALLOWED_FPS = new Set([16, 32, 64, 128]);

const RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 800;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const DEFAULT_NEGATIVE_PROMPT =
  "色调艳丽, 过曝, 静态, 细节模糊不清, 字幕, 风格, 作品, 画作, 画面, 静止, 整体发灰, " +
  "最差质量, 低质量, JPEG压缩残留, 丑陋的, 残缺的, 多余的手指, 画得不好的手部, " +
  "画得不好的脸部, 畸形的, 毁容的, 形态畸形的肢体, 手指融合, 静止不动的画面, " +
  "杂乱的背景, 三条腿, 背景人很多, 倒着走";

const encoder = new TextEncoder();

/** MP4 vertical 9:16 de muestra para validar el reproductor sin gastar GPU. */
const TEST_VERTICAL_VIDEO_URL =
  "https://convertico.com/samples/mp4/sample-mp4-vertical-1080x1920-9x16.mp4";

function generateTestVideo(): Response {
  const body =
    `event: complete\n` +
    `data: ${JSON.stringify([{ url: TEST_VERTICAL_VIDEO_URL }])}\n\n`;
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function sleepWithBackoff(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(
  input: string | URL | Request,
  init?: RequestInit,
  attempts: number = RETRY_ATTEMPTS,
): Promise<Response> {
  let lastResponse: Response | null = null;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (init?.signal?.aborted) throw createAbortError();
    try {
      const response = await fetch(input, init);
      if (!RETRYABLE_STATUS.has(response.status)) return response;
      lastResponse = response;
    } catch (error) {
      if (init?.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      lastError = error;
    }
    if (attempt < attempts - 1) {
      await sleepWithBackoff(RETRY_BASE_DELAY_MS * Math.pow(2, attempt));
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError;
}

function createAbortError(): DOMException {
  return new DOMException("La generación fue cancelada por el usuario.", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

interface ParsedSseEvent {
  readonly event: string;
  readonly data: string;
}

class HuggingFaceError extends Error {
  constructor(
    message: string,
    readonly statusCode = 502,
  ) {
    super(message);
    this.name = "HuggingFaceError";
  }
}

class SpaceUnavailableError extends Error {
  constructor(readonly spaceId: string, message: string) {
    super(message);
    this.name = "SpaceUnavailableError";
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") ?? "";

    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), origin, env);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return withCors(jsonResponse({ ok: true, service: "privdark-api" }), origin, env);
    }

    if (request.method === "POST" && url.pathname === "/generate") {
      const allowedOrigins = (env.ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
      if (!origin || !allowedOrigins.includes(origin)) {
        return withCors(jsonResponse({ error: "Origen no autorizado. Accede desde PrivDark." }, 403), origin, env);
      }
      try {
        return withCors(await handleGenerate(request, env, request.signal), origin, env);
      } catch (error: unknown) {
        if (request.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
          return new Response(null, { status: 499 });
        }
        const message = error instanceof Error
          ? error.message
          : "Error inesperado al generar el vídeo. Inténtalo de nuevo.";
        const status = error instanceof HuggingFaceError ? error.statusCode : 502;
        return withCors(jsonResponse({ error: message }, status), origin, env);
      }
    }

    return withCors(
      jsonResponse({ error: "Ruta no encontrada. Usa POST /generate o GET /health." }, 404),
      origin,
      env,
    );
  },
} satisfies ExportedHandler<Env>;

async function handleGenerate(request: Request, env: Env, signal: AbortSignal): Promise<Response> {
  let form: FormData;
  try { form = await request.formData(); }
  catch { return jsonResponse({ error: "La petición debe enviarse como multipart/form-data (imagen + parámetros)." }, 400); }
  throwIfAborted(signal);

  const image = form.get("image");
  if (!(image instanceof File)) return jsonResponse({ error: "Falta la imagen. Sube un archivo PNG, JPG o WEBP." }, 400);
  if (!image.size) return jsonResponse({ error: "El archivo de imagen está vacío. Elige otra imagen." }, 400);
  if (image.size > MAX_IMAGE_BYTES) return jsonResponse({ error: "La imagen pesa más de 100 MB. Elige una más ligera." }, 413);
  if (!(await isSupportedImage(image))) return jsonResponse({ error: "Formato de imagen no válido. Solo se admiten PNG, JPG y WEBP." }, 415);

  const rawParams = form.get("params");
  const parsedParams = typeof rawParams === "string" ? safeJsonParse(rawParams) : null;
  const params = isRecord(parsedParams) ? parsedParams : {};
  const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
  if (!prompt) return jsonResponse({ error: "Falta el prompt. Describe el movimiento que debe hacer el vídeo." }, 400);
  if (prompt.length > MAX_PROMPT_LENGTH) return jsonResponse({ error: `El prompt es demasiado largo (máximo ${MAX_PROMPT_LENGTH} caracteres). Acórtalo e inténtalo de nuevo.` }, 400);

  const modelId = typeof params.model === "string" ? params.model : "wan22";
  const steps = clampInt(params.steps, DEFAULT_STEPS, MIN_STEPS, MAX_STEPS);
  const duration = clampFloat(params.duration, DEFAULT_DURATION, MIN_DURATION, MAX_DURATION);

  if (modelId === "test") {
    return generateTestVideo();
  }

  if (modelId === "wan22") {
    const frameMultiplier = parseWan22Fps(params.fps);
    const primarySpaceId = configuredSpaceId(env);
    try {
      let spaceBase: string;
      try {
        spaceBase = getSpaceBase(env);
      } catch (error) {
        throw new SpaceUnavailableError(primarySpaceId, error instanceof Error ? error.message : "La URL del Space principal no está configurada correctamente.");
      }
      const functionName = "generate_video";

      let gradio: GradioContext;
      try {
        gradio = await fetchGradioContext(spaceBase, functionName, env, signal);
      } catch (error) {
        throwIfAborted(signal);
        throw new SpaceUnavailableError(primarySpaceId, error instanceof Error ? error.message : "No se pudo consultar la API del Space principal.");
      }

      const sessionHash = crypto.randomUUID();
      let imagePath: string;
      try {
        imagePath = await uploadImageToSpace(image, spaceBase, env, signal);
      } catch (error) {
        throwIfAborted(signal);
        throw new SpaceUnavailableError(primarySpaceId, error instanceof Error ? error.message : "No se pudo subir la imagen al Space principal.");
      }

      throwIfAborted(signal);
      let eventId: string;
      try {
        eventId = await submitJob(imagePath, image.name, prompt, steps, duration, frameMultiplier, spaceBase, functionName, sessionHash, env);
      } catch (error) {
        throwIfAborted(signal);
        if (error instanceof HuggingFaceError && [401, 403, 404, 429, 503].includes(error.statusCode)) {
          throw new SpaceUnavailableError(primarySpaceId, error.message);
        }
        throw error;
      }

      if (signal.aborted) {
        await cancelGradioJob(spaceBase, gradio.apiPrefix, gradio.fnIndex, sessionHash, eventId, env);
        throw createAbortError();
      }
      // Once the primary Space has accepted the job, never submit it elsewhere:
      // doing so could create a duplicate video and consume GPU quota twice.
      return withSpaceHeader(
        await streamJobResult(spaceBase, functionName, eventId, gradio, sessionHash, env, signal),
        primarySpaceId,
      );
    } catch (error) {
      throwIfAborted(signal);
      if (!(error instanceof SpaceUnavailableError)) throw error;
      const fallbackModel: VideoModel = { label: "Wan 2.2", spaces: VIDEO_MODELS.wan22i2v.spaces };
      try {
        // FPS is deliberately left at the fallback Space's native setting.
        return await generateWithDynamicSpace(image, prompt, steps, duration, null, fallbackModel, env, signal);
      } catch (fallbackError) {
        throwIfAborted(signal);
        if (fallbackError instanceof HuggingFaceError) {
          throw new HuggingFaceError(
            `El Space principal de Wan 2.2 (${primarySpaceId}) no está disponible y tampoco se ha encontrado un Space de respaldo compatible.\nPrincipal: ${error.message}\nRespaldos: ${fallbackError.message}`,
            fallbackError.statusCode,
          );
        }
        throw fallbackError;
      }
    }
  }

  const selectedModel = VIDEO_MODELS[modelId];
  if (!selectedModel) return jsonResponse({ error: "Modelo de vídeo desconocido." }, 400);
  const requestedFps = parseDynamicFps(params.fps);
  return generateWithDynamicSpace(image, prompt, steps, duration, requestedFps, selectedModel, env, signal);
}

function parseWan22Fps(value: unknown): number {
  if (typeof value === "undefined" || value === null || value === "") return DEFAULT_WAN22_FPS;
  const fps = Number(value);
  if (!Number.isInteger(fps) || !WAN22_ALLOWED_FPS.has(fps)) {
    throw new HuggingFaceError("Wan 2.2 admite 16, 32, 64 o 128 FPS de salida.", 400);
  }
  return fps;
}

function parseDynamicFps(value: unknown): number | null {
  if (value === undefined || value === null || value === "" || value === "auto") return null;
  const fps = Number(value);
  if (!Number.isInteger(fps) || fps < 1 || fps > 240) {
    throw new HuggingFaceError("Selecciona un FPS válido entre 1 y 240, o utiliza Automático.", 400);
  }
  return fps;
}

interface VideoModel {
  readonly label: string;
  readonly spaces: readonly string[];
}

// Spaces are ordered by preference. Alternatives are only listed when they
// run the same model family and expose an image-to-video Gradio workflow.
// Each Space's live API is discovered before use; incompatible APIs are skipped.
const VIDEO_MODELS: Record<string, VideoModel> = {
  ltx23: {
    label: "LTX-2.3",
    spaces: [
      "Lightricks/LTX-2-3",
      "asifn269h/ltx-2-3-demo",
      "techfreakworm/LTX2.3-Studio",
      "ZeroCollabs/LTX-2.3-turbo",
    ],
  },
  wan22i2v: {
    label: "Wan 2.2 I2V",
    spaces: [
      "JCisHERE/wan2-2-i2v-v3",
      "zerogpu-aoti/wan2-2-fp8da-aoti-faster",
      "r3gm/wan2-2-fp8da-aoti-preview",
      "Saravutw/WAN2.2_I2V_LIGHTNING_4-8step_custom",
      "traderharikrishna/Wan_2.2_I2V_14B_Custom_Lora",
    ],
  },
  svd: {
    label: "SVD",
    spaces: [
      "mediasynthesismuseum/stable-video-diffusion",
      "wangfuyun/AnimateLCM-SVD",
      "xi0v/Stable-Video-Diffusion-Img2Vid",
    ],
  },
  cogvideox: {
    label: "CogVideoX-5B",
    spaces: ["zai-org/CogVideoX-5B-Space"],
  },
  hunyuan15: {
    label: "HunyuanVideo 1.5",
    spaces: ["multimodalart/Hunyuan-Video-1-5"],
  },
  minimaxh3: {
    label: "MiniMax H3",
    spaces: ["multimodalart/minimax-h3"],
  },
  minimaxh3turbo: {
    label: "MiniMax H3 Turbo",
    spaces: ["akhaliq/MiniMax-H3-Turbo-Lora"],
  },
};

async function generateWithDynamicSpace(
  image: File, prompt: string, steps: number, duration: number, requestedFps: number | null,
  model: VideoModel, env: Env, signal: AbortSignal,
): Promise<Response> {
  const failures: string[] = [];

  for (const spaceId of model.spaces) {
    throwIfAborted(signal);
    try {
      return await generateWithSingleSpace(
        image, prompt, steps, duration, requestedFps, model.label, spaceId, env, signal,
      );
    } catch (error) {
      throwIfAborted(signal);
      if (!(error instanceof SpaceUnavailableError)) throw error;
      failures.push(`${spaceId}: ${error.message}`);
    }
  }

  const attempted = model.spaces.length;
  const details = failures.map((failure) => `• ${failure}`).join("\n");
  throw new HuggingFaceError(
    `No hay ningún Space compatible disponible para ${model.label}. Se han comprobado ${attempted} Space(s) sin iniciar una generación.\n${details}`,
    503,
  );
}

async function generateWithSingleSpace(
  image: File, prompt: string, steps: number, duration: number, requestedFps: number | null,
  modelLabel: string, spaceId: string, env: Env, signal: AbortSignal,
): Promise<Response> {
  const spaceBase = spaceUrl(spaceId);
  let apiInfo: Record<string, unknown>;
  try {
    apiInfo = await fetchSpaceApiInfo(spaceBase, env, signal);
  } catch (error) {
    throwIfAborted(signal);
    throw new SpaceUnavailableError(spaceId, error instanceof Error ? error.message : "No se pudo consultar la API del Space.");
  }

  const endpoint = chooseVideoEndpoint(apiInfo);
  if (!endpoint || endpoint.imageIndex < 0) {
    throw new SpaceUnavailableError(spaceId, "No expone un endpoint de imagen a vídeo que acepte la imagen de referencia.");
  }

  const fpsParameter = endpoint.parameters.find((parameter) => /fps|frame.?rate/.test(parameterName(parameter).toLowerCase()));
  if (requestedFps !== null && !fpsParameter) {
    throw new SpaceUnavailableError(spaceId, "No permite configurar los FPS solicitados.");
  }

  const gradio = await fetchGradioContext(spaceBase, endpoint.apiName, env, signal);
  const sessionHash = crypto.randomUUID();
  let imageData: Record<string, unknown> | null = null;
  if (endpoint.imageIndex >= 0) {
    try {
      const imagePath = await uploadImageToSpace(image, spaceBase, env, signal);
      imageData = createGradioFileData(imagePath, image.name, image.size, image.type, spaceBase);
    } catch (error) {
      throwIfAborted(signal);
      throw new SpaceUnavailableError(spaceId, error instanceof Error ? error.message : "No se pudo subir la imagen.");
    }
  }

  throwIfAborted(signal);
  const data = endpoint.parameters.map((parameter, index) =>
    index === endpoint.imageIndex && imageData
      ? imageData
      : mapParameterValue(parameter, prompt, steps, duration, requestedFps));

  const apiName = endpoint.apiName.replace(/^\/+/, "");
  const submitResponse = await fetch(`${spaceBase}/gradio_api/call/${encodeURIComponent(apiName)}`, {
    method: "POST",
    headers: hfHeaders(env, { "Content-Type": "application/json" }),
    body: JSON.stringify({ data, session_hash: sessionHash }),
  });

  if (submitResponse.status === 404) {
    const legacyResponse = await fetch(`${spaceBase}/run/${encodeURIComponent(apiName)}`, {
      method: "POST",
      headers: hfHeaders(env, { "Content-Type": "application/json" }),
      body: JSON.stringify({ data }),
      signal,
    });
    if (legacyResponse.ok) {
      const legacyPayload: unknown = await legacyResponse.json().catch(() => null);
      if (isRecord(legacyPayload) && Array.isArray(legacyPayload.data)) {
        return withSpaceHeader(responseFromLegacyGradioResult(legacyPayload.data, spaceBase), spaceId);
      }
      throw new HuggingFaceError(`${modelLabel}: Gradio antiguo devolvió una respuesta inesperada.`);
    }
    const detail = await readResponseDetail(legacyResponse);
    if (isSpaceFailoverStatus(legacyResponse.status)) {
      throw new SpaceUnavailableError(spaceId, buildHuggingFaceError(`iniciar ${modelLabel}`, detail, legacyResponse.status));
    }
    throw new HuggingFaceError(buildHuggingFaceError(`iniciar ${modelLabel}`, detail, legacyResponse.status), clientStatus(legacyResponse.status));
  }

  if (!submitResponse.ok) {
    const detail = await readResponseDetail(submitResponse);
    if (/join the queue|queue\/join|does not accept direct http post/i.test(detail)) {
      throw new SpaceUnavailableError(spaceId, `${modelLabel}: este Space requiere un protocolo de cola que PrivDark no admite.`);
    }
    if (isSpaceFailoverStatus(submitResponse.status)) {
      throw new SpaceUnavailableError(spaceId, buildHuggingFaceError(`iniciar ${modelLabel}`, detail, submitResponse.status));
    }
    throw new HuggingFaceError(buildHuggingFaceError(`iniciar ${modelLabel}`, detail, submitResponse.status), clientStatus(submitResponse.status));
  }

  const payload: unknown = await submitResponse.json().catch(() => null);
  if (!isRecord(payload) || typeof payload.event_id !== "string" || !payload.event_id) {
    // The request may already have reached the GPU. Never send it to another Space.
    throw new HuggingFaceError(`${modelLabel}: Gradio no devolvió un identificador de trabajo. No se ha repetido la petición.`);
  }
  if (signal.aborted) {
    await cancelGradioJob(spaceBase, gradio.apiPrefix, gradio.fnIndex, sessionHash, payload.event_id, env);
    throw createAbortError();
  }
  return withSpaceHeader(
    await streamJobResult(spaceBase, apiName, payload.event_id, gradio, sessionHash, env, signal),
    spaceId,
  );
}

function withSpaceHeader(response: Response, spaceId: string): Response {
  const headers = new Headers(response.headers);
  headers.set("X-PrivDark-Space", spaceId);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function isSpaceFailoverStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 429 || status === 503;
}

interface GradioParameter {
  readonly label?: string;
  readonly parameter_name?: string;
  readonly parameter_type?: unknown;
  readonly type?: unknown;
  readonly default?: unknown;
}
interface GradioEndpoint {
  readonly apiName: string;
  readonly parameters: GradioParameter[];
  readonly imageIndex: number;
}

interface GradioContext {
  readonly fnIndex: number | null;
  readonly apiPrefix: string;
}

async function fetchGradioContext(
  spaceBase: string,
  apiName: string,
  env: Env,
  signal: AbortSignal,
): Promise<GradioContext> {
  const defaultContext: GradioContext = { fnIndex: null, apiPrefix: "gradio_api" };
  let response: Response;
  try {
    response = await fetchWithRetry(`${spaceBase}/config`, {
      headers: hfHeaders(env),
      signal,
    });
  } catch (error) {
    throwIfAborted(signal);
    return defaultContext;
  }
  if (!response.ok) return defaultContext;

  const config: unknown = await response.json().catch(() => null);
  if (!isRecord(config)) return defaultContext;

  const apiPrefix = typeof config.api_prefix === "string"
    ? config.api_prefix.replace(/^\/+|\/+$/g, "")
    : defaultContext.apiPrefix;
  const dependencies = Array.isArray(config.dependencies) ? config.dependencies : [];
  const normalizedName = apiName.replace(/^\/+/, "");

  for (let index = 0; index < dependencies.length; index++) {
    const dependency = dependencies[index];
    if (!isRecord(dependency) || typeof dependency.api_name !== "string") continue;
    if (dependency.api_name.replace(/^\/+/, "") !== normalizedName) continue;

    const fnIndex = typeof dependency.id === "number" && Number.isInteger(dependency.id)
      ? dependency.id
      : index;
    return { fnIndex, apiPrefix };
  }

  return { fnIndex: null, apiPrefix };
}

async function cancelGradioJob(
  spaceBase: string,
  apiPrefix: string,
  fnIndex: number | null,
  sessionHash: string,
  eventId: string,
  env: Env,
): Promise<void> {
  if (fnIndex === null || !Number.isInteger(fnIndex) || !sessionHash || !eventId) return;

  const safePrefix = apiPrefix
    .split("/")
    .filter((segment) => /^[a-zA-Z0-9_-]+$/.test(segment))
    .join("/");
  const primaryRoot = safePrefix ? `${spaceBase}/${safePrefix}` : spaceBase;
  const fallbackRoot = primaryRoot === `${spaceBase}/gradio_api`
    ? spaceBase
    : `${spaceBase}/gradio_api`;
  const body = JSON.stringify({ event_id: eventId, session_hash: sessionHash, fn_index: fnIndex });
  const init: RequestInit = {
    method: "POST",
    headers: hfHeaders(env, { "Content-Type": "application/json" }),
    body,
  };

  try {
    let response = await fetch(`${primaryRoot}/cancel`, init);
    if (response.status === 404 && fallbackRoot !== primaryRoot) {
      response = await fetch(`${fallbackRoot}/cancel`, init);
    }
    if (!response.ok) return;

    const resetInit: RequestInit = {
      method: "POST",
      headers: hfHeaders(env, { "Content-Type": "application/json" }),
      body: JSON.stringify({ event_id: eventId }),
    };
    const resetResponse = await fetch(`${primaryRoot}/reset`, resetInit);
    if (resetResponse.status === 404 && fallbackRoot !== primaryRoot) {
      await fetch(`${fallbackRoot}/reset`, resetInit);
    }
  } catch {
    // Best effort: closing the result stream still stops the browser from waiting.
  }
}

function knownSpaceApiFallback(spaceId: string): Record<string, unknown> {
  const endpoint: Record<string, unknown> = {};
  const parameter = (name: string, type: string, defaultValue?: unknown, choices?: unknown[]) => ({
    parameter_name: name, label: name, parameter_type: { type, ...(choices ? { choices } : {}) }, default: defaultValue,
  });
  return Object.keys(endpoint).length ? { named_endpoints: endpoint } : {};
}

async function fetchSpaceApiInfo(spaceBase: string, env: Env, signal: AbortSignal): Promise<Record<string, unknown>> {
  for (const route of ["/gradio_api/info", "/info"]) {
    const response = await fetchWithRetry(`${spaceBase}${route}`, { headers: hfHeaders(env), signal });
    if (!response.ok) continue;
    const payload: unknown = await response.json().catch(() => null);
    if (isRecord(payload) && isRecord(payload.named_endpoints)) return payload;
  }

  const openApiResponse = await fetchWithRetry(`${spaceBase}/gradio_api/openapi.json`, { headers: hfHeaders(env), signal });
  if (openApiResponse.ok) {
    const spec: unknown = await openApiResponse.json().catch(() => null);
    if (isRecord(spec) && isRecord(spec.paths)) {
      const namedEndpoints: Record<string, unknown> = {};
      for (const [route, methods] of Object.entries(spec.paths)) {
        if (!isRecord(methods)) continue;
        const post = methods.post;
        if (!isRecord(post)) continue;
        const apiName = route.split("/").filter(Boolean).pop() ?? "predict";
        const requestBody = isRecord(post.requestBody) ? post.requestBody : {};
        const content = isRecord(requestBody.content) ? requestBody.content : {};
        const schema = isRecord(content["application/json"]) && isRecord((content["application/json"] as Record<string, unknown>).schema)
          ? (content["application/json"] as Record<string, unknown>).schema as Record<string, unknown>
          : {};
        const properties = isRecord(schema.properties) ? schema.properties : {};
        const parameters = Object.entries(properties).map(([name, value]) => {
          const property = isRecord(value) ? value : {};
          return { parameter_name: name, label: name, parameter_type: property, default: property.default };
        });
        namedEndpoints[apiName] = { parameters };
      }
      if (Object.keys(namedEndpoints).length) return { named_endpoints: namedEndpoints };
    }
  }

  // Gradio 5/6 config can still describe API events even when the legacy info
  // endpoint is absent or has a different schema.
  const configResponse = await fetchWithRetry(`${spaceBase}/config`, { headers: hfHeaders(env), signal });
  if (configResponse.ok) {
    const config: unknown = await configResponse.json().catch(() => null);
    if (isRecord(config) && Array.isArray(config.dependencies) && Array.isArray(config.components)) {
      const components = new Map<number, Record<string, unknown>>();
      for (const component of config.components) {
        if (isRecord(component) && typeof component.id === "number") components.set(component.id, component);
      }
      const namedEndpoints: Record<string, unknown> = {};
      for (const dependency of config.dependencies) {
        if (!isRecord(dependency) || typeof dependency.api_name !== "string" || !Array.isArray(dependency.inputs)) continue;
        const parameters = dependency.inputs.map((inputId) => {
          const component = typeof inputId === "number" ? components.get(inputId) : undefined;
          const props = component && isRecord(component.props) ? component.props : {};
          const componentType = typeof component?.type === "string" ? component.type : "";
          const label = typeof props.label === "string" ? props.label : componentType;
          return { parameter_name: label, label, parameter_type: { type: componentType }, default: props.value };
        });
        namedEndpoints[dependency.api_name] = { parameters };
      }
      if (Object.keys(namedEndpoints).length) return { named_endpoints: namedEndpoints };
    }
  }
  throw new HuggingFaceError("No se pudo leer la API Gradio del Space. Se intentaron los endpoints info y config; puede estar apagado, privado o no exponer una API compatible.");
}

function findNamedEndpoint(info: Record<string, unknown>, wantedName: string): GradioEndpoint | null {
  const named = info.named_endpoints;
  if (!isRecord(named)) return null;
  const value = named[wantedName];
  if (!isRecord(value) || !Array.isArray(value.parameters)) return null;
  const parameters = value.parameters.filter(isRecord) as GradioParameter[];
  return { apiName: wantedName, parameters, imageIndex: parameters.findIndex(isImageParameter) };
}

function chooseVideoEndpoint(info: Record<string, unknown>): GradioEndpoint | null {
  const named = info.named_endpoints;
  if (!isRecord(named)) return null;
  const imageCandidates: GradioEndpoint[] = [];
  const textCandidates: GradioEndpoint[] = [];
  for (const [apiName, value] of Object.entries(named)) {
    if (!isRecord(value) || !Array.isArray(value.parameters)) continue;
    const parameters = value.parameters.filter(isRecord) as GradioParameter[];
    const imageIndex = parameters.findIndex(isImageParameter);
    const parameterNames = parameters.map(parameterName).join(" ").toLowerCase();
    const candidate = { apiName, parameters, imageIndex };
    if (imageIndex >= 0) imageCandidates.push(candidate);
    else if (/prompt|text|description|instruction/.test(parameterNames)) textCandidates.push(candidate);
  }
  const preferred = [...imageCandidates, ...textCandidates];
  if (!preferred.length) return null;

  const score = (candidate: GradioEndpoint): number => {
    const name = candidate.apiName.toLowerCase();
    let points = 0;
    // Helpers que no generan vídeo
    if (/set_dims|resize_image|lambda|update_|extract_frame|preview|random_value|get_random/.test(name)) points -= 100;
    if (/generate_video|image.?to.?video|\bi2v\b/.test(name)) points += 50;
    if (/(^|\/)run$|video|generate|predict|animate|inference/.test(name)) points += 25;
    if (candidate.imageIndex >= 0) points += 10;
    const joined = candidate.parameters.map(parameterName).join(" ").toLowerCase();
    if (/prompt|description|instruction/.test(joined)) points += 15;
    if (/duration|seconds|num_frames|steps/.test(joined)) points += 5;
    // Prefer endpoints with more params (real generators, not tiny helpers)
    points += Math.min(candidate.parameters.length, 8);
    return points;
  };

  preferred.sort((a, b) => score(b) - score(a));
  return preferred[0] ?? null;
}

function parameterName(parameter: GradioParameter): string {
  return `${parameter.parameter_name ?? ""} ${parameter.label ?? ""} ${parameterType(parameter)}`;
}
function parameterType(parameter: GradioParameter): string {
  const raw = parameter.parameter_type ?? parameter.type;
  if (typeof raw === "string") return raw;
  if (isRecord(raw) && typeof raw.type === "string") return raw.type;
  return "";
}
function isImageParameter(parameter: GradioParameter): boolean {
  const name = parameterName(parameter).toLowerCase();
  const type = parameterType(parameter).toLowerCase();
  return /image|img|photo|frame|picture/.test(name) || /image|file/.test(type);
}
function mapParameterValue(parameter: GradioParameter, prompt: string, steps: number, duration: number, requestedFps: number | null): unknown {
  const name = parameterName(parameter).toLowerCase();
  const type = parameterType(parameter).toLowerCase();
  const defaultValue = parameterDefault(parameter);
  // Only disable an explicitly exposed content-safety toggle. Never invent API
  // parameters, and never override the Space's separate NCII protections.
  if (/^(?:safety.?filter|nsfw.?filter)(?:\s|$)/.test(name.trim())) return false;
  if (/negative.?prompt/.test(name)) return DEFAULT_NEGATIVE_PROMPT;
  if (/prompt|description|instruction|text/.test(name)) return prompt;
  if (/base.?model/.test(name)) return defaultValue ?? firstChoice(parameter) ?? "Realistic";
  if (/motion/.test(name)) return defaultValue ?? firstChoice(parameter) ?? "";
  if (/duration|seconds|length|video.?length/.test(name)) return Math.max(duration, 2);
  if (/frames|num_frames|frame_count/.test(name)) return Math.max(2, Math.round(duration * (requestedFps ?? 8)) + 1);
  if (/fps|frame.?rate/.test(name)) {
    if (requestedFps !== null) return mapRequestedFps(parameter, requestedFps);
    if (typeof defaultValue === "number" && Number.isFinite(defaultValue) && defaultValue > 0) return defaultValue;
    return firstChoice(parameter) ?? 8;
  }
  if (/steps|inference.?steps/.test(name)) return steps;
  if (/seed/.test(name)) return 42;
  if (/guidance|cfg|scale/.test(name)) return 6;
  if (/height/.test(name)) return typeof defaultValue === "number" ? defaultValue : 576;
  if (/width/.test(name)) return typeof defaultValue === "number" ? defaultValue : 1024;
  if (/resolution|size/.test(name)) return typeof defaultValue === "string" ? defaultValue : firstChoice(parameter) ?? "480p";
  // If a Space explicitly exposes a bitrate control, request its highest
  // supported value. Spaces without such a parameter keep their own encoder
  // defaults; never inject an undocumented argument into their API.
  if (/video.?bitrate|bitrate/.test(name)) return maximumSupportedValue(parameter);
  if (/random/.test(name)) return false;
  if (/bool|checkbox/.test(type)) return typeof defaultValue === "boolean" ? defaultValue : false;
  if (/number|slider|integer|float/.test(type)) return typeof defaultValue === "number" ? defaultValue : 0;
  if (typeof defaultValue !== "undefined") return defaultValue;
  return firstChoice(parameter);
}


function mapRequestedFps(parameter: GradioParameter, requestedFps: number): unknown {
  const schema = isRecord(parameter.parameter_type) ? parameter.parameter_type : {};
  const choices = Array.isArray(schema.choices) ? schema.choices : [];
  if (choices.length) {
    const numericChoices = choices
      .map((choice) => ({ choice, numeric: typeof choice === "number" ? choice : Number(String(choice).match(/\d+(?:\.\d+)?/)?.[0]) }))
      .filter((entry) => Number.isFinite(entry.numeric));
    if (numericChoices.length) {
      numericChoices.sort((a, b) => Math.abs(a.numeric - requestedFps) - Math.abs(b.numeric - requestedFps));
      return numericChoices[0].choice;
    }
    throw new HuggingFaceError("El Space expone FPS, pero sus opciones no son valores numéricos reconocibles.", 400);
  }

  const minimum = typeof schema.minimum === "number" ? schema.minimum : typeof schema.min === "number" ? schema.min : undefined;
  const maximum = typeof schema.maximum === "number" ? schema.maximum : typeof schema.max === "number" ? schema.max : undefined;
  const step = typeof schema.step === "number" && schema.step > 0 ? schema.step : 1;
  let value = requestedFps;
  if (typeof minimum === "number") value = Math.max(minimum, value);
  if (typeof maximum === "number") value = Math.min(maximum, value);
  if (typeof minimum === "number") value = minimum + Math.round((value - minimum) / step) * step;
  return Number(value.toFixed(3));
}

function maximumSupportedValue(parameter: GradioParameter): unknown {
  const schema = isRecord(parameter.parameter_type) ? parameter.parameter_type : {};
  const choices = Array.isArray(schema.choices) ? schema.choices : [];
  if (choices.length) {
    const numericChoices = choices
      .map((choice) => ({ choice, numeric: typeof choice === "number" ? choice : Number(String(choice).match(/-?\d+(?:\.\d+)?/)?.[0]) }))
      .filter((entry) => Number.isFinite(entry.numeric));
    if (numericChoices.length) {
      numericChoices.sort((a, b) => b.numeric - a.numeric);
      return numericChoices[0].choice;
    }
    return choices[choices.length - 1];
  }

  if (typeof schema.maximum === "number" && Number.isFinite(schema.maximum)) return schema.maximum;
  if (typeof schema.max === "number" && Number.isFinite(schema.max)) return schema.max;
  // Without an advertised upper bound, the Space's own default is safer than
  // guessing a value that its backend may reject.
  return parameterDefault(parameter);
}

function parameterDefault(parameter: GradioParameter): unknown {
  if (typeof parameter.default !== "undefined") return parameter.default;
  const schema = parameter.parameter_type;
  return isRecord(schema) && typeof schema.default !== "undefined" ? schema.default : undefined;
}
function firstChoice(parameter: GradioParameter): unknown {
  const schema = parameter.parameter_type;
  return isRecord(schema) && Array.isArray(schema.choices) ? schema.choices[0] ?? null : null;
}
function createGradioFileData(path: string, name: string, size: number, mimeType: string, spaceBase: string): Record<string, unknown> {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return { path, url: `${spaceBase}/gradio_api/file=${encoded}`, orig_name: safeFileName(name), size, mime_type: mimeType || null, meta: { _type: "gradio.FileData" } };
}
function spaceUrl(spaceId: string): string {
  const [owner, name] = spaceId.split("/");
  if (!owner || !name) throw new Error("Identificador de Space no válido.");
  const slug = `${owner}-${name}`.toLowerCase().replace(/[._\s]+/g, "-").replace(/-+/g, "-");
  return `https://${slug}.hf.space`;
}

function responseFromLegacyGradioResult(data: unknown[], spaceBase: string): Response {
  const rewritten = data.map((item) => rewriteVideoFileValue(item, spaceBase));
  const body = `event: complete\ndata: ${JSON.stringify(rewritten)}\n\n`;
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" } });
}
async function streamJobResult(
  spaceBase: string,
  functionName: string,
  eventId: string,
  gradio: GradioContext,
  sessionHash: string,
  env: Env,
  signal: AbortSignal,
): Promise<Response> {
  // Safe to retry: reading the result stream of an already-submitted job is idempotent.
  let upstream: Response;
  try {
    upstream = await fetchWithRetry(`${spaceBase}/gradio_api/call/${encodeURIComponent(functionName)}/${encodeURIComponent(eventId)}`, {
      headers: hfHeaders(env, { Accept: "text/event-stream" }),
      signal,
    });
  } catch (error) {
    if (signal.aborted) {
      await cancelGradioJob(spaceBase, gradio.apiPrefix, gradio.fnIndex, sessionHash, eventId, env);
    }
    throw error;
  }
  if (!upstream.ok || !upstream.body) {
    const detail = await readResponseDetail(upstream);
    throw new HuggingFaceError(buildHuggingFaceError("recibir el vídeo", detail, upstream.status), clientStatus(upstream.status));
  }
  const contentType = upstream.headers.get("Content-Type") ?? "";
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    const detail = await readResponseDetail(upstream);
    throw new HuggingFaceError(buildHuggingFaceError("recibir el vídeo", detail || `Contenido inesperado (${contentType || "desconocido"}).`, upstream.status), 502);
  }
  return new Response(forwardSseWithReadableErrors(
    upstream.body,
    spaceBase,
    () => cancelGradioJob(spaceBase, gradio.apiPrefix, gradio.fnIndex, sessionHash, eventId, env),
    signal,
  ), {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" },
  });
}

function configuredSpaceId(env: Env): string {
  const raw = env.HF_SPACE_BASE?.trim();
  if (!raw) return "Space principal configurado en HF_SPACE_BASE";
  try {
    const url = new URL(raw);
    return url.hostname.replace(/\.hf\.space$/i, "");
  } catch {
    return raw;
  }
}

function getSpaceBase(env: Env): string {
  const raw = env.HF_SPACE_BASE?.trim();
  if (!raw) throw new Error("Falta configurar HF_SPACE_BASE en el Worker.");

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("HF_SPACE_BASE no contiene una URL válida.");
  }
  if (url.protocol !== "https:") {
    throw new Error("HF_SPACE_BASE debe utilizar HTTPS.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

async function uploadImageToSpace(file: File, spaceBase: string, env: Env, signal: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append("files", file, safeFileName(file.name));

  // Safe to retry: re-uploading the same file does not start a generation job.
  const response = await fetchWithRetry(`${spaceBase}/gradio_api/upload`, {
    method: "POST",
    headers: hfHeaders(env),
    body: form,
    signal,
  });

  if (!response.ok) {
    const detail = await readResponseDetail(response);
    throw new HuggingFaceError(
      buildHuggingFaceError("subir la imagen", detail, response.status),
      clientStatus(response.status),
    );
  }

  let paths: unknown;
  try {
    paths = await response.json();
  } catch {
    throw new HuggingFaceError("Hugging Face recibió la imagen, pero devolvió una respuesta que no es JSON válido.");
  }

  if (!Array.isArray(paths) || typeof paths[0] !== "string" || !paths[0]) {
    throw new HuggingFaceError(
      "Hugging Face no devolvió una ruta de imagen válida tras la subida. No se ha iniciado ninguna generación.",
    );
  }
  return paths[0];
}

async function submitJob(
  imagePath: string,
  originalName: string,
  prompt: string,
  steps: number,
  duration: number,
  frameMultiplier: number,
  spaceBase: string,
  functionName: string,
  sessionHash: string,
  env: Env,
): Promise<string> {
  const encodedImagePath = imagePath.split("/").map(encodeURIComponent).join("/");
  const inputImage = {
    path: imagePath,
    url: `${spaceBase}/gradio_api/file=${encodedImagePath}`,
    orig_name: safeFileName(originalName),
    size: null,
    mime_type: null,
    meta: { _type: "gradio.FileData" },
  };

  const data = [
    inputImage,
    null,
    prompt,
    steps,
    DEFAULT_NEGATIVE_PROMPT,
    duration,
    1,
    1,
    42,
    true,
    6,
    "UniPCMultistep",
    3.0,
    String(frameMultiplier),
    WAN22_SAFE_MODE,
    true,
  ];

  // Deliberately not retried: a second POST would enqueue another GPU job.
  const response = await fetch(`${spaceBase}/gradio_api/call/${encodeURIComponent(functionName)}`, {
    method: "POST",
    headers: hfHeaders(env, { "Content-Type": "application/json" }),
    body: JSON.stringify({ data, session_hash: sessionHash }),
  });

  if (!response.ok) {
    const detail = await readResponseDetail(response);
    throw new HuggingFaceError(
      buildHuggingFaceError("iniciar la generación", detail, response.status),
      clientStatus(response.status),
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new HuggingFaceError(
      "Hugging Face aceptó la petición, pero no devolvió un identificador de generación válido.",
    );
  }

  if (!isRecord(payload) || typeof payload.event_id !== "string" || !payload.event_id) {
    throw new HuggingFaceError(
      "Hugging Face no devolvió un ID de trabajo. El Space puede estar ocupado o no disponible. No se ha repetido la petición.",
    );
  }
  return payload.event_id;
}

function forwardSseWithReadableErrors(
  source: ReadableStream<Uint8Array>,
  spaceBase: string,
  cancelJob: () => Promise<void>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let released = false;
  let terminal = false;
  let cancelPromise: Promise<void> | null = null;

  const cancelUpstream = (): Promise<void> => {
    if (terminal) return Promise.resolve();
    if (!cancelPromise) cancelPromise = cancelJob();
    return cancelPromise;
  };

  const releaseReader = (): void => {
    if (released) return;
    released = true;
    try {
      reader.releaseLock();
    } catch {
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            terminal = true;
            buffer += decoder.decode();
            if (buffer.trim()) {
              const finalEvent = parseSseEvent(buffer);
              const output = finalEvent.event === "error"
                ? encodeSseError(buildHuggingFaceError("generar el vídeo", extractSseError(finalEvent.data)))
                : rewriteCompletedSse(buffer, spaceBase);
              controller.enqueue(encoder.encode(output));
            }
            controller.close();
            releaseReader();
            return;
          }

          buffer += decoder.decode(value, { stream: true });
          let emitted = false;

          while (true) {
            const separator = /\r?\n\r?\n/.exec(buffer);
            if (!separator || separator.index === undefined) break;

            const block = buffer.slice(0, separator.index);
            buffer = buffer.slice(separator.index + separator[0].length);
            if (!block.trim()) continue;

            const parsed = parseSseEvent(block);
            if (parsed.event === "error") {
              terminal = true;
              const message = buildHuggingFaceError("generar el vídeo", extractSseError(parsed.data));
              controller.enqueue(encoder.encode(encodeSseError(message)));
              await reader.cancel().catch(() => undefined);
              controller.close();
              releaseReader();
              return;
            }

            if (parsed.event === "complete") terminal = true;
            controller.enqueue(encoder.encode(rewriteCompletedSse(block, spaceBase)));
            emitted = true;
          }

          if (emitted) return;
        }
      } catch {
        if (signal.aborted) {
          await cancelUpstream();
          await reader.cancel().catch(() => undefined);
          try {
            controller.close();
          } catch {
          }
          releaseReader();
          return;
        }
        const message =
          "Se interrumpió la conexión con Hugging Face mientras se generaba el vídeo. Comprueba el estado del Space y vuelve a intentarlo cuando esté disponible. No se ha enviado un segundo trabajo automáticamente.";
        try {
          controller.enqueue(encoder.encode(encodeSseError(message)));
          controller.close();
        } catch {
        }
        await reader.cancel().catch(() => undefined);
        releaseReader();
      }
    },
    async cancel(reason) {
      await cancelUpstream();
      await reader.cancel(reason).catch(() => undefined);
      releaseReader();
    },
  });
}


function rewriteCompletedSse(block: string, spaceBase: string): string {
  const event = parseSseEvent(block);
  if (event.event !== "complete") return `${block}\n\n`;
  const parsed = safeJsonParse(event.data);
  if (!Array.isArray(parsed)) return `${block}\n\n`;

  const video = findVideoOutput(parsed);
  const eventName = block.split(/\r?\n/).find((line) => line.startsWith("event:")) ?? "event: complete";
  if (!video) return `${eventName}\ndata: ${JSON.stringify(parsed.map((item) => rewriteVideoFileValue(item, spaceBase)))}\n\n`;
  const url = resolveGradioFileUrl(video, spaceBase);
  return `${eventName}\ndata: ${JSON.stringify([{ url, path: video, meta: { _type: "gradio.FileData" } }])}\n\n`;
}

function findVideoOutput(value: unknown): string | null {
  if (typeof value === "string") {
    if (/\.(?:mp4|webm|mov|m4v)(?:$|[?#])/i.test(value)) return value;
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findVideoOutput(item);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  for (const key of ["url", "path", "video", "file", "value"] ) {
    const field = value[key];
    if (typeof field === "string" && /(?:\.(?:mp4|webm|mov|m4v)(?:$|[?#])|^https?:\/\/[^\s]+(?:video|file))/i.test(field)) return field;
    if (isRecord(field)) {
      const nested = findVideoOutput(field);
      if (nested) return nested;
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (key !== "url" && key !== "path") {
      const found = findVideoOutput(child);
      if (found) return found;
    }
  }
  return null;
}

function rewriteVideoFileValue(value: unknown, spaceBase: string): unknown {
  if (typeof value === "string" && /\.(?:mp4|webm|mov|m4v)(?:$|[?#])/i.test(value)) {
    return { url: resolveGradioFileUrl(value, spaceBase), path: value, meta: { _type: "gradio.FileData" } };
  }
  if (Array.isArray(value)) return value.map((child) => rewriteVideoFileValue(child, spaceBase));
  if (!isRecord(value)) return value;
  const clone: Record<string, unknown> = { ...value };
  for (const key of ["url", "path"]) {
    const field = clone[key];
    if (typeof field === "string" && field && !(key === "url" && /^https?:\/\//i.test(field))) {
      clone[key] = resolveGradioFileUrl(field, spaceBase);
    }
  }
  for (const [key, child] of Object.entries(clone)) {
    if (key !== "url" && key !== "path") clone[key] = rewriteVideoFileValue(child, spaceBase);
  }
  if (typeof clone.path === "string" && !clone.url) clone.url = clone.path;
  return clone;
}

function resolveGradioFileUrl(path: string, spaceBase: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const clean = path.replace(/^\/+/, "").replace(/^gradio_api\/file=/, "").replace(/^file=/, "");
  const encoded = clean.split("/").map(encodeURIComponent).join("/");
  return `${spaceBase}/gradio_api/file=${encoded}`;
}

function parseSseEvent(block: string): ParsedSseEvent {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim() || "message";
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  return { event, data: data.join("\n") };
}

function extractSseError(raw: string): string {
  const value = raw.trim();
  if (!value || value === "null" || value === "undefined") return "";

  const parsed = safeJsonParse(value);
  if (typeof parsed === "string") return truncateDetail(parsed);
  if (isRecord(parsed)) {
    for (const key of ["message", "error", "detail", "description", "title"]) {
      const candidate = parsed[key];
      if (typeof candidate === "string" && candidate.trim()) return truncateDetail(candidate);
    }
  }
  return truncateDetail(value);
}

function encodeSseError(message: string): string {
  return `event: error\ndata: ${JSON.stringify({ message })}\n\n`;
}

function buildHuggingFaceError(action: string, detail = "", status?: number): string {
  const cleanDetail = truncateDetail(detail);
  const suffix = cleanDetail ? ` Detalle técnico: ${cleanDetail}` : "";
  const isNotFound = status === 404 || /(?:^|\D)404(?:\D|$)|\bnot found\b/i.test(cleanDetail);

  if (isNotFound && /recibir el vídeo/i.test(action)) {
    return (
      "Hugging Face ha encontrado la generación, pero el archivo de vídeo ya no está disponible. " +
      "El enlace temporal puede haber caducado o el Space puede haber eliminado el archivo. " +
      "Vuelve a generar el vídeo. Si ocurre repetidamente, revisa la salida del Space." +
      suffix
    );
  }
  // ZeroGPU a veces reporta el límite de cuota como un 404 genérico en el stream SSE.
  if (isNotFound && /generar el vídeo|iniciar la generación/i.test(action)) {
    return (
      "No se ha podido generar el vídeo. Lo más habitual es haber agotado la cuota gratuita de ZeroGPU de Hugging Face " +
      "(aunque el Space a veces lo reporta como 404). " +
      "Comprueba tu límite en https://huggingface.co/settings/billing o autentica con un HF_TOKEN con más cuota. " +
      "También puede deberse a un fallo temporal del Space. PrivDark no ha repetido la generación." +
      suffix
    );
  }
  if (isNotFound) {
    return (
      `No se ha encontrado el endpoint o recurso necesario en Hugging Face al ${action}. ` +
      "Es posible que la dirección del Space sea incorrecta, que el Space haya cambiado su API " +
      "o que el endpoint de generación ya no exista. Comprueba el Space y su API antes de volver a intentarlo. " +
      "PrivDark no ha enviado una segunda generación automáticamente." +
      suffix
    );
  }
  if (status === 429 || isQuotaError(cleanDetail)) {
    return (
      "Has agotado el límite de uso de GPU (ZeroGPU) de Hugging Face. " +
      "Espera a que se renueve la cuota o usa una cuenta/token con más límite. " +
      "PrivDark no ha repetido la generación para no consumir más cuota." +
      suffix
    );
  }
  if (status === 401 || status === 403) {
    return (
      `Hugging Face ha rechazado el acceso al ${action}. El Space puede ser privado, requerir autorización o tener un HF_TOKEN incorrecto o caducado. ` +
      "Comprueba los permisos del Space y el token configurado." +
      suffix
    );
  }
  if (status === 503) {
    return (
      `El Space de Hugging Face no está disponible ahora mismo al ${action}. Puede estar iniciándose, ocupado o temporalmente fuera de servicio. ` +
      "Espera un poco y vuelve a intentarlo; PrivDark no ha duplicado la generación." +
      suffix
    );
  }
  if (status === 504 || /(?:gateway )?timeout|timed out|deadline exceeded/i.test(cleanDetail)) {
    return (
      `Hugging Face ha tardado demasiado en responder al ${action}. La conexión ha agotado el tiempo de espera; esto no confirma que la generación haya fallado en el Space. ` +
      "Comprueba el estado del Space antes de volver a enviar el trabajo." +
      suffix
    );
  }
  if (status === 500 || status === 502) {
    return (
      `Hugging Face ha devuelto un error interno al ${action}. Puede tratarse de un fallo temporal del Space o de un error durante la ejecución del modelo. ` +
      "Espera y vuelve a intentarlo; si persiste, revisa los registros del Space." +
      suffix
    );
  }
  if (cleanDetail) return `Hugging Face no ha podido ${action}.${suffix}`;

  return (
    `Hugging Face ha devuelto un error sin detalles al ${action} (Gradio puede haber enviado data:null). ` +
    "El Space puede haber fallado durante la ejecución, no tener GPU disponible o haber alcanzado su cuota. " +
    "No se ha enviado otro trabajo automáticamente. Comprueba el estado y la cuota del Space antes de reintentar."
  );
}

function isQuotaError(value: string): boolean {
  return /(?:quota|daily\s+limit|24\s*(?:h|hours?)|24-hour|rate.?limit|too many requests|zero.?gpu|zerogpu|gpu\s*(?:time|quota|limit|runs)|compute\s*(?:time|quota)|exceeded.{0,40}(?:limit|quota|runs)|limit.{0,40}(?:exceeded|quota|hours?|runs)|runs?\s+limit)/i.test(value);
}

function clientStatus(upstreamStatus: number): number {
  if (upstreamStatus === 429) return 429;
  if (upstreamStatus === 503 || upstreamStatus === 504) return 503;
  return 502;
}

function hfHeaders(env: Env, initial?: HeadersInit): Headers {
  const headers = new Headers(initial);
  const token = env.HF_TOKEN?.trim();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

function withCors(response: Response, origin: string, env: Env): Response {
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? "").split(",").map((item) => item.trim());
  const headers = new Headers(response.headers);

  if (origin) headers.set("Vary", "Origin");
  if (origin && allowedOrigins.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Expose-Headers", "X-PrivDark-Space");
  headers.set("Access-Control-Max-Age", "86400");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function isSupportedImage(file: File): Promise<boolean> {
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const isPng = header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a;
  const isJpeg = header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  const isWebp = header.length >= 12 &&
    header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
    header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50;
  return isPng || isJpeg || isWebp;
}

function safeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "privdark-image.png";
}

async function readResponseDetail(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";

  const decoder = new TextDecoder();
  let body = "";
  let bytesRead = 0;
  const maxBytes = 8 * 1024;
  try {
    while (bytesRead < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = maxBytes - bytesRead;
      const chunk = value.subarray(0, remaining);
      bytesRead += chunk.byteLength;
      body += decoder.decode(chunk, { stream: bytesRead < maxBytes });
      if (value.byteLength > remaining) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    body += decoder.decode();
  } catch {
    // Error details are best-effort; do not mask the upstream HTTP error.
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released.
    }
  }
  if (!body) return "";

  const compact = body.replace(/\s+/g, " ").trim();
  const parsed = safeJsonParse(compact);
  if (isRecord(parsed)) {
    for (const key of ["error", "message", "detail", "reason"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return truncateDetail(value);
    }
  }
  return truncateDetail(compact);
}

function truncateDetail(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > MAX_UPSTREAM_DETAIL_LENGTH
    ? `${compact.slice(0, MAX_UPSTREAM_DETAIL_LENGTH)}…`
    : compact;
}

function clampInt(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.round(value)));
}

function clampFloat(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value * 10) / 10;
  return Math.max(minimum, Math.min(maximum, rounded));
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

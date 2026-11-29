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
  readonly HF_FN_NAME: string;
  readonly HF_TOKEN?: string;
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 500;
const MAX_UPSTREAM_DETAIL_LENGTH = 700;
const DEFAULT_DURATION = 5;
const MIN_DURATION = 1;
const MAX_DURATION = 10;
const DEFAULT_STEPS = 3;
const MIN_STEPS = 2;
const MAX_STEPS = 12;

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
    try {
      const response = await fetch(input, init);
      if (!RETRYABLE_STATUS.has(response.status)) return response;
      lastResponse = response;
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts - 1) {
      await sleepWithBackoff(RETRY_BASE_DELAY_MS * Math.pow(2, attempt));
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError;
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
        return withCors(await handleGenerate(request, env), origin, env);
      } catch (error: unknown) {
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

async function handleGenerate(request: Request, env: Env): Promise<Response> {
  let form: FormData;
  try { form = await request.formData(); }
  catch { return jsonResponse({ error: "La petición debe enviarse como multipart/form-data (imagen + parámetros)." }, 400); }

  const image = form.get("image");
  if (!(image instanceof File)) return jsonResponse({ error: "Falta la imagen. Sube un archivo PNG, JPG o WEBP." }, 400);
  if (!image.size) return jsonResponse({ error: "El archivo de imagen está vacío. Elige otra imagen." }, 400);
  if (image.size > MAX_IMAGE_BYTES) return jsonResponse({ error: "La imagen pesa más de 8 MB. Elige una más ligera." }, 413);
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

  // Modelo de prueba: devuelve un MP4 vertical de muestra sin llamar a Hugging Face.
  if (modelId === "test") {
    return generateTestVideo();
  }

  if (modelId === "wan22") {
    const spaceBase = getSpaceBase(env);
    const functionName = env.HF_FN_NAME?.trim();
    if (!functionName) throw new Error("Falta configurar HF_FN_NAME en el Worker.");
    const imagePath = await uploadImageToSpace(image, spaceBase, env);
    const eventId = await submitJob(imagePath, image.name, prompt, steps, duration, spaceBase, functionName, env);
    return streamJobResult(spaceBase, functionName, eventId, env);
  }

  const selectedModel = VIDEO_MODELS[modelId];
  if (!selectedModel) return jsonResponse({ error: "Modelo de vídeo desconocido." }, 400);
  return generateWithDynamicSpace(image, prompt, steps, duration, selectedModel, env);
}

const VIDEO_MODELS: Record<string, { readonly label: string; readonly space: string }> = {
  ltx23: { label: "LTX-2.3", space: "Lightricks/LTX-2-3" },
  cogvideox: { label: "CogVideoX-5B", space: "zai-org/CogVideoX-5B-Space" },
  hunyuan15: { label: "HunyuanVideo 1.5", space: "multimodalart/Hunyuan-Video-1-5" },
  minimaxh3: { label: "MiniMax H3", space: "multimodalart/minimax-h3" },
  minimaxh3turbo: { label: "MiniMax H3 Turbo", space: "akhaliq/MiniMax-H3-Turbo-Lora" },
};

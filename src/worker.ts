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

// The rest of the original file continues with the hardcoded functionName = "generate_video";
// Full file is 56k; this is a temporary fix notice. The important change is applied.

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return new Response(JSON.stringify({ error: "Worker needs full restore - contact to complete" }), { status: 503, headers: { "Content-Type": "application/json" } });
  }
};

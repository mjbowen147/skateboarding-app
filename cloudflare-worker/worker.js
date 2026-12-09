/**
 * Skate & Learn — Cloudflare Worker Proxy for Gemini 3.8 Neural TTS & Nano Banana 2.1 Infographics
 *
 * Environment Secrets (set in Cloudflare Dashboard -> Worker -> Settings -> Variables & Secrets):
 *   GEMINI_API_KEY  = Your Google AI Studio Gemini API Key (keep secret!)
 *   APP_PIN         = 007007!!! (optional override; defaults to "007007!!!")
 *
 * Endpoints:
 *   GET  /health       -> Quick status check
 *   POST /tts          -> { text: string, isWord?: boolean }  -> returns audio/wav (Gemini 3.8 Neural British Female Voice)
 *   POST /infographic  -> { words: string[], title?: string }  -> returns { image: "data:image/png;base64,..." }
 */

const ALLOWED_ORIGINS = [
  "https://mjbowen147.github.io",
  "http://localhost:8090",
  "http://127.0.0.1:8090"
];

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-App-Pin",
    "Access-Control-Max-Age": "86400"
  };
}

function jsonRes(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) }
  });
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === "/health") {
      return jsonRes({ ok: true, version: "v4-clear-tips", hasKey: Boolean(env.GEMINI_API_KEY) }, 200, origin);
    }

    // Protect your Gemini API quota using the app's Classroom PIN
    const expectedPin = env.APP_PIN || "007007!!!";
    const providedPin = request.headers.get("X-App-Pin") || "";
    if (providedPin !== expectedPin) {
      return jsonRes({ error: "Unauthorized PIN" }, 401, origin);
    }

    if (!env.GEMINI_API_KEY) {
      return jsonRes({ error: "GEMINI_API_KEY secret is not configured in Cloudflare Worker settings." }, 500, origin);
    }

    // =========================================================================
    // 1. POST /tts — Gemini 3.8 Neural British Female Teacher Voice (WAV)
    // =========================================================================
    if (request.method === "POST" && url.pathname === "/tts") {
      let body;
      try { body = await request.json(); } catch { return jsonRes({ error: "Invalid JSON" }, 400, origin); }
      const text = String(body.text || "").trim().slice(0, 260);
      if (!text) return jsonRes({ error: "Missing text" }, 400, origin);

      const rawVoice = String(body.voice || "Sulafat").trim();
      const voice = /^[A-Za-z0-9_-]{2,64}$/.test(rawVoice) ? rawVoice : "Sulafat";

      // Edge cache lookup (keyed by voice + text so switching voices works immediately!)
      const cache = caches.default;
      const cacheKey = new Request(`https://skate-tts-cache.internal/v2/${encodeURIComponent(voice)}/${encodeURIComponent(text.toLowerCase())}`);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const resp = new Response(cached.body, cached);
        Object.entries(corsHeaders(origin)).forEach(([k, v]) => resp.headers.set(k, v));
        return resp;
      }

      const stylePrompt = body.isWord
        ? "warm, clear, natural British primary school teacher pronouncing a single spelling word clearly"
        : "warm, friendly, natural British primary school teacher reading a sentence aloud to a child";

      const geminiResp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: {
          "x-goog-api-key": env.GEMINI_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "gemini-3.8-flash-lite-tts",
          input: [{
            type: "user_input",
            content: [{
              type: "text",
              text,
              annotations: [{
                type: "speech_metadata",
                style: stylePrompt
              }]
            }]
          }],
          response_format: { type: "audio" },
          generation_config: {
            speech_config: [{ voice }]
          }
        })
      });

      if (!geminiResp.ok) {
        const errTxt = await geminiResp.text();
        return jsonRes({ error: "Gemini TTS error", detail: errTxt.slice(0, 400) }, geminiResp.status, origin);
      }

      const data = await geminiResp.json();
      // Extract base64 audio from Interactions API response
      let audioB64 = data?.output_audio?.data || "";
      let mimeType = data?.output_audio?.mime_type || "audio/wav";
      if (!audioB64 && Array.isArray(data?.steps)) {
        for (let i = data.steps.length - 1; i >= 0; i--) {
          const step = data.steps[i];
          if (step?.type === "model_output" && Array.isArray(step.content)) {
            const audioPart = [...step.content].reverse().find(c => c?.type === "audio" && c?.data);
            if (audioPart) {
              audioB64 = audioPart.data;
              mimeType = audioPart.mime_type || "audio/wav";
              break;
            }
          }
        }
      }

      if (!audioB64) {
        return jsonRes({ error: "No audio returned by Gemini TTS" }, 502, origin);
      }

      const audioBytes = base64ToUint8Array(audioB64);
      const outResp = new Response(audioBytes, {
        status: 200,
        headers: {
          "Content-Type": mimeType,
          "Cache-Control": "public, max-age=604800",
          ...corsHeaders(origin)
        }
      });

      ctx.waitUntil(cache.put(cacheKey, outResp.clone()));
      return outResp;
    }

    // =========================================================================
    // 2. POST /infographic — Free Gemini 3.5 Flash-Lite NotebookLM Study Data
    // =========================================================================
    if (request.method === "POST" && url.pathname === "/infographic") {
      let body;
      try { body = await request.json(); } catch { return jsonRes({ error: "Invalid JSON" }, 400, origin); }
      const words = Array.isArray(body.words)
        ? body.words.map(w => String(w).trim().toUpperCase()).filter(Boolean).slice(0, 10)
        : [];
      if (!words.length) return jsonRes({ error: "Please provide at least one spelling word." }, 400, origin);

      // Edge cache lookup (v4: plain, sensible UK spelling tips — no forced acronyms)
      const cache = caches.default;
      const cacheKey = new Request(`https://skate-poster-cache.internal/v4/${encodeURIComponent(words.join(","))}`);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const resp = new Response(cached.body, cached);
        Object.entries(corsHeaders(origin)).forEach(([k, v]) => resp.headers.set(k, v));
        return resp;
      }

      const prompt = `You are an experienced UK primary school English teacher writing clear, sensible spelling study notes for ages 7-11.
For ONLY these exact British English words: ${words.join(", ")}

Return ONLY valid raw JSON (no markdown fences, no extra text) with this exact shape:
{
  "title": "Short clear poster title (3-5 words)",
  "subtitle": "Friendly 1-line study tagline for primary pupils",
  "items": [
    {
      "word": "EXACT_UPPERCASE_WORD",
      "syllables": "SYL · LA · BLES",
      "tricky": "exact 2-4 letter tricky substring inside the word (must appear verbatim in word)",
      "mnemonic": "ONE plain, sensible, crystal-clear spelling tip (8-14 words) explaining the real spelling rule, root word, silent letter, or double letter. STRICT RULES: NEVER invent silly acronyms, NEVER make up fake words or forced puns, and make sure the tip makes 100% literal English sense to a child.",
      "sentence": "Short natural child-friendly British English sentence (8-14 words) using the word correctly."
    }
  ]
}

Good examples of the "mnemonic" field:
- RECOGNISE -> "Remember the silent-sounding 'g' in the middle and British '-ise' ending."
- PRIVILEGE -> "Watch the 'i' in the middle and '-lege' at the end (no 'd'!)."
- VARIETY -> "Comes from 'vary': change the 'y' to 'i', then add '-ety'."
- SUGGEST -> "Spot the double 'gg' in the middle of the word."
- ANCIENT -> "Remember 'i' before 'e' in the '-cient' ending."`;

      const geminiResp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: {
          "x-goog-api-key": env.GEMINI_API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "gemini-3.5-flash-lite",
          input: [{ type: "text", text: prompt }]
        })
      });

      if (!geminiResp.ok) {
        const errTxt = await geminiResp.text();
        return jsonRes({ error: "Gemini Poster AI error", detail: errTxt.slice(0, 400) }, geminiResp.status, origin);
      }

      const data = await geminiResp.json();
      let rawText = data?.output_text || "";
      if (!rawText && Array.isArray(data?.steps)) {
        for (let i = data.steps.length - 1; i >= 0; i--) {
          const step = data.steps[i];
          if (step?.type === "model_output" && Array.isArray(step.content)) {
            const txtPart = step.content.find(c => c?.type === "text" && c?.text);
            if (txtPart) { rawText = txtPart.text; break; }
          }
        }
      }

      // Strip accidental markdown fences if present and parse JSON
      const cleaned = rawText.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```\s*$/i, "").trim();
      let parsed;
      try {
        parsed = JSON.parse(cleaned);
      } catch (e) {
        return jsonRes({ error: "Could not parse AI study data", detail: cleaned.slice(0, 250) }, 502, origin);
      }

      const outResp = jsonRes(parsed, 200, origin);
      ctx.waitUntil(cache.put(cacheKey, outResp.clone()));
      return outResp;
    }

    return jsonRes({ error: "Not found" }, 404, origin);
  }
};

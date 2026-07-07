// Wattz Review & Reward Funnel: local mock backend.
//
// Implements the frozen API contract identically to the eventual Google Apps
// Script (Code.gs) backend, so the frontend (Task 2) can be built and tested
// against a real HTTP server before the Apps Script Web App exists.
//
// Run: bun run mock/server.ts   (serves http://localhost:8787)
// Test hook: GET /api?reset=1 clears in-memory state and reseeds the link pool.

const PORT = 8787;
// Override the seed pool for manual trials: MOCK_LINKS="link1,link2" bun run mock/server.ts
const SEED_LINKS = (process.env.MOCK_LINKS
  ? process.env.MOCK_LINKS.split(",").map((s) => s.trim()).filter(Boolean)
  : ["DUMMY-TNG-1", "DUMMY-TNG-2", "DUMMY-TNG-3"]);

type LinkRecord = {
  tng_link: string;
  status: "unused" | "used";
  allocated_to_phone: string | null;
  allocated_at: string | null;
};

type ResponseRecord = {
  timestamp: string;
  token: string;
  name: string;
  phone: string; // normalized
  car: string;
  rating: number;
  nps: number;
  feedback: string;
  testimonial_ok: boolean;
  pdpa: boolean;
  step: "form_done" | "review_done" | "screenshot_done" | "rewarded";
  screenshot_url: string | null;
  tng_link: string | null;
  review_text: string | null;
  keywords_ok: boolean;
};

type State = {
  links: LinkRecord[];
  responses: Record<string, ResponseRecord>;
  // Dedup: normalized phone -> tng_link, present once that phone has claimed a reward.
  phoneClaims: Record<string, string>;
};

function freshState(): State {
  return {
    links: SEED_LINKS.map((tng_link) => ({
      tng_link,
      status: "unused",
      allocated_to_phone: null,
      allocated_at: null,
    })),
    responses: {},
    phoneClaims: {},
  };
}

let state = freshState();

// --- phone normalization (mirrors Code.gs; keep both sides identical) ---
// Strip non-digits; 0XXXXXXXXX -> 60XXXXXXXXX; must match ^601\d{8,9}$.
function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "60" + digits.slice(1);
  if (!/^601\d{8,9}$/.test(digits)) return null;
  return digits;
}

// --- SEO keyword gate (mirrors index.html + Code.gs; keep all three
// identical). Matching spec: ../../SEO-KEYWORD-GATE.md §3. ---

const MIN_REVIEW_CHARS = 30;

const KEYWORDS = [
  {
    id: "juniper",
    label: "Tesla Model Y Juniper rental Malaysia",
    variants: [
      "tesla model y juniper rental malaysia",
      "tesla juniper rental malaysia",
    ],
  },
  {
    id: "ev",
    label: "EV rental Malaysia",
    variants: ["ev rental malaysia"],
  },
  {
    id: "host",
    label: "Trusted EV host",
    variants: [
      "trusted ev host",
      "trustworthy ev owner",
      "trusted ev owner",
      "trustworthy ev host",
    ],
  },
];

function normalizeText(s: string): string {
  let t = s.toLowerCase();
  try {
    t = t.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  } catch {
    /* keep unnormalized */
  }
  t = t.replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  t = t.replace(/\be v\b/g, "ev");
  return t;
}

function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev: number[] = [];
  let cur: number[] = [];
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

function tokenMatches(revTok: string, kwTok: string): boolean {
  if (revTok === kwTok) return true;
  if (revTok === kwTok + "s" || kwTok === revTok + "s") return true;
  if (kwTok.length < 5) return false;
  const maxDist = kwTok.length >= 8 ? 2 : 1;
  return levenshtein(revTok, kwTok, maxDist) <= maxDist;
}

// Phrase tokens must appear in order, allowing up to 2 extra tokens between
// consecutive phrase words.
function phraseInTokens(revTokens: string[], kwTokens: string[]): boolean {
  const MAX_GAP = 2;
  for (let s = 0; s < revTokens.length; s++) {
    if (!tokenMatches(revTokens[s], kwTokens[0])) continue;
    let pos = s;
    let ok = true;
    for (let k = 1; k < kwTokens.length; k++) {
      let found = -1;
      for (let p = pos + 1; p <= pos + 1 + MAX_GAP && p < revTokens.length; p++) {
        if (tokenMatches(revTokens[p], kwTokens[k])) {
          found = p;
          break;
        }
      }
      if (found === -1) {
        ok = false;
        break;
      }
      pos = found;
    }
    if (ok) return true;
  }
  return false;
}

function detectKeywords(text: string): { all: boolean; missing: string[] } {
  const revTokens = normalizeText(text).split(" ").filter(Boolean);
  const missing: string[] = [];
  for (const kw of KEYWORDS) {
    const hit = kw.variants.some((v) => phraseInTokens(revTokens, v.split(" ")));
    if (!hit) missing.push(kw.label);
  }
  return { all: missing.length === 0, missing };
}

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function poolLeft(): number {
  return state.links.filter((l) => l.status === "unused").length;
}

function poolExhausted(): boolean {
  return poolLeft() === 0;
}

function handleSubmitFeedback(body: any): Response {
  const { name, phone, car, rating, nps, feedback, testimonialOk, pdpa } = body;

  const fieldsPresent =
    isNonEmptyString(name) &&
    isNonEmptyString(phone) &&
    isNonEmptyString(car) &&
    typeof rating === "number" &&
    typeof nps === "number" &&
    typeof feedback === "string" &&
    typeof testimonialOk === "boolean" &&
    typeof pdpa === "boolean";

  if (!fieldsPresent) {
    return json({ ok: false, error: "missing_field" });
  }

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) {
    return json({ ok: false, error: "invalid_phone" });
  }

  if (pdpa !== true) {
    return json({ ok: false, error: "pdpa_required" });
  }

  const token = crypto.randomUUID();
  const alreadyClaimed = Object.prototype.hasOwnProperty.call(state.phoneClaims, normalizedPhone);

  state.responses[token] = {
    timestamp: new Date().toISOString(),
    token,
    name,
    phone: normalizedPhone,
    car,
    rating,
    nps,
    feedback,
    testimonial_ok: testimonialOk,
    pdpa,
    step: "form_done",
    screenshot_url: null,
    tng_link: null,
    review_text: null,
    keywords_ok: false,
  };

  return json({ ok: true, token, alreadyClaimed });
}

function handleSubmitReview(body: any): Response {
  const { token, reviewText } = body;
  const rec = isNonEmptyString(token) ? state.responses[token] : undefined;
  if (!rec) {
    return json({ ok: false, error: "bad_token" });
  }
  if (typeof reviewText !== "string" || reviewText.trim().length < MIN_REVIEW_CHARS) {
    return json({ ok: false, error: "review_too_short" });
  }

  const det = detectKeywords(reviewText);
  if (!det.all) {
    return json({ ok: false, error: "keywords_missing", missing: det.missing });
  }

  rec.review_text = reviewText.trim();
  rec.keywords_ok = true;
  if (rec.step === "form_done") rec.step = "review_done";

  return json({ ok: true });
}

function handleUploadScreenshot(body: any): Response {
  const { token, imageBase64, mime } = body;
  const rec = isNonEmptyString(token) ? state.responses[token] : undefined;
  if (!rec) {
    return json({ ok: false, error: "bad_token" });
  }
  if (!isNonEmptyString(imageBase64)) {
    return json({ ok: false, error: "no_image" });
  }

  const ext = typeof mime === "string" && mime.includes("/") ? mime.split("/")[1] : "jpg";
  rec.screenshot_url = `mock://screenshots/${token}.${ext}`;
  rec.step = "screenshot_done";

  return json({ ok: true });
}

function handleClaimReward(body: any): Response {
  const { token } = body;
  const rec = isNonEmptyString(token) ? state.responses[token] : undefined;
  if (!rec) {
    return json({ ok: false, error: "bad_token" });
  }

  const phone = rec.phone;

  // Dedup: one reward link per phone number, ever.
  if (Object.prototype.hasOwnProperty.call(state.phoneClaims, phone)) {
    if (rec.tng_link == null) rec.tng_link = state.phoneClaims[phone];
    rec.step = "rewarded";
    return json({ ok: true, alreadyClaimed: true, link: null });
  }

  // SEO keyword gate: no keyword-passing review on record, no reward.
  if (!rec.keywords_ok) {
    return json({ ok: false, error: "review_required" });
  }

  const available = state.links.find((l) => l.status === "unused");
  if (!available) {
    return json({ ok: true, exhausted: true, link: null });
  }

  available.status = "used";
  available.allocated_to_phone = phone;
  available.allocated_at = new Date().toISOString();
  state.phoneClaims[phone] = available.tng_link;

  rec.tng_link = available.tng_link;
  rec.step = "rewarded";

  return json({ ok: true, link: available.tng_link });
}

function handleSessionState(url: URL): Response {
  const token = url.searchParams.get("token");
  const rec = token ? state.responses[token] : undefined;
  if (!rec) {
    return json({ ok: false, error: "bad_token" });
  }

  const alreadyClaimed = Object.prototype.hasOwnProperty.call(state.phoneClaims, rec.phone);

  return json({
    ok: true,
    step: rec.step,
    alreadyClaimed,
    exhausted: poolExhausted(),
    link: rec.tng_link ?? null,
    reviewText: rec.review_text ?? null,
  });
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/") {
      const indexPath = new URL("../index.html", import.meta.url).pathname;
      const file = Bun.file(indexPath);
      if (await file.exists()) {
        return new Response(file, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      return new Response("index.html not built yet", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    // Static assets (fonts, logo) so the page renders as it will on GitHub Pages.
    if (url.pathname.startsWith("/assets/")) {
      const siteRoot = new URL("../", import.meta.url).pathname;
      const filePath = siteRoot + url.pathname.slice(1).replace(/\.\./g, "");
      const file = Bun.file(filePath);
      if (await file.exists()) {
        return new Response(file);
      }
      return new Response("not found", { status: 404 });
    }

    if (url.pathname === "/api") {
      // Test hook: reset in-memory state regardless of method.
      if (url.searchParams.get("reset") === "1") {
        state = freshState();
        return json({ ok: true, reset: true });
      }

      if (req.method === "GET") {
        const action = url.searchParams.get("action");
        if (action === "poolStatus") {
          return json({ ok: true, left: poolLeft() });
        }
        if (action === "sessionState") {
          return handleSessionState(url);
        }
        return json({ ok: false, error: "unknown_action" }, 400);
      }

      if (req.method === "POST") {
        let body: any;
        try {
          body = JSON.parse(await req.text());
        } catch {
          return json({ ok: false, error: "bad_request" }, 400);
        }

        switch (body?.action) {
          case "submitFeedback":
            return handleSubmitFeedback(body);
          case "submitReview":
            return handleSubmitReview(body);
          case "uploadScreenshot":
            return handleUploadScreenshot(body);
          case "claimReward":
            return handleClaimReward(body);
          default:
            return json({ ok: false, error: "unknown_action" }, 400);
        }
      }
    }

    return new Response("not found", { status: 404 });
  },
});

console.log(`Wattz review-reward mock server listening on http://localhost:${server.port}`);

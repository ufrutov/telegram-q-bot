import type { RedisClientType } from "redis";

import BaseQuestionLoader from "./BaseQuestionLoader.js";
import { formatDate } from "@/utils/date.js";
import { escapeMarkdownV2 } from "@/utils/markdown.js";
import { COMPLEXITY_EMOJI, PACK_MAX_QUESTIONS_TO_SHOW } from "@/bot/constants.js";
import * as gotQuestionsAuth from "@/services/gotQuestionsAuth.js";
import type {
  Complexity,
  Pack,
  PackQuestionRef,
  PreviewBuffer,
  Question,
} from "@/types/question.js";

/**
 * Upper TrueDL bound (pack difficulty index) passed to the /search page as
 * `toTrueDL`. The site exposes no lower-bound filter, so every complexity maps
 * to "not harder than X". Legacy behavior: `random` spans 0..4.5.
 */
const TO_TRUE_DL: Record<Complexity, number> = {
  random: 4.5,
  easy: 3.5,
  medium: 6.5,
  hard: 10,
};

/**
 * Max search page number used for random selection. Pages past the real total
 * simply return no questions and are resampled.
 */
const SEARCH_PAGES_MAX = 500;

interface RawQuestion {
  id: string | number;
  packId?: string | number | null;
  number?: number;
  text?: string;
  razdatkaText?: string;
  razdatkaPic?: string;
  /**
   * Original razdatka URL (typically absolute, hosted on db.chgk.info).
   * Always an absolute URL when present. Useful as a fallback when the
   * site-local `razdatkaPic` URL cannot be reached by the Telegram Bot API
   * (the site returns 403 to non-browser User-Agents).
   */
  razdatkaPicGeneric?: string;
  answer?: string;
  zachet?: string;
  comment?: string;
  commentPic?: string;
  answerPic?: string;
  complexity?: Array<string | number>;
  tour?: { pack?: RawPack };
}

interface RawPack {
  id: string | number;
  pubDate?: string;
  startDate?: string;
  endDate?: string;
  title: string;
  trueDl?: Array<string | number>;
  truedls?: Array<string | number>;
  legacyTournaments?: Array<{ truedl?: string | number }>;
  tours?: Array<{ questions?: RawQuestion[] }>;
}

/**
 * GotQuestionsOnlineLoader - Loads questions from gotquestions.online
 *
 * The site is a Next.js (App Router) application. The old JSON API (`/api/search`,
 * `/api/question`, `/api/pack`) is gone — those paths now serve HTML pages with
 * the data embedded in the page's RSC payload (`self.__next_f.push([1, ...])`).
 *
 * Random questions are selected through the public `/search` page, passing the
 * same query params the site's search UI uses (`toTrueDL` maps the requested
 * complexity). A random page in `1..SEARCH_PAGES_MAX` is fetched, a question is
 * picked at random from its `limit=20` results, and pack metadata is resolved
 * from the canonical `/pack/<id>` page so TrueDL (Сложность) renders even
 * though the search embed only carries a flight reference to it.
 */
export default class GotQuestionsOnlineLoader extends BaseQuestionLoader {
  readonly baseUrl: string;
  readonly complexity: Complexity;
  readonly maxRetries: number = 3;

  /**
   * In-memory pack cache (per invocation). Packs are reused across questions
   * of the same pack, so avoid re-fetching the same pack page.
   */
  private packCache = new Map<string | number, { pack: Pack | null; questions: RawQuestion[] }>();

  /**
   * LRU cache of downloaded preview image bytes, keyed by source URL. The
   * same razdatka image can appear on multiple questions; this avoids
   * re-downloading it every time within a single loader instance.
   */
  private previewCache = new Map<string, Buffer>();
  private static readonly PREVIEW_CACHE_MAX = 25;

  constructor(target: string = "gotquestions.online", complexity: Complexity = "random") {
    super();
    this.baseUrl = `https://${target}`;
    this.complexity = complexity;
  }

  /**
   * Calculate delay before next retry attempt (exponential backoff)
   */
  private _getRetryDelay(attempt: number): number {
    return Math.min(1000 * Math.pow(2, attempt - 1), 4000);
  }

  /**
   * Check if error is a client-side HTTP error (4xx).
   * Client errors are not retryable — they will never succeed on retry.
   */
  private _isClientError(error: Error): boolean {
    const match = error.message.match(/^HTTP error! status: (\d+)/);
    if (!match) return false;
    const status = parseInt(match[1] ?? "0", 10);
    return status >= 400 && status < 500;
  }

  /**
   * Get auth headers (Better Auth session cookie). Missing/expired credentials
   * are tolerated — the current site serves questions without authentication.
   */
  private async _getAuthHeaders(redis?: RedisClientType): Promise<Record<string, string>> {
    try {
      const cookie = await gotQuestionsAuth.getSessionCookie(redis);
      return cookie ? { Cookie: cookie } : {};
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn("[Auth] No session cookie, continuing without auth:", message);
      return {};
    }
  }

  /**
   * Fetch URL with optional Better Auth session cookie.
   * On 401: clears cached session, re-authenticates, retries once.
   * Throws on any non-OK status.
   */
  private async _fetchWithAuth(
    url: string,
    init: RequestInit = {},
    redis?: RedisClientType,
  ): Promise<Response> {
    const authHeaders = await this._getAuthHeaders(redis);
    let response = await fetch(url, { ...init, headers: { ...init.headers, ...authHeaders } });

    if (response.status === 401) {
      console.warn("[Auth] 401 received, clearing cache and retrying...");
      await gotQuestionsAuth.clearCachedToken(redis);
      const newAuthHeaders = await this._getAuthHeaders(redis);
      response = await fetch(url, { ...init, headers: { ...init.headers, ...newAuthHeaders } });
    }

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    return response;
  }

  /**
   * Preview-image User-Agent.
   *
   * gotquestions.online serves `/pics/...` URLs with a UA-filter that
   * returns 403 to anything that isn't a real browser. The Telegram Bot API
   * fetches images with its own UA (e.g. "TelegramBot (like TwitterBot)"),
   * which gets blocked, so sendMediaGroup drops the photo. To make the
   * preview always reach the user we download it ourselves with this UA
   * and upload the resulting bytes.
   */
  private static readonly IMAGE_USER_AGENT =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";

  /**
   * Download one preview image with the browser User-Agent, returning the
   * raw bytes (or null on failure). Results are cached in `previewCache`
   * keyed by URL; the cache is bounded to `PREVIEW_CACHE_MAX` entries with
   * simple FIFO eviction, since loader instances live only for a single
   * serverless invocation.
   */
  private async _downloadPreview(url: string, redis?: RedisClientType): Promise<Buffer | null> {
    if (!url) return null;
    const cached = this.previewCache.get(url);
    if (cached) {
      // Refresh recency for the simple LRU-by-insertion policy.
      this.previewCache.delete(url);
      this.previewCache.set(url, cached);
      return cached;
    }

    const headers = {
      ...(await this._getAuthHeaders(redis)),
      "User-Agent": GotQuestionsOnlineLoader.IMAGE_USER_AGENT,
    };
    try {
      const response = await fetch(url, { headers });
      if (!response.ok) {
        console.warn(
          `[preview] download failed for ${url}: HTTP ${response.status} (Telegram will fall back to URL)`,
        );
        return null;
      }
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.length === 0) {
        console.warn(`[preview] empty body for ${url}, skipping`);
        return null;
      }
      this.previewCache.set(url, buffer);
      // FIFO-evict when over the cap.
      while (this.previewCache.size > GotQuestionsOnlineLoader.PREVIEW_CACHE_MAX) {
        const oldest = this.previewCache.keys().next().value;
        if (oldest === undefined) break;
        this.previewCache.delete(oldest);
      }
      return buffer;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[preview] download error for ${url}: ${message}`);
      return null;
    }
  }

  /**
   * Hosts known to accept the Telegram Bot API's User-Agent directly, so
   * the loader doesn't have to download the image and upload it as bytes
   * for them. Anything else (notably gotquestions.online itself) gets
   * blocked with 403 when Telegram fetches it, so we download it.
   */
  private _isTelegramFetchable(url: string): boolean {
    try {
      const host = new URL(url).hostname.toLowerCase();
      // db.chgk.info hosts the original (generic) razdatka for older
      // questions and accepts any UA; extending this allowlist is safe as
      // long as the upstream doesn't add a similar UA filter.
      return host === "db.chgk.info" || host.endsWith(".db.chgk.info");
    } catch {
      return false;
    }
  }

  /**
   * Return a `{ buffer, filename }` for one preview URL if (and only if)
   * the URL is on a host the Telegram Bot API cannot fetch. Hosts known
   * to accept the TelegramBot UA (e.g. db.chgk.info) skip the download
   * entirely and the caller falls back to passing the URL directly.
   */
  private async _downloadIfNeeded(
    url: string,
    redis?: RedisClientType,
  ): Promise<PreviewBuffer | undefined> {
    if (this._isTelegramFetchable(url)) {
      return undefined;
    }
    const buffer = await this._downloadPreview(url, redis);
    if (!buffer) return undefined;
    return { buffer, filename: this._previewFilename(url) };
  }

  /**
   * Derive a sensible filename from a preview URL, falling back to a
   * generic `.img` extension if the URL has no recognizable suffix. Used
   * when uploading bytes to Telegram so the file has a name in uploads.
   */
  private _previewFilename(url: string): string {
    try {
      const pathname = new URL(url).pathname;
      const last = pathname.split("/").pop();
      if (last && /\.[a-z0-9]{2,5}$/i.test(last)) {
        return last;
      }
    } catch {
      /* not a URL */
    }
    return "preview.img";
  }

  // ---------------------------------------------------------------------------
  // RSC payload helpers — the site embeds its data as serialized JSON inside
  // `self.__next_f.push([1, "<string>"])` scripts in every page.
  // ---------------------------------------------------------------------------

  /**
   * Concatenate all RSC payload strings embedded in an HTML page.
   */
  private _extractRscPayload(html: string): string {
    const chunks: string[] = [];
    const re = /self\.__next_f\.push\(\[1,\s*"((?:\\.|[^"\\])*)"\]\)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html))) {
      try {
        chunks.push(JSON.parse(`"${match[1]}"`) as string);
      } catch {
        /* skip malformed chunk */
      }
    }
    return chunks.join("");
  }

  /**
   * Find the index of the matching closing brace for `{` at `start`.
   * Returns -1 if unbalanced.
   */
  private _matchBrace(text: string, start: number): number {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  /**
   * Find the index of the matching closing bracket for `[` at `start`.
   * Returns -1 if unbalanced.
   */
  private _matchArray(text: string, start: number): number {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth++;
      } else if (ch === "]") {
        depth--;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  /**
   * Find and parse the first `"<key>":` JSON value (object or array) in `text`
   * matching an optional predicate.
   */
  private _findJsonValue<T>(
    text: string,
    key: string,
    predicate?: (value: unknown) => boolean,
  ): T | null {
    const searchStr = `"${key}":`;
    let idx = 0;
    while (true) {
      idx = text.indexOf(searchStr, idx);
      if (idx === -1) return null;
      const valueStart = idx + searchStr.length;
      const ch = text[valueStart];
      let end = -1;
      if (ch === "{") {
        end = this._matchBrace(text, valueStart);
      } else if (ch === "[") {
        end = this._matchArray(text, valueStart);
      }
      if (end !== -1) {
        try {
          const parsed = JSON.parse(text.slice(valueStart, end + 1)) as T;
          if (!predicate || predicate(parsed)) return parsed;
        } catch {
          /* keep scanning */
        }
      }
      idx += searchStr.length;
    }
  }

  /**
   * Find and parse the first `"<key>":{...}` JSON object in `text`
   * matching an optional predicate.
   */
  private _findJsonObject<T>(
    text: string,
    key: string,
    predicate?: (obj: unknown) => boolean,
  ): T | null {
    const searchStr = `"${key}":{`;
    let idx = 0;
    while (true) {
      idx = text.indexOf(searchStr, idx);
      if (idx === -1) return null;
      const start = idx + searchStr.length - 1;
      const end = this._matchBrace(text, start);
      if (end !== -1) {
        try {
          const parsed = JSON.parse(text.slice(start, end + 1)) as T;
          if (!predicate || predicate(parsed)) return parsed;
        } catch {
          /* keep scanning */
        }
      }
      idx += searchStr.length;
    }
  }

  /**
   * Fetch a full pack page: parsed pack object + every question of the pack
   * (the page RSC payload embeds all questions with full fields).
   */
  private async _fetchPack(
    packId: string | number,
    redis?: RedisClientType,
  ): Promise<{ pack: Pack | null; questions: RawQuestion[] }> {
    const cached = this.packCache.get(packId);
    if (cached !== undefined) {
      return cached;
    }

    const empty = { pack: null, questions: [] as RawQuestion[] };
    try {
      const url = `${this.baseUrl}/pack/${packId}`;
      const response = await this._fetchWithAuth(url, {}, redis);
      const html = await response.text();
      const rsc = this._extractRscPayload(html);
      const packRaw = this._findJsonObject<RawPack>(rsc, "pack", (obj) => {
        if (typeof obj !== "object" || obj === null) return false;
        return String((obj as RawPack).id) === String(packId);
      });
      if (!packRaw) {
        this.packCache.set(packId, empty);
        return empty;
      }

      const questions: RawQuestion[] = [];
      if (Array.isArray(packRaw.tours)) {
        for (const tour of packRaw.tours) {
          if (tour.questions) {
            questions.push(...tour.questions);
          }
        }
      }
      const result = { pack: this._packFromRaw(packRaw), questions };
      this.packCache.set(packId, result);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Failed to load pack ${packId}: ${message}`);
      this.packCache.set(packId, empty);
      return empty;
    }
  }

  // ---------------------------------------------------------------------------
  // /search page loading — random questions are selected through the site's
  // public search page, mirroring the query params of its search UI.
  // ---------------------------------------------------------------------------

  /**
   * Build the /search URL query params for the configured complexity.
   */
  private _searchParams(page: number): string {
    const params = new URLSearchParams({
      // Question type — fixed to a plain question search.
      type: "questions",
      // Only team (non-solo) questions.
      solo: "false",
      // Upper TrueDL bound from the requested complexity (0..toTrueDL).
      toTrueDL: String(TO_TRUE_DL[this.complexity]),
      // uDL=true includes unrated results alongside matches within the TrueDL range.
      // Use false for every difficulty, including random, to request rated results only.
      // Question searches can still return packs without a TrueDL rating.
      uDL: "false",
      // Search text within answers.
      ansSearch: "true",
      // Search text within question body.
      textSearch: "true",
      // Search text within comments.
      commSearch: "true",
      // Do not search within sources.
      sourceSearch: "false",
      // Combine search fields with AND (false) instead of OR (true).
      or: "false",
      // Exclude withdrawn questions.
      withdrawn: "false",
      // Exclude questions with an unknown right-answer percentage.
      uD: "false",
      // Sort the results by difficulty level (ascending).
      sSort: "dl",
      // Right-answer percentage floor (only questions with more than 20% correct).
      fromD: "20",
      // Questions per page; the loader picks one at random from the results.
      limit: "20",
      // Page number — drawn at random from 1..SEARCH_PAGES_MAX.
      page: String(page),
    });
    return params.toString();
  }

  /**
   * Fetch one page of questions from the /search page RSC payload.
   * Returns up to `limit` questions for the configured complexity.
   */
  private async _fetchSearchQuestions(
    page: number,
    redis?: RedisClientType,
  ): Promise<RawQuestion[]> {
    const url = `${this.baseUrl}/search?${this._searchParams(page)}`;
    const response = await this._fetchWithAuth(url, {}, redis);
    const html = await response.text();
    const rsc = this._extractRscPayload(html);
    return this._parseSearchQuestions(rsc);
  }

  /**
   * Extract question objects from a /search page RSC payload.
   * Results are embedded as `initialData.questions[]`.
   */
  private _parseSearchQuestions(rsc: string): RawQuestion[] {
    const questions = this._findJsonValue<RawQuestion[]>(rsc, "questions", Array.isArray);
    if (!questions) {
      return [];
    }
    return questions.filter((q) => q && typeof q === "object" && "text" in q);
  }

  // ---------------------------------------------------------------------------
  // Data normalization
  // ---------------------------------------------------------------------------

  /**
   * Convert a mixed (number|string) array into an array of finite numbers.
   */
  private _toNumbers(values?: Array<string | number> | null): number[] | undefined {
    if (!values || values.length === 0) return undefined;
    const nums = values.map((v) => Number(v)).filter((n) => Number.isFinite(n));
    return nums.length > 0 ? nums : undefined;
  }

  /**
   * Strip the RSC `$D` marker from serialized dates
   * (e.g. `"$D2012-09-03T00:00:00.000Z"` → `"2012-09-03T00:00:00.000Z"`),
   * so formatDate can parse them.
   */
  private _cleanRscDate(value: string | null | undefined): string | undefined {
    if (value == null) return undefined;
    const s = String(value).trim();
    if (!s) return undefined;
    return s.startsWith("$D") ? s.slice(2) : s;
  }

  /**
   * Normalize a raw question: derive `packId` from the embedded tour.pack.
   */
  private _normalizeQuestion(raw: RawQuestion): RawQuestion {
    const packId = raw.tour?.pack?.id ?? raw.packId;
    return { ...raw, packId: packId ?? null };
  }

  /**
   * Build a pack object from a raw pack embed.
   * Pack TrueDL lives on the pack page as `legacyTournaments[].truedl`.
   */
  private _packFromRaw(packRaw: RawPack): Pack {
    const questions: PackQuestionRef[] = [];
    if (Array.isArray(packRaw.tours)) {
      for (const tour of packRaw.tours) {
        if (tour.questions) {
          for (const q of tour.questions) {
            questions.push({ id: q.id });
          }
        }
      }
    }
    const legacyTruedl = packRaw.legacyTournaments
      ?.map((t) => t.truedl)
      .filter((v): v is string | number => v != null);
    const trueDl = this._toNumbers(
      legacyTruedl && legacyTruedl.length > 0 ? legacyTruedl : (packRaw.trueDl ?? packRaw.truedls),
    );
    return {
      id: packRaw.id,
      title: packRaw.title || "",
      pubDate: this._cleanRscDate(packRaw.pubDate ?? packRaw.startDate ?? packRaw.endDate),
      trueDl,
      total: questions.length,
      questions: questions.slice(0, PACK_MAX_QUESTIONS_TO_SHOW),
    };
  }

  /**
   * Resolve the pack data for a raw question.
   *
   * Search-page embeds carry `tour.pack` whose `legacyTournaments` (TrueDL) is
   * only a flight reference, so prefer the canonical `/pack/<id>` page — it
   * inlines `legacyTournaments[].truedl`. The pack page fetch is cached per
   * invocation; if it fails, the embedded pack (title/date) is kept.
   */
  private async _resolvePackData(raw: RawQuestion, redis?: RedisClientType): Promise<Pack | null> {
    const embedded = raw.tour?.pack ? this._packFromRaw(raw.tour.pack) : null;
    if (raw.packId == null) {
      return embedded;
    }
    const needsFullPack = !embedded?.trueDl || embedded.trueDl.length === 0;
    if (!needsFullPack) {
      return embedded;
    }
    const fullPack = await this.loadPackData(raw.packId, redis);
    return fullPack ?? embedded;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Return the razdatka preview URL for a question (at most one — a question
   * has a single razdatka, the two source fields are alternate URLs to the
   * same image). Preference order:
   *
   *   1. `razdatkaPicGeneric` — absolute URL on db.chgk.info; TelegramBot
   *      can fetch it directly (no extra HTTP request from the bot).
   *   2. `razdatkaPic` — site-local `/pics/...` path on gotquestions.online;
   *      TelegramBot gets 403 because the site filters non-browser UAs, so
   *      the loader must download it and upload the bytes instead.
   */
  private _resolvePreviewUrl(questionData: RawQuestion): string | null {
    if (questionData.razdatkaPicGeneric) {
      return questionData.razdatkaPicGeneric;
    }
    if (questionData.razdatkaPic) {
      return this._absoluteUrl(questionData.razdatkaPic);
    }
    return null;
  }

  /**
   * Collect answer-side preview URLs (answerPic, commentPic) — both are
   * expected to be site-local relative paths, so they get the same
   * `baseUrl` prefix as `razdatkaPic`.
   */
  private _resolveAnswerPreviewUrls(questionData: RawQuestion): string[] {
    const urls: string[] = [];
    if (questionData.answerPic) {
      urls.push(this._absoluteUrl(questionData.answerPic));
    }
    if (questionData.commentPic) {
      urls.push(this._absoluteUrl(questionData.commentPic));
    }
    return urls;
  }

  /**
   * Turn a possibly-relative preview path into an absolute URL.
   */
  private _absoluteUrl(value: string): string {
    if (!value) return value;
    return value.startsWith("/") ? `${this.baseUrl}${value}` : value;
  }

  /**
   * Extract image URLs from razdatka fields.
   *
   * @deprecated Kept for external callers (e.g. tests). Prefer
   * `_resolvePreviewUrls` which also respects `razdatkaPicGeneric`.
   */
  extractImages(razdatkaPic: string | undefined | null): string[] {
    const images: string[] = [];
    if (razdatkaPic) {
      images.push(this._absoluteUrl(razdatkaPic));
    }
    return images;
  }

  /**
   * Load Questions Pack data — parsed from the `/pack/<id>` page RSC payload
   *
   * @param packId - Pack ID to load
   * @param redis - Optional Redis client for token caching
   * @returns Pack data object, or null if not found
   */
  async loadPackData(packId: string | number, redis?: RedisClientType): Promise<Pack | null> {
    if (!packId) {
      return null;
    }
    const result = await this._fetchPack(packId, redis);
    return result.pack;
  }

  /**
   * Parse question data from the new-site JSON shape into the normalized Question.
   *
   * Downloads preview images locally (with a browser User-Agent) so the
   * resulting `questionPreviewBuffer` / `answerPreviewBuffer` entries can
   * be uploaded to Telegram as bytes — bypassing the site's UA filter that
   * blocks the Telegram Bot API from fetching `gotquestions.online/pics/...`
   * directly. URLs are still populated as a fallback when the download
   * fails.
   */
  async parseQuestionData(
    questionData: RawQuestion,
    questionLink: string,
    packData: Pack | null = null,
    redis?: RedisClientType,
  ): Promise<Question> {
    const result: Question = {
      id: questionData.id,
      packId: questionData.packId ?? null,
      number: questionData.number,
      question: null,
      answer: null,
      description: undefined,
      questionPreview: [],
      answerPreview: [],
      link: questionLink,
    };

    // Parse question text and preview
    if (questionData.text) {
      result.question = questionData.text.trim();
    }

    // Add razdatka text if present
    if (questionData.razdatkaText) {
      const razdatkaText = questionData.razdatkaText.trim();
      if (razdatkaText) {
        result.question = result.question
          ? `${result.question}\n\n> ${razdatkaText}`
          : `> ${razdatkaText}`;
      }
    }

    // Parse answer
    if (questionData.answer) {
      result.answer = questionData.answer.trim();
    }

    // Add zachet (accepted answer) to description
    const descriptionParts: string[] = [];

    if (questionData.zachet) {
      const zachet = questionData.zachet.trim();
      if (zachet) {
        descriptionParts.push(`Зачёт: ${zachet}`);
      }
    }

    // Add comment to description
    if (questionData.comment) {
      const comment = questionData.comment.trim();
      if (comment) {
        descriptionParts.push(comment);
      }
    }

    // Add complexity percent to description
    const complexityValues = this._toNumbers(questionData.complexity);
    if (complexityValues) {
      const complexityEmoji = COMPLEXITY_EMOJI[this.complexity] ?? "↗️";
      let complexityText = `[${complexityEmoji}](${this.baseUrl}/question/${questionData.id})`;

      // Add pack complexity (TrueDL) if available
      if (Array.isArray(packData?.trueDl) && packData.trueDl.length > 0) {
        const packComplexity = (
          packData.trueDl.reduce((a, b) => a + b, 0) / packData.trueDl.length
        ).toFixed(1);
        complexityText += ` Cложность *${escapeMarkdownV2(packComplexity)}*`;
        result.trueDl = packComplexity;
      }

      const questionComplexity = (
        complexityValues.reduce((a, b) => a + b, 0) / complexityValues.length
      ).toFixed(1);

      complexityText += ` • *${escapeMarkdownV2(questionComplexity)}%* верных ответов`;

      // Add pack info if available
      if (packData?.title) {
        const escapedTitle = escapeMarkdownV2(packData.title);
        complexityText += `\n[*${escapedTitle}*](${this.baseUrl}/pack/${packData.id}/) • ${formatDate(packData.pubDate)}`;
      }

      descriptionParts.push(complexityText);
    }

    if (descriptionParts.length > 0) {
      result.description = descriptionParts.join("\n\n");
    }

    // Resolve preview URLs (singular for the razdatka, plural for the answer side)
    // and pre-download bytes for hosts the Telegram Bot API cannot fetch.
    const questionPreviewUrl = this._resolvePreviewUrl(questionData);
    if (questionPreviewUrl) {
      result.questionPreview = [questionPreviewUrl];
      result.questionPreviewBuffer = [await this._downloadIfNeeded(questionPreviewUrl, redis)];
    }

    const answerPreviewUrls = this._resolveAnswerPreviewUrls(questionData);
    if (answerPreviewUrls.length > 0) {
      result.answerPreview = [...answerPreviewUrls];
      result.answerPreviewBuffer = await Promise.all(
        answerPreviewUrls.map((url) => this._downloadIfNeeded(url, redis)),
      );
    }

    // Clean up empty fields
    if (result.questionPreview && result.questionPreview.length === 0) {
      delete result.questionPreview;
    }
    if (result.answerPreview && result.answerPreview.length === 0) {
      delete result.answerPreview;
    }
    if (!result.description) {
      delete result.description;
    }

    return result;
  }

  /**
   * Load a question from gotquestions.online.
   *
   * If `questionId` is provided, loads that specific question from the
   * `/question/<id>` page RSC payload. Otherwise loads a random question
   * via the /search page (same query params as the site's search UI).
   *
   * Retry Logic:
   * - Client errors (4xx, except 401): No retry, fails immediately
   * - Server errors (5xx) or network errors: Retries up to 3 times with exponential backoff
   * - Delay between retries: 1s, 2s, 4s (max)
   * - 401 handled: Cookie refresh + single retry (before the retry loop)
   */
  async loadQuestion(questionId?: string | number, redis?: RedisClientType): Promise<Question> {
    // If a specific question id is provided, fetch it directly and return
    if (questionId != null) {
      try {
        const url = `${this.baseUrl}/question/${questionId}`;
        const response = await this._fetchWithAuth(url, {}, redis);
        const html = await response.text();
        const rsc = this._extractRscPayload(html);
        // The page payload contains more than one `"question":{...}` object:
        // the requested question plus related/sidebar questions. Match on the
        // id first so the requested question is never shadowed by a related
        // one that appears earlier in the payload.
        const raw =
          this._findJsonObject<RawQuestion>(rsc, "question", (obj) => {
            if (typeof obj !== "object" || obj === null) return false;
            return String((obj as RawQuestion).id) === String(questionId);
          }) ??
          // Fallback for payloads where the question object has no id field.
          this._findJsonObject<RawQuestion>(rsc, "question", (obj) => {
            if (typeof obj !== "object" || obj === null) return false;
            const q = obj as RawQuestion;
            return q.id == null && "text" in q;
          });
        if (!raw) {
          throw new Error("Question not found in page");
        }
        const normalized = this._normalizeQuestion(raw);
        const packData = await this._resolvePackData(normalized, redis);
        const questionLink = `${this.baseUrl}/question/${normalized.id}`;

        return await this.parseQuestionData(normalized, questionLink, packData, redis);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to load question ${questionId}: ${message}`);
      }
    }

    // A random question is selected through the /search page, using the same
    // query params as the site's search UI (`toTrueDL` maps the complexity).
    // A random page in 1..SEARCH_PAGES_MAX is fetched and a question is drawn
    // at random from its results.
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      const randomPage = Math.floor(Math.random() * SEARCH_PAGES_MAX) + 1;
      try {
        const questions = await this._fetchSearchQuestions(randomPage, redis);
        if (questions.length === 0) {
          throw new Error("No questions found in search page");
        }
        const questionData = questions[Math.floor(Math.random() * questions.length)];
        if (!questionData) {
          throw new Error("No questions found in search page");
        }
        const normalized = this._normalizeQuestion(questionData);
        const packData = await this._resolvePackData(normalized, redis);
        const questionLink = `${this.baseUrl}/question/${normalized.id}`;

        return await this.parseQuestionData(normalized, questionLink, packData, redis);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (this._isClientError(lastError) || attempt >= this.maxRetries) {
          console.error(
            `Failed to load question after ${attempt} attempt(s): ${lastError.message}`,
          );
          throw new Error(
            `Failed to load question after ${attempt} attempt(s): ${lastError.message}`,
          );
        }
        const delay = this._getRetryDelay(attempt);
        console.warn(`Attempt ${attempt} failed: ${lastError.message}. Retrying in ${delay}ms...`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }

    throw lastError ?? new Error("Failed to load question: unknown error");
  }
}

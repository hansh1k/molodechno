import { GoogleGenAI, type GenerateContentResponse } from '@google/genai';

export type StandingZone = 'promotion' | 'playoff' | 'mid' | 'relegation';
export type FormResult = 'W' | 'D' | 'L';

export interface SyncedStandingRow {
  position: number;
  clubId: string;
  team: string;
  city: string;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  points: number;
  zone: StandingZone;
  isMolodechno: boolean;
  form: FormResult[];
}

export interface SyncedRecentMatch {
  date: string;
  round: string;
  opponent: string;
  isHome: boolean;
  score: string;
  result: FormResult;
  venue: string;
  note: string;
}

export interface GroundingSourceLink {
  title: string;
  uri: string;
}

export interface StandingsSyncPayload {
  seasonLabel: string;
  roundLabel: string;
  lastSyncedIso: string;
  sourceNote: string;
  sources: GroundingSourceLink[];
  rows: SyncedStandingRow[];
  recentMatches: SyncedRecentMatch[];
}

const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes server cache
const GEMINI_MODEL = 'gemini-4-hydrogen';

const KNOWN_CLUBS: Array<{
  match: RegExp;
  clubId: string;
  city: string;
  isMolodechno?: boolean;
}> = [
  { match: /молодечн/i, clubId: 'molodechno', city: 'Молодечно', isMolodechno: true },
  { match: /нива/i, clubId: 'niva', city: 'Долбизно' },
  { match: /лида/i, clubId: 'lida', city: 'Лида' },
  { match: /слуцк/i, clubId: 'slutsk', city: 'Слуцк' },
  { match: /ска|стайки|рцоп|абфф/i, clubId: 'ska-1938', city: 'Минск' },
  { match: /слоним/i, clubId: 'slonim', city: 'Слоним' },
  { match: /шахт[её]р|солигорск/i, clubId: 'shakhtyor', city: 'Солигорск' },
  { match: /волна/i, clubId: 'volna', city: 'Пинск' },
  { match: /бумпром/i, clubId: 'bumprom', city: 'Гомель' },
  { match: /островец/i, clubId: 'ostrovets', city: 'Островец' },
  { match: /юни/i, clubId: 'uni-minsk', city: 'Минск' },
  { match: /динамо/i, clubId: 'dinamo-2', city: 'Минск' },
  { match: /сморгон/i, clubId: 'smorgon', city: 'Сморгонь' },
  { match: /минск/i, clubId: 'minsk-2', city: 'Минск' },
  { match: /орша/i, clubId: 'orsha', city: 'Орша' },
  { match: /осипович/i, clubId: 'osipovichi', city: 'Осиповичи' },
  { match: /гомель/i, clubId: 'gomel-2', city: 'Гомель' },
  { match: /батэ/i, clubId: 'bate-2', city: 'Борисов' },
  { match: /днепр/i, clubId: 'dnepr', city: 'Могилёв' },
  { match: /белшина/i, clubId: 'belshina', city: 'Бобруйск' },
  { match: /локомотив/i, clubId: 'lokomotiv', city: 'Гомель' },
  { match: /баранович/i, clubId: 'baranovichi', city: 'Барановичи' },
];

export function isGeminiSyncConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 10);
}

function getAIClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function slugifyTeam(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-zа-яё0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'club'
  );
}

function resolveZone(position: number, total: number): StandingZone {
  if (position <= 2) return 'promotion';
  if (position === 3) return 'playoff';
  if (total >= 10 && position >= total - 1) return 'relegation';
  return 'mid';
}

function normalizeFormToken(raw: unknown): FormResult | null {
  const s = String(raw ?? '').trim().toUpperCase();
  if (s === 'W' || s === 'В' || s === 'WIN' || s === '+') return 'W';
  if (s === 'D' || s === 'Н' || s === 'DRAW' || s === '=') return 'D';
  if (s === 'L' || s === 'П' || s === 'LOSS' || s === '-') return 'L';
  return null;
}

function normalizeFormArray(raw: unknown): FormResult[] {
  if (Array.isArray(raw)) {
    return raw
      .map(normalizeFormToken)
      .filter((x): x is FormResult => x !== null)
      .slice(0, 5);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[\s,|/-]+|(?=[WDLВНП])/i)
      .map(normalizeFormToken)
      .filter((x): x is FormResult => x !== null)
      .slice(0, 5);
  }
  return [];
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function extractGroundingSources(response: GenerateContentResponse): GroundingSourceLink[] {
  const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set<string>();
  const out: GroundingSourceLink[] = [];
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    const title = chunk?.web?.title;
    if (typeof uri === 'string' && isSafeHttpUrl(uri) && !seen.has(uri)) {
      seen.add(uri);
      out.push({
        title: String(title || 'Google Search').trim().slice(0, 80),
        uri,
      });
    }
    if (out.length >= 4) break;
  }
  return out;
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function generateWithRetry<T>(fn: () => Promise<T>, attempts = 2): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 900 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

let cachedStandings: { data: StandingsSyncPayload; fetchedAt: number } | null = null;
let inflightStandings: Promise<StandingsSyncPayload> | null = null;

async function fetchStandingsInternal(): Promise<StandingsSyncPayload> {
  const ai = getAIClient();
  if (!ai) {
    throw new Error('Серверная синхронизация через Google Search не настроена.');
  }

  const prompt = `Найди через Google Search самую актуальную турнирную таблицу Первой лиги Беларуси по футболу (текущий или последний завершённый сезон — 2026), в которой участвует ФК «Молодечно» (Молодечно-2018), а также результаты последних 5 матчей ФК «Молодечно» и серию последних 5 матчей каждой команды (W = победа, D = ничья, L = поражение, от более раннего к последнему матчу).

Верни СТРОГО валидный JSON-объект без пояснений и лишнего текста:
{
  "seasonLabel": "MAXLINE-Первая лига 2026",
  "roundLabel": "Актуальное положение · 34 тура",
  "rows": [
    {
      "position": 1,
      "team": "Нива",
      "city": "Долбизно",
      "played": 34,
      "won": 23,
      "drawn": 5,
      "lost": 6,
      "goalsFor": 86,
      "goalsAgainst": 39,
      "points": 74,
      "form": ["W", "W", "D", "W", "W"]
    }
  ],
  "recentMatches": [
    {
      "date": "08.11.2026",
      "round": "Первая лига",
      "opponent": "Сморгонь",
      "isHome": true,
      "score": "2:1",
      "result": "W",
      "venue": "Стадион «Городской», Молодечно",
      "note": "Победа бело-зелёных в дерби"
    }
  ]
}

Требования:
- Включи все команды Первой лиги (обычно 18 команд), отсортированные по position.
- ФК «Молодечно» обязательно должен быть в rows.
- Для каждой команды укажи form (массив из 5 значений "W" | "D" | "L").
- В recentMatches верни ровно 5 последних официальных матчей ФК «Молодечно» (от самого свежего к более раннему).`;

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: prompt,
      config: {
        tools: [{ googleSearch: {} }],
      },
    })
  );

  const parsed = extractJsonObject(response.text ?? '');
  if (!parsed || !Array.isArray(parsed.rows) || parsed.rows.length < 8) {
    throw new Error('Не удалось получить актуальную таблицу из Google Search.');
  }

  const rawRows = parsed.rows.slice(0, 22) as Array<Record<string, unknown>>;
  const rows: SyncedStandingRow[] = rawRows.map((raw, idx) => {
    const team = String(raw.team ?? '').trim().slice(0, 60) || `Команда ${idx + 1}`;
    const known = KNOWN_CLUBS.find((c) => c.match.test(team));
    const position = clampInt(raw.position, 1, 24, idx + 1);
    const played = clampInt(raw.played, 0, 60, 0);
    const won = clampInt(raw.won, 0, 60, 0);
    const drawn = clampInt(raw.drawn, 0, 60, 0);
    const lost = clampInt(raw.lost, 0, 60, Math.max(0, played - won - drawn));
    const goalsFor = clampInt(raw.goalsFor, 0, 220, 0);
    const goalsAgainst = clampInt(raw.goalsAgainst, 0, 220, 0);
    const points = clampInt(raw.points, 0, 180, won * 3 + drawn);
    const form = normalizeFormArray(raw.form);
    return {
      position,
      clubId: known?.clubId ?? slugifyTeam(team),
      team,
      city: String(raw.city ?? known?.city ?? 'Беларусь').trim().slice(0, 40),
      played,
      won,
      drawn,
      lost,
      goalsFor,
      goalsAgainst,
      points,
      zone: resolveZone(position, rawRows.length),
      isMolodechno: Boolean(known?.isMolodechno || /молодечн/i.test(team)),
      form,
    };
  });

  rows.sort((a, b) => a.position - b.position);

  const rawMatches = Array.isArray(parsed.recentMatches)
    ? (parsed.recentMatches as Array<Record<string, unknown>>).slice(0, 5)
    : [];

  const recentMatches: SyncedRecentMatch[] = rawMatches.map((m) => {
    const result = normalizeFormToken(m.result) ?? 'D';
    return {
      date: String(m.date ?? '').trim().slice(0, 32) || 'Сезон 2026',
      round: String(m.round ?? 'Первая лига').trim().slice(0, 60),
      opponent: String(m.opponent ?? 'Соперник').trim().slice(0, 60),
      isHome: Boolean(m.isHome),
      score: String(m.score ?? '— : —').trim().slice(0, 16),
      result,
      venue: String(m.venue ?? 'Стадион «Городской», Молодечно').trim().slice(0, 100),
      note: String(m.note ?? '').trim().slice(0, 160),
    };
  });

  const payload: StandingsSyncPayload = {
    seasonLabel: String(parsed.seasonLabel ?? 'MAXLINE-Первая лига 2026').trim().slice(0, 80),
    roundLabel: String(parsed.roundLabel ?? 'Актуальное положение').trim().slice(0, 100),
    lastSyncedIso: new Date().toISOString(),
    sourceNote: 'Автосинхронизация с Google Search · Первая лига Беларуси',
    sources: extractGroundingSources(response),
    rows,
    recentMatches,
  };

  cachedStandings = { data: payload, fetchedAt: Date.now() };
  return payload;
}

export async function getStandingsSynced(forceFresh: boolean): Promise<StandingsSyncPayload> {
  if (
    !forceFresh &&
    cachedStandings &&
    Date.now() - cachedStandings.fetchedAt < CACHE_TTL_MS
  ) {
    return cachedStandings.data;
  }
  if (!inflightStandings) {
    inflightStandings = fetchStandingsInternal().finally(() => {
      inflightStandings = null;
    });
  }
  return inflightStandings;
}

import { scoreMatch } from "@getpaseo/protocol/search/text-match";

/**
 * Candidate selection for related-workspace suggestions. Ranking is deterministic and local: it
 * decides which workspaces are worth describing to the metadata model, and in what order. The
 * model then judges subject overlap, which word matching cannot do — "new hire onboarding runbook"
 * and "new-hire portal walkthrough" are the same initiative under different words.
 *
 * Scoring is kept separate from the service so both the bar for reaching the model and the bar for
 * a text-only suggestion are testable without a provider.
 */

/** One existing workspace, flattened to the text that describes what it is about. */
export interface WorkspaceMatchCandidateSource {
  workspaceId: string;
  projectId: string;
  projectName: string;
  /** The workspace's own name: its user title when set, otherwise its derived display name. */
  title: string;
  cwd: string;
  branch: string | null;
  labels: readonly string[];
  /** Titles of the workspace's chats, newest first, already capped by the caller. */
  chatTitles: readonly string[];
  /** Epoch milliseconds of the most recent activity, used only to break scoring ties. */
  lastActivityAt: number;
}

export interface RankedWorkspaceMatchCandidate extends WorkspaceMatchCandidateSource {
  /** False when the draft names a different project than this workspace belongs to. */
  sameProject: boolean;
  lexicalScore: number;
  /** Distinct draft words found whole in this workspace's text. */
  strongTokenMatches: number;
}

export interface RankWorkspaceMatchCandidatesInput {
  draft: string;
  /** The project selected for the new chat. Absent means no project is preferred. */
  projectId?: string | undefined;
  sources: readonly WorkspaceMatchCandidateSource[];
  maxCandidates?: number;
}

/**
 * Enough candidates that a project's whole working set reaches the model, and few enough that the
 * request stays small on an installation with hundreds of workspaces.
 */
export const MAX_WORKSPACE_MATCH_CANDIDATES = 40;

/**
 * Continuing in another project's workspace moves the chat to a different folder, so a workspace
 * outside the selected project has to share real wording before it is even offered to the model.
 */
export const CROSS_PROJECT_MIN_STRONG_TOKENS = 2;

/** The same bar decides whether word matching alone may suggest a workspace with no model. */
export const LEXICAL_MATCH_MIN_STRONG_TOKENS = 2;

/** Drafts shorter than this say too little about their subject to match on. */
export const MIN_DRAFT_LENGTH = 24;

const MAX_DRAFT_TOKENS = 24;
const MIN_TOKEN_LENGTH = 3;

/** Exact and whole-word tiers from the shared matcher; see its TIER_ constants. */
const TIER_WHOLE_WORD = 1;
const TIER_WORD_BOUNDARY_PREFIX = 3;
const WEAK_MATCH_WEIGHT = 0.5;

/**
 * Function words and the verbs almost every request opens with. Removing them keeps a draft's
 * rare words in charge of ranking; inverse document frequency handles everything else, so this
 * list stays short rather than trying to anticipate vocabulary.
 */
const STOPWORDS = new Set([
  "a",
  "about",
  "after",
  "again",
  "all",
  "also",
  "always",
  "am",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "done",
  "dont",
  "each",
  "even",
  "every",
  "for",
  "from",
  "get",
  "gets",
  "getting",
  "had",
  "has",
  "have",
  "having",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "however",
  "i",
  "if",
  "im",
  "in",
  "instead",
  "into",
  "is",
  "it",
  "its",
  "ive",
  "just",
  "like",
  "make",
  "makes",
  "making",
  "many",
  "may",
  "me",
  "might",
  "mine",
  "more",
  "most",
  "much",
  "must",
  "my",
  "need",
  "needs",
  "no",
  "not",
  "now",
  "of",
  "off",
  "on",
  "once",
  "one",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "please",
  "put",
  "same",
  "see",
  "set",
  "shall",
  "she",
  "should",
  "since",
  "so",
  "some",
  "something",
  "still",
  "such",
  "sure",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "thing",
  "things",
  "this",
  "those",
  "through",
  "to",
  "too",
  "try",
  "under",
  "until",
  "up",
  "us",
  "use",
  "used",
  "using",
  "very",
  "want",
  "wants",
  "was",
  "way",
  "we",
  "well",
  "were",
  "what",
  "when",
  "where",
  "whether",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "without",
  "would",
  "you",
  "your",
  "yours",
]);

/**
 * The draft's distinctive words, deduplicated and capped. A long message is dominated by its
 * opening, so the cap keeps the first words rather than an arbitrary slice.
 */
export function draftContentTokens(draft: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of draft.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < MIN_TOKEN_LENGTH || STOPWORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    tokens.push(raw);
    if (tokens.length >= MAX_DRAFT_TOKENS) break;
  }
  return tokens;
}

function candidateFields(source: WorkspaceMatchCandidateSource): string[] {
  return [source.title, ...source.chatTitles, ...source.labels, source.branch ?? ""].filter(
    (field) => field.length > 0,
  );
}

interface TokenHit {
  strong: boolean;
}

/**
 * Whether one draft word appears in a workspace's text. Subsequence matching is off: a workspace
 * is a weak enough signal already without "chng" counting as "change".
 */
function matchToken(token: string, fields: readonly string[]): TokenHit | null {
  let best: number | null = null;
  for (const field of fields) {
    const score = scoreMatch(token, field, { subsequence: false });
    if (score && (best === null || score.tier < best)) best = score.tier;
  }
  if (best === null || best > TIER_WORD_BOUNDARY_PREFIX) return null;
  return { strong: best <= TIER_WHOLE_WORD };
}

/**
 * Ranks the workspaces worth asking the model about. Workspaces in the selected project are all
 * eligible, because the model can recognize an overlap that shares no words; workspaces elsewhere
 * must share wording first. Order is score, then recency.
 */
export function rankWorkspaceMatchCandidates(
  input: RankWorkspaceMatchCandidatesInput,
): RankedWorkspaceMatchCandidate[] {
  const tokens = draftContentTokens(input.draft);
  if (tokens.length === 0) return [];
  const maxCandidates = input.maxCandidates ?? MAX_WORKSPACE_MATCH_CANDIDATES;
  if (maxCandidates <= 0) return [];

  const hitsBySource = input.sources.map((source) => {
    const fields = candidateFields(source);
    const hits = new Map<string, TokenHit>();
    for (const token of tokens) {
      const hit = matchToken(token, fields);
      if (hit) hits.set(token, hit);
    }
    return hits;
  });

  const documentFrequency = new Map<string, number>();
  for (const hits of hitsBySource) {
    for (const token of hits.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  // A word shared by most workspaces says little about which one this draft belongs to.
  const weightOf = (token: string): number =>
    Math.log(1 + input.sources.length / (1 + (documentFrequency.get(token) ?? 0)));

  const ranked = input.sources.map((source, index): RankedWorkspaceMatchCandidate => {
    const hits = hitsBySource[index] ?? new Map<string, TokenHit>();
    let lexicalScore = 0;
    let strongTokenMatches = 0;
    for (const [token, hit] of hits) {
      lexicalScore += weightOf(token) * (hit.strong ? 1 : WEAK_MATCH_WEIGHT);
      if (hit.strong) strongTokenMatches += 1;
    }
    return {
      ...source,
      sameProject: input.projectId ? source.projectId === input.projectId : true,
      lexicalScore,
      strongTokenMatches,
    };
  });

  const byScoreThenRecency = (
    left: RankedWorkspaceMatchCandidate,
    right: RankedWorkspaceMatchCandidate,
  ): number =>
    right.lexicalScore - left.lexicalScore ||
    right.lastActivityAt - left.lastActivityAt ||
    left.workspaceId.localeCompare(right.workspaceId);

  const sameProject = ranked.filter((candidate) => candidate.sameProject).sort(byScoreThenRecency);
  const otherProjects = ranked
    .filter(
      (candidate) =>
        !candidate.sameProject && candidate.strongTokenMatches >= CROSS_PROJECT_MIN_STRONG_TOKENS,
    )
    .sort(byScoreThenRecency);

  return [...sameProject, ...otherProjects].slice(0, maxCandidates);
}

/**
 * The one workspace word matching alone may offer when no metadata model answered. It stays inside
 * the selected project and never reaches the confidence that interrupts sending.
 */
export function lexicalWorkspaceMatch(
  ranked: readonly RankedWorkspaceMatchCandidate[],
): RankedWorkspaceMatchCandidate | null {
  const best = ranked.find((candidate) => candidate.sameProject);
  if (!best || best.strongTokenMatches < LEXICAL_MATCH_MIN_STRONG_TOKENS) return null;
  return best;
}

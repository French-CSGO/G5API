/**
 * Challonge API v1, for the tournaments the account of the key is only an admin of: API v2.1 answers 404 for them, as it
 * only knows those of the account. The requests and the answers are translated, so that the rest of the code only deals
 * with v2.1.
 */
import { fetchWithChallongeKeys, getChallongeKeys } from "../services/challongekeys.js";

const V1_BASE = "https://api.challonge.com/v1";
const PARTICIPANTS_TTL_MS = 5 * 60 * 1000;
const V1 = "v1";

/** How each tournament is read: "v1", or the key that reads it with v2.1. Asked again after a restart. */
const accessByTournament: Map<string, string> = new Map();

/** True once a tournament is known to be readable with API v1 only. */
export function usesChallongeV1(slug: string): boolean {
  return accessByTournament.get(slug) === V1;
}

function callV1(path: string, method: string = "GET", body?: object, query: string = ""): Promise<Response> {
  return fetchWithChallongeKeys(`${V1_BASE}/tournaments/${path}.json?api_key=x${query}`, {
    method,
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: body && JSON.stringify(body)
  });
}

const answer = (data: unknown): Response => new Response(JSON.stringify({ data }), { status: 200 });

// ─── Participants ─────────────────────────────────────────────────────────────

/** Participant ID by the other IDs it has in the matches of a group stage. */
interface GroupPlayers {
  ids: Map<number, number>;
  expiresAt: number;
}
const groupPlayers: Map<string, GroupPlayers> = new Map();

function rememberGroupPlayers(slug: string, participants: any[]): GroupPlayers {
  const ids: Map<number, number> = new Map();
  for (const { participant } of participants) {
    for (const id of participant.group_player_ids ?? []) ids.set(Number(id), participant.id);
  }
  const players: GroupPlayers = { ids, expiresAt: Date.now() + PARTICIPANTS_TTL_MS };
  groupPlayers.set(slug, players);
  return players;
}

async function getGroupPlayers(slug: string): Promise<Map<number, number>> {
  const known: GroupPlayers | undefined = groupPlayers.get(slug);
  if (known && known.expiresAt > Date.now()) return known.ids;
  const response: Response = await callV1(`${slug}/participants`);
  return response.ok ? rememberGroupPlayers(slug, (await response.json()) as any[]).ids : new Map();
}

const toParticipant = ({ participant }: any): object => ({
  id: String(participant.id),
  type: "participant",
  // The name is empty for a player invited with its account.
  attributes: {
    name: participant.name || participant.display_name || participant.username || "",
    group_player_ids: participant.group_player_ids ?? []
  }
});

// ─── Matches ──────────────────────────────────────────────────────────────────

/** Players of a match: as the match names them, and as participants. */
interface MatchPlayers {
  raw: (number | null)[];
  participants: (number | null)[];
}
const playersByMatch: Map<string, MatchPlayers> = new Map();

async function readMatches(slug: string, items: any[]): Promise<object[]> {
  const matches: any[] = items.map((item) => item.match);
  const ids: Map<number, number> = matches.some((match) => match.group_id) ? await getGroupPlayers(slug) : new Map();
  const participantOf = (id: number | null): number | null => (id === null || id === undefined ? null : ids.get(id) ?? id);
  return matches.map((match) => {
    const raw: (number | null)[] = [match.player1_id ?? null, match.player2_id ?? null];
    const participants: (number | null)[] = raw.map(participantOf);
    playersByMatch.set(`${slug}/${match.id}`, { raw, participants });
    const sets: number[][] = [...String(match.scores_csv ?? "").matchAll(/(-?\d+)-(-?\d+)/g)].map((set) => [Number(set[1]), Number(set[2])]);
    return {
      id: String(match.id),
      type: "match",
      attributes: {
        state: match.state,
        round: match.round,
        group_id: match.group_id ?? null,
        identifier: match.identifier,
        suggested_play_order: match.suggested_play_order,
        scheduled_time: match.scheduled_time,
        scores: match.scores_csv || null,
        score_in_sets: sets,
        winner_id: participantOf(match.winner_id)
      },
      relationships: {
        player1: { data: participants[0] === null ? null : { id: String(participants[0]) } },
        player2: { data: participants[1] === null ? null : { id: String(participants[1]) } }
      }
    };
  });
}

/** Sends a score: v1 wants it from the first player to the second one, whatever the order of our teams. */
async function putMatch(slug: string, matchId: string, attributes: any): Promise<Response> {
  const sides: any[] = attributes.match;
  const sentIds: number[] = sides.map((side) => Number(side.participant_id));
  const isSame = (players?: MatchPlayers): boolean => sentIds.every((id) => !!players?.participants.includes(id));
  const key = `${slug}/${matchId}`;
  if (!isSame(playersByMatch.get(key))) {
    const response: Response = await callV1(`${slug}/matches/${matchId}`);
    if (!response.ok) return response;
    await readMatches(slug, [await response.json()]);
    if (!isSame(playersByMatch.get(key))) {
      return new Response("The teams are not the ones of the match: check their Challonge participants.", { status: 422 });
    }
  }
  const { raw, participants } = playersByMatch.get(key)!;
  const [first, second] = participants.map((id) => sides[sentIds.indexOf(id!)]);
  const scores: string[][] = [first, second].map((side) => String(side.score_set).split(","));
  const match: Record<string, unknown> = {
    scores_csv: scores[0].map((score, map) => `${score || 0}-${scores[1][map] || 0}`).join(",")
  };
  if (attributes.tie) match.winner_id = "tie";
  else if (first.advancing || second.advancing) match.winner_id = raw[first.advancing ? 0 : 1];
  return callV1(`${slug}/matches/${matchId}`, "PUT", { match });
}

// ─── Requests ─────────────────────────────────────────────────────────────────

/** Does a request of API v2.1 with API v1. `path` is what follows the tournament in the address. */
async function translate(slug: string, path: string, search: URLSearchParams, options?: RequestInit): Promise<Response> {
  const attributes: any = options?.body ? JSON.parse(String(options.body)).data.attributes : null;
  const [kind, id, action] = path.split("/");
  if (attributes) {
    if (kind === "change_state") return callV1(`${slug}/${attributes.state}`, "POST");
    if (action === "change_state") return callV1(`${slug}/matches/${id}/${attributes.state}`, "POST");
    return putMatch(slug, id, attributes);
  }
  const state: string | null = kind === "matches" && !id ? search.get("state") : null;
  const response: Response = await callV1(slug + (path && `/${path}`), "GET", undefined, state ? `&state=${encodeURIComponent(state)}` : "");
  if (!response.ok) return response;
  const body: any = await response.json();
  if (kind === "matches") return answer(id ? (await readMatches(slug, [body]))[0] : await readMatches(slug, body));
  if (kind === "participants") {
    if (id) return answer(toParticipant(body));
    rememberGroupPlayers(slug, body);
    return answer(body.map(toParticipant));
  }
  return answer({ id: String(body.tournament.id), type: "tournament", attributes: { ...body.tournament, starts_at: body.tournament.start_at } });
}

/** Sends a request to Challonge. A tournament hidden by API v2.1 is asked to API v1. */
export async function fetchChallonge(url: string, options?: RequestInit): Promise<Response> {
  const target: URL = new URL(url);
  const [, slug, path] = target.pathname.match(/^\/v2\.1\/tournaments\/([\w-]+)(?:\/(.+))?\.json$/) ?? [];
  if (!slug) return fetchWithChallongeKeys(url, options);

  if (!usesChallongeV1(slug)) {
    const response: Response = await fetchWithChallongeKeys(url, options);
    const key: string = getChallongeKeys()[0] ?? "";
    if (response.ok) accessByTournament.set(slug, key);
    if (![401, 403, 404].includes(response.status) || accessByTournament.get(slug) === key) return response;
    // The match may be missing, and not the tournament.
    const shown: Response = path ? await fetchWithChallongeKeys(`${target.origin}/v2.1/tournaments/${slug}.json`, { headers: options?.headers }) : response;
    if (shown.ok) accessByTournament.set(slug, key);
    if (![401, 403, 404].includes(shown.status) || !(await callV1(slug)).ok) return response;
    accessByTournament.set(slug, V1);
    console.log(`[Challonge] ${slug}: not a tournament of the account of the key, read with API v1.`);
  }

  const response: Response = await translate(slug, path ?? "", target.searchParams, options);
  if (!response.ok && options?.body) {
    // API v1 shows every tournament, but only changes those the account is an admin of.
    console.error(`[Challonge] ${slug}/${path} not updated: HTTP ${response.status} ${(await response.clone().text()).slice(0, 200)}`);
  }
  return response;
}

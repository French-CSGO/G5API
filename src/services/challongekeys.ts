/**
 * Challonge API keys. The number of requests is limited for each key, so several are kept in advance:
 * when the one in use reaches its limit, the request is sent again with another one, and the used up key is deleted.
 *
 * "challonge.apiKey" is the key in use, and "challonge.apiKeys" the spare ones (JSON array).
 */
import { createHash } from "crypto";
import { getSetting, getSettingInt, setSettingsCached } from "./settings.js";

export interface ChallongeKeyInfo {
  id: string;
  /** Last characters only. */
  label: string;
  active: boolean;
}

/** All the keys, the one in use first. */
export function getChallongeKeys(): string[] {
  let spares: unknown = [];
  try {
    spares = JSON.parse(getSetting("challonge.apiKeys") || "[]");
  } catch {
    console.error("[Challonge] The spare keys could not be read.");
  }
  const keys: unknown[] = [getSetting("challonge.apiKey"), ...(Array.isArray(spares) ? spares : [])];
  return [...new Set(keys.map((key) => String(key ?? "").trim()).filter(Boolean))];
}

/** The settings change in memory at once: requests sent at the same time see the same keys. */
function saveKeys(keys: string[]): Promise<void> {
  const entries: Record<string, string> = {
    "challonge.apiKey": keys[0] ?? "",
    "challonge.apiKeys": JSON.stringify(keys.slice(1))
  };
  // The requests are counted for the key in use.
  if (entries["challonge.apiKey"] !== getSetting("challonge.apiKey")) entries["challonge.requestCount"] = "0";
  return setSettingsCached(entries);
}

const keyId = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 16);
const keyLabel = (key: string): string => `…${key.slice(key.length > 8 ? -4 : -1)}`;

export function listChallongeKeys(): ChallongeKeyInfo[] {
  return getChallongeKeys().map((key, index) => ({ id: keyId(key), label: keyLabel(key), active: index === 0 }));
}

/** Adds keys after the others.
 * @returns The number of keys that were not known yet. */
export async function addChallongeKeys(added: string[]): Promise<number> {
  const keys: string[] = getChallongeKeys();
  const newKeys: string[] = [...new Set(added)].filter((key) => !keys.includes(key));
  if (newKeys.length) await saveKeys([...keys, ...newKeys]);
  return newKeys.length;
}

export async function deleteChallongeKey(id: string): Promise<boolean> {
  const keys: string[] = getChallongeKeys();
  const kept: string[] = keys.filter((key) => keyId(key) !== id);
  if (kept.length === keys.length) return false;
  await saveKeys(kept);
  return true;
}

function sendWithKey(url: string, options: RequestInit | undefined, key: string): Promise<Response> {
  setSettingsCached({ "challonge.requestCount": String(getSettingInt("challonge.requestCount") + 1) });
  const target: URL = new URL(url);
  // API v1 reads the key in the address, and v2.1 in a header.
  if (target.searchParams.has("api_key")) {
    target.searchParams.set("api_key", key);
    return fetch(target, options);
  }
  const headers: Headers = new Headers(options?.headers);
  headers.set("Authorization", key);
  return fetch(target, { ...options, headers });
}

/** Sends a request to Challonge with the key in use, then with the others if its limit is reached (429).
 *
 * The used up keys are deleted once another key has done the request. When none can, they are all kept: the limit may
 * come from something else than the keys, and they work again once it is over.
 */
export async function fetchWithChallongeKeys(url: string, options?: RequestInit): Promise<Response> {
  const usedUp: string[] = [];
  const tried: Set<string> = new Set();
  let refused: Response | null = null;
  let limited: Response | null = null;
  for (;;) {
    // Read again each time: another request may have changed the keys.
    const key: string | undefined = getChallongeKeys().find((k) => !tried.has(k));
    if (!key) return refused ?? limited ?? sendWithKey(url, options, "");
    tried.add(key);
    const response: Response = await sendWithKey(url, options, key);
    if (response.status === 429) {
      usedUp.push(key);
      limited = response;
      continue;
    }
    if (!usedUp.length) return response;
    if (response.ok) {
      const keys: string[] = getChallongeKeys().filter((k) => !usedUp.includes(k));
      // The key that works goes first, unless it was deleted meanwhile.
      await saveKeys(keys.includes(key) ? [key, ...keys.filter((k) => k !== key)] : keys);
      console.warn(`[Challonge] Limit reached, deleted: ${usedUp.map(keyLabel).join(", ")}. Keys left: ${keys.length}.`);
      return response;
    }
    // A spare key can be wrong, or from an account that does not have this tournament: the next one may do.
    if (![401, 403, 404].includes(response.status)) return response;
    refused = refused ?? response;
  }
}

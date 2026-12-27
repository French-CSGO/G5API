import { ToornamentOpponent } from "./ToornamentOpponent.js"

/** A map of a match. */
export interface ToornamentGame {
    number: number;
    status: "pending" | "running" | "completed";
    opponents: ToornamentOpponent[];
    /** Holds the map, for the disciplines that have one. */
    properties?: { map?: string | null } | null;
}

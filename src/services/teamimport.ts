/**
 * Import of tournament participants (Challonge, Toornament) as teams.
 */
import { RowDataPacket } from "mysql2";
import { db } from "./db.js";

export interface ImportedParticipant {
  id: string | number;
  name: string;
}

/** Creates a team for each participant that was not imported yet, so that
 * importing a tournament again does not duplicate its teams.
 * @param {number} userId - The owner of the new teams.
 * @param {ImportedParticipant[]} participants - The participants of the tournament.
 * @param {boolean} publicTeam - Whether the new teams are public.
 * @returns The number of teams created.
 */
export async function importParticipants(
  userId: number,
  participants: ImportedParticipant[],
  publicTeam: boolean
): Promise<number> {
  if (!participants.length) return 0;
  const existing: RowDataPacket[] = await db.query(
    "SELECT challonge_team_id FROM team WHERE challonge_team_id IN (?)",
    [participants.map((p) => String(p.id))]
  );
  const known: Set<string> = new Set(existing.map((t) => String(t.challonge_team_id)));
  const newTeams: any[][] = [];
  for (const participant of participants) {
    if (known.has(String(participant.id))) continue;
    known.add(String(participant.id));
    const name: string = participant.name.substring(0, 40);
    newTeams.push([userId, name, name, participant.id, publicTeam ? 1 : 0]);
  }
  if (newTeams.length) {
    await db.query(
      "INSERT INTO team (user_id, name, tag, challonge_team_id, public_team) VALUES ?",
      [newTeams]
    );
  }
  return newTeams.length;
}

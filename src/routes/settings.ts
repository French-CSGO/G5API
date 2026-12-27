/**
 * Route API pour la gestion des paramètres stockés en DB.
 * Accessible uniquement aux super_admins.
 *
 * GET  /settings        → retourne tous les paramètres
 * PUT  /settings        → met à jour un ou plusieurs paramètres
 */

import { Router } from "express";
import Utils from "../utility/utils.js";
import { getAllSettings, getSettingInt, setSettings, reloadServices } from "../services/settings.js";
import { addChallongeKeys, deleteChallongeKey, listChallongeKeys } from "../services/challongekeys.js";
import { Request, Response, NextFunction } from "express";

// Middleware : accessible aux super_admins uniquement
function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user || !Utils.superAdminCheck(req.user)) {
    return res.status(403).json({ message: "Accès réservé aux super-administrateurs." });
  }
  return next();
}

const router = Router();

/**
 * @swagger
 * /settings:
 *   get:
 *     summary: Retourne tous les paramètres de configuration
 *     tags: [Settings]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: Paramètres retournés
 *       403:
 *         description: Accès refusé
 */
router.get("/", Utils.ensureAuthenticated, requireSuperAdmin, async (req: Request, res: Response) => {
  const settings = getAllSettings();
  // Only given by /settings/challonge/keys, without their value.
  delete settings["challonge.apiKeys"];
  // Masque les tokens/clés sensibles si demandé avec ?safe=1
  if (req.query.safe === "1") {
    const safe: Record<string, string> = {};
    for (const [k, v] of Object.entries(settings)) {
      if (k.includes("token") || k.includes("apiKey") || k.includes("secret") || k.includes("password")) {
        safe[k] = v ? "****" : "";
      } else {
        safe[k] = v;
      }
    }
    return res.json(safe);
  }
  return res.json(settings);
});

/**
 * @swagger
 * /settings:
 *   put:
 *     summary: Met à jour un ou plusieurs paramètres
 *     tags: [Settings]
 *     security:
 *       - cookieAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties:
 *               type: string
 *     responses:
 *       200:
 *         description: Paramètres mis à jour
 *       400:
 *         description: Body invalide
 *       403:
 *         description: Accès refusé
 */
router.put("/", Utils.ensureAuthenticated, requireSuperAdmin, async (req: Request, res: Response) => {
  try {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return res.status(400).json({ message: "Body invalide : objet attendu." });
    }

    // Whitelist des clés de configuration autorisées
    const ALLOWED_KEYS = new Set([
      "discord.enabled", "discord.token", "discord.guildId", "discord.frontendUrl",
      "discord.channels.announce", "discord.channels.schedule", "discord.channels.scoreboard",
      "discord.channels.veto", "discord.channels.demo", "discord.channels.streamer",
      "discord.channels.default",
      "twitch.enabled", "twitch.username", "twitch.token", "twitch.channels",
      "pterodactyl.enabled", "pterodactyl.shutdownDelay",
      "toornament.clientId", "toornament.clientSecret", "toornament.apiKey",
      "challonge.apiKey", "challonge.requestCount",
      "dathost.enabled", "dathost.email", "dathost.password", "dathost.location", "dathost.gslt_token",
      "dathost.shutdownDelay",
      "vpsRelay.enabled", "vpsRelay.url", "vpsRelay.apiKey",
      "demos.baseUrl",
    ]);
    const entries: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(body)) {
      if (!ALLOWED_KEYS.has(k)) continue;
      if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") {
        entries[k] = String(v);
      }
    }

    await setSettings(entries);

    // Recharge les services en arrière-plan
    reloadServices().catch(err => console.error("[Settings] reloadServices:", err));

    return res.json({ message: "Paramètres mis à jour.", updated: Object.keys(entries) });
  } catch (err: unknown) {
    console.error("[Settings] PUT /settings error:", err);
    if (err instanceof Error) return res.status(500).json({ message: err.message });
    return res.status(500).json({ message: "Erreur interne." });
  }
});

/**
 * @swagger
 * /settings/challonge/keys:
 *   get:
 *     summary: Clés API Challonge, sans leur valeur ; la première est celle utilisée
 *     tags: [Settings]
 *     responses:
 *       200:
 *         description: "{ keys: [{ id, label, active }], request_count }"
 *   post:
 *     summary: Ajoute des clés de réserve, utilisées quand la limite de la clé en cours est atteinte
 *     tags: [Settings]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               keys:
 *                 type: array
 *                 items:
 *                   type: string
 * /settings/challonge/keys/{id}:
 *   delete:
 *     summary: Supprime une clé
 *     tags: [Settings]
 */
const challongeKeys = (): object => ({
  keys: listChallongeKeys(),
  request_count: getSettingInt("challonge.requestCount")
});

router.get("/challonge/keys", Utils.ensureAuthenticated, requireSuperAdmin, (_req: Request, res: Response) => {
  res.json(challongeKeys());
});

router.post("/challonge/keys", Utils.ensureAuthenticated, requireSuperAdmin, async (req: Request, res: Response) => {
  const keys: unknown = req.body?.keys;
  if (!Array.isArray(keys) || !keys.length || keys.length > 100) {
    return res.status(400).json({ message: "Aucune clé à ajouter." });
  }
  if (keys.some((key) => typeof key !== "string" || !/^[\w-]{8,200}$/.test(key))) {
    return res.status(400).json({ message: "Une clé n'est pas valide : lettres, chiffres, tirets uniquement." });
  }
  const added: number = await addChallongeKeys(keys);
  return res.json({ added, ...challongeKeys() });
});

router.delete("/challonge/keys/:id", Utils.ensureAuthenticated, requireSuperAdmin, async (req: Request, res: Response) => {
  if (!(await deleteChallongeKey(req.params.id))) return res.status(404).json({ message: "Clé introuvable." });
  return res.json(challongeKeys());
});

export default router;

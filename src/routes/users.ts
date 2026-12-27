/**
 * @swagger
 * resourcePath: /users
 * description: Express API router for users in get5.
 */
import { Router } from "express";

import { hashSync, compare } from "bcrypt";

const router = Router();

import {db} from "../services/db.js";

import Utils from "../utility/utils.js";

import { generate } from "randomstring";
import { RowDataPacket } from "mysql2";
import { UserObject } from "../types/users/UserObject.js";

/* Swagger shared definitions */

/**
 * @swagger
 *
 * components:
 *   schemas:
 *     NewUser:
 *       type: object
 *       properties:
 *         id:
 *           type: integer
 *           description: System identifier of a user.
 *         steam_id:
 *           type: string
 *           description: Steam ID of the user being created
 *         name:
 *           type: string
 *           description: Name gathered from Steam. Can be updated
 *         admin:
 *           type: integer
 *           description: Integer determining if a user is an admin of the system. Either 1 or 0.
 *         super_admin:
 *           type: integer
 *           description: Integer determining if a user is an  admin of the system. Either 1 or 0.
 *         small_image:
 *           type: string
 *           description: Akamai Steam URL to the small profile image
 *         medium_image:
 *           type: string
 *           description: Akamai Steam URL to the small profile image
 *         large_image:
 *           type: string
 *           description: Akamai Steam URL to the small profile image
 *         new_api:
 *           type: boolean
 *           description: Whether the user is requesting a new API key.
 *         password:
 *           type: string
 *           description: A new password to reset a user.
 *         old_password:
 *           type: string
 *           description: The old password provided by the user to check validity.
 *         force_reset:
 *           type: boolean
 *           description: If a user requires a force reset/remove password, update the password to NULL. 
 *         challonge_api_key:
 *           type: string
 *           description: A [challonge API](https://challonge.com/settings/developer) key
 *     User:
 *       allOf:
 *         - $ref: '#/components/schemas/NewUser'
 *         - type: object
 *           properties:
 *             id:
 *               type: integer
 */

/**
 * @swagger
 *
 * /users/:
 *   get:
 *     description: Get all users
 *     produces:
 *       - application/json
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         description: List of users
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 users:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/NewUser'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get("/", async (req, res) => {
  try {
    const search = req.query.search as string | undefined;
    let sql: string =
      "SELECT id, name, steam_id, small_image, medium_image, large_image, admin, super_admin, cast FROM user";
    let params: any[] = [];
    if (search) {
      sql += " WHERE name LIKE ? OR steam_id LIKE ?";
      params = [`%${search}%`, `%${search}%`];
    }
    sql += " ORDER BY name ASC";
    const users: RowDataPacket[] = await db.query(sql, params);
    res.json({ users });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/** @swagger
 *
 * /users/:user_id:
 *   get:
 *     description: Get specific user
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: user_id
 *         description: The database or steam ID of the user
 *         required: true
 *         schema:
 *            type: integer
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         description: Get a specific user.
 *         content:
 *           application/json:
 *             schema:
 *                type: object
 *                properties:
 *                  user:
 *                      $ref: '#/components/schemas/NewUser'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get("/:user_id", async (req, res, next) => {
  try {
    let userOrSteamID: string = req.params.user_id;
    let sql: string;
    if (
      req.user != null &&
      (req.user.id as string | number == userOrSteamID || Utils.superAdminCheck(req.user))
    ) {
      sql = "SELECT * FROM user WHERE id = ? OR steam_id = ?";
    } else {
      sql =
        "SELECT id, name, steam_id, small_image, medium_image, large_image, admin, super_admin, cast FROM user where id = ? OR steam_id = ?";
    }

    let user: any = await db.query(sql, [userOrSteamID, userOrSteamID]);
    if (user[0] != null) {
      user = JSON.parse(JSON.stringify(user[0]));
      if (user.api_key != null) {
        user.api_key = user?.id + ":" + Utils.decrypt(user.api_key);
      }
      if (user.challonge_api_key != null) {
        user.challonge_api_key = Utils.decrypt(user.challonge_api_key);
      }
      res.json({ user });
    } else {
      res.status(404).json({ message: "User does not exist in the system." });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /users:
 *   post:
 *     description: Create user
 *     produces:
 *       - application/json
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              $ref: '#/components/schemas/NewUser'
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         description: Create successful
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.post("/", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    if (req.user && Utils.adminCheck(req.user)) {
      let steamId: string = req.body[0].steam_id;
      let steamName: string = req.body[0].name;
      let isAdmin: number = req.body[0].admin;
      let isSuperAdmin: number = req.body[0].super_admin;
      let smallImage: string = req.body[0].small_image;
      let mediumImage: string = req.body[0].medium_image;
      let largeImage: string = req.body[0].large_image;
      if (
        !Utils.superAdminCheck(req.user) &&
        (Number(isAdmin ?? 0) !== 0 || Number(isSuperAdmin ?? 0) !== 0)
      ) {
        res.status(403).json({ message: "Only super admins can give roles." });
        return;
      }
      let challongeApiKey: string | null | undefined =
        req.body[0].challonge_api_key == null
          ? null
          : Utils.encrypt(req.body[0].challonge_api_key);
      let apiKey: string | undefined = generate({
        length: 64,
        capitalization: "uppercase",
      });
      let userId = null;
      apiKey = Utils.encrypt(apiKey);
      // Check if user is allowed to create?
      let sql: string =
        "INSERT INTO user SET ?";
      let userObject: UserObject = {
        steam_id: steamId,
        name: steamName,
        admin: isAdmin,
        super_admin: isSuperAdmin,
        small_image: smallImage,
        medium_image: mediumImage,
        large_image: largeImage,
        api_key: apiKey,
        challonge_api_key: challongeApiKey
      };
      userObject = await db.buildUpdateStatement(userObject) as UserObject;
      let newUser: RowDataPacket[] = await db.query(sql, [userObject]);
      //@ts-ignore
      userId = newUser.insertId;
      res.json({ message: "User created successfully.", id: userId });
    } else {
      res.status(403).json({ message: "You are not authorized to do this." });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /users/new:
 *   post:
 *     description: Creates a user from any form of Steam ID, or a profile URL. Super admins only.
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: object
 *            required: [steam_id]
 *            properties:
 *              steam_id:
 *                type: string
 *              name:
 *                type: string
 *                description: The name of the Steam profile by default.
 *              admin:
 *                type: integer
 *              super_admin:
 *                type: integer
 *              cast:
 *                type: integer
 *              username:
 *                type: string
 *                description: For the local login, with a password of 8 characters or more.
 *              password:
 *                type: string
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         $ref: '#/components/schemas/SimpleResponse'
 *       400:
 *         description: Invalid Steam ID, username or password.
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       409:
 *         description: The Steam ID or the username already exists.
 */
router.post("/new", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!Utils.superAdminCheck(req.user!)) {
      res.status(403).json({ message: "Only super admins can create users." });
      return;
    }
    const { steam_id, name, admin, super_admin, cast, username, password } = req.body ?? {};
    const steamId = await Utils.getSteamPID(String(steam_id ?? "").trim()).catch(() => "");
    if (!/^7656119\d{10}$/.test(steamId)) {
      res.status(400).json({ code: "INVALID_STEAM_ID", message: "Not a valid Steam ID." });
      return;
    }
    if (Boolean(username) !== Boolean(password) || (password && String(password).length < 8)) {
      res.status(400).json({
        code: "INVALID_LOGIN",
        message: "A username needs a password of 8 characters or more."
      });
      return;
    }
    const existing: RowDataPacket[] = await db.query(
      "SELECT id FROM user WHERE steam_id = ? OR username = ?",
      [steamId, username || null]
    );
    if (existing.length) {
      res.status(409).json({ code: "USER_EXISTS", message: "This Steam ID or username already exists." });
      return;
    }
    const displayName: string = String(name || (await Utils.getSteamName(steamId)) || steamId).slice(0, 40);
    const newUser = {
      steam_id: steamId,
      name: displayName,
      admin: Number(admin) === 1 ? 1 : 0,
      super_admin: Number(super_admin) === 1 ? 1 : 0,
      cast: Number(cast) === 1 ? 1 : 0,
      username: username || null,
      password: password ? hashSync(String(password), 10) : null,
      api_key: Utils.encrypt(generate({ length: 64, capitalization: "uppercase" }))
    };
    const inserted: any = await db.query("INSERT INTO user SET ?", [newUser]);
    res.json({ message: "User created successfully.", id: inserted.insertId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /users/:user_id:
 *   delete:
 *     description: >
 *       Deletes a user. Super admins only. Their seasons, servers, teams, matches and OBS slots are given to the super
 *       admin who deletes them, so that nothing else is lost.
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         $ref: '#/components/schemas/SimpleResponse'
 *       400:
 *         description: Users cannot delete themselves.
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.delete("/:user_id", Utils.ensureAuthenticated, async (req, res) => {
  try {
    if (!Utils.superAdminCheck(req.user!)) {
      res.status(403).json({ message: "Only super admins can delete users." });
      return;
    }
    const target: RowDataPacket[] = await db.query("SELECT id FROM user WHERE id = ?", [req.params.user_id]);
    if (!target.length) {
      res.status(404).json({ message: "User does not exist in the system." });
      return;
    }
    const userId: number = target[0].id;
    if (userId == req.user!.id) {
      res.status(400).json({ message: "You cannot delete your own account." });
      return;
    }
    await db.transaction(async (query) => {
      // Their seasons and servers would be deleted with them.
      for (const table of ["season", "game_server", "team", "`match`", "obs_slot"]) {
        await query(`UPDATE ${table} SET user_id = ? WHERE user_id = ?`, [req.user!.id, userId]);
      }
      // Without a user, their map list would be added to the one of everybody.
      await query("DELETE FROM map_list WHERE user_id = ?", [userId]);
      await query("DELETE FROM user WHERE id = ?", [userId]);
    });
    res.json({ message: "User successfully deleted!" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/**
 * @swagger
 *
 * /users:
 *   put:
 *     description: Update a user
 *     produces:
 *       - application/json
 *     requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: array
 *            items:
 *              $ref: '#/components/schemas/NewUser'
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         description: User update successful.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       403:
 *         $ref: '#/components/responses/Unauthorized'
 *       412:
 *         description: Nothing to update
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SimpleResponse'
 *       500:
 *         $ref: '#/components/responses/Error'
 */
/**
 * @swagger
 *
 * /users/preferences:
 *   put:
 *     description: Saves the theme of the logged-in user (system, light or dark). Null for the one of the browser.
 *     tags: [users]
 *     responses:
 *       200:
 *         description: Saved.
 *       400:
 *         description: Unknown theme.
 */
router.put("/preferences", Utils.ensureAuthenticated, async (req, res) => {
  try {
    const theme: unknown = req.body?.theme ?? null;
    if (theme !== null && !["system", "light", "dark"].includes(theme as string)) {
      res.status(400).json({ message: "Unknown theme." });
      return;
    }
    await db.query("UPDATE user SET theme = ? WHERE id = ?", [theme, req.user!.id]);
    res.json({ message: "Preferences saved.", theme });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

router.put("/", Utils.ensureAuthenticated, async (req, res, next) => {
  try {
    let userToBeUpdated: RowDataPacket[] = await db.query(
      "SELECT id, name, admin, super_admin, cast, username, password FROM user WHERE id = ? OR steam_id = ?",
      [req.body[0].id, req.body[0].steam_id]
    );
    if (!userToBeUpdated.length) {
      res.status(404).json({ message: "User not found." });
      return;
    }
    // The permission checks below are about one user: an ID and a Steam ID of
    // two different users would check one of them and update the other.
    if (userToBeUpdated.length > 1) {
      res.status(400).json({ message: "The ID and the Steam ID are not of the same user." });
      return;
    }
    let isAdmin: number =
      req.body[0].admin == null ? userToBeUpdated[0].admin : req.body[0].admin;
    let isSuperAdmin: number =
      req.body[0].super_admin == null
        ? userToBeUpdated[0].super_admin
        : req.body[0].super_admin;
    let isCast: number =
      req.body[0].cast == null ? userToBeUpdated[0].cast : req.body[0].cast;
    let displayName: string =
      req.body[0].name === null ? userToBeUpdated[0].name : req.body[0].name;
    let smallImage: string = req.body[0].small_image;
    let mediumImage: string = req.body[0].medium_image;
    let largeImage: string = req.body[0].large_image;
    let apiKey: string | null | undefined =
      req.body[0].new_api == 1
        ? generate({
          length: 64,
          capitalization: "uppercase",
        })
        : null;
    let challongeApiKey: string | undefined | null =
      req.body[0].challonge_api_key == null
        ? null
        : Utils.encrypt(req.body[0].challonge_api_key);
    let password: string = req.body[0].password;
    let oldPassword: string = req.body[0].old_password;
    if (apiKey != null) apiKey = Utils.encrypt(apiKey);
    let userId: number = userToBeUpdated[0].id;
    let updateUser: UserObject;
    const isSelf: boolean = req.user!.id == userId;
    if (req.user && Utils.adminCheck(req.user) && !Utils.superAdminCheck(req.user)) {
      const isRoleChanged: boolean =
        Number(isAdmin ?? 0) !== Number(userToBeUpdated[0].admin ?? 0) ||
        Number(isSuperAdmin ?? 0) !== Number(userToBeUpdated[0].super_admin ?? 0) ||
        Number(isCast ?? 0) !== Number(userToBeUpdated[0].cast ?? 0);
      if (isRoleChanged) {
        res.status(403).json({ message: "Only super admins can change roles." });
        return;
      }
      // An admin could otherwise set the password of a super admin and log in as them.
      if (!isSelf && Number(userToBeUpdated[0].super_admin) === 1) {
        res.status(403).json({ message: "Only super admins can update a super admin." });
        return;
      }
    }
    // Let admins force update passwords in the event of issues.
    if (req.user && Utils.adminCheck(req.user)) {
      updateUser = {
        admin: isAdmin,
        super_admin: isSuperAdmin,
        cast: isCast,
        name: displayName,
        small_image: smallImage,
        medium_image: mediumImage,
        large_image: largeImage,
        api_key: apiKey,
        password: password ? hashSync(password, 10) : null,
        challonge_api_key: challongeApiKey
      };
    } else if (isSelf) {
      if (req.body[0].force_reset) {
        await db.query("UPDATE user SET password = NULL WHERE id = ?", [userId]);
      } else if (password && userToBeUpdated[0].password) {
        const isOldPassMatching = await compare(oldPassword, userToBeUpdated[0].password);
        if (!isOldPassMatching) {
          res.status(403).json({ message: "Old password does not match." });
          return;
        }
      }
      updateUser = {
        api_key: apiKey,
        password: userToBeUpdated[0].username == null || !password
          ? null
          : hashSync(password, 10),
        challonge_api_key: challongeApiKey
      };
    } else {
      res.status(403).json({ message: "You are not authorized to do this." });
      return;
    }
    updateUser = await db.buildUpdateStatement(updateUser);
    if (!Object.keys(updateUser)) {
      res.status(412).json({ message: "No update data has been provided." });
      return;
    }
    let sql: string = "UPDATE user SET ? WHERE id = ?";
    await db.query(sql, [updateUser, userId]);
    res.status(200).json({ message: "User successfully updated!" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/** @swagger
 *
 * /users/:user_id/steam:
 *   get:
 *     description:  get a users' steam URL
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: user_id
 *         description: The database or steam ID of the user
 *         required: true
 *         schema:
 *          type: integer
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         description: Update successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 url:
 *                   type: string
 *       500:
 *         $ref: '#/components/responses/Error'
 */
router.get("/:user_id/steam", async (req, res, next) => {
  try {
    let userOrSteamID: string | number = req.params.user_id;
    let sql: string = "SELECT steam_id FROM user where id = ? OR steam_id = ?";
    const allUsers: RowDataPacket[] = await db.query(sql, [userOrSteamID, userOrSteamID]);
    res.json({
      url: "https://steamcommunity.com/profiles/" + allUsers[0].steam_id,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

/** @swagger
 *
 * /users/:user_id/recent:
 *   get:
 *     description: Get a users' recent matches
 *     produces:
 *       - application/json
 *     parameters:
 *       - name: user_id
 *         description: The database or steam ID of the user
 *         required: true
 *         schema:
 *          type: integer
 *     tags:
 *       - users
 *     responses:
 *       200:
 *         description: Last five matches from the user.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 matches:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/MatchData'
 *       500:
 *         $ref: '#/components/responses/Error'
 */

router.get("/:user_id/recent", async (req, res, next) => {
  try {
    let userOrSteamID: string | number = req.params.user_id;
    let sql: string =
      "SELECT DISTINCT rec_matches.id, " +
      "rec_matches.user_id, " +
      "rec_matches.team1_id, " +
      "rec_matches.team2_id, " +
      "rec_matches.team1_string, " +
      "rec_matches.team2_string " +
      "FROM `match` rec_matches JOIN player_stats ps " +
      "ON ps.match_id = rec_matches.id JOIN user us ON " +
      "us.steam_id = ps.steam_id " +
      "WHERE (rec_matches.cancelled = 0 OR rec_matches.cancelled IS NULL) " +
      "AND (us.id=? OR us.steam_id=?) " +
      "ORDER BY rec_matches.id DESC LIMIT 5";
    const matches: RowDataPacket[] = await db.query(sql, [userOrSteamID, userOrSteamID]);
    res.json({ matches });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: (err as Error).toString() });
  }
});

export default router;

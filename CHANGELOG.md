# Changelog

## [Unreleased]

### Features
- **Pauses** : `GET /matches/live/pauses` donne l'état de pause des matchs en cours (type, équipe, début) et les temps morts tactiques utilisés par chaque équipe (événement `tactical_timeouts` de MatchZy 0.9.4)
- **Veto** : `veto_first` choisit qui décide de l'ordre du veto en jeu : `team1`, `team2` ou `random` (pierre-feuille-ciseaux, par défaut comme avant) ; envoyé à MatchZy 0.9.4 dans `veto_choice`. Une autre valeur est refusée (`400`)
- **Toornament** : déliaison d'un match (`POST /matches/:id/toornament/unlink`) ; ses résultats ne partent plus et la rencontre Toornament peut être recréée. `GET /matches/:id` indique `toornament_linked`
- **Toornament** : map « en cours » dès son lancement, puis score à chaque round
- **Changement de serveur** : `POST /matches/:id/backup/remote` sans `backup_file` charge le match depuis le début ; un serveur Pterodactyl est démarré avant, et l'ancien est arrêté
- **Utilisateurs** : création (`POST /users/new`) et suppression (`DELETE /users/:id`) par un super admin ; les saisons, serveurs, équipes et matchs d'un utilisateur supprimé passent au super admin qui le supprime

### Security
- **Matchs** : un match sans serveur ne peut plus être modifié ou supprimé par n'importe quel utilisateur connecté
- **Sessions** : les rôles sont relus à chaque requête ; un rôle retiré ou un compte supprimé prend effet tout de suite
- **Utilisateurs** : seul un super admin peut donner ou retirer les rôles (`admin`, `super_admin`, `cast`) ; un admin ne peut plus modifier un super admin ; une requête mêlant l'`id` d'un compte et le `steam_id` d'un autre est refusée
- **Clés API** : une clé quelconque n'est plus acceptée pour un match inexistant ; comparaison en temps constant
- **Démos** : l'ancien endpoint d'upload vérifie le nom de fichier enregistré avant d'écrire sur le disque

### Fixes
- **Toornament / Challonge** : un match nul n'est plus donné gagné à l'équipe 2 ; un match arrêté avant la fin n'envoie plus de résultat
- **Toornament** : les scores vont à la rencontre d'où vient le match, même si les deux équipes se rencontrent plusieurs fois ; envois dans l'ordre et sans données répétées
- **Suppression d'un match** : supprime aussi les vetos, statistiques détaillées, historique, démos et backups
- **Serveurs** : réservation atomique, deux matchs ne peuvent plus prendre le même serveur ; réponse `409` avec le code `SERVER_IN_USE` (auparavant `401`)
- **Serveurs** : le serveur est toujours libéré à la fin, au forfait ou à l'annulation d'un match, même s'il ne répond pas
- **Changement de serveur** : le nouveau serveur est vérifié avant d'arrêter l'ancien, et le `series_end` de l'ancien serveur ne termine plus le match
- **Import Challonge / Toornament** : réimporter un tournoi ne duplique plus les équipes
- **Démos** : le nom enregistré correspond au fichier écrit sur le disque (noms avec espaces)
- **Tests** : la connexion simulée fonctionne de nouveau ; ajout de `yarn test:security`

## [2.2.0] - 2026-03-07

### Features
- **Queue 5v5** : système de file d'attente Redis avec création automatique de match à la complétion
- **Pterodactyl** : intégration complète — démarrage automatique du serveur (`startAndWait`) avant la création de match depuis la queue ; endpoint `GET /servers/pterodactyl-list` avec statut live
- **Queue SSE** : événement `queue:starting` émis avant le démarrage Pterodactyl pour informer le frontend
- **Toornament** : endpoint `PATCH` de planification par match et par batch (rounds)
- **Toornament** : endpoint `GET` des rounds ; fallback `max_maps` sur `stage.match_settings` quand absent au niveau match
- **Discord** : intégration complète — annonce de match, scoreboard live, canal de calendrier, commande slash `/refresh-schedule`
- **Discord** : enregistrement instantané des commandes slash via `guildId` ; affichage de la date planifiée dans les messages de calendrier
- **Saisons** : exposition de `challonge_url` et `is_challonge` dans `GET /seasons`
- **Équipes** : support de `challonge_team_id` dans les endpoints POST et PUT

### Fixes
- Queue : double-comptage de `currentPlayers` à la création ; déclenchement correct à la complétion ; `team1_string`/`team2_string` renseignés ; erreurs d'annulation de match
- Toornament : utilisation des IDs DB au lieu des IDs Get5 pour la mise à jour des participants ; participant null géré ; pagination rounds avec range `0-49` (fix erreur 416) ; fetch de tous les stages puis `find()` par ID (filtre `stage_ids` non supporté)
- Pterodactyl : statut live récupéré via `/resources` par serveur
- Veto Toornament : correction de l'affichage
- Score série : correction
- Ajout équipes saisons : correction

### Performance
- Build Docker limité à `amd64`, cache GHA par couches, optimisation de l'ordre des layers Dockerfile

---

## [2.1.0.3] - précédente version

# Changelog

## [Unreleased]

### Features
- **Challonge** : les tournois créés par quelqu'un d'autre peuvent être utilisés si le compte de la clé API en est admin. La v2.1 de Challonge les cache : ils passent par la v1, pour la lecture comme pour les scores. Un ajout refusé donne la raison, et un score refusé est écrit dans les logs
- **Cast** : `GET /matches/cast/stream` donne l'état de pause de chaque match en cours (`pause`), envoyé dès qu'une pause commence ou se termine
- **Équipes** : toutes les équipes sont publiques (`public_team` toujours à 1, équipes existantes comprises)
- **Discord** : salon des vetos d'une saison séparé de celui des matchs lancés (`veto` dans `/seasons/:id/discord`) ; le salon déjà réglé est repris pour les deux
- **Discord** : salon des prochains matchs à lancer propre à une saison Toornament ou Challonge (`schedule` dans `/seasons/:id/discord`), tenu à jour dans un seul message. Avec un webhook, le bot n'est pas nécessaire
- **Challonge** : plusieurs clés API (`/settings/challonge/keys`, super admins). Quand la limite de la clé en cours est atteinte (erreur 429), la requête est relancée avec la suivante, et la clé épuisée est supprimée. Si aucune clé ne passe, aucune n'est supprimée
- **TeamSpeak** : salons de toutes les équipes d'une saison (`GET /integrations/teamspeak/seasons/:id`), enregistrés en une fois (`PUT /integrations/teamspeak/teams`)
- **Pause depuis le panel** : pause technique que seuls le panel ou un admin peuvent lever, hors quota des équipes (`matchzy_pause` de MatchZy 0.9.5) ; pause admin comme avant avec une version plus ancienne. Si le serveur refuse, la raison est donnée
- **Toornament** : liste des tournois de l'application (`GET /seasons/toornament/tournaments`, admins), import avec l'URL d'un tournoi, et maps d'une rencontre avec leur score (`GET /seasons/:id/toornament/matches/:match_id/games`)
- **Toornament** : la liste des rencontres indique si notre match est en cours (`g5_live`)
- **Pauses** : `GET /matches/live/pauses` donne l'état de pause des matchs en cours (type, équipe, début) et les temps morts tactiques utilisés par chaque équipe (événement `tactical_timeouts` de MatchZy 0.9.4)
- **Veto** : `veto_first` choisit qui décide de l'ordre du veto en jeu : `team1`, `team2` ou `random` (pierre-feuille-ciseaux, par défaut comme avant) ; envoyé à MatchZy 0.9.4 dans `veto_choice`. Une autre valeur est refusée (`400`)
- **Toornament** : déliaison d'un match (`POST /matches/:id/toornament/unlink`) ; ses résultats ne partent plus et la rencontre Toornament peut être recréée. `GET /matches/:id` indique `toornament_linked`
- **Toornament** : map « en cours » dès son lancement, puis score à chaque round
- **Changement de serveur** : `POST /matches/:id/backup/remote` sans `backup_file` charge le match depuis le début ; un serveur Pterodactyl est démarré avant, et l'ancien est arrêté
- **Utilisateurs** : création (`POST /users/new`) et suppression (`DELETE /users/:id`) par un super admin ; les saisons, serveurs, équipes et matchs d'un utilisateur supprimé passent au super admin qui le supprime
- **TeamSpeak** : serveurs TeamSpeak réglés par les super admins (`/integrations/teamspeak/servers`), puis un serveur et un salon par équipe (`/integrations/teamspeak/teams/:id`). Le talk power demandé change avec `channeladdperm`, qui ne notifie personne, à la place de `channeledit`, et revient à la normale à la fin ou à l'annulation du match. Les anciens `ts_server` / `ts_channel_id` des équipes sont repris ; **le mot de passe est à saisir dans le panel**
- **Pterodactyl** : plusieurs panels (`/integrations/pterodactyl/panels`), choisi pour chaque serveur (`pterodactyl_panel_id`). Le panel des paramètres est repris au démarrage, et sa clé est maintenant chiffrée
- **DatHost** : location d'un serveur pour un match (`POST /integrations/dathost/servers`, admins), avec le dernier MatchZy ; il est supprimé 10 minutes après le match (réglable), ou au bout d'une heure sans match
- **Discord** : salons par saison (`/seasons/:id/discord`) pour le lancement, le suivi et les résultats, en plus des salons globaux : ID d'un salon ou URL d'un webhook
- **Thème** : `PUT /users/preferences` enregistre le thème du compte (`system`, `light`, `dark`)

### Security
- **TeamSpeak** : le mot de passe n'est plus dans le code ; les adresses des serveurs ne sont plus données par `GET /teams`, et `ts_server` / `ts_channel_id` ne sont plus acceptés par `POST` et `PUT /teams`
- **Pterodactyl** : seuls les admins peuvent lier un serveur de jeu à un panel
- **Matchs** : un match sans serveur ne peut plus être modifié ou supprimé par n'importe quel utilisateur connecté
- **Sessions** : les rôles sont relus à chaque requête ; un rôle retiré ou un compte supprimé prend effet tout de suite
- **Utilisateurs** : seul un super admin peut donner ou retirer les rôles (`admin`, `super_admin`, `cast`) ; un admin ne peut plus modifier un super admin ; une requête mêlant l'`id` d'un compte et le `steam_id` d'un autre est refusée
- **Clés API** : une clé quelconque n'est plus acceptée pour un match inexistant ; comparaison en temps constant
- **Démos** : l'ancien endpoint d'upload vérifie le nom de fichier enregistré avant d'écrire sur le disque

### Fixes
- **Discord** : un salon réglé à la fois dans les paramètres globaux et dans une saison n'a plus deux messages (matchs à lancer, suivi) ; celui de la saison est supprimé. Une longue liste de matchs à lancer est affichée en entier, jusqu'à 6000 caractères
- **Discord** : le message des matchs à lancer, comme celui du suivi, était renvoyé à chaque mise à jour quand son salon global est un webhook. Il est maintenant modifié, même si le bot ne peut pas lire l'historique du salon
- **Équipes** : un admin peut modifier toutes les équipes et leurs joueurs, même celles d'un autre (refusé avant). Changer le propriétaire ou supprimer l'équipe reste réservé au propriétaire et aux super admins
- **Équipes** : un identifiant Steam introuvable est refusé (`400`) sans rien enregistrer
- **Toornament** : importer un tournoi introuvable ne crée plus une saison vide ; un tournoi sans date ne commence plus en 1970
- **Toornament** : une rencontre dont le match a été annulé peut être recréée
- **Dépendances** : `mysql2` 3.27
- **Pterodactyl** : le délai d'arrêt par défaut était de 83 heures au lieu de 5 minutes ; un serveur peut de nouveau être délié de son panel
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

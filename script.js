// =========================================================
// LOGIQUE DU JEU - RUGBIX
// =========================================================

// Copie de la base d'origine (data.js) AVANT l'application des modifications Firestore.
// Sert, lors d'un import, à calculer ce qui doit être enregistré dans playersOverrides.
const BASE_PLAYERS = JSON.parse(JSON.stringify(PLAYERS));

// xvUsed stocké en mémoire (chargé depuis Firestore au login)
let xvUsedInMemory = false;
// ⚙️ DEV_MODE — toggleable depuis le panneau admin
let DEV_MODE = false;


// dailyLast est stocké en mémoire (chargé depuis Firestore au login)
// localStorage n'est PAS utilisé pour éviter le contournement par refresh
let dailyLastUsed = null;

// Date (jour local) du dernier achat du Pack Club — chargée depuis Firestore
let clubPackLast = null; // format "YYYY-MM-DD"

function getTodayStr() {
  return new Date().toISOString().slice(0, 10);
}

// Les deux packs quotidiens (Coup d'Envoi et Pack Club) se débloquent au même moment : minuit UTC
// (1 h ou 2 h du matin en France). Ce délai sert aux deux compte à rebours.
function msUntilNextDailyReset() {
  const now = new Date();
  return Math.max(0, Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime());
}

function isDailyAvailable() {
  if (DEV_MODE) return true;
  return dailyLastUsed !== getTodayStr();
}

function markDailyUsed() {
  if (!DEV_MODE) {
    dailyLastUsed = getTodayStr();
    // Sauvegarde immédiate dans Firestore (pas de debounce pour cette valeur critique)
    if (currentUser) {
      db.collection("users").doc(currentUser.uid).update({
        dailyLast: dailyLastUsed
      }).catch(e => console.error("Erreur save dailyLast:", e));
    }
  }
}

let collection = {};

// ---------------------------------------------------------
// RENOMMAGES : quand l'admin corrige le nom (ou change le club) d'un joueur, son identifiant « nom|club » change.
// { ancienneClé: nouvelleClé } permet aux cartes déjà possédées de suivre le joueur.
// ---------------------------------------------------------
let keyRenames = {};
let renameSources = {};   // nouvelleClé -> anciens noms (sert à retrouver la photo rangée sous l'ancien nom)

function resolveKey(key) {
  let k = key, n = 0;
  while (keyRenames[k] && n++ < 10) k = keyRenames[k];
  return k;
}

function rebuildRenameSources() {
  renameSources = {};
  Object.keys(keyRenames).forEach(old => {
    const final = resolveKey(old);
    (renameSources[final] = renameSources[final] || []).push(old.split("|")[0]);
  });
}

function registerKeyRename(oldKey, newKey) {
  if (oldKey === newKey) return;
  keyRenames[oldKey] = newKey;
  Object.keys(keyRenames).forEach(k => { if (keyRenames[k] === oldKey) keyRenames[k] = newKey; });
  rebuildRenameSources();
}

// Déplace les cartes possédées sous une ancienne clé vers la nouvelle. L'ancienne entrée est remise à zéro
// (et non supprimée) : l'opération reste ainsi sans effet si elle est rejouée.
function migrateKeys(coll) {
  let changed = false;
  Object.keys(coll).forEach(oldKey => {
    const nk = resolveKey(oldKey);
    if (nk === oldKey) return;
    const a = coll[oldKey];
    if (!a || !((a.count || 0) || (a.lockedCount || 0))) return;
    const b = coll[nk];
    if (!b) {
      coll[nk] = { ...a };
    } else {
      b.count = (b.count || 0) + (a.count || 0);
      b.lockedCount = (b.lockedCount || 0) + (a.lockedCount || 0);
      const t = Math.max(a.obtainedAt || 0, b.obtainedAt || 0);
      if (t) b.obtainedAt = t;
    }
    coll[oldKey] = { count: 0, lockedCount: 0 };
    changed = true;
  });
  return changed;
}
let coins = 0;
let currentUser = null;
let saveTimeout = null;

// ---------------------------------------------------------
// FIREBASE — AUTH + SAUVEGARDE
// ---------------------------------------------------------

// Email admin — seul cet email voit le panneau admin
const ADMIN_EMAIL = "n.totaro31@gmail.com";

function isAdmin() {
  return currentUser && currentUser.email === ADMIN_EMAIL;
}

// Démarrage : attendre l'état d'authentification Firebase
firebase.auth().onAuthStateChanged(async user => {
  if (user) {
    currentUser = user;
    const username = user.displayName || user.email.split("@")[0];
    document.getElementById("header-username").textContent = "👤 " + username;
    document.getElementById("auth-screen").classList.add("hidden");
    document.getElementById("game-client").classList.remove("hidden");

    if (isAdmin()) {
      document.getElementById("admin-nav-btn").classList.remove("hidden");
    }

    await loadPlayersOverrides();      // d'abord la base : noms, clubs et renommages
    await loadProgressFromFirebase();  // puis la progression, dont les cartes suivent un joueur renommé

    try {
      await db.collection("users").doc(currentUser.uid).set(
        { username, email: currentUser.email },
        { merge: true }
      );
    } catch(e) {}

    // Marquer le joueur comme connecté (présence temps réel avec heartbeat)
    startPresenceHeartbeat(username);

    init();

    // Activer la synchronisation temps réel entre appareils (PC / mobile)
    setupProgressSync();
  } else {
    // Arrêter la synchronisation temps réel
    if (progressUnsubscribe) { progressUnsubscribe(); progressUnsubscribe = null; }
    // Arrêter le heartbeat et supprimer la présence à la déconnexion
    stopPresenceHeartbeat();
    if (currentUser) {
      try { await db.collection("presence").doc(currentUser.uid).delete(); } catch(e) {}
    }
    currentUser = null;
    document.getElementById("auth-screen").classList.remove("hidden");
    document.getElementById("game-client").classList.add("hidden");
    document.getElementById("admin-nav-btn").classList.add("hidden");
  }
});

// Charger la progression depuis Firestore
// Écouteur temps réel : synchronise la progression entre PC/mobile automatiquement
let progressUnsubscribe = null;
let isSavingLocally = false; // évite de re-déclencher un rendu pendant qu'on sauvegarde nous-même

// ---------------------------------------------------------
// PRÉSENCE EN TEMPS RÉEL (heartbeat)
// ---------------------------------------------------------
const PRESENCE_HEARTBEAT_MS = 25000;  // rafraîchit toutes les 25s
const PRESENCE_STALE_MS = 60000;      // considéré hors ligne après 60s sans heartbeat
let presenceInterval = null;
let presenceWriteError = "";   // non vide si Firestore refuse d'enregistrer ta présence (règles)
let presenceListenerUnsubscribe = null;

async function writePresence(username) {
  if (!currentUser) return;
  try {
    await db.collection("presence").doc(currentUser.uid).set({
      username,
      lastSeen: firebase.firestore.FieldValue.serverTimestamp()
    });
    presenceWriteError = "";
  } catch(e) {
    presenceWriteError = (e && e.code) || (e && e.message) || "erreur";
    console.warn("Présence non écrite:", e.message);
  }
}

function startPresenceHeartbeat(username) {
  stopPresenceHeartbeat();
  writePresence(username); // écriture immédiate
  presenceInterval = setInterval(() => writePresence(username), PRESENCE_HEARTBEAT_MS);

  // Rafraîchir aussi quand l'onglet redevient visible (utile sur mobile après mise en veille)
  document.addEventListener("visibilitychange", handleVisibilityForPresence);
  window.addEventListener("beforeunload", handleUnloadForPresence);
}

function stopPresenceHeartbeat() {
  if (presenceInterval) {
    clearInterval(presenceInterval);
    presenceInterval = null;
  }
  document.removeEventListener("visibilitychange", handleVisibilityForPresence);
  window.removeEventListener("beforeunload", handleUnloadForPresence);
}

function handleVisibilityForPresence() {
  if (document.visibilityState === "visible" && currentUser) {
    const username = currentUser.displayName || currentUser.email.split("@")[0];
    writePresence(username);
  }
}

function handleUnloadForPresence() {
  if (currentUser) {
    // Best-effort : peu fiable sur mobile, mais le heartbeat stale-check compense déjà
    db.collection("presence").doc(currentUser.uid).delete().catch(() => {});
  }
}

function setupProgressSync() {
  if (!currentUser) return;
  if (progressUnsubscribe) progressUnsubscribe(); // éviter les doublons d'écoute

  progressUnsubscribe = db.collection("users").doc(currentUser.uid)
    .onSnapshot(doc => {
      if (!doc.exists) return;
      // Ignore les mises à jour qui viennent de notre propre sauvegarde en cours
      if (isSavingLocally) return;

      const data = doc.data();
      collection = data.collection || {};
      if (migrateKeys(collection)) saveData();
      coins = data.coins !== undefined ? data.coins : coins;
      if (data.xvUsed) xvUsedInMemory = true;
      if (data.dailyLast) dailyLastUsed = data.dailyLast;
      if (data.clubPackLast) clubPackLast = data.clubPackLast;
      if (Array.isArray(data.playerStats)) {   // autre appareil : statistiques à jour
        playerStats = playerStatsFromArray(data.playerStats);
        playerStatsVersion++;
        if (migrateStatsKeys()) saveData();
        renderPlayerStatsTable();
      }
      if (Array.isArray(data.versusPlayerStats)) {   // autre appareil : bilan et statistiques Versus à jour
        versusPlayerStats = playerStatsFromArray(data.versusPlayerStats);
        versusStatsVersion++;
        migrateStatsKeys(versusPlayerStats);
        renderVersusStatsTable();
        if (data.versusRecord) versusRecord = Object.assign({ played: 0, wins: 0, draws: 0, losses: 0 }, data.versusRecord);
        if (Array.isArray(data.versusHistory)) versusHistory = data.versusHistory;
        renderVersusIfVisible();
      }
      if (data.banc && BANC_CONFIGS[data.banc]) currentBanc = data.banc;
      captainKey = data.captain ? resolveKey(data.captain) : null;

      if (data.equipe) {
        const r = restoreEquipe(data.equipe);
        equipe = r.eq;
        if (r.cleaned) saveData();
      } else {
        equipe = {};
      }

      // Rafraîchir l'affichage si le jeu est déjà démarré
      if (document.getElementById("game-client") && !document.getElementById("game-client").classList.contains("hidden")) {
        updateCoinsDisplay();
        renderPacks();
        // Ne re-render que l'onglet actuellement visible pour éviter les à-coups
        const activeTab = document.querySelector(".nav-btn.active")?.dataset.tab;
        if (activeTab === "collection") renderCollection();
        if (activeTab === "album") renderAlbum();
        if (activeTab === "equipe") renderEquipe();
      }
    }, err => {
      console.warn("Sync temps réel indisponible:", err.message);
    });
}

async function loadProgressFromFirebase() {
  try {
    const doc = await db.collection("users").doc(currentUser.uid).get();
    if (doc.exists) {
      const data = doc.data();
      collection = data.collection || {};
      const keysMoved = migrateKeys(collection);
      coins = data.coins !== undefined ? data.coins : 200;
      if (data.xvUsed) xvUsedInMemory = true;
      if (data.dailyLast) dailyLastUsed = data.dailyLast;
      clubPackLast = data.clubPackLast || null;
      if (data.banc && BANC_CONFIGS[data.banc]) currentBanc = data.banc;
      captainKey = data.captain ? resolveKey(data.captain) : null;
      // Restaurer l'équipe : on stocke { slotId: "name|team" } et on retrouve le joueur
      if (data.equipe) {
        const r = restoreEquipe(data.equipe);
        equipe = r.eq;
        if (r.cleaned) saveData();
      }
      if (keysMoved) saveData();
      // Historique des matchs (les 10 plus récents) et statistiques cumulées
      matchHistory = Array.isArray(data.matchHistory) ? data.matchHistory : [];
      matchStats = data.matchStats || { played: 0, wins: 0, draws: 0, losses: 0 };
      playerStats = playerStatsFromArray(data.playerStats);
      playerStatsVersion++;
      if (migrateStatsKeys()) saveData();
      versusRecord = Object.assign({ played: 0, wins: 0, draws: 0, losses: 0 }, data.versusRecord || {});
      versusHistory = Array.isArray(data.versusHistory) ? data.versusHistory : [];
      versusPlayerStats = playerStatsFromArray(data.versusPlayerStats);
      versusStatsVersion++;
      migrateStatsKeys(versusPlayerStats);
      versusRewardState = data.versusReward || { day: "", n: 0 };
      versusActive = data.versusActive || null;
      versusDoneIds = Array.isArray(data.versusDone) ? data.versusDone : [];
    } else {
      collection = {};
      coins = 900;
      equipe = {};
      currentBanc = "5-3";
      matchHistory = [];
      matchStats = { played: 0, wins: 0, draws: 0, losses: 0 };
      captainKey = null;
      playerStats = {}; playerStatsVersion++;
      versusRecord = { played: 0, wins: 0, draws: 0, losses: 0 }; versusHistory = []; versusPlayerStats = {}; versusStatsVersion++; versusRewardState = { day: "", n: 0 }; versusActive = null;
      await saveToFirebase();
    }
  } catch(e) {
    console.error("Erreur chargement:", e);
    collection = {};
    coins = 900;
    equipe = {};
    matchHistory = [];
    matchStats = { played: 0, wins: 0, draws: 0, losses: 0 };
    captainKey = null;
    playerStats = {}; playerStatsVersion++;
    versusRecord = { played: 0, wins: 0, draws: 0, losses: 0 }; versusHistory = []; versusPlayerStats = {}; versusStatsVersion++; versusRewardState = { day: "", n: 0 }; versusActive = null;
  }
}

// Sauvegarder la progression (debounce 1.5s) — merge pour ne jamais écraser d'autres champs
// Reconstruit la composition depuis l'enregistrement : un joueur n'occupe qu'un seul poste (titulaires prioritaires sur le banc)
function restoreEquipe(saved) {
  const eq = {}, seen = new Set();
  let cleaned = false;
  const isBench = id => /^r\d+$/.test(id);
  const entries = Object.entries(saved || {}).filter(([, key]) => typeof key === "string").sort(([a], [b]) => (isBench(a) ? 1 : 0) - (isBench(b) ? 1 : 0));
  for (const [slotId, key] of entries) {
    const rk = resolveKey(key);
    const player = PLAYERS.find(p => getCardKey(p) === rk);
    if (!player) continue;
    if (seen.has(rk)) { cleaned = true; continue; }
    seen.add(rk);
    eq[slotId] = player;
  }
  return { eq, cleaned };
}

// Composition enregistrée : { poste: "nom|club" }. Les postes vides sont explicitement SUPPRIMÉS : l'enregistrement se fait
// par fusion, donc sans cela un joueur retiré ou déplacé resterait enregistré dans son ancien poste (et réapparaîtrait).
function serializeEquipe() {
  const ids = new Set([...EQUIPE_SLOTS.map(s => s.id), "r16", "r17", "r18", "r19", "r20", "r21", "r22", "r23", ...Object.keys(equipe)]);
  const out = {};
  ids.forEach(id => { out[id] = equipe[id] ? getCardKey(equipe[id]) : firebase.firestore.FieldValue.delete(); });
  return out;
}

function saveData() {
  if (!currentUser) return;
  clearTimeout(saveTimeout);
  saveTimeout = setTimeout(async () => {
    try {
      isSavingLocally = true;
      const equipeSerialized = serializeEquipe();
      await db.collection("users").doc(currentUser.uid).set({
        collection,
        coins,
        equipe: equipeSerialized,
        banc: currentBanc,
        captain: captainKey || null,
        xvUsed: xvUsedInMemory,
        dailyLast: dailyLastUsed || null,
        clubPackLast: clubPackLast || null,
        matchHistory,
        matchStats,
        playerStats: serializePlayerStats(),
        versusRecord, versusHistory, versusPlayerStats: serializeStatsObj(versusPlayerStats), versusActive: versusActive || null, versusReward: versusRewardState, versusDone: versusDoneIds.slice(-20),
        lastSaved: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    } catch(e) {
      console.error("Erreur sauvegarde:", e);
    } finally {
      // Petit délai avant de réactiver l'écoute, pour laisser Firestore propager
      setTimeout(() => { isSavingLocally = false; }, 800);
    }
  }, 1500);
}

async function saveToFirebase() {
  if (!currentUser) return;
  try {
    isSavingLocally = true;
    const equipeSerialized = serializeEquipe();
    await db.collection("users").doc(currentUser.uid).set({
      collection,
      coins,
      equipe: equipeSerialized,
      banc: currentBanc,
      captain: captainKey || null,
      xvUsed: xvUsedInMemory,
      dailyLast: dailyLastUsed || null,
        clubPackLast: clubPackLast || null,
      matchHistory,
      matchStats,
      playerStats: serializePlayerStats(),
      versusRecord, versusHistory, versusPlayerStats: serializeStatsObj(versusPlayerStats), versusActive: versusActive || null, versusReward: versusRewardState, versusDone: versusDoneIds.slice(-20),
      lastSaved: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch(e) {
    console.error("Erreur sauvegarde:", e);
  } finally {
    setTimeout(() => { isSavingLocally = false; }, 800);
  }
}

// ---------------------------------------------------------
// AUTHENTIFICATION
// ---------------------------------------------------------

// Charger et appliquer les modifications de joueurs faites par l'admin
async function loadPlayersOverrides() {
  try {
    const doc = await db.collection("playersOverrides").doc("data").get();
    if (!doc.exists) return;
    const data = doc.data();

    // Taux de drop réglés par l'admin
    if (data.packRates && typeof data.packRates === "object") dropRatesOverride = data.packRates;
    if (typeof data.dropSpread === "number" && data.dropSpread >= 1) dropSpread = data.dropSpread;

    // Helper local pour ne pas dépendre de getCardKey
    const makeKey = p => `${p.name}|${p.team}`;

    // Appliquer les suppressions
    if (data.removed && data.removed.length > 0) {
      const removedSet = new Set(data.removed);
      for (let i = PLAYERS.length - 1; i >= 0; i--) {
        if (removedSet.has(makeKey(PLAYERS[i]))) {
          PLAYERS.splice(i, 1);
        }
      }
    }

    // Appliquer les ajouts (en évitant les doublons, en validant rareté et club)
    if (data.added && data.added.length > 0) {
      const existingKeys = new Set(PLAYERS.map(p => makeKey(p)));
      data.added.forEach(player => {
        // Sécurité : rareté invalide ou manquante → commune par défaut
        if (!RARITIES[player.rarity]) {
          console.warn(`⚠ Joueur "${player.name}" avait une rareté invalide ("${player.rarity}") — corrigée en "commune"`);
          player.rarity = "commune";
        }
        // Sécurité : club invalide ou manquant → premier club disponible par défaut
        if (!player.team || !TEAMS[player.team]) {
          const fallbackTeam = Object.keys(TEAMS)[0];
          console.warn(`⚠ Joueur "${player.name}" avait un club invalide ("${player.team}") — corrigé en "${fallbackTeam}"`);
          player.team = fallbackTeam;
        }
        if (!existingKeys.has(makeKey(player))) {
          PLAYERS.push(player);
        }
      });
    }

    // Appliquer les notes générales personnalisées (forcées)
    if (data.notes && typeof data.notes === "object") {
      noteOverrides = { ...data.notes };
      console.log(`✓ ${Object.keys(data.notes).length} note(s) générale(s) personnalisée(s) chargée(s)`);
    }

    // Appliquer les sous-statistiques personnalisées
    if (data.stats && typeof data.stats === "object") {
      statsOverrides = { ...data.stats };
      console.log(`✓ ${Object.keys(data.stats).length} joueur(s) avec sous-stats personnalisées chargées`);
    }

    // Photos des joueurs
    if (data.photos && typeof data.photos === "object") {
      photoOverrides = { ...data.photos };
    }

    // Renommages enregistrés par l'admin (les anciennes modifications de club sont déduites plus bas)
    keyRenames = {};
    if (Array.isArray(data.renames)) {
      data.renames.forEach(r => { if (r && r.from && r.to) keyRenames[r.from] = r.to; });
    }

    // Appliquer les modifications de joueurs existants (club, rareté, postes)
    // IMPORTANT : si le club change, la clé "nom|club" change aussi — il faut migrer
    // les notes et sous-stats personnalisées vers la nouvelle clé, sinon elles
    // deviennent orphelines et semblent "ne plus se sauvegarder".
    let keysMigrated = false;
    if (data.edited && data.edited.length > 0) {
      data.edited.forEach(edit => {
        const idx = PLAYERS.findIndex(p => makeKey(p) === edit.key);
        if (idx >= 0) {
          const oldKey = edit.key;
          if (edit.team && TEAMS[edit.team]) PLAYERS[idx].team = edit.team;
          if (edit.rarity && RARITIES[edit.rarity]) PLAYERS[idx].rarity = edit.rarity;
          if (edit.positions) PLAYERS[idx].positions = edit.positions;
          if (edit.nat) PLAYERS[idx].nat = edit.nat;
          if (edit.name) PLAYERS[idx].name = edit.name;
          if (edit.clubs !== undefined) {
            if (edit.clubs && edit.clubs.length) PLAYERS[idx].clubs = edit.clubs;
            else delete PLAYERS[idx].clubs;
          }
          const newKey = makeKey(PLAYERS[idx]);
          if (newKey !== oldKey && !(oldKey in keyRenames)) keyRenames[oldKey] = newKey;   // le joueur a changé de nom ou de club

          // Migrer les overrides de l'ancienne clé vers la nouvelle si le club a changé
          if (newKey !== oldKey) {
            if (noteOverrides[oldKey] !== undefined) {
              noteOverrides[newKey] = noteOverrides[oldKey];
              delete noteOverrides[oldKey];
              keysMigrated = true;
            }
            if (statsOverrides[oldKey] !== undefined) {
              statsOverrides[newKey] = statsOverrides[oldKey];
              delete statsOverrides[oldKey];
              keysMigrated = true;
            }
          }
        }
      });
      rebuildRenameSources();
      console.log(`✓ ${data.edited.length} modification(s) appliquée(s)`);

      // Répercuter la migration des clés dans Firestore pour que ce soit permanent
      if (keysMigrated) {
        try {
          await db.collection("playersOverrides").doc("data").set(
            { ...data, notes: noteOverrides, stats: statsOverrides },
            { merge: true }
          );
          console.log("✓ Clés de notes/stats migrées et sauvegardées");
        } catch(e) {
          console.warn("Migration des clés de notes non sauvegardée:", e.message);
        }
      }
    }
  } catch(e) {
    console.warn("Overrides non chargés:", e.message);
  }
}

// Sauvegarder les overrides dans Firestore (admin seulement)
async function savePlayersOverrides(addedPlayers, removedKeys) {
  try {
    await db.collection("playersOverrides").doc("data").set({
      added: addedPlayers,
      removed: removedKeys,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedBy: "ChocoDeLaVega"
    }, { merge: true });
    console.log("✓ Overrides sauvegardés");
  } catch(e) {
    console.error("Erreur sauvegarde overrides:", e);
    throw e;
  }
}

function setupAuth() {
  document.getElementById("tab-login-btn").addEventListener("click", () => {
    document.getElementById("tab-login-btn").classList.add("active");
    document.getElementById("tab-register-btn").classList.remove("active");
    document.getElementById("form-login").classList.remove("hidden");
    document.getElementById("form-register").classList.add("hidden");
    document.getElementById("login-error").textContent = "";
  });

  document.getElementById("tab-register-btn").addEventListener("click", () => {
    document.getElementById("tab-register-btn").classList.add("active");
    document.getElementById("tab-login-btn").classList.remove("active");
    document.getElementById("form-register").classList.remove("hidden");
    document.getElementById("form-login").classList.add("hidden");
    document.getElementById("register-error").textContent = "";
  });

  // Connexion
  document.getElementById("login-btn").addEventListener("click", async () => {
    const email = document.getElementById("login-email").value.trim();
    const password = document.getElementById("login-password").value;
    const errEl = document.getElementById("login-error");
    errEl.textContent = "";
    if (!email || !password) { errEl.textContent = "Remplis tous les champs."; return; }
    setAuthLoading(true);
    try {
      await firebase.auth().signInWithEmailAndPassword(email, password);
    } catch(e) {
      setAuthLoading(false);
      errEl.textContent = getAuthError(e.code);
    }
  });

  // Inscription
  document.getElementById("register-btn").addEventListener("click", async () => {
    const username = document.getElementById("register-username").value.trim();
    const email = document.getElementById("register-email").value.trim();
    const password = document.getElementById("register-password").value;
    const confirm = document.getElementById("register-confirm").value;
    const errEl = document.getElementById("register-error");
    errEl.textContent = "";

    if (!username) { errEl.textContent = "Choisis un nom d'utilisateur."; return; }
    if (!email) { errEl.textContent = "Entre ton adresse email."; return; }
    if (password.length < 6) { errEl.textContent = "Mot de passe : 6 caractères minimum."; return; }
    if (password !== confirm) { errEl.textContent = "Les mots de passe ne correspondent pas."; return; }

    setAuthLoading(true);
    try {
      const cred = await firebase.auth().createUserWithEmailAndPassword(email, password);
      await cred.user.updateProfile({ displayName: username });
    } catch(e) {
      setAuthLoading(false);
      errEl.textContent = getAuthError(e.code);
    }
  });

  // Touche Entrée dans les champs
  ["login-email","login-password"].forEach(id => {
    document.getElementById(id).addEventListener("keydown", e => {
      if (e.key === "Enter") document.getElementById("login-btn").click();
    });
  });

  // Mot de passe oublié
  document.getElementById("forgot-password-btn").addEventListener("click", async () => {
    const email = document.getElementById("login-email").value.trim();
    const statusEl = document.getElementById("forgot-status");
    const errEl = document.getElementById("login-error");
    errEl.textContent = "";
    statusEl.textContent = "";
    if (!email) {
      errEl.textContent = "Entre ton email ci-dessus pour réinitialiser ton mot de passe.";
      return;
    }
    try {
      await firebase.auth().sendPasswordResetEmail(email);
      statusEl.textContent = `✓ Email envoyé à ${email} — vérifie ta boîte de réception.`;
    } catch(e) {
      errEl.textContent = getAuthError(e.code);
    }
  });

  // Déconnexion
  document.getElementById("logout-btn").addEventListener("click", async () => {
    if (confirm("Se déconnecter de Rugbix ?")) {
      await saveToFirebase(); // Sauvegarde finale avant déco
      versusReset();
      await firebase.auth().signOut();
      collection = {};
      coins = 0;
    }
  });
}

function setAuthLoading(show) {
  document.getElementById("auth-loading").classList.toggle("hidden", !show);
  const activeForm = document.getElementById("form-login").classList.contains("hidden")
    ? "form-register" : "form-login";
  document.getElementById(activeForm).style.opacity = show ? "0.4" : "1";
  document.getElementById(activeForm).style.pointerEvents = show ? "none" : "auto";
}

function getAuthError(code) {
  const msgs = {
    "auth/invalid-email":        "Adresse email invalide.",
    "auth/user-not-found":       "Aucun compte avec cet email.",
    "auth/wrong-password":       "Mot de passe incorrect.",
    "auth/invalid-credential":   "Email ou mot de passe incorrect.",
    "auth/email-already-in-use": "Cet email est déjà utilisé.",
    "auth/weak-password":        "Mot de passe trop faible.",
    "auth/too-many-requests":    "Trop de tentatives. Réessaie plus tard.",
    "auth/network-request-failed":"Erreur réseau. Vérifie ta connexion."
  };
  return msgs[code] || "Erreur : " + code;
}

// ---------------------------------------------------------
// INITIALISATION (après connexion Firebase)
// ---------------------------------------------------------
function init() {
  renderPacks();
  startClubPackTicker();
  setupStatsTab();
  setupEquipeDnd();
  setupMatchSubtabs();
  versusInit();
  setupTabs();
  updateSecondaryFilters("collection");
  renderCollection();
  updateCoinsDisplay();
  setupModal();
  setupCardDetailModal();
  setupSellConfirmModal();
  setupGiftListener();
  setupGiftModal();
}

// ---------------------------------------------------------
// SYSTÈME DE CADEAUX EN TEMPS RÉEL
// ---------------------------------------------------------
function setupGiftListener() {
  if (!currentUser) return;

  // Écoute la sous-collection "gifts" du joueur en temps réel
  db.collection("users").doc(currentUser.uid).collection("gifts")
    .where("seen", "==", false)
    .onSnapshot(async snapshot => {
      for (const change of snapshot.docChanges()) {
        if (change.type === "added") {
          const gift = change.doc.data();
          const giftId = change.doc.id;

          // Appliquer le cadeau à la progression locale
          await applyGift(gift);

          // Marquer comme vu
          await db.collection("users").doc(currentUser.uid)
            .collection("gifts").doc(giftId).update({ seen: true });

          // Afficher la modale
          showGiftModal(gift);
        }
      }
    });
}

async function applyGift(gift) {
  const now = Date.now();

  if (gift.type === "coins") {
    coins += gift.amount;
    updateCoinsDisplay();
    saveData();
    renderPacks();

  } else if (gift.type === "card") {
    const player = PLAYERS.find(p => getCardKey(p) === resolveKey(gift.cardKey));
    if (player) {
      addCardToCollection(player, false);
      // Toujours horodater la carte reçue en cadeau (même si doublon)
      const giftKey = resolveKey(gift.cardKey);
      if (collection[giftKey]) {
        collection[giftKey].obtainedAt = now;
      }
      saveData();
      renderCollection();
    }

  } else if (gift.type === "pack") {
    const keysBefore = new Set(Object.keys(collection));
    await loadProgressFromFirebase();

    // Horodater TOUTES les cartes du cadeau (nouvelles ou doublons)
    let changed = false;
    const cardKeys = gift.cards && gift.cards.length > 0
      ? gift.cards
      : Object.keys(collection).filter(k => !keysBefore.has(k));

    cardKeys.forEach(rawKey => {
      const cardKey = resolveKey(rawKey);
      if (collection[cardKey]) {
        collection[cardKey].obtainedAt = now;
        changed = true;
      }
    });

    if (changed) saveData();
    renderCollection();
    updateCoinsDisplay();
  }
}

function showGiftModal(gift) {
  const body = document.getElementById("gift-body");
  const modalContent = document.querySelector(".gift-modal-content");
  body.innerHTML = "";

  if (gift.type === "coins") {
    modalContent.style.width = "340px";
    body.innerHTML = `
      <div class="gift-coins">
        <div class="gift-coins-amount">+${gift.amount}</div>
        <div class="gift-coins-label"><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAEEklEQVR4nI2US2wbVRSG/zPjR5y4jp1HRR5NSUUDOFVTREmqhqgRLHht6MJRKxAgwaYbkCqxKEKaDhJCCDYsEKqEWMDOLrBoJEAgGpdUgpI0tJAozYM4T8fO2OPEHj9mPPewyLMJoPyre3/pfvecc+85wH+IGcTXFcdOjwBc3+XtS4qiSJvrsKK4ON9/mI1rTduXMW3w9w9760yHX5v84kNt4rPpuZvvlWI33s0v31JHxn+8dAEAiAD+FyjthqmqKr786I3WZ559rD+rLQXTi4twuyWULQumUYCvugqagW9ff//m+cnJlyyQyuvsdW3Vg3kd7s29XNXd3XYtMTUWrPZ7zCd6jjuK+TwVjTz0dIZjE/NlJ/HZT948cYVIfS0cDsnoi9ibHGk7vrBEpIoXnj96yc4m20mGtWKwK6bZUtnbQI66Q1Th9Un+Op8rk7csMo1Xf7jyynN9fRE7HA7J90XIDJKkPvtu/wcBu6BdMHK6OPlkh+PG978hldAwuJzG/EwcB+ur0NP9CKoDRWl5foW9rsq3AfouNBrkXRGGJWbA57efIjNXU1vrZT2epOMdLWgPNqCUnMWxFieOtNajaJaRWzMkkiVaTevdw/0XD5Oqis3HlABgYGCUACCTjHeKksFOmXlVz8DIZqElUmjv6sSZc+fRevpFXI0MwrLKBIIti7JrdmL6BAC0t4/RVsq9K2MMAHpKb/K5SpTLOmFaAlUeCUaesZCSwONx/Bm9Cp9HhmUDpVKZK4ixtKA1AsDoaHIbuKmFRU0OtriRXTNQMm245ApM/RXD3dtTfK+ump8+3WauZV0V8VQOlmXDc8CJTDon72Ssp7xBjy2lk5ZlI53OYm01h7xRREbP4/HOh8lFKPma2+yapmbo6SzyBYsYwOKKkQAADOx45YGNzfh06k7XowHkciWUbUZ8MYX4cgZerxu1gUrPr4NDmJmcZXK5qd4vS5mcJYbGU2MAgN6oQHQDqEajAgB+vh3/qau9zmyocTsLRcGmaZPfXwkjb0LXC0gnF3HwgVqs5m27JlApzSYL479P6+PMTEQkdn5sEQ6F5LhenLszoX3tdkgEYdterwfeKjeYGT6fB4eONMLhclJrc5XweCtp4u/UpwDsy729W3Xc6pTRSIQZoMGRpXeGxrQ1B9uORGK1LARDCIYEBoQAi7LZ1Fjv/GMsMfzVwMLnigJJjUb3tp4KiMsK6F6iFBue1Ptiy4Xi4cZqhyQRA7DLgm1/4ACCxx50DY3GZ24NTYWIYG4c3+qUPeMnFIIcicDuCdZ0nmyr+7ilydcTqK4EEyG1WrLm5rRvfrk5dXEkhSUFkFRA7GbsUSiErZp0H/V3hLob+86dajh7qtn90Kav3DdY9iFFgbQ50vb4/zOt/wHHdP9RO0HAEwAAAABJRU5ErkJggg==" class="rubiz-coin" style="width:22px;height:22px;vertical-align:middle"> RUGBIZ</div>
      </div>`;

  } else if (gift.type === "card") {
    modalContent.style.width = "220px";
    const player = PLAYERS.find(p => getCardKey(p) === resolveKey(gift.cardKey));
    if (player) {
      const cardEl = buildCardElement(player, null, {});
      cardEl.style.animation = "revealCard 0.4s ease forwards";
      cardEl.style.opacity = "0";
      body.appendChild(cardEl);
    } else {
      body.innerHTML = `<p style="color:#666">Une nouvelle carte a été ajoutée à ta collection !</p>`;
    }

  } else if (gift.type === "pack") {
    const pack = PACKS.find(p => p.id === gift.packId);
    const cardKeys = gift.cards || [];
    const count = cardKeys.length;

    // Largeur dynamique : max 5 cartes par ligne, chaque carte ~148px + gap
    const CARD_W = 148;
    const GAP = 12;
    const cols = Math.min(count, 5);
    const gridW = cols * CARD_W + (cols - 1) * GAP;
    const totalW = Math.min(gridW + 48, window.innerWidth * 0.94);
    modalContent.style.width = totalW + "px";

    body.innerHTML = `<div class="gift-pack-name">${pack?.name || "Un pack"} — ${count} carte${count>1?"s":""}</div>`;

    if (count > 0) {
      const grid = document.createElement("div");
      grid.className = "gift-cards-grid";
      grid.style.gridTemplateColumns = `repeat(${cols}, ${CARD_W}px)`;

      cardKeys.forEach((cardKey, index) => {
        const player = PLAYERS.find(p => getCardKey(p) === resolveKey(cardKey));
        if (player) {
          const el = buildCardElement(player, null, {});
          el.style.animation = `revealCard 0.4s ease ${index * 0.08}s forwards`;
          el.style.opacity = "0";
          grid.appendChild(el);
        }
      });
      body.appendChild(grid);
    }
  }

  document.getElementById("gift-modal").classList.remove("hidden");
}

function setupGiftModal() {
  document.getElementById("close-gift-btn").addEventListener("click", () => {
    document.getElementById("gift-modal").classList.add("hidden");
  });
}

// ---------------------------------------------------------
// PIÈCES
// ---------------------------------------------------------
function updateCoinsDisplay() {
  document.getElementById("coins-display").textContent = coins;
  // Met à jour l'état des boutons d'ouverture (assez de pièces ou non)
  document.querySelectorAll(".open-btn").forEach(btn => {
    const cost = parseInt(btn.dataset.cost, 10);
    // un pack verrouillé (déjà obtenu, déjà acheté aujourd'hui...) reste désactivé même si les RUGBIZ suffisent
    btn.disabled = btn.dataset.locked === "1" || coins < cost;
  });
}

// ---------------------------------------------------------
// ONGLETS
// ---------------------------------------------------------
// =========================================================
// ONGLET STATS > STATS ALBUM : cartes obtenues / total, avec pourcentage, par rareté, club, nationalité et poste
// ===== STATS ALBUM : DEBUT =====
const STAT_NAT_NAMES = { ROU: "Roumanie", JAP: "Japon", CIV: "Côte d'Ivoire" };        // pays absents de la liste d'Admin
const STAT_RARITY_COLORS = { commune: "#9e9e9e", rare: "#05DF72", epique: "#b44bd6", international: "#3b82f6", legendaire: "#ffd700" };
let statsSub = "album";
let statsAlbumSort = "pct-desc";

// « 12 / 48 » -> « 25 % » (une décimale au besoin ; « 100 % » seulement si tout est obtenu)
function pctText(n, t) {
  if (!t) return "0 %";
  let r = Math.round((n / t) * 1000) / 10;
  if (n < t && r >= 100) r = 99.9;
  return String(r).replace(".", ",") + " %";
}

// Compte, pour chaque catégorie, les cartes obtenues et le total (mêmes règles que « Mon Club » et l'Album)
function computeAlbumStats() {
  const owned = p => getEntry(getCardKey(p)).count > 0;
  const groups = { rarity: {}, club: {}, nat: {} };
  const bump = (g, k, p) => { const o = g[k] || (g[k] = { owned: 0, total: 0 }); o.total++; if (owned(p)) o.owned++; };
  let totalOwned = 0;
  PLAYERS.forEach(p => {
    bump(groups.rarity, p.rarity, p);
    bump(groups.club, p.team, p);
    bump(groups.nat, canonNat(p.nat) || "?", p);
    if (owned(p)) totalOwned++;
  });
  let copies = 0, doubles = 0;
  new Set(PLAYERS.map(getCardKey)).forEach(k => { const c = getEntry(k).count; if (c > 0) { copies += c; doubles += c - 1; } });
  return { groups, totalOwned, total: PLAYERS.length, copies, doubles };
}

function statRowHtml(labelHtml, o, color) {
  const pct = o.total ? (o.owned / o.total) * 100 : 0;
  return `<div class="stat-row${o.total && o.owned === o.total ? " complete" : ""}">
    <div class="stat-row-top"><span class="stat-label">${labelHtml}</span>
      <span class="stat-figures"><strong>${o.owned}</strong> / ${o.total} <span class="stat-pct">${pctText(o.owned, o.total)}</span></span></div>
    <div class="stat-bar"><span style="width:${pct}%;background:${color}"></span></div></div>`;
}

function renderStatsAlbum() {
  const box = document.getElementById("stats-album-container");
  if (!box) return;
  const st = computeAlbumStats();
  const sortRows = rows => rows.sort((a, b) => {
    const pa = a.o.total ? a.o.owned / a.o.total : 0, pb = b.o.total ? b.o.owned / b.o.total : 0;
    switch (statsAlbumSort) {
      case "pct-asc": return pa - pb || a.label.localeCompare(b.label);
      case "name": return a.label.localeCompare(b.label);
      case "owned-desc": return b.o.owned - a.o.owned || a.label.localeCompare(b.label);
      case "total-desc": return b.o.total - a.o.total || a.label.localeCompare(b.label);
      default: return pb - pa || b.o.total - a.o.total || a.label.localeCompare(b.label);   // pourcentage décroissant
    }
  });

  const rarityRows = Object.keys(RARITIES).filter(r => st.groups.rarity[r]).map(r =>
    statRowHtml(`<span class="stat-dot" style="background:${STAT_RARITY_COLORS[r] || RARITIES[r].color}"></span>${escapeHtml(RARITIES[r].label)}`, st.groups.rarity[r], STAT_RARITY_COLORS[r] || RARITIES[r].color)).join("");
  const clubRows = sortRows(Object.entries(st.groups.club).map(([k, o]) => ({ label: TEAMS[k] ? TEAMS[k].name : k, o, color: TEAMS[k] ? TEAMS[k].color : "#888" })))
    .map(r => statRowHtml(`<span class="stat-dot" style="background:${r.color}"></span>${escapeHtml(r.label)}`, r.o, r.color)).join("");
  const natRows = sortRows(Object.entries(st.groups.nat).map(([k, o]) => ({ key: k, label: NATIONALITIES[k] || STAT_NAT_NAMES[k] || k, o })))
    .map(r => statRowHtml(`${getFlagEmoji(r.key)} ${escapeHtml(r.label)}`, r.o, "#05DF72")).join("");

  box.innerHTML = `
    <div class="stats-kpis">
      <div class="stats-kpi"><div class="stats-kpi-label">Cartes obtenues</div>
        <div class="stats-kpi-value"><strong>${st.totalOwned}</strong> / ${st.total}</div><div class="stats-kpi-pct">${pctText(st.totalOwned, st.total)}</div></div>
      <div class="stats-kpi"><div class="stats-kpi-label">Exemplaires possédés</div>
        <div class="stats-kpi-value"><strong>${st.copies}</strong></div><div class="stats-kpi-pct">dont ${st.doubles} en doublon</div></div>
    </div>
    <div class="stats-album-grid">
      <section class="stats-section"><h3>💎 Par rareté</h3>${rarityRows}</section>
      <section class="stats-section"><h3>🏟️ Par club</h3>${clubRows}</section>
      <section class="stats-section"><h3>🌍 Par nationalité</h3>${natRows}</section>
    </div>`;
  const sel = document.getElementById("stats-sort-select");
  if (sel) sel.value = statsAlbumSort;
}

function renderStats() {
  document.querySelectorAll(".stats-subtab").forEach(b => b.classList.toggle("active", b.dataset.sub === statsSub));
  const album = document.getElementById("stats-album-view"), team = document.getElementById("stats-team-view");
  if (album) album.classList.toggle("hidden", statsSub !== "album");
  if (team) team.classList.toggle("hidden", statsSub !== "team");
  if (statsSub === "album") renderStatsAlbum();
  else { renderPlayerStatsTable(); renderVersusStatsTable(); }   // tableaux des joueurs : matchs classiques et Match Versus
}

function setupStatsTab() {
  const sel = document.getElementById("stats-sort-select");
  if (sel) sel.addEventListener("change", () => { statsAlbumSort = sel.value; renderStatsAlbum(); });
  document.querySelectorAll(".stats-subtab").forEach(b => b.addEventListener("click", () => { statsSub = b.dataset.sub; renderStats(); }));
}
// ===== STATS ALBUM : FIN =====

function setupTabs() {
  document.querySelectorAll(".nav-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
      if (btn.dataset.tab === "collection") { updateSecondaryFilters("collection"); renderCollection(); }
      if (btn.dataset.tab === "album") { updateSecondaryFilters("album"); renderAlbum(); }
      if (btn.dataset.tab === "equipe") renderEquipe();
      if (btn.dataset.tab === "match") renderMatchTab();
      if (btn.dataset.tab === "stats") renderStats();
      if (btn.dataset.tab !== "match") versusStopLobby();
      if (btn.dataset.tab === "admin" && isAdmin()) renderAdmin();
    });
  });

  // Mon Club
  document.getElementById("sort-select").addEventListener("change", () => {
    updateSecondaryFilters("collection");
    renderCollection();
  });
  document.getElementById("position-filter-select").addEventListener("change", renderCollection);
  document.getElementById("club-filter-select").addEventListener("change", () => {
    updatePosteFilterForClub("collection");
    renderCollection();
  });
  document.getElementById("poste-filter-select").addEventListener("change", renderCollection);
  document.getElementById("rarity-filter-select").addEventListener("change", renderCollection);
  document.getElementById("note-order-select").addEventListener("change", renderCollection);

  // Barre de recherche Mon Club
  const searchInput = document.getElementById("collection-search");
  const searchClear = document.getElementById("collection-search-clear");
  searchInput.addEventListener("input", () => {
    searchClear.classList.toggle("hidden", searchInput.value === "");
    renderCollection();
  });
  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    searchClear.classList.add("hidden");
    renderCollection();
    searchInput.focus();
  });

  // Album
  document.getElementById("album-sort-select").addEventListener("change", () => {
    updateSecondaryFilters("album");
    renderAlbum();
  });
  document.getElementById("album-position-filter-select").addEventListener("change", renderAlbum);
  document.getElementById("album-club-filter-select").addEventListener("change", () => {
    updatePosteFilterForClub("album");
    renderAlbum();
  });
  document.getElementById("album-poste-filter-select").addEventListener("change", renderAlbum);
  document.getElementById("album-rarity-filter-select").addEventListener("change", renderAlbum);
  document.getElementById("album-note-order-select").addEventListener("change", renderAlbum);

  // Barre de recherche Album
  const albumSearch = document.getElementById("album-search");
  const albumClear = document.getElementById("album-search-clear");
  albumSearch.addEventListener("input", () => {
    albumClear.classList.toggle("hidden", albumSearch.value === "");
    renderAlbum();
  });
  albumClear.addEventListener("click", () => {
    albumSearch.value = "";
    albumClear.classList.add("hidden");
    renderAlbum();
    albumSearch.focus();
  });
}

const POSITION_ORDER = [
  "Pilier", "Talonneur", "Deuxième ligne", "Troisième ligne",
  "Demi de mêlée", "Demi d'ouverture", "Centre", "Ailier", "Arrière"
];

function updateSecondaryFilters(tab) {
  const isAlbum = tab === "album";
  const sortMode = document.getElementById(isAlbum ? "album-sort-select" : "sort-select").value;

  // Sélecteurs
  const posSelect     = document.getElementById(isAlbum ? "album-position-filter-select" : "position-filter-select");
  const clubSelect    = document.getElementById(isAlbum ? "album-club-filter-select" : "club-filter-select");
  const posteSelect   = document.getElementById(isAlbum ? "album-poste-filter-select" : "poste-filter-select");
  const raritySelect  = document.getElementById(isAlbum ? "album-rarity-filter-select" : "rarity-filter-select");
  const noteOrderSelect = document.getElementById(isAlbum ? "album-note-order-select" : "note-order-select");

  // Tout masquer par défaut
  posSelect.classList.add("hidden");
  clubSelect.classList.add("hidden");
  posteSelect.classList.add("hidden");
  raritySelect.classList.add("hidden");
  noteOrderSelect.classList.add("hidden");

  if (sortMode === "rarity") {
    // Filtre rareté — dans l'ordre décroissant (Légende → Commune)
    const rarityOrder = ["legendaire", "international", "epique", "rare", "commune"];
    const pool = isAlbum ? PLAYERS : PLAYERS.filter(p => getEntry(getCardKey(p)).count > 0);
    const presentRarities = new Set(pool.map(p => p.rarity));
    const sorted = rarityOrder.filter(r => presentRarities.has(r));
    raritySelect.innerHTML = `<option value="all">Toutes les raretés</option>` +
      sorted.map(r => `<option value="${r}">${RARITIES[r]?.label || r}</option>`).join("");
    raritySelect.classList.remove("hidden");

  } else if (sortMode === "position") {
    // Filtre poste unique (mode poste)
    const allPositions = new Set();
    const pool = isAlbum ? PLAYERS : PLAYERS.filter(p => getEntry(getCardKey(p)).count > 0);
    pool.forEach(p => (p.positions||[]).forEach(pos => allPositions.add(pos)));
    const sorted = Array.from(allPositions).sort((a,b) => {
      const ia = POSITION_ORDER.indexOf(a), ib = POSITION_ORDER.indexOf(b);
      return (ia===-1?99:ia) - (ib===-1?99:ib);
    });
    posSelect.innerHTML = `<option value="all">Tous les postes</option>` +
      sorted.map(p => `<option value="${p}">${p}</option>`).join("");
    posSelect.classList.remove("hidden");

  } else if (sortMode === "club") {
    // Filtre club + filtre poste secondaire
    const pool = isAlbum ? PLAYERS : PLAYERS.filter(p => getEntry(getCardKey(p)).count > 0);
    const clubs = [...new Set(pool.map(p => p.team))].sort((a,b) =>
      (TEAMS[a]?.name||a).localeCompare(TEAMS[b]?.name||b));
    clubSelect.innerHTML = `<option value="all">Tous les clubs</option>` +
      clubs.map(t => `<option value="${t}">${TEAMS[t]?.name||t}</option>`).join("");
    clubSelect.classList.remove("hidden");
    // Filtre poste visible quand un club est sélectionné
    if (clubSelect.value !== "all") {
      updatePosteFilterForClub(tab);
    }

  } else if (sortMode === "note") {
    // Sous-filtre ordre croissant/décroissant
    noteOrderSelect.classList.remove("hidden");
  }
}

function updatePosteFilterForClub(tab) {
  const isAlbum = tab === "album";
  const clubSelect  = document.getElementById(isAlbum ? "album-club-filter-select" : "club-filter-select");
  const posteSelect = document.getElementById(isAlbum ? "album-poste-filter-select" : "poste-filter-select");
  const clubVal = clubSelect.value;

  if (clubVal === "all") {
    posteSelect.classList.add("hidden");
    return;
  }

  // Joueurs du club sélectionné
  const pool = isAlbum ? PLAYERS : PLAYERS.filter(p => getEntry(getCardKey(p)).count > 0);
  const postes = new Set();
  pool.filter(p => p.team === clubVal).forEach(p => (p.positions||[]).forEach(pos => postes.add(pos)));
  const sorted = Array.from(postes).sort((a,b) => {
    const ia = POSITION_ORDER.indexOf(a), ib = POSITION_ORDER.indexOf(b);
    return (ia===-1?99:ia) - (ib===-1?99:ib);
  });
  posteSelect.innerHTML = `<option value="all">Tous les postes</option>` +
    sorted.map(p => `<option value="${p}">${p}</option>`).join("");
  posteSelect.classList.remove("hidden");
}

// (Ancienne fonction updatePositionFilterVisibility supprimée — remplacée par updateSecondaryFilters)

// ---------------------------------------------------------
// AFFICHAGE DES PACKS
// ---------------------------------------------------------
// ---------------------------------------------------------
// PACK CLUB (pack du jour : un seul club, sans légendes, achetable 1 fois par jour)
// ===== PACK CLUB : DEBUT =====
// Pour modifier le prix, le nombre de cartes ou les chances : changer l'objet CLUB_PACK ci-dessous.
// ---------------------------------------------------------
const CLUB_PACK_MIN_PLAYERS = 10; // un club doit avoir au moins 10 joueurs (hors légendes) pour être tiré
const CLUB_PACK = {
  id: "club",
  name: "Pack Club",
  description: "5 cartes du club du jour — sans légendes",
  cardsCount: 5,
  cost: 300,
  clubDaily: true,
  // mêmes chances que le Pack Pro D2
  weightModifier: { commune: 0.4, rare: 1.5, epique: 1.8, international: 1.5, legendaire: 0 }
};

// Ajouté à la liste des packs, juste après le Pack Pro D2 (par prix croissant)
if (!PACKS.some(p => p.id === CLUB_PACK.id)) {
  const afterIdx = PACKS.findIndex(p => p.id === "premium");
  PACKS.splice(afterIdx >= 0 ? afterIdx + 1 : PACKS.length, 0, { ...CLUB_PACK });
}

// Clubs pouvant alimenter le pack (dans l'ordre de TEAMS)
function getClubPackCandidates() {
  const counts = {};
  PLAYERS.forEach(p => {
    if (p.rarity !== "legendaire" && TEAMS[p.team]) counts[p.team] = (counts[p.team] || 0) + 1;
  });
  return Object.keys(TEAMS).filter(k => (counts[k] || 0) >= CLUB_PACK_MIN_PLAYERS);
}

// Générateur pseudo-aléatoire à graine : même graine = même suite
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clubCycleOrder(clubs, cycle) {
  const rng = mulberry32(cycle * 7919 + 104729);
  const order = [...clubs];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

// Club du jour : identique pour tous les joueurs un même jour, sans serveur.
// Les clubs défilent dans un ordre mélangé : chacun revient une fois par cycle,
// et jamais le même club deux jours de suite.
function getClubOfTheDay(dayStr = getTodayStr()) {
  const clubs = getClubPackCandidates();
  if (clubs.length === 0) return null;
  const [y, m, d] = dayStr.split("-").map(Number);
  const dayNumber = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  const n = clubs.length;
  const cycle = Math.floor(dayNumber / n);
  const order = clubCycleOrder(clubs, cycle);
  if (n >= 3 && cycle > 0) {
    const prev = clubCycleOrder(clubs, cycle - 1);
    if (order[0] === prev[n - 1]) [order[0], order[1]] = [order[1], order[0]];
  }
  return order[((dayNumber % n) + n) % n];
}

// Jour de référence (UTC, comme les packs quotidiens) décalé de n jours
function clubPackDayStr(offsetDays) {
  const [y, m, d] = getTodayStr().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
}

// Carte Admin : club actuel du Pack Club, prochain club, heure du changement et calendrier des jours suivants
function adminClubPackCardHtml() {
  const club = k => (k && TEAMS[k]) ? `<span class="clubpack-dot" style="background:${TEAMS[k].color}"></span><strong>${escapeHtml(TEAMS[k].name)}</strong>` : "<strong>—</strong>";
  const today = getClubOfTheDay(clubPackDayStr(0));
  if (!today) return `<div class="admin-card"><h3>🏟️ Pack Club</h3><p class="clubpack-note">Aucun club n'a assez de joueurs (${CLUB_PACK_MIN_PLAYERS} minimum, légendes exclues) pour alimenter le pack.</p></div>`;
  const resetAt = Date.now() + msUntilNextDailyReset();
  const hhmm = ms => new Date(ms).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const upcoming = [2, 3, 4, 5, 6].map(i => {
    const t = resetAt + (i - 1) * 86400000;
    const raw = new Date(t).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" });
    const label = raw.charAt(0).toUpperCase() + raw.slice(1);
    return `<div class="clubpack-row"><span class="clubpack-day">${escapeHtml(label)}</span>${club(getClubOfTheDay(clubPackDayStr(i)))}</div>`;
  }).join("");
  return `
    <div class="admin-card" id="admin-clubpack-card">
      <h3>🏟️ Pack Club</h3>
      <div class="clubpack-next">
        <div class="clubpack-next-label">Prochain club</div>
        <div class="clubpack-next-name">${club(getClubOfTheDay(clubPackDayStr(1)))}</div>
        <div class="clubpack-next-when">dans <strong id="admin-clubpack-countdown">—</strong> (à ${hhmm(resetAt)}, heure de ton appareil)</div>
      </div>
      <div class="clubpack-row clubpack-now"><span class="clubpack-day">En vente maintenant</span>${club(today)}</div>
      <div class="clubpack-sub">Les jours suivants</div>
      ${upcoming}
      <p class="clubpack-note">Calculé avec les joueurs actuels de la base : si tu ajoutes ou retires des joueurs d'un club, le calendrier peut changer.</p>
    </div>`;
}

// ---- Admin : taux de drop ----
function dropEditablePacks() {
  return ["standard", "premium", "club", "legendaire", "international", "coup_envoi"].map(id => {
    const pk = PACKS.find(p => p.id === id);
    if (!pk) return null;
    return { id, name: pk.name, cost: pk.cost, cardsCount: id === "coup_envoi" ? 3 : pk.cardsCount, guaranteed: pk.guaranteedRarity || null };
  }).filter(Boolean);
}

const dropFmt = n => (n >= 100 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString("fr-FR");

// « ≈ 1 pack sur N » : en moyenne, nombre de packs pour voir une carte précise de cette rareté
function dropHint(rate, total, cardsCount, nCards) {
  if (!rate || !total || !nCards) return "—";
  const perPack = cardsCount * (rate / total) / nCards;
  return perPack >= 1 ? "≈ chaque pack" : `≈ 1 pack sur ${dropFmt(1 / perPack)}`;
}

function adminDropRatesCardHtml() {
  const counts = Object.fromEntries(DROP_RARITIES.map(r => [r, PLAYERS.filter(p => p.rarity === r).length]));
  const head = DROP_RARITIES.map(r => `<th>${escapeHtml(RARITIES[r].label)}<small>${counts[r]} cartes</small></th>`).join("");
  const rows = dropEditablePacks().map(pk => {
    const rates = getPackRates(pk.id), def = DEFAULT_DROP_RATES[pk.id] || {};
    const total = DROP_RARITIES.reduce((a, r) => a + rates[r], 0);
    const modified = !!dropRatesOverride[pk.id];
    const cells = DROP_RARITIES.map(r => `<td><input type="number" class="droprate-input${modified && rates[r] !== (def[r] || 0) ? " changed" : ""}" data-pack="${pk.id}" data-rar="${r}" min="0" max="100" step="0.01" value="${rates[r]}">
      <div class="droprate-hint" data-hint="${pk.id}:${r}">${dropHint(rates[r], total, pk.cardsCount, counts[r])}</div></td>`).join("");
    return `<tr data-row="${pk.id}">
      <th class="droprate-pack">${escapeHtml(pk.name)}<small>${pk.cost ? pk.cost + " RUGBIZ" : "gratuit"} · ${pk.cardsCount} carte${pk.cardsCount > 1 ? "s" : ""}${pk.guaranteed ? " · 1 " + escapeHtml(RARITIES[pk.guaranteed].label) + " garantie" : ""}${modified ? " · <em>modifié</em>" : ""}</small></th>
      ${cells}
      <td class="droprate-total" data-total="${pk.id}"></td>
      <td><button class="admin-btn admin-btn-secondary droprate-reset" data-pack="${pk.id}" title="Remettre les valeurs par défaut de ce pack">↩️</button></td></tr>`;
  }).join("");
  return `
    <div class="admin-card admin-card-wide" id="admin-droprates-card">
      <h3>🎲 Taux de drop</h3>
      <p class="droprate-intro">Chances (en %) qu'une carte tirée dans le pack soit de chaque rareté. Si le total n'est pas 100 %, il est ramené à 100 % automatiquement. Sous chaque case : en moyenne, le nombre de packs pour voir <em>une carte précise</em> de cette rareté. Les changements s'appliquent aux joueurs à leur prochaine connexion.</p>
      <div class="droprate-scroll"><table class="droprate-table">
        <thead><tr><th>Pack</th>${head}<th>Total</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <p class="droprate-fixed">Pack XV Démarrage : composition fixe (13 Communes + 2 Rares), non concerné.</p>
      <div class="droprate-spread">
        <label for="droprate-spread">Écart de chance dans une rareté</label>
        <input type="number" id="droprate-spread" min="1" max="50" step="0.5" value="${dropSpread}">
        <span>La carte la moins bien notée d'une rareté tombe <strong id="droprate-spread-text">${dropSpread}</strong> fois plus souvent que la mieux notée. <strong>1</strong> = toutes les cartes d'une même rareté ont la même chance. Plus l'écart est grand, plus il y a de doublons et plus il est long de compléter l'album.</span>
      </div>
      <div class="droprate-actions">
        <button id="droprate-save" class="admin-btn">💾 Enregistrer les taux</button>
        <button id="droprate-reset-all" class="admin-btn admin-btn-secondary">↩️ Tout remettre par défaut</button>
        <span id="droprate-status" class="droprate-status"></span>
      </div>
    </div>`;
}

function refreshDropRow(packId) {
  const pk = dropEditablePacks().find(p => p.id === packId);
  if (!pk) return;
  const inputs = [...document.querySelectorAll(`.droprate-input[data-pack="${packId}"]`)];
  const vals = Object.fromEntries(inputs.map(i => [i.dataset.rar, Math.max(0, parseFloat(i.value) || 0)]));
  const total = DROP_RARITIES.reduce((a, r) => a + vals[r], 0);
  const def = DEFAULT_DROP_RATES[packId] || {};
  const counts = Object.fromEntries(DROP_RARITIES.map(r => [r, PLAYERS.filter(p => p.rarity === r).length]));
  inputs.forEach(i => {
    const hint = document.querySelector(`[data-hint="${packId}:${i.dataset.rar}"]`);
    if (hint) hint.textContent = dropHint(vals[i.dataset.rar], total, pk.cardsCount, counts[i.dataset.rar]);
    i.classList.toggle("changed", Math.abs(vals[i.dataset.rar] - (def[i.dataset.rar] || 0)) > 0.0001);
  });
  const cell = document.querySelector(`[data-total="${packId}"]`);
  if (cell) {
    const ok = Math.abs(total - 100) < 0.005;
    cell.textContent = `${Math.round(total * 100) / 100} %`;
    cell.classList.toggle("ok", ok);
    cell.classList.toggle("warn", !ok);
    cell.title = ok ? "" : total > 0 ? "Le total sera ramené à 100 % au moment du tirage" : "Au moins une rareté doit être supérieure à 0";
  }
}

function bindDropRatesEvents() {
  const card = document.getElementById("admin-droprates-card");
  if (!card) return;
  dropEditablePacks().forEach(pk => refreshDropRow(pk.id));
  card.querySelectorAll(".droprate-input").forEach(i => i.addEventListener("input", () => refreshDropRow(i.dataset.pack)));
  const spread = document.getElementById("droprate-spread");
  spread.addEventListener("input", () => { document.getElementById("droprate-spread-text").textContent = parseFloat(spread.value) || 1; });
  card.querySelectorAll(".droprate-reset").forEach(b => b.addEventListener("click", () => {
    const def = DEFAULT_DROP_RATES[b.dataset.pack] || {};
    card.querySelectorAll(`.droprate-input[data-pack="${b.dataset.pack}"]`).forEach(i => { i.value = def[i.dataset.rar] || 0; });
    refreshDropRow(b.dataset.pack);
    document.getElementById("droprate-status").textContent = "Valeurs par défaut remises : clique sur « Enregistrer » pour les appliquer.";
  }));
  document.getElementById("droprate-reset-all").addEventListener("click", () => {
    card.querySelectorAll(".droprate-input").forEach(i => { i.value = (DEFAULT_DROP_RATES[i.dataset.pack] || {})[i.dataset.rar] || 0; });
    spread.value = DEFAULT_DROP_SPREAD;
    document.getElementById("droprate-spread-text").textContent = DEFAULT_DROP_SPREAD;
    dropEditablePacks().forEach(pk => refreshDropRow(pk.id));
    document.getElementById("droprate-status").textContent = "Tout est remis par défaut : clique sur « Enregistrer » pour l'appliquer.";
  });
  document.getElementById("droprate-save").addEventListener("click", saveDropRates);
}

async function saveDropRates() {
  const status = document.getElementById("droprate-status");
  const fail = msg => { status.textContent = "⚠️ " + msg; status.className = "droprate-status ko"; };
  const rates = {};
  document.querySelectorAll(".droprate-input").forEach(i => {
    const v = parseFloat(i.value);
    (rates[i.dataset.pack] = rates[i.dataset.pack] || {})[i.dataset.rar] = Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : 0;
  });
  for (const pk of dropEditablePacks()) {
    if (DROP_RARITIES.reduce((a, r) => a + rates[pk.id][r], 0) <= 0) return fail(`${pk.name} : au moins une rareté doit avoir un taux supérieur à 0.`);
  }
  const spread = parseFloat(document.getElementById("droprate-spread").value);
  if (!Number.isFinite(spread) || spread < 1 || spread > 50) return fail("L'écart de chance doit être compris entre 1 et 50.");
  const DEL = firebase.firestore.FieldValue.delete();
  const sameAsDefault = id => DROP_RARITIES.every(r => Math.abs(rates[id][r] - ((DEFAULT_DROP_RATES[id] || {})[r] || 0)) < 0.0001);
  const packRatesDoc = {}, newOverride = {};
  Object.keys(rates).forEach(id => { if (sameAsDefault(id)) packRatesDoc[id] = DEL; else { packRatesDoc[id] = rates[id]; newOverride[id] = rates[id]; } });
  try {
    await db.collection("playersOverrides").doc("data").set({ packRates: packRatesDoc, dropSpread: Math.abs(spread - DEFAULT_DROP_SPREAD) < 0.0001 ? DEL : spread }, { merge: true });
  } catch (e) { return fail("Enregistrement impossible : " + e.message); }
  dropRatesOverride = newOverride;
  dropSpread = spread;
  dropRangeCache = { t: 0, ranks: null };
  logAdminAction("drop_rates", `Taux de drop modifiés (${Object.keys(newOverride).length} pack(s) personnalisé(s), écart ${spread})`);
  const el = document.getElementById("admin-droprates-card");
  if (el) { el.outerHTML = adminDropRatesCardHtml(); bindDropRatesEvents(); }
  const st = document.getElementById("droprate-status");
  if (st) { st.textContent = "✅ Taux enregistrés."; st.className = "droprate-status ok"; }
}

let adminClubPackTimer = null;
function startAdminClubPackCountdown() {
  if (adminClubPackTimer) clearInterval(adminClubPackTimer);
  const tick = () => {
    const el = document.getElementById("admin-clubpack-countdown");
    if (!el) { clearInterval(adminClubPackTimer); adminClubPackTimer = null; return; }
    const ms = msUntilNextDailyReset(), p = n => String(n).padStart(2, "0");
    el.textContent = `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}`;
    if (ms < 1500) setTimeout(() => { const card = document.getElementById("admin-clubpack-card"); if (card) card.outerHTML = adminClubPackCardHtml(); startAdminClubPackCountdown(); }, 1600);   // minuit UTC passé : la carte se met à jour
  };
  tick();
  adminClubPackTimer = setInterval(tick, 1000);
}

// =========================================================
// TAUX DE DROP : chances (en %) qu'une carte tirée soit de chaque rareté, pack par pack.
// Réglables dans Admin > Taux de drop. Une fois la rareté choisie, la carte est tirée dans cette rareté en favorisant
// légèrement les cartes les moins bien notées (écart de chance réglable) : plus de doublons, et les cartes de haut
// de rareté restent plus difficiles à obtenir.
// ===== TAUX DE DROP : DEBUT =====
const DROP_RARITIES = ["commune", "rare", "epique", "international", "legendaire"];
const DEFAULT_DROP_SPREAD = 6;   // la carte la moins bien notée d'une rareté tombe 6 fois plus souvent que la mieux notée
const DEFAULT_DROP_RATES = {
  standard:      { commune: 84, rare: 13.7, epique: 2,   international: 0.3,  legendaire: 0 },     // Pack Nationale
  premium:       { commune: 62.5, rare: 30, epique: 6.5, international: 1,    legendaire: 0 },     // Pack Pro D2
  club:          { commune: 62.5, rare: 30, epique: 6.5, international: 1,    legendaire: 0 },     // Pack Club (mêmes chances que le Pro D2)
  legendaire:    { commune: 40, rare: 46.5, epique: 12,  international: 1.5,  legendaire: 0 },     // Pack TOP 14 (1 Épique garantie)
  international: { commune: 0,  rare: 0,    epique: 0,   international: 0,    legendaire: 100 },   // Pack Légende
  coup_envoi:    { commune: 78, rare: 18.5, epique: 3.3, international: 0.15, legendaire: 0.05 }   // Pack Coup d'Envoi (3 cartes gratuites par jour)
};
let dropRatesOverride = {};            // taux modifiés par l'admin (Firestore)
let dropSpread = DEFAULT_DROP_SPREAD;
let dropRangeCache = { t: 0, ranks: null };

// Taux en vigueur pour un pack : valeurs de l'admin, sinon valeurs par défaut
function getPackRates(packId) {
  const base = DEFAULT_DROP_RATES[packId], ov = dropRatesOverride[packId];
  const out = {};
  if (!base && !ov) {   // pack inconnu : on garde l'ancien calcul (poids de la rareté x modificateur du pack)
    const pk = PACKS.find(p => p.id === packId);
    DROP_RARITIES.forEach(r => { out[r] = pk && pk.weightModifier ? PLAYERS.filter(p => p.rarity === r).length * RARITIES[r].weight * (pk.weightModifier[r] ?? 1) : 0; });
    return out;
  }
  DROP_RARITIES.forEach(r => {
    const v = ov && ov[r] !== undefined ? Number(ov[r]) : Number(base ? base[r] : 0);
    out[r] = Number.isFinite(v) && v > 0 ? v : 0;
  });
  return out;
}

// Choisit une rareté selon les taux, parmi celles qui existent dans le jeu (les taux sont ramenés à 100 %)
function rollRarity(rates, allowed) {
  if (!allowed.length) return null;
  const w = allowed.map(r => rates[r] || 0), total = w.reduce((a, b) => a + b, 0);
  if (total <= 0) return allowed[0];
  let roll = Math.random() * total;
  for (let i = 0; i < allowed.length; i++) { roll -= w[i]; if (roll <= 0) return allowed[i]; }
  return allowed[allowed.length - 1];
}

// Classement des cartes dans leur rareté, de la moins bien notée (0) à la mieux notée (1)
function dropRanks() {
  const now = Date.now();
  if (dropRangeCache.ranks && now - dropRangeCache.t < 5000) return dropRangeCache.ranks;
  const ranks = new Map();
  DROP_RARITIES.forEach(r => {
    const list = PLAYERS.filter(p => p.rarity === r).sort((a, b) => getPlayerNote(a) - getPlayerNote(b) || String(a.name).localeCompare(String(b.name)));
    list.forEach((p, k) => ranks.set(p, list.length > 1 ? k / (list.length - 1) : 0));
  });
  dropRangeCache = { t: now, ranks };
  return ranks;
}

// Poids d'une carte dans sa rareté : `dropSpread` pour la moins bien notée, 1 pour la mieux notée, progressif entre les deux
function dropWeight(p) {
  const S = Math.max(1, dropSpread);
  if (S === 1) return 1;
  const r = dropRanks().get(p);
  return r === undefined ? 1 : 1 + (S - 1) * (1 - r);
}

function pickCardOfRarity(rarity, pool) {
  const list = (pool || PLAYERS).filter(p => p.rarity === rarity);
  if (!list.length) return null;
  const w = list.map(dropWeight);
  let roll = Math.random() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < list.length; i++) { roll -= w[i]; if (roll <= 0) return list[i]; }
  return list[list.length - 1];
}

function rarityListIn(pool) { return DROP_RARITIES.filter(r => pool.some(p => p.rarity === r)); }
// ===== TAUX DE DROP : FIN =====

// Tire les cartes : joueurs du club uniquement, légendes exclues, sans doublon dans le pack,
// selon les chances de rareté du pack.
function drawClubPackCards(pack, clubKey) {
  const seen = new Set();
  const remaining = PLAYERS.filter(p => {
    if (p.team !== clubKey || p.rarity === "legendaire" || !RARITIES[p.rarity]) return false;
    const key = getCardKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const rates = getPackRates(pack.id);
  const cards = [];
  for (let i = 0; i < pack.cardsCount && remaining.length > 0; i++) {
    const rarity = rollRarity(rates, rarityListIn(remaining));   // seules les raretés encore présentes dans le club comptent
    const card = pickCardOfRarity(rarity, remaining);
    cards.push(card);
    remaining.splice(remaining.indexOf(card), 1);
  }
  return cards;
}
// Achat limité à 1 par jour — la date est conservée dans Firestore (pas de contournement par rafraîchissement)
function isClubPackAvailable() {
  if (DEV_MODE) return true;
  return clubPackLast !== getTodayStr();   // même jour de référence que le Coup d'Envoi
}

function markClubPackUsed() {
  if (DEV_MODE) return;
  clubPackLast = getTodayStr();
  if (currentUser) {
    db.collection("users").doc(currentUser.uid).update({ clubPackLast })
      .catch(e => console.error("Erreur save clubPackLast:", e));
  }
}
// ===== PACK CLUB : FIN =====

// Horloge : met à jour le compte à rebours du pack et rafraîchit les packs quand le jour change
// (si l'onglet reste ouvert au moment du déblocage, le club affiché change tout seul)
let clubPackRenderedDay = null;
let clubPackTickerStarted = false;

function startClubPackTicker() {
  if (clubPackTickerStarted) return;
  clubPackTickerStarted = true;
  setInterval(() => {
    if (clubPackRenderedDay && getTodayStr() !== clubPackRenderedDay) {
      renderPacks();
      return;
    }
    const el = document.getElementById("club-pack-countdown");
    if (!el) return;
    const diff = msUntilNextDailyReset();
    const h = String(Math.floor(diff / 3600000)).padStart(2, "0");
    const m = String(Math.floor((diff % 3600000) / 60000)).padStart(2, "0");
    const s = String(Math.floor((diff % 60000) / 1000)).padStart(2, "0");
    el.textContent = `⏱ Nouveau club dans ${h}:${m}:${s}`;
  }, 1000);
}

function renderPacks() {
  const container = document.getElementById("packs-container");
  container.innerHTML = "";

  const xvUsed = !DEV_MODE && xvUsedInMemory;
  const dailyAvailable = isDailyAvailable();
  const clubAvailable = isClubPackAvailable();

  PACKS.forEach(pack => {
    const isXV = pack.id === "xv_demarrage";
    const isDaily = pack.id === "coup_envoi";
    const isClub = pack.id === "club";

    // Pack Club : club du jour (le pack n'est pas affiché si aucun club n'est éligible)
    const clubKey = isClub ? getClubOfTheDay() : null;
    if (isClub && !clubKey) return;

    // Masquer le pack XV Démarrage s'il a déjà été utilisé (hors DEV_MODE)
    if (isXV && xvUsed) return;

    const div = document.createElement("div");

    let cardClass = "pack-card";
    if (isXV) cardClass += " pack-card-xv";
    if (isDaily) cardClass += " pack-card-daily";
    if (isClub) cardClass += " pack-card-club";
    div.className = cardClass;
    if (isClub) div.style.setProperty("--club-color", TEAMS[clubKey].color);

    // Coût affiché
    let costHtml;
    if (isXV || isDaily) {
      costHtml = `<div class="pack-cost pack-cost-free">GRATUIT</div>`;
    } else {
      costHtml = `<div class="pack-cost">${pack.cost} <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAEEklEQVR4nI2US2wbVRSG/zPjR5y4jp1HRR5NSUUDOFVTREmqhqgRLHht6MJRKxAgwaYbkCqxKEKaDhJCCDYsEKqEWMDOLrBoJEAgGpdUgpI0tJAozYM4T8fO2OPEHj9mPPewyLMJoPyre3/pfvecc+85wH+IGcTXFcdOjwBc3+XtS4qiSJvrsKK4ON9/mI1rTduXMW3w9w9760yHX5v84kNt4rPpuZvvlWI33s0v31JHxn+8dAEAiAD+FyjthqmqKr786I3WZ559rD+rLQXTi4twuyWULQumUYCvugqagW9ff//m+cnJlyyQyuvsdW3Vg3kd7s29XNXd3XYtMTUWrPZ7zCd6jjuK+TwVjTz0dIZjE/NlJ/HZT948cYVIfS0cDsnoi9ibHGk7vrBEpIoXnj96yc4m20mGtWKwK6bZUtnbQI66Q1Th9Un+Op8rk7csMo1Xf7jyynN9fRE7HA7J90XIDJKkPvtu/wcBu6BdMHK6OPlkh+PG978hldAwuJzG/EwcB+ur0NP9CKoDRWl5foW9rsq3AfouNBrkXRGGJWbA57efIjNXU1vrZT2epOMdLWgPNqCUnMWxFieOtNajaJaRWzMkkiVaTevdw/0XD5Oqis3HlABgYGCUACCTjHeKksFOmXlVz8DIZqElUmjv6sSZc+fRevpFXI0MwrLKBIIti7JrdmL6BAC0t4/RVsq9K2MMAHpKb/K5SpTLOmFaAlUeCUaesZCSwONx/Bm9Cp9HhmUDpVKZK4ixtKA1AsDoaHIbuKmFRU0OtriRXTNQMm245ApM/RXD3dtTfK+ump8+3WauZV0V8VQOlmXDc8CJTDon72Ssp7xBjy2lk5ZlI53OYm01h7xRREbP4/HOh8lFKPma2+yapmbo6SzyBYsYwOKKkQAADOx45YGNzfh06k7XowHkciWUbUZ8MYX4cgZerxu1gUrPr4NDmJmcZXK5qd4vS5mcJYbGU2MAgN6oQHQDqEajAgB+vh3/qau9zmyocTsLRcGmaZPfXwkjb0LXC0gnF3HwgVqs5m27JlApzSYL479P6+PMTEQkdn5sEQ6F5LhenLszoX3tdkgEYdterwfeKjeYGT6fB4eONMLhclJrc5XweCtp4u/UpwDsy729W3Xc6pTRSIQZoMGRpXeGxrQ1B9uORGK1LARDCIYEBoQAi7LZ1Fjv/GMsMfzVwMLnigJJjUb3tp4KiMsK6F6iFBue1Ptiy4Xi4cZqhyQRA7DLgm1/4ACCxx50DY3GZ24NTYWIYG4c3+qUPeMnFIIcicDuCdZ0nmyr+7ilydcTqK4EEyG1WrLm5rRvfrk5dXEkhSUFkFRA7GbsUSiErZp0H/V3hLob+86dajh7qtn90Kav3DdY9iFFgbQ50vb4/zOt/wHHdP9RO0HAEwAAAABJRU5ErkJggg==" class="rubiz-coin" style="width:22px;height:22px;vertical-align:middle"></div>`;
    }

    // Bouton
    let btnDisabled = false;
    let btnLabel = "Ouvrir";
    let btnClass = "open-btn";
    let extraHtml = "";

    if (isXV) {
      btnClass += " open-btn-xv";
      if (xvUsed) { btnDisabled = true; btnLabel = "Déjà obtenu"; }
      else btnLabel = "🏉 Ouvrir — GRATUIT";
    } else if (isDaily) {
      btnClass += " open-btn-daily";
      if (!dailyAvailable) {
        btnDisabled = true;
        btnLabel = "Revenir demain";
        extraHtml = `<div id="daily-countdown" class="daily-countdown"></div>`;
      } else {
        btnLabel = "⚡ Ouvrir — GRATUIT";
      }
    } else if (isClub) {
      if (!clubAvailable) {
        btnDisabled = true;
        btnLabel = "Déjà acheté — à demain";
        extraHtml = `<div id="club-pack-countdown" class="daily-countdown"></div>`;
      } else {
        btnLabel = "Acheter";
      }
    }

    let icon = "📦";
    if (isXV) icon = "🏉";
    if (isDaily) icon = "⚡";
    if (isClub) icon = "🏟️";

    // Le club du jour est écrit en toutes lettres sur le pack
    const clubHtml = isClub
      ? `<div class="pack-club-name">${TEAMS[clubKey].name}</div>`
      : "";

    div.innerHTML = `
      <div class="pack-icon">${icon}</div>
      <h3>${pack.name}</h3>
      ${clubHtml}
      <p>${pack.description}</p>
      ${costHtml}
      ${extraHtml}
      <button class="${btnClass}" data-pack-id="${pack.id}" data-cost="${pack.cost}" ${btnDisabled ? 'disabled data-locked="1"' : ""}>
        ${btnLabel}
      </button>
    `;
    container.appendChild(div);
  });

  document.querySelectorAll(".open-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const packId = btn.dataset.packId;
      const cost = parseInt(btn.dataset.cost, 10);
      openPack(packId, cost);
    });
  });

  // Démarrer le compte à rebours si le daily est utilisé
  if (!dailyAvailable) startDailyCountdown();

  clubPackRenderedDay = getTodayStr();
  updateCoinsDisplay();
}

// ---------------------------------------------------------
// COMPTE À REBOURS PACK QUOTIDIEN
// ---------------------------------------------------------
let countdownInterval = null;

function startDailyCountdown() {
  if (countdownInterval) clearInterval(countdownInterval);

  function update() {
    const el = document.getElementById("daily-countdown");
    if (!el) { clearInterval(countdownInterval); return; }

    const diff = msUntilNextDailyReset();
    if (diff <= 0) {
      clearInterval(countdownInterval);
      renderPacks();
      return;
    }

    const h = Math.floor(diff / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);
    el.textContent = `⏱ Disponible dans ${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
  }

  update();
  countdownInterval = setInterval(update, 1000);
}

// ---------------------------------------------------------
// LOGIQUE D'OUVERTURE DE PACK
// ---------------------------------------------------------
function openPack(packId, cost) {
  if (coins < cost) return;

  const pack = PACKS.find(p => p.id === packId);
  if (!pack) return;

  // Pack XV Démarrage : logique spéciale
  if (pack.id === "xv_demarrage") {
    if (!DEV_MODE && xvUsedInMemory) return;
    const drawnCards = drawXVDemarrage();
    drawnCards.forEach(card => addCardToCollection(card, true));
    if (!DEV_MODE) {
      xvUsedInMemory = true;
      if (currentUser) {
        db.collection("users").doc(currentUser.uid).update({ xvUsed: true })
          .catch(e => console.error("Erreur save xvUsed:", e));
      }
    }
    saveData();
    updateCoinsDisplay();
    showOpeningModal(pack, drawnCards);
    renderPacks();
    return;
  }

  // Pack Coup d'Envoi (quotidien)
  if (pack.id === "coup_envoi") {
    if (!isDailyAvailable()) return;

    const result = drawCoupEnvoi();

    // Créditer les RUGBIZ bonus
    coins += result.bonus;
    result.cards.forEach(card => addCardToCollection(card, true)); // locked

    markDailyUsed();
    saveData();
    updateCoinsDisplay();
    showCoupEnvoiModal(pack, result);
    renderPacks();
    return;
  }

  // Pack Club : club du jour, 1 achat par jour
  if (pack.id === "club") {
    if (!isClubPackAvailable()) return;
    const clubKey = getClubOfTheDay();
    if (!clubKey) return;
    coins -= cost;
    const clubCards = drawClubPackCards(pack, clubKey);
    clubCards.forEach(card => addCardToCollection(card, false));
    markClubPackUsed();
    saveData();
    updateCoinsDisplay();
    showOpeningModal({ ...pack, name: `${pack.name} — ${TEAMS[clubKey].name}` }, clubCards);
    renderPacks();
    return;
  }

  coins -= cost;

  const drawnCards = [];
  for (let i = 0; i < pack.cardsCount; i++) {
    drawnCards.push(drawRandomCard(pack));
  }

  // Garantie de rareté minimale (si configurée)
  if (pack.guaranteedRarity) {
    const order = ["commune", "rare", "epique", "international", "legendaire"];
    const minIndex = order.indexOf(pack.guaranteedRarity);
    const hasGuarantee = drawnCards.some(
      c => order.indexOf(c.rarity) >= minIndex
    );
    if (!hasGuarantee) {
      drawnCards[drawnCards.length - 1] = drawRandomCard(pack, pack.guaranteedRarity);
    }
  }

  drawnCards.forEach(card => addCardToCollection(card, false));

  saveData();
  updateCoinsDisplay();
  showOpeningModal(pack, drawnCards);
}

// ---------------------------------------------------------
// LOGIQUE XV DÉMARRAGE
// ---------------------------------------------------------
function drawXVDemarrage() {
  // Postes des avants (pour la rare avant)
  const POSTES_AVANTS = ["Pilier", "Talonneur", "Deuxième ligne", "Troisième ligne"];
  // Postes des arrières (pour la rare arrière)
  const POSTES_ARRIERES = ["Demi de mêlée", "Demi d'ouverture", "Centre", "Ailier", "Arrière"];

  // Composition exacte du XV : [poste, rareté, nb]
  const composition = [
    { poste: "Pilier",            count: 2, rarity: "commune" },
    { poste: "Talonneur",         count: 1, rarity: "commune" },
    { poste: "Deuxième ligne",    count: 2, rarity: "commune" },
    { poste: "Troisième ligne",   count: 3, rarity: "commune" },
    { poste: "Demi de mêlée",     count: 1, rarity: "commune" },
    { poste: "Demi d'ouverture",  count: 1, rarity: "commune" },
    { poste: "Centre",            count: 2, rarity: "commune" },
    { poste: "Ailier",            count: 2, rarity: "commune" },
    { poste: "Arrière",           count: 1, rarity: "commune" }
  ];
  // Total : 2+1+2+3+1+1+2+2+1 = 15 communes de base

  const drawnCards = [];

  // Tire les 13 communes selon la composition (hors les 2 emplacements rares)
  // On va remplacer 1 commune avant + 1 commune arrière par des rares
  const positionPool = [];
  composition.forEach(slot => {
    for (let i = 0; i < slot.count; i++) {
      positionPool.push(slot.poste);
    }
  });

  // On choisit aléatoirement 1 poste avant et 1 poste arrière pour les rares
  const indicesAvants = positionPool.map((p,i)=>i).filter(i => POSTES_AVANTS.includes(positionPool[i]));
  const indicesArrieres = positionPool.map((p,i)=>i).filter(i => POSTES_ARRIERES.includes(positionPool[i]));
  const rareAvantIdx = indicesAvants[Math.floor(Math.random() * indicesAvants.length)];
  const rareArriereIdx = indicesArrieres[Math.floor(Math.random() * indicesArrieres.length)];
  const rareIndices = new Set([rareAvantIdx, rareArriereIdx]);

  positionPool.forEach((poste, idx) => {
    const rarity = rareIndices.has(idx) ? "rare" : "commune";
    const card = drawCardByPoste(poste, rarity);
    if (card) drawnCards.push(card);
  });

  return drawnCards;
}

function drawCardByPoste(poste, rarity) {
  const pool = PLAYERS.filter(p =>
    p.rarity === rarity &&
    (p.positions || []).includes(poste)
  );
  if (!pool.length) {
    // Fallback si pas de joueur rare à ce poste : commune
    const fallback = PLAYERS.filter(p =>
      p.rarity === "commune" && (p.positions || []).includes(poste)
    );
    if (!fallback.length) return null;
    return fallback[Math.floor(Math.random() * fallback.length)];
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

// ---------------------------------------------------------
// PACK COUP D'ENVOI — Tirage quotidien
// ---------------------------------------------------------
function drawCoupEnvoi() {
  // 1. Bonus RUGBIZ aléatoire entre 10 et 50
  const bonus = Math.floor(Math.random() * 41) + 10; // 10-50

  // 2. Tirage de 3 cartes selon les probabilités
  const cards = [];
  for (let i = 0; i < 3; i++) {
    cards.push(drawDailyCard());
  }

  return { bonus, cards };
}

function drawDailyCard() {
  return pickCardOfRarity(rollRarity(getPackRates("coup_envoi"), rarityListIn(PLAYERS)));
}
function showCoupEnvoiModal(pack, result) {
  document.getElementById("opening-title").textContent = `${pack.name} — Résultats`;

  const container = document.getElementById("cards-reveal");
  container.innerHTML = "";

  // Bonus RUGBIZ affiché en premier comme une "carte bonus"
  const bonusEl = document.createElement("div");
  bonusEl.className = "daily-bonus-reveal";
  bonusEl.style.animationDelay = "0s";
  bonusEl.innerHTML = `
    <div class="daily-bonus-icon">💰</div>
    <div class="daily-bonus-amount">+${result.bonus}</div>
    <div class="daily-bonus-label"><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAEEklEQVR4nI2US2wbVRSG/zPjR5y4jp1HRR5NSUUDOFVTREmqhqgRLHht6MJRKxAgwaYbkCqxKEKaDhJCCDYsEKqEWMDOLrBoJEAgGpdUgpI0tJAozYM4T8fO2OPEHj9mPPewyLMJoPyre3/pfvecc+85wH+IGcTXFcdOjwBc3+XtS4qiSJvrsKK4ON9/mI1rTduXMW3w9w9760yHX5v84kNt4rPpuZvvlWI33s0v31JHxn+8dAEAiAD+FyjthqmqKr786I3WZ559rD+rLQXTi4twuyWULQumUYCvugqagW9ff//m+cnJlyyQyuvsdW3Vg3kd7s29XNXd3XYtMTUWrPZ7zCd6jjuK+TwVjTz0dIZjE/NlJ/HZT948cYVIfS0cDsnoi9ibHGk7vrBEpIoXnj96yc4m20mGtWKwK6bZUtnbQI66Q1Th9Un+Op8rk7csMo1Xf7jyynN9fRE7HA7J90XIDJKkPvtu/wcBu6BdMHK6OPlkh+PG978hldAwuJzG/EwcB+ur0NP9CKoDRWl5foW9rsq3AfouNBrkXRGGJWbA57efIjNXU1vrZT2epOMdLWgPNqCUnMWxFieOtNajaJaRWzMkkiVaTevdw/0XD5Oqis3HlABgYGCUACCTjHeKksFOmXlVz8DIZqElUmjv6sSZc+fRevpFXI0MwrLKBIIti7JrdmL6BAC0t4/RVsq9K2MMAHpKb/K5SpTLOmFaAlUeCUaesZCSwONx/Bm9Cp9HhmUDpVKZK4ixtKA1AsDoaHIbuKmFRU0OtriRXTNQMm245ApM/RXD3dtTfK+ump8+3WauZV0V8VQOlmXDc8CJTDon72Ssp7xBjy2lk5ZlI53OYm01h7xRREbP4/HOh8lFKPma2+yapmbo6SzyBYsYwOKKkQAADOx45YGNzfh06k7XowHkciWUbUZ8MYX4cgZerxu1gUrPr4NDmJmcZXK5qd4vS5mcJYbGU2MAgN6oQHQDqEajAgB+vh3/qau9zmyocTsLRcGmaZPfXwkjb0LXC0gnF3HwgVqs5m27JlApzSYL479P6+PMTEQkdn5sEQ6F5LhenLszoX3tdkgEYdterwfeKjeYGT6fB4eONMLhclJrc5XweCtp4u/UpwDsy729W3Xc6pTRSIQZoMGRpXeGxrQ1B9uORGK1LARDCIYEBoQAi7LZ1Fjv/GMsMfzVwMLnigJJjUb3tp4KiMsK6F6iFBue1Ptiy4Xi4cZqhyQRA7DLgm1/4ACCxx50DY3GZ24NTYWIYG4c3+qUPeMnFIIcicDuCdZ0nmyr+7ilydcTqK4EEyG1WrLm5rRvfrk5dXEkhSUFkFRA7GbsUSiErZp0H/V3hLob+86dajh7qtn90Kav3DdY9iFFgbQ50vb4/zOt/wHHdP9RO0HAEwAAAABJRU5ErkJggg==" class="rubiz-coin" style="width:22px;height:22px;vertical-align:middle"> RUGBIZ</div>
  `;
  container.appendChild(bonusEl);

  // Les 3 cartes avec la même animation que showOpeningModal
  result.cards.forEach((card, index) => {
    const el = buildCardElement(card, null, { lockedCount: 1 });
    el.style.animationDelay = `${0.2 + index * 0.15}s`;
    el.style.opacity = "0";
    el.style.transform = "scale(0.7)";
    el.style.animation = `revealCard 0.5s ease ${0.2 + index * 0.15}s forwards`;
    container.appendChild(el);
  });

  document.getElementById("opening-modal").classList.remove("hidden");
}

function drawCardOfRarity(rarity) {
  return pickCardOfRarity(rarity);
}
// Tire une carte aléatoire selon les pondérations du pack
// Si "forceRarity" est fourni, on tire uniquement parmi cette rareté (ou supérieure)
function drawRandomCard(pack, forceMinRarity = null) {
  const minIdx = forceMinRarity ? DROP_RARITIES.indexOf(forceMinRarity) : 0;
  const allowed = rarityListIn(PLAYERS).filter(r => DROP_RARITIES.indexOf(r) >= minIdx);
  const rarity = rollRarity(getPackRates(pack.id), allowed);
  return rarity ? pickCardOfRarity(rarity) : PLAYERS[Math.floor(Math.random() * PLAYERS.length)];
}
// ---------------------------------------------------------
// COLLECTION
// ---------------------------------------------------------
function getCardKey(card) {
  return `${card.name}|${card.team}`;
}

// Normalise une entrée de collection vers { count, lockedCount }
function getEntry(key) {
  const raw = collection[key];
  if (!raw) return { count: 0, lockedCount: 0 };
  if (typeof raw === "number") return { count: raw, lockedCount: 0 };
  return raw;
}

// ---------------------------------------------------------
// SYSTÈME DE NOTES — Sous-statistiques pondérées par poste
// ---------------------------------------------------------

// Coefficients par poste (total = 1 par ligne)
const COEFFS_POSTES = {
  "Pilier":              { vitesse: 0.05, puissance: 0.50, defense: 0.25, passe: 0.10, technique: 0.10 },
  "Talonneur":           { vitesse: 0.10, puissance: 0.35, defense: 0.25, passe: 0.15, technique: 0.15 },
  "Deuxième ligne":      { vitesse: 0.05, puissance: 0.45, defense: 0.30, passe: 0.10, technique: 0.10 },
  "Troisième ligne":     { vitesse: 0.15, puissance: 0.30, defense: 0.35, passe: 0.10, technique: 0.10 },
  "Demi de mêlée":       { vitesse: 0.20, puissance: 0.05, defense: 0.15, passe: 0.40, technique: 0.20 },
  "Demi d'ouverture":    { vitesse: 0.20, puissance: 0.15, defense: 0.15, passe: 0.25, technique: 0.25 },
  "Centre":              { vitesse: 0.20, puissance: 0.15, defense: 0.15, passe: 0.25, technique: 0.25 },
  "Ailier":              { vitesse: 0.45, puissance: 0.10, defense: 0.15, passe: 0.10, technique: 0.20 },
  "Arrière":             { vitesse: 0.45, puissance: 0.10, defense: 0.15, passe: 0.10, technique: 0.20 }
};

const STAT_KEYS = ["vitesse", "puissance", "defense", "passe", "technique"];

// Cache des sous-notes modifiées par l'admin (chargé depuis Firestore via loadPlayersOverrides)
// Format : { "name|team": { vitesse, puissance, defense, passe, technique } }
let statsOverrides = {};
// Cache des notes générales forcées manuellement (prioritaire sur le calcul auto)
let noteOverrides = {}; // { "name|team": note }

// Génère des sous-stats déterministes (même valeurs à chaque fois pour un joueur donné)
// Spread constant et généreux pour garantir de vrais points forts/faibles même chez
// les hautes raretés — la note générale est ensuite recadrée dans la fourchette de la
// rareté pour éviter tout chevauchement entre paliers (voir calculerNoteGenerale).
function generateBaseStats(player) {
  const rarity = RARITIES[player.rarity];
  const noteMin = rarity?.noteMin ?? 40;
  const noteMax = rarity?.noteMax ?? 64;
  const center = (noteMin + noteMax) / 2;
  const spread = 14; // dispersion individuelle constante entre les sous-stats

  const str = player.name + player.team;
  const stats = {};
  STAT_KEYS.forEach((stat, idx) => {
    let hash = 0;
    const seed = str + stat + idx;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash * 31 + seed.charCodeAt(i)) & 0xffff;
    }
    const offset = (hash % (spread * 2)) - spread; // -spread à +spread
    const val = Math.round(center + offset);
    stats[stat] = Math.max(20, Math.min(99, val));
  });
  return stats;
}

// Retourne les 5 sous-stats d'un joueur (priorité : overrides admin > data.js > généré)
function getPlayerStats(player) {
  if (player._snap && player.stats) return player.stats;
  const key = `${player.name}|${player.team}`;
  const base = generateBaseStats(player);
  if (statsOverrides[key]) return { ...base, ...statsOverrides[key] };
  if (player.stats) return { ...base, ...player.stats };
  return base;
}

// Calcule la note générale à partir des sous-stats et du poste principal
function calculerNoteGenerale(player, stats) {
  const postePrincipal = Array.isArray(player.positions) ? player.positions[0] : player.positions;
  const poids = COEFFS_POSTES[postePrincipal];

  let noteCalculee;
  if (!poids) {
    // Poste inconnu → moyenne simple des sous-stats
    const vals = STAT_KEYS.map(k => stats[k] || 0);
    noteCalculee = vals.reduce((a,b) => a+b, 0) / vals.length;
  } else {
    noteCalculee =
      (stats.vitesse   * poids.vitesse) +
      (stats.puissance * poids.puissance) +
      (stats.defense   * poids.defense) +
      (stats.passe     * poids.passe) +
      (stats.technique * poids.technique);
  }

  // Note générale purement issue du calcul pondéré des sous-stats,
  // sans plafond/plancher lié à la rareté de la carte.
  return Math.round(noteCalculee);
}

// Bonus de note générale du capitaine, à chaque match (le joueur concerné est marqué `_captain` le temps du match)
const CAPTAIN_BONUS = 3;

function getPlayerNote(player) {
  if (player._snap) return player.note;   // copie d'un joueur (Match Versus) : la note enregistrée (bonus compris) fait foi
  return getPlayerBaseNote(player) + (player._captain ? CAPTAIN_BONUS : 0);
}

// Note du joueur sans bonus de capitaine
function getPlayerBaseNote(player) {
  const key = `${player.name}|${player.team}`;
  // Priorité 1 : note générale forcée par l'admin (Firestore)
  if (noteOverrides[key] !== undefined) return noteOverrides[key];
  // Priorité 2 : note codée en dur dans data.js
  if (player.note !== undefined) return player.note;
  // Priorité 3 : calcul à partir des sous-stats
  const stats = getPlayerStats(player);
  return calculerNoteGenerale(player, stats);
}

// Retourne le label correspondant à une note
function getNoteLabel(note) {
  if (note >= 97) return "Légende";
  if (note >= 94) return "Meilleur Top 14";
  if (note >= 90) return "Star";
  if (note >= 85) return "Excellent";
  if (note >= 80) return "Très bon";
  if (note >= 75) return "Bon titulaire";
  if (note >= 70) return "Rotation";
  if (note >= 65) return "Remplaçant";
  return "Espoir";
}

function getNoteColor(note) {
  return "linear-gradient(135deg, #ffd700 0%, #b8860b 100%)";
}

function addCardToCollection(card, locked = false) {
  const key = getCardKey(card);
  const entry = getEntry(key);
  const isNew = entry.count === 0;
  entry.count += 1;
  if (locked) entry.lockedCount = (entry.lockedCount || 0) + 1;
  // Stocker la date de première acquisition
  if (isNew) entry.obtainedAt = Date.now();
  collection[key] = entry;
}

function renderCollection() {
  const container = document.getElementById("collection-container");
  container.innerHTML = "";

  const totalPlayers = PLAYERS.length;
  const ownedPlayers0 = PLAYERS.filter(p => getEntry(getCardKey(p)).count > 0);
  const totalOwned = ownedPlayers0.length;

  document.getElementById("collection-stats").textContent =
    `${totalOwned} / ${totalPlayers} joueurs débloqués`;

  if (totalOwned === 0) {
    container.innerHTML = `<div class="empty-card">Aucune carte pour le moment.<br>Ouvre un pack pour commencer !</div>`;
    return;
  }

  const sortMode = document.getElementById("sort-select")?.value || "rarity";
  let ownedPlayers = PLAYERS.filter(p => getEntry(getCardKey(p)).count > 0);

  // Filtre par recherche textuelle
  const searchQuery = (document.getElementById("collection-search")?.value || "").trim().toLowerCase();
  if (searchQuery) {
    ownedPlayers = ownedPlayers.filter(p =>
      p.name.toLowerCase().includes(searchQuery)
    );
    if (ownedPlayers.length === 0) {
      container.innerHTML = `<div class="empty-card">Aucun joueur trouvé pour "<strong>${searchQuery}</strong>".</div>`;
      return;
    }
  }

  if (sortMode === "rarity") {
    const rarityFilter = document.getElementById("rarity-filter-select")?.value || "all";
    if (rarityFilter !== "all") {
      ownedPlayers = ownedPlayers.filter(p => p.rarity === rarityFilter);
      if (ownedPlayers.length === 0) {
        container.innerHTML = `<div class="empty-card">Aucune carte de cette rareté dans ton effectif.</div>`;
        return;
      }
    }
  } else if (sortMode === "position") {
    const posFilter = document.getElementById("position-filter-select")?.value || "all";
    if (posFilter !== "all") {
      ownedPlayers = ownedPlayers.filter(p => (p.positions || []).includes(posFilter));
    }
  } else if (sortMode === "club") {
    const clubFilter = document.getElementById("club-filter-select")?.value || "all";
    if (clubFilter !== "all") ownedPlayers = ownedPlayers.filter(p => p.team === clubFilter);
    const posteFilter = document.getElementById("poste-filter-select")?.value || "all";
    if (posteFilter !== "all") ownedPlayers = ownedPlayers.filter(p => (p.positions||[]).includes(posteFilter));
  } else if (sortMode === "quantity") {
    // Doublons : joueurs possédés en 2 exemplaires ou plus
    ownedPlayers = ownedPlayers.filter(p => getEntry(getCardKey(p)).count >= 2);
    if (ownedPlayers.length === 0) {
      container.innerHTML = `<div class="empty-card">Aucun doublon pour l'instant.<br>Les joueurs que tu possèdes en plusieurs exemplaires apparaîtront ici.</div>`;
      return;
    }
  } else if (sortMode === "recent") {
    const todayStart = new Date(); todayStart.setHours(0,0,0,0);
    ownedPlayers = ownedPlayers.filter(p => (getEntry(getCardKey(p)).obtainedAt||0) >= todayStart.getTime());
    if (ownedPlayers.length === 0) {
      container.innerHTML = `<div class="empty-card">Aucune carte obtenue aujourd'hui.<br>Ouvre un pack pour en avoir !</div>`;
      return;
    }
  }

  sortPlayers(ownedPlayers, sortMode, "collection");

  ownedPlayers.forEach(player => {
    const entry = getEntry(getCardKey(player));
    container.appendChild(buildCardElement(player, entry.count, {
      clickable: true,
      lockedCount: entry.lockedCount || 0
    }));
  });
}

// ---------------------------------------------------------
// ALBUM — Toutes les cartes du jeu
// ---------------------------------------------------------
function renderAlbum() {
  const container = document.getElementById("album-container");
  container.innerHTML = "";

  const totalPlayers = PLAYERS.length;
  const ownedCount = PLAYERS.filter(p => getEntry(getCardKey(p)).count > 0).length;
  document.getElementById("album-stats").textContent =
    `${ownedCount} / ${totalPlayers} joueurs obtenus`;

  const sortMode = document.getElementById("album-sort-select")?.value || "rarity";
  let allPlayers = [...PLAYERS];

  // Filtre par recherche textuelle
  const albumQuery = (document.getElementById("album-search")?.value || "").trim().toLowerCase();
  if (albumQuery) {
    allPlayers = allPlayers.filter(p => p.name.toLowerCase().includes(albumQuery));
    if (allPlayers.length === 0) {
      container.innerHTML = `<div class="empty-card">Aucun joueur trouvé pour "<strong>${albumQuery}</strong>".</div>`;
      return;
    }
  }

  if (sortMode === "rarity") {
    const rarityFilter = document.getElementById("album-rarity-filter-select")?.value || "all";
    if (rarityFilter !== "all") {
      allPlayers = allPlayers.filter(p => p.rarity === rarityFilter);
      if (allPlayers.length === 0) {
        container.innerHTML = `<div class="empty-card">Aucune carte de cette rareté dans le jeu.</div>`;
        return;
      }
    }
  } else if (sortMode === "position") {
    const posFilter = document.getElementById("album-position-filter-select")?.value || "all";
    if (posFilter !== "all") {
      allPlayers = allPlayers.filter(p => (p.positions||[]).includes(posFilter));
    }
  } else if (sortMode === "club") {
    const clubFilter = document.getElementById("album-club-filter-select")?.value || "all";
    if (clubFilter !== "all") {
      allPlayers = allPlayers.filter(p => p.team === clubFilter);
    }
    const posteFilter = document.getElementById("album-poste-filter-select")?.value || "all";
    if (posteFilter !== "all") {
      allPlayers = allPlayers.filter(p => (p.positions||[]).includes(posteFilter));
    }
  } else if (sortMode === "recent") {
    const todayStart = new Date(); todayStart.setHours(0,0,0,0);
    allPlayers = allPlayers.filter(p => (getEntry(getCardKey(p)).obtainedAt||0) >= todayStart.getTime());
    if (allPlayers.length === 0) {
      container.innerHTML = `<div class="empty-card">Aucune carte obtenue aujourd'hui.<br>Ouvre un pack pour en avoir !</div>`;
      return;
    }
  }

  sortPlayers(allPlayers, sortMode, "album");

  allPlayers.forEach(player => {
    const entry = getEntry(getCardKey(player));
    const owned = entry.count > 0;
    const el = buildAlbumCard(player, owned);
    container.appendChild(el);
  });
}

function buildAlbumCard(player, owned) {
  const wrapper = document.createElement("div");
  wrapper.className = "album-card-wrapper" + (owned ? "" : " album-card-missing");

  const cardEl = buildCardElement(player, null, {});
  cardEl.classList.add("album-card");
  if (!owned) cardEl.classList.add("card-not-owned");

  if (owned) {
    const badge = document.createElement("span");
    badge.className = "album-owned-badge";
    badge.textContent = "Effectif";
    cardEl.appendChild(badge);
  }

  wrapper.appendChild(cardEl);

  // Clic → aperçu sans vente
  wrapper.addEventListener("click", () => openAlbumDetail(player, owned));

  return wrapper;
}

// ---------------------------------------------------------
// VENTE DE CARTES (locked = 0 RUGBIZ, unlocked = valeur normale)
// ---------------------------------------------------------
function sellCard(key, quantity) {
  const entry = getEntry(key);
  if (entry.count <= 0) return;

  const qty = Math.max(1, Math.min(quantity, entry.count));
  const player = PLAYERS.find(p => getCardKey(p) === key);
  if (!player) return;

  // Cartes vendables normalement (non verrouillées)
  const unlocked = Math.max(0, entry.count - (entry.lockedCount || 0));
  const unlockedSold = Math.min(qty, unlocked);
  const lockedSold = qty - unlockedSold;

  // Déduire du lockedCount si on vend des cartes verrouillées
  entry.count -= qty;
  if (lockedSold > 0) {
    entry.lockedCount = Math.max(0, (entry.lockedCount || 0) - lockedSold);
  }

  if (entry.count <= 0) {
    delete collection[key];
  } else {
    collection[key] = entry;
  }

  // Cartes verrouillées = 0 RUGBIZ, non verrouillées = valeur normale
  coins += (RARITIES[player.rarity]?.sellValue || 0) * unlockedSold;

  saveData();
  updateCoinsDisplay();
  renderCollection();
}

// ---------------------------------------------------------
// TRI DE LA COLLECTION
// ---------------------------------------------------------
function sortPlayers(players, mode, tab = "collection") {
  const rarityOrder = ["legendaire", "international", "epique", "rare", "commune"];

  // Tri secondaire par poste :
  // - Album et Équipe : tous les modes sauf alpha
  // - Mon Club (collection) : uniquement le mode rareté
  const applyPosteSecondary = (tab === "album" || tab === "equipe")
    ? (mode !== "alpha" && mode !== "position")
    : (tab === "collection" && mode === "rarity");

  const posteRank = p => {
    const pos = (p.positions || [])[0] || "";
    const i = POSITION_ORDER.indexOf(pos);
    return i === -1 ? 99 : i;
  };

  switch (mode) {
    case "alpha":
      players.sort((a, b) => a.name.localeCompare(b.name));
      break;

    case "club":
      players.sort((a, b) => {
        const teamA = TEAMS[a.team]?.name || a.team;
        const teamB = TEAMS[b.team]?.name || b.team;
        return teamA.localeCompare(teamB) ||
          (applyPosteSecondary ? posteRank(a) - posteRank(b) : 0) ||
          a.name.localeCompare(b.name);
      });
      break;

    case "position":
      players.sort((a, b) =>
        posteRank(a) - posteRank(b) || a.name.localeCompare(b.name)
      );
      break;

    case "nationality":
      players.sort((a, b) =>
        canonNat(a.nat).localeCompare(canonNat(b.nat)) ||
        (applyPosteSecondary ? posteRank(a) - posteRank(b) : 0) ||
        a.name.localeCompare(b.name)
      );
      break;

    case "recent":
      players.sort((a, b) => {
        const entryA = getEntry(getCardKey(a));
        const entryB = getEntry(getCardKey(b));
        return (entryB.obtainedAt || 0) - (entryA.obtainedAt || 0) ||
          (applyPosteSecondary ? posteRank(a) - posteRank(b) : 0);
      });
      break;

    case "quantity":
      // du plus grand nombre d'exemplaires au plus petit, puis par rareté, note et nom
      players.sort((a, b) => {
        const diff = getEntry(getCardKey(b)).count - getEntry(getCardKey(a)).count;
        return diff || (RARITY_RANK[b.rarity] || 0) - (RARITY_RANK[a.rarity] || 0) || getPlayerNote(b) - getPlayerNote(a) || a.name.localeCompare(b.name);
      });
      break;

    case "note": {
      const orderSelectId = tab === "album" ? "album-note-order-select" : "note-order-select";
      const order = document.getElementById(orderSelectId)?.value || "desc";
      players.sort((a, b) => {
        const diff = getPlayerNote(b) - getPlayerNote(a); // décroissant par défaut
        return (order === "asc" ? -diff : diff) || a.name.localeCompare(b.name);
      });
      break;
    }

    case "rarity":
    default:
      players.sort((a, b) =>
        rarityOrder.indexOf(a.rarity) - rarityOrder.indexOf(b.rarity) ||
        (applyPosteSecondary ? posteRank(a) - posteRank(b) : 0) ||
        a.name.localeCompare(b.name)
      );
      break;
  }
}

// ---------------------------------------------------------
// DRAPEAUX
// ---------------------------------------------------------

// Liste des nationalités disponibles dans le jeu (code 3 lettres -> nom FR)
// Utilisée pour la liste déroulante de sélection dans le panneau Admin.
// Codes qui désignent le même pays : regroupés partout (statistiques, tri par nationalité, drapeaux)
const NAT_CODE_ALIASES = { RSA: "AFS", COD: "RDC", CAM: "CMR", TON: "TGA", ZWE: "ZIM", GAL: "PDG" };
function canonNat(code) {
  const c = String(code || "").toUpperCase().trim();
  return NAT_CODE_ALIASES[c] || c;
}

const NATIONALITIES = {
  FRA: "France", ANG: "Angleterre", ECO: "Écosse", IRL: "Irlande",
  ITA: "Italie", ESP: "Espagne", ALL: "Allemagne", POR: "Portugal",
  GEO: "Géorgie", RUS: "Russie", MDA: "Moldavie", BEL: "Belgique",
  POL: "Pologne",
  NZL: "Nouvelle-Zélande", AUS: "Australie", FIJ: "Fidji", TGA: "Tonga",
  SAM: "Samoa", ARG: "Argentine", CHI: "Chili", URU: "Uruguay",
  AFS: "Afrique du Sud", ZIM: "Zimbabwe", KEN: "Kenya", CMR: "Cameroun",
  SEN: "Sénégal", COD: "RD Congo", RDC: "RD Congo", NAM: "Namibie",
  PDG: "Pays de Galles", USA: "États-Unis", CAN: "Canada"
};

/**
 * Retourne un <img> de drapeau via flagcdn.com (codes ISO 2 lettres)
 * Fiable sur tous les navigateurs/OS y compris Windows
 */
function getFlagEmoji(natCode) {
  if (!natCode) return "";

  // Correspondance code rugby 3 lettres → code ISO 2 lettres pour flagcdn.com
  const iso2 = {
    "FRA": "fr", "ITA": "it", "ANG": "gb-eng", "ECO": "gb-sct",
    "GAL": "gb-wls", "PDG": "gb-wls", "IRL": "ie", "ESP": "es",
    "POR": "pt", "ALL": "de", "MDA": "md", "ROU": "ro",
    "GEO": "ge", "RUS": "ru", "BEL": "be",
    "AFS": "za", "NZL": "nz", "AUS": "au", "ARG": "ar",
    "CHI": "cl", "URU": "uy", "USA": "us", "CAN": "ca",
    "SAM": "ws", "TGA": "to", "TON": "to", "FIJ": "fj", "JAP": "jp",
    "SEN": "sn", "CIV": "ci", "ZWE": "zw", "ZIM": "zw",
    "KEN": "ke", "CMR": "cm", "CAM": "cm", "COD": "cd", "RDC": "cd", "NAM": "na",
    "POL": "pl", "RSA": "za"
  };

  const clean = natCode.toUpperCase().trim();
  const code = iso2[clean];
  if (!code) return `<span class="nat-flag-fallback">🏳</span>`;

  return `<img class="nat-flag-img" src="https://flagcdn.com/20x15/${code}.png" alt="${clean}" loading="lazy">`;
}

/**
 * Retourne l'abréviation affichée pour un code pays
 */
function getNatLabel(natCode) {
  const names = {
    FRA: "FRA", ITA: "ITA", ANG: "ENG", ECO: "SCO",
    GAL: "WAL", PDG: "WAL", IRL: "IRL", ESP: "ESP", POR: "POR",
    ALL: "ALL", MDA: "MDA", ROU: "ROU", GEO: "GEO",
    RUS: "RUS", BEL: "BEL",
    AFS: "RSA", NZL: "NZL", AUS: "AUS", ARG: "ARG",
    CHI: "CHI", URU: "URU", USA: "USA", CAN: "CAN",
    SAM: "SAM", TGA: "TGA", TON: "TGA", FIJ: "FIJ", JAP: "JPN",
    SEN: "SEN", CIV: "CIV", ZWE: "ZIM", ZIM: "ZIM",
    KEN: "KEN", CMR: "CMR", CAM: "CMR", COD: "COD", NAM: "NAM",
    POL: "POL"
  };
  const clean = (natCode || "").toUpperCase().trim();
  return names[clean] || clean;
}

// ---------------------------------------------------------
// CRÉATION D'UN ÉLÉMENT "CARTE"
// ---------------------------------------------------------
// ---------------------------------------------------------
// PHOTOS ET RAPPEL DU CLUB SUR LES CARTES
// ---------------------------------------------------------
// Photos des joueurs : { "nom|club": url }. Source : panneau Admin (à venir) ou champ « photo » dans data.js.
// Sans photo, la carte affiche les initiales du joueur sur le fond de sa rareté.
let photoOverrides = {};

// Clé d'une photo : nom du joueur sans accents ni ponctuation, en minuscules (ex. « Ainu'u » -> « ainu u »)
function photoKey(name) {
  return String(name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Ordre de priorité : photo envoyée depuis l'Admin, champ « photo » de data.js, puis dossier photos/ (liste dans photos.js).
// La photo suit le joueur, même s'il change de club.
function getPlayerPhoto(player) {
  const key = getCardKey(player);
  if (photoOverrides[key]) return photoOverrides[key];
  if (player.photo) return player.photo;
  if (typeof PLAYER_PHOTOS !== "undefined") {
    const direct = PLAYER_PHOTOS[photoKey(player.name)];
    if (direct) return direct;
    // nom corrigé par l'admin : on retrouve la photo rangée sous l'ancien nom
    for (const oldName of renameSources[key] || []) {
      const p = PLAYER_PHOTOS[photoKey(oldName)];
      if (p) return p;
    }
  }
  return null;
}

// Ressemblance entre deux noms (0 à 1) : sert à repérer une faute de frappe dans un nom de joueur
function nameSimilarity(a, b) {
  const grams = t => { const g = new Map(); for (let i = 0; i < t.length - 1; i++) { const x = t.slice(i, i + 2); g.set(x, (g.get(x) || 0) + 1); } return g; };
  const ga = grams(a), gb = grams(b);
  let inter = 0;
  ga.forEach((n, k) => { inter += Math.min(n, gb.get(k) || 0); });
  return (2 * inter) / Math.max(1, (a.length - 1) + (b.length - 1));
}

// Diagnostic des photos (Admin) : photos.js à jour ? dossier photos/ en place ? chaque joueur ajouté a-t-il sa photo ?
async function runPhotoDiagnostic(out) {
  if (!out) return;
  out.innerHTML = `<div class="photo-diag-line">Analyse en cours…</div>`;
  const manifest = typeof PLAYER_PHOTOS !== "undefined" ? PLAYER_PHOTOS : {};
  const urls = Object.values(manifest);
  const loads = url => new Promise(resolve => {
    const img = new Image();
    const t = setTimeout(() => resolve(false), 8000);
    img.onload = () => { clearTimeout(t); resolve(true); };
    img.onerror = () => { clearTimeout(t); resolve(false); };
    img.src = url + (String(url).includes("?") ? "&" : "?") + "diag=" + Date.now();   // contourne le cache
  });
  const line = (ok, html) => `<div class="photo-diag-line ${ok === true ? "ok" : ok === false ? "ko" : ""}">${ok === true ? "✅" : ok === false ? "❌" : "ℹ️"} ${html}</div>`;
  const rows = [];

  rows.push(line(urls.length ? null : false, `<strong>photos.js</strong> : ${urls.length} photo${urls.length > 1 ? "s" : ""} déclarée${urls.length > 1 ? "s" : ""}.${urls.length ? "" : " Le fichier photos.js est absent ou vide."}`));
  let witnessOk = true;
  if (urls.length) {
    witnessOk = await loads(urls[0]);
    rows.push(line(witnessOk, witnessOk
      ? `Dossier <strong>photos/</strong> : accessible (image test « ${escapeHtml(String(urls[0]).split("?")[0])} » chargée).`
      : `Dossier <strong>photos/</strong> : l'image test « ${escapeHtml(String(urls[0]).split("?")[0])} » est introuvable. Le contenu de photos.zip doit être dézippé dans un dossier <strong>photos</strong> placé à côté de index.html (et non dans photos/photos/).`));
  }

  // joueurs créés depuis l'Admin
  let added = [];
  try { const doc = await db.collection("playersOverrides").doc("data").get(); added = (doc.exists && doc.data().added) || []; } catch (e) { /* lecture impossible */ }
  rows.push(line(null, `<strong>Joueurs ajoutés depuis l'Admin</strong> : ${added.length}.`));
  let okCount = 0;
  for (const a of added) {
    const p = PLAYERS.find(x => getCardKey(x) === getCardKey(a)) || a;
    const key = photoKey(p.name), url = getPlayerPhoto(p);
    if (!url) {
      let best = null, bestScore = 0;
      Object.keys(manifest).forEach(k => { const sc = nameSimilarity(key, k); if (sc > bestScore) { bestScore = sc; best = k; } });
      const hint = best && bestScore >= 0.75 ? ` Nom proche dans photos.js : « ${escapeHtml(best)} » : vérifie l'orthographe du nom du joueur.` : " Aucune photo de ce nom dans photos.js : photos.js n'est peut-être pas à jour, ou la photo n'a jamais été envoyée.";
      rows.push(line(false, `<strong>${escapeHtml(p.name)}</strong> : pas de photo pour la clé « ${escapeHtml(key)} ».${hint}`));
    } else if (!(await loads(url))) {
      rows.push(line(false, `<strong>${escapeHtml(p.name)}</strong> : photo déclarée (${escapeHtml(String(url).split("?")[0])}) mais le fichier est introuvable ou illisible.`));
    } else { okCount++; }
  }
  if (added.length) rows.push(line(okCount === added.length, `${okCount} / ${added.length} joueurs ajoutés ont leur photo qui se charge.`));

  // joueurs de la base sans photo
  const without = [...new Map(PLAYERS.map(p => [getCardKey(p), p])).values()].filter(p => !getPlayerPhoto(p));
  rows.push(line(null, `Joueurs sans photo au total : ${without.length}${without.length ? ` (${without.slice(0, 8).map(p => escapeHtml(p.name)).join(", ")}${without.length > 8 ? "…" : ""})` : ""}.`));
  rows.push(`<div class="photo-diag-line">Rappel : les photos s'affichent sur les grandes cartes (Mon Club, Album, ouverture des packs), pas sur les petites cartes du terrain ni des compositions de match.</div>`);
  out.innerHTML = rows.join("");
}

function photoImgHtml(player, cls) {
  const url = getPlayerPhoto(player);
  if (!url) return "";
  const safe = String(url).replace(/"/g, "&quot;");
  // si l'image ne charge pas, on retombe sur les initiales
  return `<img class="${cls}" src="${safe}" alt="" loading="lazy" decoding="async" onerror="this.parentNode.classList.remove('has-photo');this.remove()">`;
}

const CLUB_SHORT_NAMES = {
  toulouse: "Toulouse", ubb: "UBB", racing92: "Racing 92", lapelle: "La Rochelle", toulon: "Toulon",
  clermont: "Clermont", bayonne: "Bayonne", pau: "Pau", lyon: "Lyon", castres: "Castres",
  montpellier: "Montpellier", stadefr: "Stade Français", perpignan: "Perpignan", montauban: "Montauban",
  biarritz: "Biarritz", vannes: "Vannes", bourgoinjallieu: "Bourgoin"
};

// Club(s) du joueur : un seul pour la plupart, plusieurs pour les légendes (clubs de carrière)
function getPlayerClubKeys(player) {
  return player.clubs && player.clubs.length > 1 ? player.clubs : [player.team];
}

// Petit rappel du ou des clubs : pastille aux couleurs du club + nom court
function clubChipsHtml(player, max = 3) {
  const keys = getPlayerClubKeys(player);
  const chips = keys.slice(0, max).map(k => {
    const t = TEAMS[k];
    return `<span class="club-chip" title="${t ? t.name : k}" style="--chip:${t ? t.color : "#888"}"><i></i>${CLUB_SHORT_NAMES[k] || (t ? t.name : k)}</span>`;
  }).join("");
  const more = keys.length > max ? `<span class="club-chip club-chip-more">+${keys.length - max}</span>` : "";
  return `<div class="card-clubs">${chips}${more}</div>`;
}

function buildCardElement(player, count = null, options = {}) {
  const card = document.createElement("div");
  card.className = `card card-v2 ${player.rarity}`;

  const team = TEAMS[player.team];
  const initials = player.name
    .split(" ")
    .map(w => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const photoHtml = photoImgHtml(player, "card-photo");

  const positionText = (player.positions || []).join(" / ");
  const natCode = (player.nat || "FRA").toUpperCase().trim();

  const isLocked = (options.lockedCount || 0) > 0;
  const note = getPlayerNote(player);
  const noteColor = getNoteColor(note);
  const stats = getPlayerStats(player);

  const statsHtml = `
    <div class="card-substats">
      <div class="card-substat"><span class="substat-label">VIT</span><span class="substat-value">${stats.vitesse}</span></div>
      <div class="card-substat"><span class="substat-label">PUI</span><span class="substat-value">${stats.puissance}</span></div>
      <div class="card-substat"><span class="substat-label">DEF</span><span class="substat-value">${stats.defense}</span></div>
      <div class="card-substat"><span class="substat-label">PAS</span><span class="substat-value">${stats.passe}</span></div>
      <div class="card-substat"><span class="substat-label">TEC</span><span class="substat-value">${stats.technique}</span></div>
    </div>
  `;

  card.innerHTML = `
    <div class="card-avatar${photoHtml ? " has-photo" : ""}">
      ${photoHtml}
      <span class="avatar-initials">${initials}</span>
      <span class="card-note" style="background:${noteColor}">${note}</span>
      ${isLocked ? `<span class="card-lock-badge" title="Non revendable">🔒</span>` : ""}
    </div>
    <div class="card-info">
      <p class="card-name">${player.name}</p>
      <p class="card-position">${positionText}</p>
      ${clubChipsHtml(player)}
      <span class="card-rarity ${player.rarity}">${RARITIES[player.rarity]?.label || "?"}</span>
      ${count !== null ? `<div class="card-count">x${count}</div>` : ""}
      <p class="card-nationality"><span class="nat-flag">${getFlagEmoji(natCode)}</span><span class="nat-code">${getNatLabel(natCode)}</span></p>
      ${statsHtml}
    </div>
  `;

  if (options.clickable) {
    card.classList.add("clickable-card");
    card.addEventListener("click", () => openCardDetail(player, count));
  }

  return card;
}

// ---------------------------------------------------------
// MODALE D'OUVERTURE
// ---------------------------------------------------------
function setupModal() {
  document.getElementById("close-modal-btn").addEventListener("click", () => {
    document.getElementById("opening-modal").classList.add("hidden");
    renderCollection();
  });
}

function showOpeningModal(pack, cards) {
  document.getElementById("opening-title").textContent = `${pack.name} — Résultats`;

  const container = document.getElementById("cards-reveal");
  container.innerHTML = "";

  const isLocked = pack.locked === true;

  cards.forEach((card, index) => {
    const el = buildCardElement(card, null, { lockedCount: isLocked ? 1 : 0 });
    el.style.animationDelay = `${index * 0.15}s`;
    container.appendChild(el);
  });

  document.getElementById("opening-modal").classList.remove("hidden");
}

// ---------------------------------------------------------
// MODALE DETAIL CARTE (zoom + vente)
// ---------------------------------------------------------
let currentDetailKey = null;
let currentDetailQty = 1;

function setupCardDetailModal() {
  document.getElementById("close-detail-btn").addEventListener("click", closeCardDetail);

  document.getElementById("qty-minus").addEventListener("click", () => {
    if (currentDetailQty > 1) {
      currentDetailQty--;
      updateCardDetailControls();
    }
  });

  document.getElementById("qty-plus").addEventListener("click", () => {
    const entry = getEntry(currentDetailKey);
    if (currentDetailQty < entry.count) {
      currentDetailQty++;
      updateCardDetailControls();
    }
  });

  document.getElementById("confirm-sell-btn").addEventListener("click", () => {
    if (!currentDetailKey) return;
    const entry = getEntry(currentDetailKey);
    if (entry.count <= 0) return;

    if (entry.count === 1) {
      showSellConfirm();
    } else {
      sellCard(currentDetailKey, currentDetailQty);
      closeCardDetail();
    }
  });
}

function openCardDetail(player, count) {
  currentDetailKey = getCardKey(player);
  currentDetailQty = 1;

  const container = document.getElementById("card-detail-container");
  container.innerHTML = "";
  const entry = getEntry(currentDetailKey);
  const cardEl = buildCardElement(player, entry.count, { lockedCount: entry.lockedCount || 0 });
  cardEl.classList.add("zoomed-card");
  container.appendChild(cardEl);

  // Restaure les contrôles de vente (peut avoir été masqué par l'album)
  document.querySelector(".sell-controls").classList.remove("hidden");

  updateCardDetailControls();

  document.getElementById("card-detail-modal").classList.remove("hidden");
}

// Aperçu zoomé depuis l'Album — même modale que Mon Club, sans les contrôles de vente
function openAlbumDetail(player, owned) {
  currentDetailKey = getCardKey(player);
  currentDetailQty = 1;

  const container = document.getElementById("card-detail-container");
  container.innerHTML = "";

  const entry = getEntry(currentDetailKey);
  const cardEl = buildCardElement(player, owned ? entry.count : null, { lockedCount: entry.lockedCount || 0 });
  cardEl.classList.add("zoomed-card");

  if (owned) {
    const badge = document.createElement("span");
    badge.className = "album-owned-badge";
    badge.textContent = "Effectif";
    cardEl.appendChild(badge);
  }

  container.appendChild(cardEl);

  // Pas de vente possible depuis l'Album — masquer les contrôles
  document.querySelector(".sell-controls").classList.add("hidden");

  document.getElementById("card-detail-modal").classList.remove("hidden");
}

function updateCardDetailControls() {
  const entry = getEntry(currentDetailKey);
  const lockedCount = entry.lockedCount || 0;
  const maxSellable = Math.max(0, entry.count - lockedCount);
  const totalSellable = entry.count; // locked + unlocked, toutes vendables (locked = 0 RUGBIZ)
  const player = PLAYERS.find(p => getCardKey(p) === currentDetailKey);
  const sellValue = player ? (RARITIES[player.rarity]?.sellValue || 0) : 0;

  const sellControls = document.querySelector(".sell-controls");
  const confirmBtn = document.getElementById("confirm-sell-btn");
  const qtyMinus = document.getElementById("qty-minus");
  const qtyPlus = document.getElementById("qty-plus");
  const qtyVal = document.getElementById("qty-value");

  sellControls.classList.remove("hidden");

  if (totalSellable <= 0) {
    // Aucune carte
    qtyVal.textContent = "—";
    qtyMinus.disabled = true;
    qtyPlus.disabled = true;
    confirmBtn.textContent = "Aucune carte à vendre";
    confirmBtn.disabled = true;
    return;
  }

  // Des cartes disponibles (verrouillées ou non)
  qtyVal.textContent = currentDetailQty;
  qtyMinus.disabled = currentDetailQty <= 1;
  qtyPlus.disabled = currentDetailQty >= totalSellable;
  confirmBtn.disabled = false;

  // Calculer la valeur : les cartes non-verrouillées valent sellValue, les verrouillées 0
  // On vend d'abord les non-verrouillées, puis les verrouillées
  const unlockedToSell = Math.min(currentDetailQty, maxSellable);
  const lockedToSell = currentDetailQty - unlockedToSell;
  const totalValue = unlockedToSell * sellValue; // locked = 0 RUGBIZ

  if (lockedCount > 0 && maxSellable <= 0) {
    // Toutes les cartes sont verrouillées
    confirmBtn.innerHTML = `Vendre ${currentDetailQty} 🔒 (+0 <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAEEklEQVR4nI2US2wbVRSG/zPjR5y4jp1HRR5NSUUDOFVTREmqhqgRLHht6MJRKxAgwaYbkCqxKEKaDhJCCDYsEKqEWMDOLrBoJEAgGpdUgpI0tJAozYM4T8fO2OPEHj9mPPewyLMJoPyre3/pfvecc+85wH+IGcTXFcdOjwBc3+XtS4qiSJvrsKK4ON9/mI1rTduXMW3w9w9760yHX5v84kNt4rPpuZvvlWI33s0v31JHxn+8dAEAiAD+FyjthqmqKr786I3WZ559rD+rLQXTi4twuyWULQumUYCvugqagW9ff//m+cnJlyyQyuvsdW3Vg3kd7s29XNXd3XYtMTUWrPZ7zCd6jjuK+TwVjTz0dIZjE/NlJ/HZT948cYVIfS0cDsnoi9ibHGk7vrBEpIoXnj96yc4m20mGtWKwK6bZUtnbQI66Q1Th9Un+Op8rk7csMo1Xf7jyynN9fRE7HA7J90XIDJKkPvtu/wcBu6BdMHK6OPlkh+PG978hldAwuJzG/EwcB+ur0NP9CKoDRWl5foW9rsq3AfouNBrkXRGGJWbA57efIjNXU1vrZT2epOMdLWgPNqCUnMWxFieOtNajaJaRWzMkkiVaTevdw/0XD5Oqis3HlABgYGCUACCTjHeKksFOmXlVz8DIZqElUmjv6sSZc+fRevpFXI0MwrLKBIIti7JrdmL6BAC0t4/RVsq9K2MMAHpKb/K5SpTLOmFaAlUeCUaesZCSwONx/Bm9Cp9HhmUDpVKZK4ixtKA1AsDoaHIbuKmFRU0OtriRXTNQMm245ApM/RXD3dtTfK+ump8+3WauZV0V8VQOlmXDc8CJTDon72Ssp7xBjy2lk5ZlI53OYm01h7xRREbP4/HOh8lFKPma2+yapmbo6SzyBYsYwOKKkQAADOx45YGNzfh06k7XowHkciWUbUZ8MYX4cgZerxu1gUrPr4NDmJmcZXK5qd4vS5mcJYbGU2MAgN6oQHQDqEajAgB+vh3/qau9zmyocTsLRcGmaZPfXwkjb0LXC0gnF3HwgVqs5m27JlApzSYL479P6+PMTEQkdn5sEQ6F5LhenLszoX3tdkgEYdterwfeKjeYGT6fB4eONMLhclJrc5XweCtp4u/UpwDsy729W3Xc6pTRSIQZoMGRpXeGxrQ1B9uORGK1LARDCIYEBoQAi7LZ1Fjv/GMsMfzVwMLnigJJjUb3tp4KiMsK6F6iFBue1Ptiy4Xi4cZqhyQRA7DLgm1/4ACCxx50DY3GZ24NTYWIYG4c3+qUPeMnFIIcicDuCdZ0nmyr+7ilydcTqK4EEyG1WrLm5rRvfrk5dXEkhSUFkFRA7GbsUSiErZp0H/V3hLob+86dajh7qtn90Kav3DdY9iFFgbQ50vb4/zOt/wHHdP9RO0HAEwAAAABJRU5ErkJggg==" class="rubiz-coin" style="width:22px;height:22px;vertical-align:middle">)`;
  } else {
    confirmBtn.innerHTML = `Vendre ${currentDetailQty} (+${totalValue} <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAEEklEQVR4nI2US2wbVRSG/zPjR5y4jp1HRR5NSUUDOFVTREmqhqgRLHht6MJRKxAgwaYbkCqxKEKaDhJCCDYsEKqEWMDOLrBoJEAgGpdUgpI0tJAozYM4T8fO2OPEHj9mPPewyLMJoPyre3/pfvecc+85wH+IGcTXFcdOjwBc3+XtS4qiSJvrsKK4ON9/mI1rTduXMW3w9w9760yHX5v84kNt4rPpuZvvlWI33s0v31JHxn+8dAEAiAD+FyjthqmqKr786I3WZ559rD+rLQXTi4twuyWULQumUYCvugqagW9ff//m+cnJlyyQyuvsdW3Vg3kd7s29XNXd3XYtMTUWrPZ7zCd6jjuK+TwVjTz0dIZjE/NlJ/HZT948cYVIfS0cDsnoi9ibHGk7vrBEpIoXnj96yc4m20mGtWKwK6bZUtnbQI66Q1Th9Un+Op8rk7csMo1Xf7jyynN9fRE7HA7J90XIDJKkPvtu/wcBu6BdMHK6OPlkh+PG978hldAwuJzG/EwcB+ur0NP9CKoDRWl5foW9rsq3AfouNBrkXRGGJWbA57efIjNXU1vrZT2epOMdLWgPNqCUnMWxFieOtNajaJaRWzMkkiVaTevdw/0XD5Oqis3HlABgYGCUACCTjHeKksFOmXlVz8DIZqElUmjv6sSZc+fRevpFXI0MwrLKBIIti7JrdmL6BAC0t4/RVsq9K2MMAHpKb/K5SpTLOmFaAlUeCUaesZCSwONx/Bm9Cp9HhmUDpVKZK4ixtKA1AsDoaHIbuKmFRU0OtriRXTNQMm245ApM/RXD3dtTfK+ump8+3WauZV0V8VQOlmXDc8CJTDon72Ssp7xBjy2lk5ZlI53OYm01h7xRREbP4/HOh8lFKPma2+yapmbo6SzyBYsYwOKKkQAADOx45YGNzfh06k7XowHkciWUbUZ8MYX4cgZerxu1gUrPr4NDmJmcZXK5qd4vS5mcJYbGU2MAgN6oQHQDqEajAgB+vh3/qau9zmyocTsLRcGmaZPfXwkjb0LXC0gnF3HwgVqs5m27JlApzSYL479P6+PMTEQkdn5sEQ6F5LhenLszoX3tdkgEYdterwfeKjeYGT6fB4eONMLhclJrc5XweCtp4u/UpwDsy729W3Xc6pTRSIQZoMGRpXeGxrQ1B9uORGK1LARDCIYEBoQAi7LZ1Fjv/GMsMfzVwMLnigJJjUb3tp4KiMsK6F6iFBue1Ptiy4Xi4cZqhyQRA7DLgm1/4ACCxx50DY3GZ24NTYWIYG4c3+qUPeMnFIIcicDuCdZ0nmyr+7ilydcTqK4EEyG1WrLm5rRvfrk5dXEkhSUFkFRA7GbsUSiErZp0H/V3hLob+86dajh7qtn90Kav3DdY9iFFgbQ50vb4/zOt/wHHdP9RO0HAEwAAAABJRU5ErkJggg==" class="rubiz-coin" style="width:22px;height:22px;vertical-align:middle">)`;
  }
}

function closeCardDetail() {
  document.getElementById("card-detail-modal").classList.add("hidden");
  currentDetailKey = null;
}

// ---------------------------------------------------------
// CONFIRMATION DE VENTE (dernier exemplaire)
// ---------------------------------------------------------
function showSellConfirm() {
  document.getElementById("sell-confirm-modal").classList.remove("hidden");
}

function hideSellConfirm() {
  document.getElementById("sell-confirm-modal").classList.add("hidden");
}

function setupSellConfirmModal() {
  document.getElementById("sell-confirm-yes").addEventListener("click", () => {
    if (currentDetailKey) {
      sellCard(currentDetailKey, 1);
    }
    hideSellConfirm();
    closeCardDetail();
  });

  document.getElementById("sell-confirm-no").addEventListener("click", () => {
    hideSellConfirm();
  });
}

// ---------------------------------------------------------
// MON ÉQUIPE — Composition interactive
// ---------------------------------------------------------

// Mapping poste → slug utilisé dans l'interface
const EQUIPE_SLOTS = [
  { id: "pilier_g",   label: "Pilier",            poste: "Pilier",           num: 1  },
  { id: "talonneur",  label: "Talonneur",          poste: "Talonneur",        num: 2  },
  { id: "pilier_d",   label: "Pilier",             poste: "Pilier",           num: 3  },
  { id: "2l_g",       label: "2e Ligne",           poste: "Deuxième ligne",   num: 4  },
  { id: "2l_d",       label: "2e Ligne",           poste: "Deuxième ligne",   num: 5  },
  { id: "3l_g",       label: "3e Ligne",           poste: "Troisième ligne",  num: 6  },
  { id: "3l_d",       label: "3e Ligne",           poste: "Troisième ligne",  num: 7  },
  { id: "3l_c",       label: "3e Ligne",           poste: "Troisième ligne",  num: 8  },
  { id: "demi_m",     label: "Demi de Mêlée",      poste: "Demi de mêlée",   num: 9  },
  { id: "demi_o",     label: "Demi d'Ouverture",   poste: "Demi d'ouverture",num: 10 },
  { id: "centre_g",   label: "Centre",             poste: "Centre",           num: 12 },
  { id: "centre_d",   label: "Centre",             poste: "Centre",           num: 13 },
  { id: "ailier_g",   label: "Ailier",             poste: "Ailier",           num: 11 },
  { id: "ailier_d",   label: "Ailier",             poste: "Ailier",           num: 14 },
  { id: "arriere",    label: "Arrière",            poste: "Arrière",          num: 15 }
];

// ---------------------------------------------------------
// CONFIGURATIONS DE BANC (5-3 / 6-2 / 7-1)
// Chaque config définit les 8 postes de remplaçants (num 16-23)
// Contrainte commune : au moins 2 Piliers + 1 Talonneur parmi les avants
// ---------------------------------------------------------
const BANC_CONFIGS = {
  "5-3": {
    label: "5-3",
    description: "5 avants / 3 trois-quarts",
    slots: [
      { id: "r16", label: "Pilier",           num: 16, postes: ["Pilier"] },
      { id: "r17", label: "Talonneur",        num: 17, postes: ["Talonneur"] },
      { id: "r18", label: "Pilier",           num: 18, postes: ["Pilier"] },
      { id: "r19", label: "2e/3e Ligne",      num: 19, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r20", label: "2e/3e Ligne",      num: 20, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r21", label: "Demi de Mêlée",    num: 21, postes: ["Demi de mêlée"] },
      { id: "r22", label: "Demi d'Ouverture", num: 22, postes: ["Demi d'ouverture"] },
      { id: "r23", label: "Trois-quarts",     num: 23, postes: ["Centre","Ailier","Arrière"] }
    ]
  },
  "6-2": {
    label: "6-2",
    description: "6 avants / 2 trois-quarts",
    slots: [
      { id: "r16", label: "Pilier",           num: 16, postes: ["Pilier"] },
      { id: "r17", label: "Talonneur",        num: 17, postes: ["Talonneur"] },
      { id: "r18", label: "Pilier",           num: 18, postes: ["Pilier"] },
      { id: "r19", label: "2e/3e Ligne",      num: 19, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r20", label: "2e/3e Ligne",      num: 20, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r21", label: "2e/3e Ligne",      num: 21, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r22", label: "Demi (M/O)",       num: 22, postes: ["Demi de mêlée","Demi d'ouverture"] },
      { id: "r23", label: "Trois-quarts",     num: 23, postes: ["Centre","Ailier","Arrière"] }
    ]
  },
  "7-1": {
    label: "7-1",
    description: "7 avants / 1 trois-quarts",
    slots: [
      { id: "r16", label: "Pilier",           num: 16, postes: ["Pilier"] },
      { id: "r17", label: "Talonneur",        num: 17, postes: ["Talonneur"] },
      { id: "r18", label: "Pilier",           num: 18, postes: ["Pilier"] },
      { id: "r19", label: "2e/3e Ligne",      num: 19, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r20", label: "2e/3e Ligne",      num: 20, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r21", label: "2e/3e Ligne",      num: 21, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r22", label: "Avant (libre)",    num: 22, postes: ["Pilier","Talonneur","Deuxième ligne","Troisième ligne"] },
      { id: "r23", label: "Trois-quarts",     num: 23, postes: ["Demi de mêlée","Demi d'ouverture","Centre","Ailier","Arrière"] }
    ]
  },
  "8-0": {
    label: "8-0",
    nickname: "Bomb Squad",
    description: "8 avants / 0 trois-quarts — la « Bomb Squad »",
    slots: [
      { id: "r16", label: "Pilier",           num: 16, postes: ["Pilier"] },
      { id: "r17", label: "Talonneur",        num: 17, postes: ["Talonneur"] },
      { id: "r18", label: "Pilier",           num: 18, postes: ["Pilier"] },
      { id: "r19", label: "2e/3e Ligne",      num: 19, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r20", label: "2e/3e Ligne",      num: 20, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r21", label: "2e/3e Ligne",      num: 21, postes: ["Deuxième ligne","Troisième ligne"] },
      { id: "r22", label: "Avant (libre)",    num: 22, postes: ["Pilier","Talonneur","Deuxième ligne","Troisième ligne"] },
      { id: "r23", label: "Avant (libre)",    num: 23, postes: ["Pilier","Talonneur","Deuxième ligne","Troisième ligne"] }
    ]
  }
};

// Banc actuellement sélectionné (persisté avec l'équipe)
let currentBanc = "5-3";

// Historique des matchs (10 plus récents, le plus récent en premier) + stats cumulées
let matchHistory = []; // [{ result: "win"|"draw"|"loss", userScore, cpuScore }]
let matchStats = { played: 0, wins: 0, draws: 0, losses: 0 };

// ---------------------------------------------------------
// STATISTIQUES DES JOUEURS : cumul de tous les matchs de l'utilisateur, affiché dans « Mon Équipe ».
// { "nom|club": { matchs, essais, ... } } — un joueur est ajouté dès qu'il prend part à un match,
// puis seuls ses compteurs évoluent.
// ---------------------------------------------------------
const PLAYER_STAT_COLUMNS = [
  { key: "matchs", label: "Matchs", title: "Matchs disputés (titulaire, ou remplaçant entré en jeu)" },
  { key: "essais", label: "Essais", title: "Essais marqués" },
  { key: "penalites", label: "Pénal.", title: "Pénalités réussies" },
  { key: "transformations", label: "Transf.", title: "Transformations réussies" },
  { key: "drops", label: "Drops", title: "Drops réussis" },
  { key: "jaunes", label: "🟨", title: "Cartons jaunes" },
  { key: "rouges", label: "🟥", title: "Cartons rouges" },
  { key: "plaquages", label: "Plaq.", title: "Plaquages réussis" },
  { key: "grattages", label: "Grat.", title: "Grattages (ballons récupérés)" },
  { key: "metres", label: "Mètres", title: "Mètres parcourus ballon en main" },
  { key: "cassees", label: "Plaq. cassés", title: "Plaquages cassés (défenseurs dépassés ballon en main)" }
];
let playerStats = {};
let playerStatsVersion = 0;                       // change à chaque mise à jour : évite de redessiner le tableau pour rien
let playerStatsSort = { key: "matchs", dir: -1 }; // -1 = décroissant
let playerStatsOpen = true;

const zeroPlayerStats = () => Object.fromEntries(PLAYER_STAT_COLUMNS.map(c => [c.key, 0]));

function addPlayerStats(target, add) {
  PLAYER_STAT_COLUMNS.forEach(c => { target[c.key] = (target[c.key] || 0) + (Number(add[c.key]) || 0); });
}

// Ajoute les statistiques d'un match terminé : nouveaux joueurs ajoutés, joueurs déjà présents mis à jour
function applyMatchStats(matchPlayerStats) {
  Object.entries(matchPlayerStats || {}).forEach(([key, st]) => {
    if (!playerStats[key]) playerStats[key] = zeroPlayerStats();
    addPlayerStats(playerStats[key], st);
  });
  playerStatsVersion++;
  saveData();
  renderPlayerStatsTable();
}

// Firestore : tableau (remplacé en entier à chaque sauvegarde, donc aucune ancienne entrée ne reste)
function serializePlayerStats() {
  return Object.entries(playerStats).map(([k, v]) => ({ k, ...v }));
}
function playerStatsFromArray(arr) {
  const out = {};
  (Array.isArray(arr) ? arr : []).forEach(e => {
    if (!e || !e.k) return;
    out[e.k] = zeroPlayerStats();
    addPlayerStats(out[e.k], e);
  });
  return out;
}

// Un joueur renommé (ou changé de club) garde son historique
function migrateStatsKeys(obj = playerStats) {
  let changed = false;
  Object.keys(obj).forEach(oldKey => {
    const nk = resolveKey(oldKey);
    if (nk === oldKey) return;
    if (!obj[nk]) obj[nk] = zeroPlayerStats();
    addPlayerStats(obj[nk], obj[oldKey]);
    delete obj[oldKey];
    changed = true;
  });
  if (changed) { if (obj === playerStats) playerStatsVersion++; else versusStatsVersion++; }
  return changed;
}

function serializeStatsObj(obj) {
  return Object.entries(obj || {}).map(([k, v]) => ({ k, ...v }));
}

const statsUI = { main: { sort: { key: "matchs", dir: -1 }, open: true }, versus: { sort: { key: "matchs", dir: -1 }, open: true } };

function renderStatsTableInto(zoneId, stats, ui, version, title, emptyText, rerender) {
  const zone = document.getElementById(zoneId);
  if (!zone) return;
  const stamp = String(version) + "|" + ui.sort.key + ui.sort.dir;
  if (zone.dataset.stamp === stamp && zone.innerHTML) return;   // rien n'a changé
  zone.dataset.stamp = stamp;

  const byKey = new Map(PLAYERS.map(p => [getCardKey(p), p]));
  const rows = Object.entries(stats).map(([key, st]) => {
    const p = byKey.get(key);
    return { name: p ? p.name : key.split("|")[0], poste: p ? (p.positions || []).join(" / ") : "", st };
  });
  const { key: sk, dir } = ui.sort;
  rows.sort((a, b) => {
    if (sk === "name") return dir * a.name.localeCompare(b.name);
    return dir * ((a.st[sk] || 0) - (b.st[sk] || 0)) || (b.st.matchs - a.st.matchs) || a.name.localeCompare(b.name);
  });

  const arrow = k => (ui.sort.key === k ? (ui.sort.dir === -1 ? " ▼" : " ▲") : "");
  const head = `<th class="stats-name-col" data-sort="name">Joueur${arrow("name")}</th>` +
    PLAYER_STAT_COLUMNS.map(c => `<th data-sort="${c.key}" title="${c.title}">${c.label}${arrow(c.key)}</th>`).join("");
  const body = rows.map(r => `<tr><td class="stats-name-col"><span class="stats-player">${r.name}</span>${r.poste ? `<small>${r.poste}</small>` : ""}</td>` +
    PLAYER_STAT_COLUMNS.map(c => { const v = r.st[c.key] || 0; return `<td class="${v ? "" : "zero"}">${v}</td>`; }).join("") + "</tr>").join("");

  zone.innerHTML = `
    <details class="stats-details" ${ui.open ? "open" : ""}>
      <summary>${title} <span class="stats-count">${rows.length} joueur${rows.length > 1 ? "s" : ""}</span></summary>
      ${rows.length === 0
        ? `<p class="stats-empty">${emptyText}</p>`
        : `<div class="stats-scroll"><table class="stats-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`}
    </details>`;

  zone.querySelector("details").addEventListener("toggle", e => { ui.open = e.target.open; });
  zone.querySelectorAll("th[data-sort]").forEach(th => {
    th.addEventListener("click", () => {
      const k = th.dataset.sort;
      ui.sort = ui.sort.key === k ? { key: k, dir: -ui.sort.dir } : { key: k, dir: k === "name" ? 1 : -1 };
      rerender();
    });
  });
}

function renderPlayerStatsTable() {
  renderStatsTableInto("equipe-stats", playerStats, statsUI.main, playerStatsVersion, "📊 Mes joueurs — Matchs contre l'IA et les clubs",
    "Aucun match disputé pour l'instant. Les statistiques de tes titulaires et de tes remplaçants entrés en jeu apparaîtront ici après chaque match.", renderPlayerStatsTable);
}

function renderVersusStatsTable() {
  renderStatsTableInto("versus-stats", versusPlayerStats, statsUI.versus, versusStatsVersion, "📊 Mes joueurs — Match Versus",
    "Aucun Match Versus disputé pour l'instant. Les statistiques de tes joueurs apparaîtront ici après chaque Match Versus mené à son terme.", renderVersusStatsTable);
}

// Retourne les slots de remplaçants du banc actuel, au format EQUIPE_SLOTS
// Libellé d'un type de banc : « 5-3 », ou « 8-0 · Bomb Squad » quand il a un surnom
function bancLabel(key) {
  const c = BANC_CONFIGS[key];
  return c && c.nickname ? `${key} · ${c.nickname}` : key;
}

function getBancSlots() {
  const config = BANC_CONFIGS[currentBanc] || BANC_CONFIGS["5-3"];
  return config.slots.map(s => ({ ...s, remplacant: true }));
}

// Rareté order pour compo type
const RARITY_RANK = { legendaire: 5, international: 4, epique: 3, rare: 2, commune: 1 };

// Stockage de la compo en cours
let equipe = {}; // { slotId: player }
let captainKey = null; // capitaine : clé "nom|club" d'un des 15 titulaires
let lastClickedSlotId = null; // dernier poste cliqué, pour l'aperçu à droite
let currentSlotId = null;

function renderEquipe() {
  renderCaptainSelect();
  updateEquipeLockNote();
  const container = document.getElementById("pitch-container");
  container.innerHTML = "";

  const wrapper = document.createElement("div");
  wrapper.className = "equipe-wrapper";

  // === COLONNE GAUCHE : TERRAIN + REMPLAÇANTS ===
  const leftCol = document.createElement("div");
  leftCol.className = "equipe-left-col";

  // Terrain
  const pitch = document.createElement("div");
  pitch.className = "pitch";

  const rows = [
    ["arriere"],
    ["ailier_g", "centre_g", "centre_d", "ailier_d"],
    ["demi_o", "demi_m"],
    ["3l_g", "3l_c", "3l_d"],
    ["2l_g", "2l_d"],
    ["pilier_g", "talonneur", "pilier_d"]
  ];

  rows.forEach(rowIds => {
    const row = document.createElement("div");
    row.className = "pitch-row";
    rowIds.forEach(slotId => {
      const slot = EQUIPE_SLOTS.find(s => s.id === slotId);
      const player = withCaptain(equipe[slotId] || null);
      row.appendChild(buildPitchSlot(slot, player));
    });
    pitch.appendChild(row);
  });

  leftCol.appendChild(pitch);

  // Remplaçants — 2 lignes de 4, horizontal, sous le terrain
  const remplPanel = document.createElement("div");
  remplPanel.className = "remplacants-panel";

  const remplTitle = document.createElement("div");
  remplTitle.className = "remplacants-title";
  remplTitle.textContent = `Remplaçants (${bancLabel(currentBanc)})`;
  remplPanel.appendChild(remplTitle);

  const remplGrid = document.createElement("div");
  remplGrid.className = "remplacants-grid";
  const remplSlots = getBancSlots();
  remplSlots.forEach(slot => {
    const player = equipe[slot.id] || null;
    const slotEl = buildPitchSlot(slot, player);
    slotEl.classList.add("remplacant-slot");
    remplGrid.appendChild(slotEl);
  });
  remplPanel.appendChild(remplGrid);

  leftCol.appendChild(remplPanel);
  wrapper.appendChild(leftCol);

  // === COLONNE DROITE : APERÇU + SÉLECTION ===
  const rightCol = document.createElement("div");
  rightCol.className = "equipe-right-col";

  const previewPanel = document.createElement("div");
  previewPanel.className = "equipe-preview-panel";
  previewPanel.id = "equipe-preview-panel";
  previewPanel.innerHTML = `
    <div class="equipe-preview-title">Aperçu</div>
    <div id="equipe-preview-content" class="equipe-preview-content">
      <div class="equipe-preview-empty">Clique sur un poste pour voir la carte du joueur sélectionné</div>
    </div>
  `;
  rightCol.appendChild(previewPanel);

  const selectPanel = document.createElement("div");
  selectPanel.className = "equipe-select-panel hidden";
  selectPanel.id = "equipe-select-panel";
  selectPanel.innerHTML = `
    <div class="equipe-select-header">
      <span id="player-select-title" class="equipe-select-title"></span>
      <button id="close-player-select-btn" class="close-x-btn" aria-label="Fermer">✕</button>
    </div>
    <div id="player-select-list" class="player-select-list"></div>
  `;
  rightCol.appendChild(selectPanel);

  wrapper.appendChild(rightCol);

  container.appendChild(wrapper);

  // Afficher automatiquement l'aperçu du dernier slot cliqué s'il est rempli
  if (lastClickedSlotId && equipe[lastClickedSlotId]) {
    updateEquipePreview(equipe[lastClickedSlotId]);
  }

  // Boutons du type de banc (5-3, 6-2, 7-1, 8-0)
  Object.keys(BANC_CONFIGS).forEach(bancKey => {
    const btn = document.getElementById(`banc-${bancKey}-btn`);
    if (!btn) return;
    btn.classList.toggle("active", currentBanc === bancKey);
    btn.onclick = () => {
      if (versusLocked() || currentBanc === bancKey) return;
      currentBanc = bancKey;
      // Nettoyer les slots remplaçants (les postes changent selon le banc)
      Object.keys(equipe).forEach(id => {
        if (id.startsWith("r1") || id.startsWith("r2")) delete equipe[id];
      });
      renderEquipe();
      saveData();
    };
  });

  // Boutons Compo Type / Réinitialiser
  document.getElementById("compo-type-btn").onclick = doCompoType;
  document.getElementById("reset-equipe-btn").onclick = () => {
    if (versusLocked()) return;
    equipe = {};
    lastClickedSlotId = null;
    renderEquipe();
    saveData();
  };

  setupPlayerSelectModal();
}

// Le capitaine doit faire partie des 15 titulaires : sinon il perd le brassard (et le bonus)
function currentCaptainKey() {
  if (!captainKey) return null;
  const inXV = EQUIPE_SLOTS.some(s => !s.remplacant && equipe[s.id] && getCardKey(equipe[s.id]) === captainKey);
  return inXV ? captainKey : null;
}

// Copie du joueur marquée « capitaine » s'il l'est (à utiliser pour les titulaires seulement)
function withCaptain(p) {
  const k = currentCaptainKey();
  return p && k && getCardKey(p) === k ? { ...p, _captain: true } : p;
}

// Petit logo « brassard de capitaine »
function captainBadgeHtml() {
  return `<span class="captain-badge" title="Capitaine : +${CAPTAIN_BONUS} de note générale à chaque match"><svg viewBox="0 0 24 24" aria-hidden="true">
    <rect x="2" y="6" width="20" height="12" rx="4" fill="#ffd700" stroke="#8a6500" stroke-width="1.4"/>
    <rect x="2" y="9" width="20" height="1.6" fill="#8a6500" opacity=".55"/><rect x="2" y="13.4" width="20" height="1.6" fill="#8a6500" opacity=".55"/>
    <text x="12" y="15.6" text-anchor="middle" font-family="Arial Black, Arial, sans-serif" font-weight="900" font-size="9.5" fill="#1a1a1a">C</text></svg></span>`;
}

// Liste déroulante « Capitaine » de Mon Équipe
function renderCaptainSelect() {
  const sel = document.getElementById("captain-select");
  if (!sel) return;
  const valid = currentCaptainKey();
  if (captainKey && !valid) { captainKey = null; saveData(); }   // le capitaine n'est plus titulaire : il perd le brassard
  const starters = EQUIPE_SLOTS.filter(s => !s.remplacant && equipe[s.id]);
  sel.innerHTML = `<option value="">Aucun capitaine</option>` + starters.map(s =>
    `<option value="${escapeHtml(getCardKey(equipe[s.id]))}">${s.num}. ${escapeHtml(equipe[s.id].name)}</option>`).join("");
  sel.value = valid || "";
  sel.disabled = versusLocked();
  sel.onchange = () => {
    if (versusLocked()) { sel.value = currentCaptainKey() || ""; return; }
    captainKey = sel.value || null;
    saveData();
    renderEquipe();
  };
  const hint = document.getElementById("captain-hint");
  if (hint) hint.textContent = valid ? `+${CAPTAIN_BONUS} de note générale à chaque match` : `Choisis un titulaire : +${CAPTAIN_BONUS} de note générale à chaque match`;
}

function buildPitchSlot(slot, player) {
  const el = document.createElement("div");
  el.className = "pitch-slot";
  el.dataset.slotId = slot.id;

  if (player) {
    el.classList.add("pitch-slot-filled");
    el.innerHTML = buildMiniCard(player, slot);
  } else {
    el.classList.add("pitch-slot-empty");
    el.innerHTML = `
      <div class="slot-num">${slot.num}</div>
      <div class="slot-label">${slot.label}</div>
      <div class="slot-add">＋</div>
    `;
  }

  el.addEventListener("click", () => {
    lastClickedSlotId = slot.id;
    if (player) updateEquipePreview(player);
    if (!versusLocked()) openPlayerSelect(slot);   // composition verrouillée pendant un Match Versus
  });
  return el;
}

// =========================================================
// GLISSER-DÉPOSER : déplacer ou échanger les joueurs entre les postes (titulaires et remplaçants)
// et avec les noms de la liste de choix. Règle : un joueur ne peut occuper qu'un poste qu'il sait jouer ;
// un échange n'est possible que si chacun peut jouer le poste de l'autre (poste en commun).
// Souris : on attrape et on glisse. Écran tactile : appui long, puis on glisse.
// ===== DND : DEBUT =====
function findSlot(id) { return getBancSlots().find(s => s.id === id) || EQUIPE_SLOTS.find(s => s.id === id) || null; }

function slotAccepts(slot, player) {
  const postes = slot.remplacant ? slot.postes : [slot.poste];
  return (player.positions || []).some(p => postes.includes(p));
}

function slotText(slot) {
  return slot.remplacant ? `remplaçant n°${slot.num} (${String(slot.label).replace("\n", " ")})` : `${slot.label} (n°${slot.num})`;
}

function slotOfKey(key) {
  for (const [id, p] of Object.entries(equipe)) {
    if (getCardKey(p) === key) { const sl = findSlot(id); if (sl) return sl; }
  }
  return null;
}

// Décide ce que donnerait un dépôt. src = { player, slotId|null }, tgt = { player|null, slotId|null }
// Retourne { ok, changes: { slotId: joueur|null }, error }
function resolveDrop(src, tgt) {
  const fail = error => ({ ok: false, changes: {}, error });
  if (!src.slotId && !tgt.slotId) return fail("");                                  // nom de la liste sur nom de la liste
  if (src.slotId && src.slotId === tgt.slotId) return fail("");                     // déposé sur lui-même
  if (!src.slotId) {                                                               // un joueur de la liste vient sur un poste
    const T = findSlot(tgt.slotId);
    if (!slotAccepts(T, src.player)) return fail(`${src.player.name} ne peut pas jouer au poste « ${slotText(T)} ».`);
    return { ok: true, changes: { [T.id]: src.player } };
  }
  const S = findSlot(src.slotId);
  if (!tgt.slotId) {                                                               // un joueur du terrain est déposé sur un nom libre de la liste
    if (!slotAccepts(S, tgt.player)) return fail(`${tgt.player.name} ne peut pas jouer au poste « ${slotText(S)} ».`);
    return { ok: true, changes: { [S.id]: tgt.player } };
  }
  const T = findSlot(tgt.slotId);
  if (!slotAccepts(T, src.player)) return fail(`${src.player.name} ne peut pas jouer au poste « ${slotText(T)} ».`);
  if (!tgt.player) return { ok: true, changes: { [S.id]: null, [T.id]: src.player } };   // déplacement vers un poste vide
  if (!slotAccepts(S, tgt.player)) return fail(`Échange impossible : ${tgt.player.name} ne peut pas jouer au poste « ${slotText(S)} ».`);
  return { ok: true, changes: { [S.id]: tgt.player, [T.id]: src.player } };                // échange
}

let dnd = null;                 // glisser-déposer en cours
let dndSuppressClick = false;   // évite d'ouvrir la liste juste après un dépôt
let dndBound = false;
let dndKeyMap = null;

function dndPlayerFromKey(key) {
  if (!dndKeyMap) dndKeyMap = new Map(PLAYERS.map(p => [getCardKey(p), p]));
  return dndKeyMap.get(key) || null;
}

// Ce que représente un élément de la page : { player, slotId } (poste du terrain / du banc, ou nom de la liste)
function dndDescribe(el) {
  const slotEl = el && el.closest ? el.closest(".pitch-slot[data-slot-id]") : null;
  if (slotEl) {
    const id = slotEl.dataset.slotId;
    return { el: slotEl, kind: "slot", slotId: id, player: equipe[id] || null };
  }
  const rowEl = el && el.closest ? el.closest(".player-select-row[data-key]") : null;
  if (rowEl) {
    const p = dndPlayerFromKey(rowEl.dataset.key);
    const sl = p ? slotOfKey(getCardKey(p)) : null;
    return { el: rowEl, kind: "row", slotId: sl ? sl.id : null, player: p };
  }
  return null;
}

function showEquipeToast(msg) {
  let t = document.getElementById("equipe-toast");
  if (!t) { t = document.createElement("div"); t.id = "equipe-toast"; t.className = "equipe-toast"; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(showEquipeToast.timer);
  showEquipeToast.timer = setTimeout(() => t.classList.remove("show"), 3200);
}

function dndStart() {
  if (!dnd || dnd.started) return;
  dnd.started = true;
  dndKeyMap = null;
  const r = dnd.srcEl.getBoundingClientRect();
  const ghost = dnd.srcEl.cloneNode(true);
  ghost.classList.add("dnd-ghost");
  ghost.style.width = r.width + "px"; ghost.style.height = r.height + "px";
  document.body.appendChild(ghost);
  dnd.ghost = ghost; dnd.offX = dnd.x - r.left; dnd.offY = dnd.y - r.top;
  dnd.srcEl.classList.add("dnd-source");
  document.body.classList.add("dnd-active");
  // postes et noms qui peuvent recevoir ce joueur : contour vert ; les autres sont estompés
  const src = { player: dnd.player, slotId: dnd.slotId };
  document.querySelectorAll(".pitch-slot[data-slot-id], .player-select-row[data-key]").forEach(el => {
    if (el === dnd.srcEl) return;
    const d = dndDescribe(el);
    const plan = d ? resolveDrop(src, { player: d.player, slotId: d.slotId }) : { ok: false };
    el.classList.add(plan.ok ? "dnd-valid" : "dnd-invalid");
  });
  dnd.scrollTimer = setInterval(() => {   // défilement automatique près des bords de l'écran
    if (!dnd) return;
    if (dnd.y < 70) window.scrollBy(0, -16); else if (dnd.y > window.innerHeight - 70) window.scrollBy(0, 16);
  }, 16);
  dndMove();
}

function dndMove() {
  if (!dnd || !dnd.started) return;
  dnd.ghost.style.left = (dnd.x - dnd.offX) + "px";
  dnd.ghost.style.top = (dnd.y - dnd.offY) + "px";
  const under = document.elementFromPoint(dnd.x, dnd.y);
  const d = dndDescribe(under);
  const over = d && d.el !== dnd.srcEl ? d.el : null;
  if (dnd.over !== over) {
    if (dnd.over) dnd.over.classList.remove("dnd-over");
    if (over) over.classList.add("dnd-over");
    dnd.over = over;
  }
}

function dndCleanup() {
  if (!dnd) return;
  clearTimeout(dnd.timer); clearInterval(dnd.scrollTimer);
  if (dnd.ghost) dnd.ghost.remove();
  document.body.classList.remove("dnd-active");
  document.querySelectorAll(".dnd-source, .dnd-valid, .dnd-invalid, .dnd-over").forEach(el => el.classList.remove("dnd-source", "dnd-valid", "dnd-invalid", "dnd-over"));
  dnd = null;
}

function dndDrop() {
  const was = dnd;
  const under = document.elementFromPoint(was.x, was.y);
  const d = dndDescribe(under);
  dndCleanup();
  dndSuppressClick = true; setTimeout(() => { dndSuppressClick = false; }, 300);
  if (!d || d.el === was.srcEl) return;
  if (versusLocked()) return;
  const plan = resolveDrop({ player: was.player, slotId: was.slotId }, { player: d.player, slotId: d.slotId });
  if (!plan.ok) { if (plan.error) showEquipeToast("⚠️ " + plan.error); return; }
  const panel = document.getElementById("equipe-select-panel");
  const reopen = panel && !panel.classList.contains("hidden") ? currentSlotId : null;
  Object.entries(plan.changes).forEach(([id, p]) => { if (p) equipe[id] = p; else delete equipe[id]; });
  renderEquipe();
  saveData();
  if (reopen) { const sl = findSlot(reopen); if (sl) openPlayerSelect(sl); }
}

function setupEquipeDnd() {
  if (dndBound) return;
  dndBound = true;
  const root = document.getElementById("tab-equipe");
  if (!root) return;
  root.addEventListener("dragstart", e => e.preventDefault());   // pas de glisser natif du navigateur (images...)
  root.addEventListener("pointerdown", e => {
    if (versusLocked() || (e.pointerType === "mouse" && e.button !== 0)) return;
    const slotEl = e.target.closest(".pitch-slot-filled[data-slot-id]");
    const rowEl = slotEl ? null : e.target.closest(".player-select-row[data-key]");
    let player = null, slotId = null, srcEl = null;
    if (slotEl) { slotId = slotEl.dataset.slotId; player = equipe[slotId]; srcEl = slotEl; }
    else if (rowEl) { player = dndPlayerFromKey(rowEl.dataset.key); const sl = player ? slotOfKey(getCardKey(player)) : null; slotId = sl ? sl.id : null; srcEl = rowEl; }
    if (!player) return;
    dnd = { player, slotId, srcEl, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, pointerId: e.pointerId, touch: e.pointerType !== "mouse", started: false };
    if (dnd.touch) dnd.timer = setTimeout(dndStart, 320);   // appui long
  });
  document.addEventListener("pointermove", e => {
    if (!dnd || e.pointerId !== dnd.pointerId) return;
    dnd.x = e.clientX; dnd.y = e.clientY;
    const moved = Math.hypot(dnd.x - dnd.sx, dnd.y - dnd.sy);
    if (!dnd.started) {
      if (dnd.touch) { if (moved > 10) dndCleanup(); }       // le doigt bouge avant l'appui long : c'est un défilement
      else if (moved > 5) dndStart();
    } else { e.preventDefault(); dndMove(); }
  });
  document.addEventListener("pointerup", e => {
    if (!dnd || e.pointerId !== dnd.pointerId) return;
    if (dnd.started) { dnd.x = e.clientX; dnd.y = e.clientY; dndDrop(); } else dndCleanup();
  });
  document.addEventListener("pointercancel", () => { if (dnd) dndCleanup(); });
  document.addEventListener("touchmove", e => { if (dnd && dnd.started) e.preventDefault(); }, { passive: false });   // pas de défilement pendant le glisser
  document.addEventListener("contextmenu", e => { if (dnd) e.preventDefault(); });
  document.addEventListener("click", e => { if (dndSuppressClick) { e.preventDefault(); e.stopPropagation(); dndSuppressClick = false; } }, true);
}
// ===== DND : FIN =====

// Met à jour le panneau d'aperçu à droite avec la carte complète (+ sous-stats) du joueur
function updateEquipePreview(player) {
  const content = document.getElementById("equipe-preview-content");
  if (!content) return;
  content.innerHTML = "";

  const entry = getEntry(getCardKey(player));
  const cardEl = buildCardElement(player, entry.count > 0 ? entry.count : null, {
    lockedCount: entry.lockedCount || 0
  });
  cardEl.classList.add("zoomed-card"); // révèle les sous-stats via le CSS existant
  if (player._captain) cardEl.insertAdjacentHTML("afterbegin", captainBadgeHtml());
  content.appendChild(cardEl);
  if (player._captain) {
    const base = getPlayerBaseNote(player);
    content.insertAdjacentHTML("beforeend", `<div class="captain-preview-note">🎖️ Capitaine : +${CAPTAIN_BONUS} de note générale à chaque match (${base} → ${base + CAPTAIN_BONUS})</div>`);
  }
}

function buildMiniCard(player, slot) {
  const posText = (player.positions || []).join(" / ");
  const note = getPlayerNote(player);
  const noteColor = getNoteColor(note);
  // Rappel du club : pastille à ses couleurs + nom court (plusieurs pastilles pour une légende multi-clubs)
  const clubKeys = getPlayerClubKeys(player);
  const clubLabel = clubKeys.slice(0, 2).map(k => CLUB_SHORT_NAMES[k] || (TEAMS[k] ? TEAMS[k].name : k)).join(" / ");
  const firstTeam = TEAMS[clubKeys[0]];

  const cap = !!(player._captain || player.captain);   // capitaine (en direct, ou copie enregistrée d'un Match Versus)
  return `
    <div class="mini-card mini-v2 ${player.rarity}${cap ? " mini-captain" : ""}">
      ${cap ? captainBadgeHtml() : ""}
      <div class="mini-card-header">
        <span class="mini-num">${slot.num}</span>
        <span class="mini-note${cap ? " boosted" : ""}" style="background:${noteColor}"${cap ? ` title="Note ${note - CAPTAIN_BONUS} + ${CAPTAIN_BONUS} (capitaine)"` : ""}>${note}</span>
      </div>
      <div class="mini-card-body">
        <div class="mini-name">${player.name}</div>
        <div class="mini-team"><i class="mini-dot" style="--chip:${firstTeam ? firstTeam.color : "#888"}"></i>${clubLabel}</div>
        <div class="mini-pos">${posText}</div>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------
// SÉLECTION DE JOUEUR
// ---------------------------------------------------------
function setupPlayerSelectModal() {
  const closeBtn = document.getElementById("close-player-select-btn");
  if (closeBtn) closeBtn.onclick = closePlayerSelect;
}

function openPlayerSelect(slot) {
  currentSlotId = slot.id;

  // Label adapté selon remplaçant ou titulaire
  const titleLabel = slot.remplacant
    ? `Choisir — ${slot.label.replace("\n", " ")} (N°${slot.num})`
    : `Choisir — ${slot.label} (${slot.poste})`;
  document.getElementById("player-select-title").textContent = titleLabel;

  // Filtrer selon les postes du slot (remplaçant = plusieurs postes, titulaire = un seul)
  const slotPostes = slot.remplacant ? slot.postes : [slot.poste];

  const eligible = PLAYERS.filter(p =>
    getEntry(getCardKey(p)).count > 0 &&
    (p.positions || []).some(pos => slotPostes.includes(pos))
  );

  // Tri par rareté décroissante puis nom
  const rarityOrder = ["legendaire","international","epique","rare","commune"];
  eligible.sort((a,b) =>
    rarityOrder.indexOf(a.rarity) - rarityOrder.indexOf(b.rarity) || a.name.localeCompare(b.name)
  );

  // Construire le filtre club à partir des joueurs éligibles
  const clubs = [...new Set(eligible.map(p => p.team))].sort((a,b) =>
    (TEAMS[a]?.name||a).localeCompare(TEAMS[b]?.name||b)
  );

  const list = document.getElementById("player-select-list");
  list.innerHTML = "";

  // Bouton "retirer" si un joueur est déjà assigné
  const existing = equipe[slot.id];
  if (existing) {
    const removeBtn = document.createElement("button");
    removeBtn.className = "remove-player-btn";
    removeBtn.textContent = `🗑️ Retirer ${existing.name}`;
    removeBtn.onclick = () => {
      if (versusLocked()) return;
      delete equipe[currentSlotId];
      closePlayerSelect();
      renderEquipe();
      saveData();
    };
    list.appendChild(removeBtn);
  }

  // Filtre club
  if (clubs.length > 1) {
    const filterDiv = document.createElement("div");
    filterDiv.className = "psr-club-filter";
    const sel = document.createElement("select");
    sel.id = "psr-club-select";
    sel.innerHTML = `<option value="all">Tous les clubs</option>` +
      clubs.map(t => `<option value="${t}">${TEAMS[t]?.name || t}</option>`).join("");
    sel.addEventListener("change", () => renderPlayerSelectList(eligible, slot, sel.value));
    filterDiv.appendChild(sel);
    list.appendChild(filterDiv);
  }

  // Zone de résultats
  const resultsDiv = document.createElement("div");
  resultsDiv.id = "psr-results";
  list.appendChild(resultsDiv);

  renderPlayerSelectList(eligible, slot, "all");

  // Afficher le panneau de sélection (à droite de l'aperçu, pas de modale)
  const panel = document.getElementById("equipe-select-panel");
  if (panel) {
    panel.classList.remove("hidden");
    setupPlayerSelectModal();
  }
}

function renderPlayerSelectList(eligible, slot, clubFilter) {
  const resultsDiv = document.getElementById("psr-results");
  if (!resultsDiv) return;
  resultsDiv.innerHTML = "";

  const filtered = clubFilter === "all"
    ? eligible
    : eligible.filter(p => p.team === clubFilter);

  if (filtered.length === 0) {
    resultsDiv.innerHTML = `<p class="no-players">Aucun joueur pour ce club à ce poste.</p>`;
  } else {
    filtered.forEach(player => {
      resultsDiv.appendChild(buildPlayerSelectRow(player, slot));
    });
  }
}

function buildPlayerSelectRow(player, slot) {
  const team = TEAMS[player.team];
  const rarityConfig = RARITIES[player.rarity] || { color: "#888", label: player.rarity || "?" };
  const isSelected = Object.values(equipe).some(p => getCardKey(p) === getCardKey(player));

  const row = document.createElement("div");
  row.className = "player-select-row" + (isSelected ? " player-in-team" : "");
  row.dataset.key = getCardKey(player);

  row.innerHTML = `
    <div class="psr-rarity" style="background:${rarityConfig.color}; color:${player.rarity==='legendaire'?'#fff':'#fff'}">${rarityConfig.label}</div>
    <div class="psr-info">
      <div class="psr-name">${player.name}</div>
      <div class="psr-team">${team?.name || player.team || "?"}</div>
    </div>
    <button class="psr-add-btn" ${isSelected ? "disabled title='Déjà dans l\\'équipe'" : ""}>
      ${isSelected ? "✓ En équipe" : "＋ Ajouter"}
    </button>
  `;

  if (!isSelected) {
    row.querySelector(".psr-add-btn").addEventListener("click", () => {
      if (versusLocked()) return;
      equipe[currentSlotId] = player;
      closePlayerSelect();
      renderEquipe();
      saveData();
    });
  }

  return row;
}

function closePlayerSelect() {
  const panel = document.getElementById("equipe-select-panel");
  if (panel) panel.classList.add("hidden");
  currentSlotId = null;
}

// ---------------------------------------------------------
// COMPO TYPE
// ---------------------------------------------------------
function doCompoType() {
  if (versusLocked()) return;
  const newEquipe = {};

  // Titulaires (les 15 premiers slots, sans remplacant) + remplaçants du banc actuel
  const titulaires = EQUIPE_SLOTS.filter(s => !s.remplacant);
  const allSlots = [...titulaires, ...getBancSlots()];

  allSlots.forEach(slot => {
    const slotPostes = slot.remplacant ? slot.postes : [slot.poste];

    const eligible = PLAYERS.filter(p =>
      getEntry(getCardKey(p)).count > 0 &&
      (p.positions || []).some(pos => slotPostes.includes(pos)) &&
      !Object.values(newEquipe).some(assigned => getCardKey(assigned) === getCardKey(p))
    );

    if (eligible.length === 0) return;

    // Classement par note générale (sous-stats pondérées selon le poste),
    // pas par rareté — un joueur Commune bien noté à ce poste passe devant
    // une Légende moins adaptée.
    eligible.sort((a, b) => getPlayerNote(b) - getPlayerNote(a));
    newEquipe[slot.id] = eligible[0];
  });

  equipe = newEquipe;
  renderEquipe();
  saveData();
}

// =========================================================
// ONGLET MATCH — Simulation contre une équipe aléatoire
// =========================================================

let matchInProgress = false;

function renderMatch() {
  const container = document.getElementById("match-container");
  container.innerHTML = "";

  const titulaires = EQUIPE_SLOTS.filter(s => !s.remplacant);
  const filledTitulaires = titulaires.filter(s => equipe[s.id]);

  if (filledTitulaires.length < 15) {
    container.innerHTML = `
      <div class="match-empty">
        <div class="match-empty-icon">🏉</div>
        <p>Ton équipe n'est pas complète.</p>
        <p class="match-empty-sub">${filledTitulaires.length}/15 titulaires sélectionnés — complète ta composition dans l'onglet <strong>Mon Équipe</strong> avant de lancer un match.</p>
      </div>
    `;
    return;
  }

  const bancSlots = getBancSlots();
  const filledBanc = bancSlots.filter(s => equipe[s.id]);

  // Générer l'équipe CPU complète (titulaires + banc, type de banc aléatoire)
  // Conditions du match : légendes chez l'adversaire (oui/non) et composition (aléatoire / meilleur XV)
  const withLegends = matchOptions.legends;
  const playableClubs = Object.keys(TEAMS).filter(k => clubCanField(k, withLegends));
  let clubNote = "";
  if (matchOpponent !== "rugbix" && !playableClubs.includes(matchOpponent)) {
    clubNote = `${TEAMS[matchOpponent] ? TEAMS[matchOpponent].name : "Ce club"} ne peut pas aligner un XV complet sans légendes : l'adversaire est remis sur l'équipe RUGBIX.`;
    matchOpponent = "rugbix";
  }
  const isClubMatch = matchOpponent !== "rugbix";
  const cpuSquad = matchOptions.bestXV
    ? generateBestSquad(isClubMatch ? getClubPool(matchOpponent, withLegends) : getRugbixPool(withLegends))
    : (isClubMatch ? generateClubSquad(matchOpponent, withLegends) : generateRandomCpuSquad(withLegends));
  const cpuLabel = isClubMatch ? TEAMS[matchOpponent].name : RUGBIX_TEAM_NAME;
  const conditionsText = `${matchOptions.bestXV ? "Meilleur XV" : "Composition aléatoire"} · ${withLegends ? "avec légendes" : "sans légendes"}`;
  const conditionsTag = [matchOptions.bestXV ? "Meilleur XV" : "", withLegends ? "" : "sans légendes"].filter(Boolean).join(", ");
  const dis = matchInProgress ? "disabled" : "";

  container.innerHTML = `
    <div class="match-opponent-row">
      <label for="match-opponent-select">Adversaire :</label>
      <select id="match-opponent-select" ${matchInProgress ? "disabled" : ""}>
        <option value="rugbix">${RUGBIX_TEAM_NAME}</option>
        ${playableClubs.map(k => `<option value="${k}">${TEAMS[k].name}</option>`).join("")}
      </select>
      <button id="match-reroll-btn" class="banc-btn" ${matchInProgress ? "disabled" : ""}>🎲 Autre composition</button>
    </div>
    <div class="match-conditions-row">
      <span class="match-conditions-label">Conditions du match :</span>
      <label class="match-check"><input type="checkbox" class="match-cond" data-cond="legends-yes" ${withLegends ? "checked" : ""} ${dis}><span>Avec légendes</span></label>
      <label class="match-check"><input type="checkbox" class="match-cond" data-cond="legends-no" ${withLegends ? "" : "checked"} ${dis}><span>Sans légendes</span></label>
      <span class="match-cond-sep"></span>
      <label class="match-check"><input type="checkbox" class="match-cond" data-cond="random" ${matchOptions.bestXV ? "" : "checked"} ${dis}><span>Aléatoire</span></label>
      <label class="match-check"><input type="checkbox" class="match-cond" data-cond="best" ${matchOptions.bestXV ? "checked" : ""} ${dis}><span>Meilleur XV</span></label>
    </div>
    ${clubNote ? `<div class="match-conditions-note">${clubNote}</div>` : ""}
    <div class="match-top-row">
      <div class="match-main-col">
        <div class="match-setup">
          <div class="match-team-card match-team-user">
            <div class="match-team-label">Ton équipe</div>
            <div class="match-team-name" id="match-user-name">${(currentUser?.displayName || currentUser?.email?.split("@")[0] || "Toi")}</div>
            <div class="match-team-rating" id="match-user-rating">—</div>
          </div>
          <div class="match-vs">VS</div>
          <div class="match-team-card match-team-cpu">
            <div class="match-team-label">Adversaire</div>
            <div class="match-team-name" id="match-cpu-name">${cpuLabel}</div>
            <div class="match-team-conditions">${conditionsText}</div>
            <div class="match-team-rating" id="match-cpu-rating">—</div>
          </div>
        </div>
        <button id="start-match-btn" class="start-match-btn">🏉 Lancer le match</button>
        <div id="match-log" class="match-log"></div>
        <div id="match-result" class="match-result hidden"></div>
      </div>

      <!-- Panneau historique + stats -->
      <div class="match-history-panel">
        <div class="match-history-title">Statistiques</div>
        <div class="match-stats-grid" id="match-stats-grid"></div>
        <div class="match-history-title">Derniers matchs</div>
        <div class="match-history-list" id="match-history-list"></div>
      </div>
    </div>

    <!-- Compositions complètes des deux équipes -->
    <div class="match-lineups">
      <div class="match-lineup-col">
        <div class="match-lineup-title match-lineup-title-user">Ton équipe (${bancLabel(currentBanc)})</div>
        <div class="match-lineup-subtitle">Titulaires</div>
        <div class="match-lineup-grid" id="match-user-titulaires"></div>
        <div class="match-lineup-subtitle">Remplaçants</div>
        <div class="match-lineup-grid" id="match-user-banc"></div>
      </div>
      <div class="match-lineup-col">
        <div class="match-lineup-title match-lineup-title-cpu">${cpuLabel} (${bancLabel(cpuSquad.bancType)})</div>
        <div class="match-lineup-subtitle">Titulaires</div>
        <div class="match-lineup-grid" id="match-cpu-titulaires"></div>
        <div class="match-lineup-subtitle">Remplaçants</div>
        <div class="match-lineup-grid" id="match-cpu-banc"></div>
      </div>
    </div>
  `;

  renderMatchHistoryPanel();

  // Afficher les mini-cartes de chaque poste, titulaires + banc, pour les deux équipes
  fillLineupGrid("match-user-titulaires", titulaires, s => withCaptain(equipe[s.id]));
  fillLineupGrid("match-user-banc", bancSlots, s => equipe[s.id]);
  fillLineupGrid("match-cpu-titulaires", titulaires, s => cpuSquad.titulairesMap[s.id]);
  fillLineupGrid("match-cpu-banc", cpuSquad.bancSlots, s => cpuSquad.bancMap[s.id]);

  // Calculer et afficher la force de chaque équipe (titulaires uniquement, comme au coup d'envoi)
  const userRating = computeTeamRating(filledTitulaires.map(s => withCaptain(equipe[s.id])));
  const capPlayer = filledTitulaires.map(s => equipe[s.id]).find(p => getCardKey(p) === currentCaptainKey());
  document.getElementById("match-user-rating").textContent = `Collectif : ${userRating}` + (capPlayer ? ` · 🎖️ ${capPlayer.name} (+${CAPTAIN_BONUS})` : "");

  const cpuRating = computeTeamRating(titulaires.map(s => cpuSquad.titulairesMap[s.id]).filter(Boolean));
  document.getElementById("match-cpu-rating").textContent = `Collectif : ${cpuRating}`;

  const opponentSelect = document.getElementById("match-opponent-select");
  opponentSelect.value = matchOpponent;
  opponentSelect.onchange = () => {
    if (matchInProgress) { opponentSelect.value = matchOpponent; return; }
    matchOpponent = opponentSelect.value;
    renderMatch();
  };
  document.getElementById("match-reroll-btn").onclick = () => {
    if (!matchInProgress) renderMatch();
  };
  // Cases à cocher : dans chaque paire, une case est toujours cochée (cocher l'une décoche l'autre)
  document.querySelectorAll(".match-cond").forEach(box => {
    box.onchange = () => {
      if (matchInProgress) { box.checked = !box.checked; return; }
      const c = box.dataset.cond;
      if (c === "legends-yes") matchOptions.legends = true;
      else if (c === "legends-no") matchOptions.legends = false;
      else if (c === "random") matchOptions.bestXV = false;
      else if (c === "best") matchOptions.bestXV = true;
      renderMatch();
    };
  });

  document.getElementById("start-match-btn").onclick = () => {
    if (matchInProgress) return;
    const cpuTitulaires = titulaires.map(s => cpuSquad.titulairesMap[s.id]).filter(Boolean);
    const cpuBanc = cpuSquad.bancSlots.map(s => cpuSquad.bancMap[s.id]).filter(Boolean);
    const userTitulaires = filledTitulaires.map(s => withCaptain(equipe[s.id]));
    const userBancPlayers = bancSlots.map(s => equipe[s.id]).filter(Boolean);
    startMatchSimulation(userTitulaires, userBancPlayers, cpuTitulaires, cpuBanc, userRating, cpuRating, cpuLabel, conditionsTag);
  };
}

// Affiche les compteurs et la liste des derniers matchs dans le panneau latéral
function renderMatchHistoryPanel() {
  const statsGrid = document.getElementById("match-stats-grid");
  const historyList = document.getElementById("match-history-list");
  if (!statsGrid || !historyList) return;

  statsGrid.innerHTML = `
    <div class="match-stat-box"><div class="match-stat-value">${matchStats.played}</div><div class="match-stat-label">Joués</div></div>
    <div class="match-stat-box match-stat-win"><div class="match-stat-value">${matchStats.wins}</div><div class="match-stat-label">Victoires</div></div>
    <div class="match-stat-box match-stat-draw"><div class="match-stat-value">${matchStats.draws}</div><div class="match-stat-label">Nuls</div></div>
    <div class="match-stat-box match-stat-loss"><div class="match-stat-value">${matchStats.losses}</div><div class="match-stat-label">Défaites</div></div>
  `;

  if (matchHistory.length === 0) {
    historyList.innerHTML = `<div class="match-history-empty">Aucun match joué pour l'instant.</div>`;
    return;
  }

  const resultIcons = { win: "🏆", draw: "🤝", loss: "❌" };
  const resultLabels = { win: "Victoire", draw: "Nul", loss: "Défaite" };
  const resultClasses = { win: "match-history-win", loss: "match-history-loss", draw: "match-history-draw" };

  historyList.innerHTML = matchHistory.map(m => `
    <div class="match-history-row ${resultClasses[m.result]}">
      <span class="match-history-icon">${resultIcons[m.result]}</span>
      <span class="match-history-label">${resultLabels[m.result]}${m.opponent ? ` <span class="match-history-opp">vs ${escapeHtml(m.opponent)}</span>` : ""}</span>
      <span class="match-history-score">${m.userScore} - ${m.cpuScore}</span>
    </div>
  `).join("");
}

// Remplit une grille de mini-cartes pour une liste de slots donnée
function fillLineupGrid(containerId, slots, getPlayerForSlot) {
  const grid = document.getElementById(containerId);
  if (!grid) return;
  grid.innerHTML = slots.map(slot => {
    const player = getPlayerForSlot(slot);
    if (!player) {
      return `<div class="match-lineup-slot-empty"><div class="slot-num">${slot.num}</div><div class="slot-label-mini">${slot.label.replace("\n"," ")}</div></div>`;
    }
    return `<div class="match-lineup-slot">${buildMiniCard(player, slot)}</div>`;
  }).join("");
}

function computeTeamRating(players) {
  if (!players.length) return 0;
  const total = players.reduce((sum, p) => sum + getPlayerNote(p), 0);
  return Math.round(total / players.length);
}

// ===== MATCH CLUB : DEBUT =====
// Adversaire choisi dans l'onglet Match : "rugbix" (équipe aléatoire) ou la clé d'un club de TEAMS.
let matchOpponent = "rugbix";
// Conditions du match : légendes dans l'équipe adverse ? composition aléatoire ou meilleur XV ?
let matchOptions = { legends: true, bestXV: false };
const RUGBIX_TEAM_NAME = "Équipe RUGBIX";

function shuffledCopy(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Joueurs d'un club : ceux de ce club + les légendes qui y ont joué (liste « clubs » de leur carrière)
function getClubPool(clubKey, withLegends = true) {
  const seen = new Set(); // un joueur présent en double dans la base ne peut être aligné qu'une fois
  return PLAYERS.filter(p => {
    if (!(p.team === clubKey || (p.clubs || []).includes(clubKey))) return false;
    if (!withLegends && p.rarity === "legendaire") return false;
    const key = getCardKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Place un joueur différent sur chaque poste (poste compatible), de façon aléatoire.
// Recherche par chemin augmentant : si une solution existe, elle est trouvée.
// Les postes impossibles à pourvoir restent vides.
function assignPlayersToSlots(pool, slots, usedKeys) {
  const players = shuffledCopy(pool).filter(p => !usedKeys.has(getCardKey(p)));
  const slotPostes = slots.map(s => (s.remplacant ? s.postes : [s.poste]));
  const slotOfPlayer = new Array(players.length).fill(-1);

  function tryAssign(si, seen) {
    for (let i = 0; i < players.length; i++) {
      if (seen[i]) continue;
      if (!(players[i].positions || []).some(pos => slotPostes[si].includes(pos))) continue;
      seen[i] = true;
      if (slotOfPlayer[i] < 0 || tryAssign(slotOfPlayer[i], seen)) {
        slotOfPlayer[i] = si;
        return true;
      }
    }
    return false;
  }

  slots.forEach((_, si) => tryAssign(si, []));

  const map = {};
  slotOfPlayer.forEach((si, i) => { if (si >= 0) map[slots[si].id] = players[i]; });
  return map;
}

// Un club est jouable s'il peut aligner un XV complet (un joueur par poste)
function clubCanField(clubKey, withLegends = true) {
  const titulaires = EQUIPE_SLOTS.filter(s => !s.remplacant);
  const map = assignPlayersToSlots(getClubPool(clubKey, withLegends), titulaires, new Set());
  return Object.keys(map).length === titulaires.length;
}

// Composition aléatoire d'un club : XV + banc (type 5-3, 6-2 ou 7-1 tiré au hasard)
function generateClubSquad(clubKey, withLegends = true) {
  const pool = getClubPool(clubKey, withLegends);
  const titulaires = EQUIPE_SLOTS.filter(s => !s.remplacant);
  const titulairesMap = assignPlayersToSlots(pool, titulaires, new Set());
  const used = new Set(Object.values(titulairesMap).map(getCardKey));

  const bancKeys = Object.keys(BANC_CONFIGS);
  const bancType = bancKeys[Math.floor(Math.random() * bancKeys.length)];
  const bancSlots = BANC_CONFIGS[bancType].slots.map(s => ({ ...s, remplacant: true }));
  const bancMap = assignPlayersToSlots(pool, bancSlots, used);

  return { titulairesMap, bancMap, bancSlots, bancType };
}
// ===== MATCH CLUB : FIN =====

// Tous les joueurs de la base (sans doublon), avec ou sans légendes : réservoir de l'équipe RUGBIX
function getRugbixPool(withLegends = true) {
  const seen = new Set();
  return PLAYERS.filter(p => {
    if (!withLegends && p.rarity === "legendaire") return false;
    const k = getCardKey(p);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// Place les MEILLEURS joueurs (par note) sur les postes : les joueurs sont examinés du mieux noté au moins bien noté
// et chacun est retenu tant qu'il reste une répartition possible des postes. L'ensemble retenu est ainsi
// le plus fort possible sous la contrainte des postes. Les postes sans joueur compatible restent vides.
function assignBestPlayersToSlots(pool, slots, usedKeys) {
  const notes = new Map(pool.map(p => [getCardKey(p), getPlayerNote(p)]));
  const players = pool.filter(p => !usedKeys.has(getCardKey(p)))
    .sort((a, b) => notes.get(getCardKey(b)) - notes.get(getCardKey(a)));
  const slotPostes = slots.map(s => (s.remplacant ? s.postes : [s.poste]));
  const playerOfSlot = new Array(slots.length).fill(-1);

  function tryPlace(pi, seen) {
    for (let si = 0; si < slots.length; si++) {
      if (seen[si]) continue;
      if (!(players[pi].positions || []).some(pos => slotPostes[si].includes(pos))) continue;
      seen[si] = true;
      if (playerOfSlot[si] < 0 || tryPlace(playerOfSlot[si], seen)) { playerOfSlot[si] = pi; return true; }
    }
    return false;
  }
  players.forEach((_, pi) => { tryPlace(pi, []); });

  const map = {};
  playerOfSlot.forEach((pi, si) => { if (pi >= 0) map[slots[si].id] = players[pi]; });
  return map;
}

// Meilleur XV d'un réservoir de joueurs : meilleurs titulaires, puis meilleurs remplaçants parmi les restants
function generateBestSquad(pool) {
  const titulaires = EQUIPE_SLOTS.filter(s => !s.remplacant);
  const titulairesMap = assignBestPlayersToSlots(pool, titulaires, new Set());
  const used = new Set(Object.values(titulairesMap).map(getCardKey));

  const bancKeys = Object.keys(BANC_CONFIGS);
  const bancType = bancKeys[Math.floor(Math.random() * bancKeys.length)];
  const bancSlots = BANC_CONFIGS[bancType].slots.map(s => ({ ...s, remplacant: true }));
  const bancMap = assignBestPlayersToSlots(pool, bancSlots, used);
  return { titulairesMap, bancMap, bancSlots, bancType };
}

function generateRandomCpuSquad(withLegends = true) {
  const basePlayers = withLegends ? PLAYERS : PLAYERS.filter(p => p.rarity !== "legendaire");
  const titulaires = EQUIPE_SLOTS.filter(s => !s.remplacant);
  const usedKeys = new Set();

  const titulairesMap = {};
  titulaires.forEach(slot => {
    const eligible = basePlayers.filter(p =>
      (p.positions || []).includes(slot.poste) && !usedKeys.has(getCardKey(p))
    );
    if (eligible.length === 0) return;
    const pick = eligible[Math.floor(Math.random() * eligible.length)];
    usedKeys.add(getCardKey(pick));
    titulairesMap[slot.id] = pick;
  });

  // Banc de type aléatoire (5-3, 6-2 ou 7-1), indépendant du banc du joueur
  const bancKeys = Object.keys(BANC_CONFIGS);
  const randomBancKey = bancKeys[Math.floor(Math.random() * bancKeys.length)];
  const bancSlots = BANC_CONFIGS[randomBancKey].slots.map(s => ({ ...s, remplacant: true }));

  const bancMap = {};
  bancSlots.forEach(slot => {
    const slotPostes = slot.postes || [slot.poste];
    const eligible = basePlayers.filter(p =>
      (p.positions || []).some(pos => slotPostes.includes(pos)) && !usedKeys.has(getCardKey(p))
    );
    if (eligible.length === 0) return;
    const pick = eligible[Math.floor(Math.random() * eligible.length)];
    usedKeys.add(getCardKey(pick));
    bancMap[slot.id] = pick;
  });

  return { titulairesMap, bancMap, bancSlots, bancType: randomBancKey };
}

// ---------------------------------------------------------
// SIMULATION DU MATCH — commentaire en direct + score
// ---------------------------------------------------------
function startMatchSimulation(userTitulaires, userBanc, cpuTitulaires, cpuBanc, userRating, cpuRating, cpuName = RUGBIX_TEAM_NAME, conditionsTag = "") {
  matchInProgress = true;
  const startBtn = document.getElementById("start-match-btn");
  const logEl = document.getElementById("match-log");
  const resultEl = document.getElementById("match-result");

  startBtn.disabled = true;
  startBtn.textContent = "Match en cours...";
  logEl.innerHTML = "";
  resultEl.classList.add("hidden");
  resultEl.innerHTML = "";

  const userName = currentUser?.displayName || currentUser?.email?.split("@")[0] || "Toi";

  let userScore = 0;
  let cpuScore = 0;

  const ratingDiff = userRating - cpuRating;
  const userAdvantage = 0.5 + Math.max(-0.3, Math.min(0.3, ratingDiff / 100));

  const events = generateMatchEvents(userName, cpuName, userAdvantage, userTitulaires, userBanc, cpuTitulaires, cpuBanc);

  let idx = 0;
  const scoreEl = document.createElement("div");
  scoreEl.className = "match-live-score";
  logEl.appendChild(scoreEl);

  // Effectif sur le terrain (baisse avec les cartons jaunes et rouges)
  const fullUser = userTitulaires.length;
  const fullCpu = cpuTitulaires.length;
  let fieldUser = fullUser;
  let fieldCpu = fullCpu;

  function updateLiveScore() {
    const userField = fieldUser < fullUser ? ` <span class="match-live-field">(${fieldUser})</span>` : "";
    const cpuField = fieldCpu < fullCpu ? ` <span class="match-live-field">(${fieldCpu})</span>` : "";
    scoreEl.innerHTML = `
      <span class="match-live-team">${userName}${userField}</span>
      <span class="match-live-points">${userScore}</span>
      <span class="match-live-sep">-</span>
      <span class="match-live-points">${cpuScore}</span>
      <span class="match-live-team">${cpuName}${cpuField}</span>
    `;
  }
  updateLiveScore();

  function playNextEvent() {
    if (idx >= events.length) {
      finishMatch();
      return;
    }
    const ev = events[idx];
    idx++;

    if (ev.points) {
      if (ev.team === "user") userScore += ev.points;
      else cpuScore += ev.points;
    }
    if (ev.field) {
      fieldUser = ev.field.user;
      fieldCpu = ev.field.cpu;
    }
    if (ev.points || ev.field) updateLiveScore();

    const line = document.createElement("div");
    line.className = "match-log-line" + (ev.team ? ` match-log-${ev.team}` : "") + (ev.isSub ? " match-log-sub" : "");
    line.innerHTML = `<span class="match-log-minute">${ev.minute}'</span> ${ev.text}`;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;

    setTimeout(playNextEvent, ev.important ? 1100 : 550);
  }

  function finishMatch() {
    matchInProgress = false;
    startBtn.disabled = false;
    startBtn.textContent = "🏉 Relancer un match";

    // Après le match, le bouton régénère une toute nouvelle équipe Rugbix
    // (titulaires, remplaçants et type de banc aléatoires) via renderMatch()
    startBtn.onclick = () => renderMatch();

    const won = userScore > cpuScore;
    const draw = userScore === cpuScore;
    const result = won ? "win" : (draw ? "draw" : "loss");

    // Mettre à jour les statistiques cumulées
    matchStats.played += 1;
    if (result === "win") matchStats.wins += 1;
    else if (result === "draw") matchStats.draws += 1;
    else matchStats.losses += 1;

    // Ajouter le match en tête d'historique — le plus récent écrase le plus ancien (max 10)
    matchHistory.unshift({ result, userScore, cpuScore, opponent: cpuName + (conditionsTag ? " · " + conditionsTag : "") });
    if (matchHistory.length > 10) matchHistory.length = 10;

    // Rafraîchir immédiatement le panneau historique/stats
    renderMatchHistoryPanel();

    // Statistiques individuelles : titulaires + remplaçants entrés en jeu
    applyMatchStats(events.playerStats);

    resultEl.classList.remove("hidden");

    if (won) {
      const reward = 300;
      coins += reward;
      saveData();
      updateCoinsDisplay();
      resultEl.innerHTML = `
        <div class="match-result-title match-result-win">🏆 Victoire !</div>
        <div class="match-result-score">${userScore} - ${cpuScore}</div>
        <div class="match-result-reward">+${reward} <span class="rubiz-symbol"></span> RUGBIZ gagnés !</div>
      `;
    } else if (draw) {
      saveData();
      resultEl.innerHTML = `
        <div class="match-result-title match-result-draw">🤝 Match nul</div>
        <div class="match-result-score">${userScore} - ${cpuScore}</div>
        <div class="match-result-reward">Aucune récompense pour un match nul.</div>
      `;
    } else {
      saveData();
      resultEl.innerHTML = `
        <div class="match-result-title match-result-lose">❌ Défaite</div>
        <div class="match-result-score">${userScore} - ${cpuScore}</div>
        <div class="match-result-reward">Retente ta chance !</div>
      `;
    }
  }

  playNextEvent();
}

function generateMatchEvents(userName, cpuName, userAdvantage, userTitulaires, userBanc, cpuTitulaires, cpuBanc) {
  const events = [];

  // ---------------------------------------------------------
  // RÔLES : chaque phrase de commentaire est liée à un type de joueur,
  // pour que les avants soient cités en mêlée / touche / maul et que seuls
  // les joueurs de ligne arrière tapent pénalités et drops.
  // ---------------------------------------------------------
  const FORWARD_POS = ["Pilier", "Talonneur", "Deuxième ligne", "Troisième ligne"];
  const BACK_POS = ["Demi de mêlée", "Demi d'ouverture", "Centre", "Ailier", "Arrière"];
  const ROLES = {
    forward:   { pos: FORWARD_POS },
    talonneur: { pos: ["Talonneur"], fallback: "forward" },
    back:      { pos: BACK_POS },
    half:      { pos: ["Demi de mêlée", "Demi d'ouverture"], fallback: "back" },
    scrumhalf: { pos: ["Demi de mêlée"], fallback: "half" },
    kicker:    { pos: ["Demi d'ouverture", "Arrière", "Demi de mêlée"], fallback: "back" },
    dropper:   { pos: ["Demi d'ouverture", "Arrière"], fallback: "kicker" },
    finisher:  { pos: ["Ailier", "Arrière", "Centre"], fallback: "back" },
    any:       { pos: null }
  };

  // Choisit un joueur de l'effectif actif correspondant au rôle demandé
  function pickPlayerObj(active, role) {
    if (!active || active.length === 0) return null;
    let r = role;
    while (r) {
      const def = ROLES[r];
      if (!def || !def.pos) break;
      const pool = active.filter(p => (p.positions || []).some(pos => def.pos.includes(pos)));
      if (pool.length) return pool[Math.floor(Math.random() * pool.length)];
      r = def.fallback;
    }
    return active[Math.floor(Math.random() * active.length)];
  }

  function pickPlayer(active, role, fallbackName) {
    const p = pickPlayerObj(active, role);
    return (p && p.name) || fallbackName;
  }

  function randomOf(list) {
    return list[Math.floor(Math.random() * list.length)];
  }

  // ---------------------------------------------------------
  // TEXTES : [rôle, phrase]. {p} = nom du joueur qui réalise l'action.
  // ---------------------------------------------------------
  const T = {
    essai_avant: [
      ["forward", "{p} conclut une séquence de pick-and-go par un essai en force !"],
      ["forward", "{p} termine un ballon porté parfaitement huilé par un essai !"],
      ["forward", "{p} s'écroule derrière la ligne au bout d'une poussée collective du pack : essai !"],
      ["forward", "Le maul progresse inexorablement et {p} aplatit ! Essai !"]
    ],
    essai_arriere: [
      ["finisher", "{p} perce la défense et aplatit en coin ! Essai !"],
      ["finisher", "{p} profite d'un relais parfait pour aplatir sous les poteaux ! Essai !"],
      ["finisher", "{p} termine une action collective magnifique par un essai !"],
      ["finisher", "{p} intercepte une passe et file marquer à 60 mètres ! Essai splendide !"],
      ["finisher", "{p} repique à l'intérieur... et c'est au bout ! Essai !"],
      ["finisher", "Quel crochet dévastateur de {p} ! La défense est totalement mystifiée. Essai !"],
      ["finisher", "Isolé à 50 mètres, {p} dépose tout le monde à la course ! Essai !"],
      ["finisher", "Percée plein champ ! Le ballon circule jusqu'à l'aile... {p} aplatit ! Essai !"],
      ["finisher", "{p} crochète, raffûte... et plonge entre les poteaux ! Essai magistral !"],
      ["finisher", "{p} aplatit en coin au terme d'un mouvement d'envergure ! Essai !"]
    ],
    penalite: [
      ["kicker", "{p} s'élance dans un silence assourdissant... La trajectoire est idéale, ça passe entre les perches !"],
      ["kicker", "{p} ajuste la pénalité sans trembler."],
      ["kicker", "{p} profite d'une faute adverse en touche pour tenter les poteaux... et c'est bon !"],
      ["kicker", "Le ballon de {p} heurte le poteau rentrant, trois points de plus au tableau d'affichage !"],
      ["kicker", "Pénalité obtenue en mêlée : {p} tente les poteaux... et ça passe !"]
    ],
    dropgoal: [
      ["dropper", "{p} tente un drop audacieux... et ça passe !"],
      ["dropper", "{p} lâche un drop de 40 mètres au milieu de la défense... Il est bon !"]
    ],
    conquete: [
      ["forward", "{p} et le pack font reculer leur vis-à-vis sur huit mètres ! Poussée collective dévastatrice !"],
      ["forward", "L'arbitre bras tendu : pénalité pour l'attelage dominant de {p} et de ses partenaires !"],
      ["scrumhalf", "Ballon introduit, extraction rapide de {p} pour amorcer le lancement."],
      ["forward", "Prise de balle parfaite de {p} en fond d'alignement !"],
      ["forward", "Le maul se structure autour de {p}... La cocotte s'enclenche et progresse rapidement !"],
      ["forward", "Contre tactique en l'air de {p}, ballon volé à l'alignement adverse !"],
      ["forward", "{p} et le pack enclenchent la marche avant... Mêlée enfoncée et ballon récupéré !"],
      ["forward", "Poussée en travers de {p} sanctionnée, le ballon change de camp !"],
      ["forward", "Pression énorme en mêlée, le ballon échappe à {p} !"],
      ["forward", "Contre acrobatique de {p} en l'air ! Le ballon est récupéré par la défense !"],
      ["talonneur", "Lancer trop long de {p} qui lobe tout l'alignement... Aubaine pour les défenseurs !"],
      ["forward", "Ballon porté de {p} totalement écroulé et étouffé, l'arbitre rend la possession à la défense !"],
      ["forward", "Ballon arraché des bras dans le maul par {p} ! Quel travail des avants !"],
      ["forward", "{p} domine la mêlée mais perd le ballon en sortie."],
      ["forward", "{p} perd le ballon en mêlée fermée."]
    ],
    main: [
      ["back", "{p} redouble à l'intérieur, la défense est prise à revers !"],
      ["back", "Passe après contact (offload) lumineuse de {p} dans l'intervalle !"],
      ["back", "Fixation plein champ de {p}, la passe sautée pour décaler l'ailier en bout de ligne !"],
      ["back", "{p} fait une passe décisive mais l'ailier échappe le ballon."],
      ["back", "{p} relance depuis son camp mais est repoussé en touche."],
      ["back", "{p} grappille quelques mètres sur un temps de jeu long."]
    ],
    pied: [
      ["kicker", "Une chandelle millimétrée de {p} sous la pression."],
      ["kicker", "Coup de pied par-dessus la défense de {p}... quelle inspiration !"],
      ["kicker", "Une trouvaille d'occupation parfaite de {p} dans le dos des ailiers."],
      ["kicker", "{p} dégage son camp avec une longueur impressionnante."],
      ["kicker", "Chandelle monumentale de {p} pour mettre l'adversaire sous pression."],
      ["half", "{p} tape en touche pour gagner du terrain."]
    ],
    defense: [
      ["any", "Plaquage cathédrale de {p} ! Le stade retient son souffle."],
      ["forward", "Énorme grattage de {p} dans le regroupement, ballon récupéré !"],
      ["any", "Le mur défensif de {p} et de ses partenaires ne cède pas d'un millimètre sur cette ligne de 5 mètres."],
      ["any", "Un arrêt buffet magistral de {p} qui stoppe net l'offensive."],
      ["forward", "{p} gratte le ballon comme un mort de faim dans le regroupement !"],
      ["any", "Un sauvetage héroïque de {p} à deux mètres de la ligne d'essai !"],
      ["forward", "Grattage chirurgical de {p} dans le regroupement ! Le ballon est libéré !"],
      ["forward", "Porteur de balle isolé ! {p} lui gratte le ballon en un éclair !"],
      ["back", "{p} gratte le cuir dans les pieds, contre-attaque éclair à suivre !"],
      ["any", "Cartouche magistrale de {p} au plaquage ! Le ballon gicle des bras !"],
      ["any", "{p} se montre solide en défense sur plusieurs temps de jeu."],
      ["back", "Interception supersonique de {p} ! Il a lu la passe sautée comme dans un livre !"]
    ],
    erreur: [
      ["any", "{p} est sanctionné pour ne pas s'être libéré au sol ! Le ballon change de mains."],
      ["any", "Sanctionné ! {p} ne s'est pas écarté de la zone de plaqueur-plaqué."],
      ["any", "Hors-jeu flagrant de {p} dans la ligne défensive, l'arbitre revient à la faute."],
      ["any", "{p} concède une pénalité pour un plaquage haut."],
      ["any", "Plaquage haut de {p} sans circonstance atténuante : la sanction tombe sans hésitation !"],
      ["any", "L'arbitre ne tolère aucun débat : pénalité pour contestation orale de {p} !"],
      ["any", "En-avant de {p} sous la pression défensive... Mêlée à suivre."],
      ["back", "En-avant de {p} sous la chandelle... Mêlée à suivre !"],
      ["back", "Mauvaise transmission de {p} dans l'intervalle, la passe termine directement en touche !"],
      ["scrumhalf", "{p} se fait chiper le ballon à la sortie du couloir !"],
      ["any", "{p} voit son essai refusé après visionnage vidéo."],
      ["kicker", "{p} manque sa tentative de pénalité, le ballon passe à côté."]
    ],
    arbitre: [
      "L'arbitre forme un rectangle avec ses mains... On fait appel à la vidéo !",
      "Arrêt du jeu, révision des images sous tous les angles pour vérifier s'il y a bien essai.",
      "Consultation du TMO pour analyser la hauteur du contact à l'impact.",
      "L'arbitre ne tolère aucun débat : pénalité pour contestation orale !",
      "Accumulation de fautes répétées, l'arbitre sort le premier avertissement capitaine.",
      "Avantage en cours signalé par le bras tendu de l'arbitre !",
      "L'avantage ne profitant pas, l'arbitre revient à la faute initiale.",
      "Passage à vide signalé sur la combinaison : balle rendue à l'adversaire.",
      "L'arbitre estime que le ballon est devenu injouable dans le regroupement : mêlée à refaire.",
      "Décision très litigieuse qui fait réagir vivement le banc de touche et les tribunes !",
      "Un coup de sifflet autoritaire pour ramener un peu de calme entre les deux capitaines.",
      "Décision logique et pédagogique de l'arbitre central pour tenir son match.",
      "Le public gronde, mais la décision du corps arbitral reste inébranlable."
    ],
    carton_jaune: [
      ["any", "🟨 Carton jaune pour {p} ! Plaquage haut sans circonstance atténuante : dix minutes dans le fond du couloir."],
      ["any", "🟨 Accumulation de fautes répétées : l'arbitre sort le carton jaune à {p} !"],
      ["any", "🟨 {p} écope d'un carton jaune pour avoir ralenti le ballon de façon délibérée."],
      ["forward", "🟨 Mêlée écroulée volontairement : carton jaune pour {p} !"],
      ["any", "🟨 Hors-jeu volontaire de {p} pour stopper l'action : carton jaune !"]
    ],
    carton_rouge: [
      ["any", "🟥 Carton rouge ! {p} est expulsé pour un plaquage dangereux, il ne reviendra pas."],
      ["any", "🟥 Carton rouge direct pour {p} après un geste dangereux : sortie définitive !"],
      ["any", "🟥 {p} voit rouge pour un geste d'antijeu : l'arbitre ne laisse aucune place au doute !"]
    ],
    avant_match: [
      "Les tribunes sont pleines à craquer et le stade explose de couleurs !",
      "La bandas chauffe le public : l'ambiance est électrique avant le coup d'envoi !",
      "Regards fixes dans le couloir des vestiaires, la tension est palpable avant le coup d'envoi.",
      "Des virages en feu qui chantent à s'en déchirer la voix pour l'entrée des joueurs."
    ],
    apres_match: [
      "Direction la buvette pour la troisième mi-temps, là où les rivalités du terrain s'effacent autour d'un verre.",
      "Les supporters raccompagnent leurs héros sous une haie d'honneur improvisée."
    ]
  };

  // ---------------------------------------------------------
  // PHASES DE JEU : pondération du tirage à chaque temps fort
  // ---------------------------------------------------------
  const PHASES = [
    ["essai", 25], ["penalite", 14], ["dropgoal", 4], ["essai_penalite", 2],
    ["conquete", 18], ["main", 9], ["pied", 8], ["defense", 10], ["erreur", 7], ["arbitre", 3],
    ["carton_jaune", 4], ["carton_rouge", 1]
  ];
  const PHASE_TOTAL = PHASES.reduce((s, p) => s + p[1], 0);
  function pickPhase() {
    let r = Math.random() * PHASE_TOTAL;
    for (const [key, w] of PHASES) {
      r -= w;
      if (r < 0) return key;
    }
    return "conquete";
  }

  function withName(template, name) {
    return template.split("{p}").join(`<strong>${name}</strong>`);
  }

  // Effectifs actifs, qui évoluent au fil des remplacements
  const activeUser = [...userTitulaires];
  const activeCpu = [...cpuTitulaires];
  const fullSize = { user: userTitulaires.length, cpu: cpuTitulaires.length };
  const yellowCarded = { user: new Set(), cpu: new Set() }; // joueurs déjà avertis d'un jaune
  const queue = []; // temps forts, remplacements et retours de carton jaune, triés par minute

  // ---------------------------------------------------------
  // STATISTIQUES INDIVIDUELLES de l'équipe de l'utilisateur : qui a joué, combien de temps, et ce qu'il a fait.
  // Un titulaire est compté dès le coup d'envoi ; un remplaçant seulement s'il entre en jeu.
  // ---------------------------------------------------------
  const randInt = (x, y) => x + Math.floor(Math.random() * (y - x + 1));
  const clampN = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // Actions racontées dans le commentaire -> compteurs du joueur cité
  const STAT_TAGS = [
    [/Plaquage cathédrale|mur défensif|arrêt buffet|sauvetage héroïque|Cartouche magistrale|solide en défense/i, "plaquage"],
    [/grattage|gratte le|Ballon arraché des bras|Contre tactique en l'air/i, "grattage"],
    [/grappille quelques mètres/i, "metres"],
    [/redouble à l'intérieur|Passe après contact/i, "cassee"]
  ];
  // Activité « de fond » de chaque joueur (plaquages, mètres...), selon son poste, son temps de jeu et ses sous-notes
  const POSTE_RATES = {   // par match de 80 min : plaquages, mètres, plaquages cassés, grattages
    "Pilier": { pl: 8, me: 18, pc: 0.3, gr: 0.2 }, "Talonneur": { pl: 9, me: 22, pc: 0.4, gr: 0.3 },
    "Deuxième ligne": { pl: 10, me: 25, pc: 0.5, gr: 0.5 }, "Troisième ligne": { pl: 12, me: 38, pc: 1.1, gr: 1.1 },
    "Demi de mêlée": { pl: 7, me: 16, pc: 0.9, gr: 0.2 }, "Demi d'ouverture": { pl: 6, me: 22, pc: 1.0, gr: 0.1 },
    "Centre": { pl: 8, me: 45, pc: 1.7, gr: 0.2 }, "Ailier": { pl: 4, me: 65, pc: 2.4, gr: 0.15 }, "Arrière": { pl: 4, me: 70, pc: 2.0, gr: 0.15 }
  };
  function poisson(lambda) {
    const L = Math.exp(-lambda); let k = 0, p = 1;
    do { k++; p *= Math.random(); } while (p > L);
    return k - 1;
  }

  // STATISTIQUES INDIVIDUELLES : qui a joué, combien de temps, et ce qu'il a fait.
  // Un titulaire est compté dès le coup d'envoi ; un remplaçant seulement s'il entre en jeu.
  // Un suivi par équipe (TR.user / TR.cpu) : « Mon Équipe » utilise celui de l'utilisateur, le Match Versus les deux.
  function makeTracker() {
    const ustats = {};          // clé joueur -> compteurs du match
    const stint = {};           // clé joueur -> minute d'entrée sur le terrain (période en cours)
    const minutesOn = {};       // clé joueur -> minutes jouées
    const appeared = new Map(); // clé joueur -> joueur ayant pris part au match
    function ensureStat(p) {
      const k = getCardKey(p);
      if (!ustats[k]) {
        ustats[k] = { matchs: 1, essais: 0, penalites: 0, transformations: 0, drops: 0, jaunes: 0, rouges: 0, plaquages: 0, grattages: 0, metres: 0, cassees: 0 };
        appeared.set(k, p);
      }
      return ustats[k];
    }
    function addStat(p, field, n = 1) { if (p) ensureStat(p)[field] += n; }
    function startStint(p, minute) { ensureStat(p); stint[getCardKey(p)] = minute; }
    function endStint(p, minute) {
      const k = getCardKey(p);
      if (stint[k] !== undefined) { minutesOn[k] = (minutesOn[k] || 0) + Math.max(0, minute - stint[k]); delete stint[k]; }
    }
    function applyTag(p, text) {
      if (!p) return;
      const hit = STAT_TAGS.find(([re]) => re.test(text));
      if (!hit) return;
      const tag = hit[1];
      if (tag === "plaquage") addStat(p, "plaquages");
      else if (tag === "grattage") { addStat(p, "grattages"); addStat(p, "plaquages"); }
      else if (tag === "metres") addStat(p, "metres", randInt(6, 14));
      else if (tag === "cassee") { addStat(p, "cassees"); addStat(p, "metres", randInt(10, 25)); }
    }
    function addBaselineStats() {
      appeared.forEach((p, k) => {
        const mins = minutesOn[k] || 0;
        if (mins <= 0) return;
        const r = POSTE_RATES[(p.positions && p.positions[0]) || ""] || { pl: 7, me: 30, pc: 1, gr: 0.3 };
        const sub = typeof getPlayerStats === "function" ? getPlayerStats(p) : null;
        const f = v => clampN((v || 75) / 75, 0.6, 1.5);
        const share = mins / 80, st = ustats[k];
        st.plaquages += poisson(r.pl * share * f(sub && sub.defense));
        st.grattages += poisson(r.gr * share * f(sub && sub.technique));
        st.cassees += poisson(r.pc * share * f(sub && (sub.technique + sub.vitesse) / 2));
        st.metres += Math.round(r.me * share * f(sub && (sub.vitesse + sub.puissance) / 2) * (0.6 + 0.8 * Math.random()));
      });
    }
    return { ustats, addStat, startStint, endStint, applyTag, addBaselineStats };
  }
  const TR = { user: makeTracker(), cpu: makeTracker() };
  userTitulaires.forEach(p => TR.user.startStint(p, 0));
  cpuTitulaires.forEach(p => TR.cpu.startStint(p, 0));

  function fieldCounts() {
    return { user: activeUser.length, cpu: activeCpu.length };
  }

  // Chaque joueur en moins fait perdre ~10 points de probabilité de jouer le ballon :
  // l'équipe à 14 subit davantage d'actions adverses (jaune = 10 min, rouge = jusqu'à la fin).
  function currentAdvantage() {
    const missUser = fullSize.user - activeUser.length;
    const missCpu = fullSize.cpu - activeCpu.length;
    return Math.max(0.15, Math.min(0.85, userAdvantage + 0.10 * (missCpu - missUser)));
  }

  events.push({ minute: 0, text: `Coup d'envoi ! <strong>${userName}</strong> affronte <strong>${cpuName}</strong>.`, team: null, points: 0, important: true });
  events.push({ minute: 0, text: randomOf(T.avant_match), team: null, points: 0, important: false });

  // ---------------------------------------------------------
  // REMPLACEMENTS : un remplaçant n'entre que si un titulaire a au moins
  // un poste en commun avec lui. Un joueur entré en jeu ne ressort pas.
  // ---------------------------------------------------------
  const usedSubs = { user: new Set(), cpu: new Set() };
  const cameOn = { user: new Set(), cpu: new Set() };
  const sharesPosition = (a, b) => (a.positions || []).some(pos => (b.positions || []).includes(pos));

  function applySub(minute, side) {
    const bench = side === "user" ? userBanc : cpuBanc;
    const active = side === "user" ? activeUser : activeCpu;
    const label = side === "user" ? userName : cpuName;

    const candidates = (bench || [])
      .filter(p => !usedSubs[side].has(getCardKey(p)))
      .sort(() => Math.random() - 0.5);

    for (const incoming of candidates) {
      const outIdxs = [];
      active.forEach((p, i) => {
        if (!cameOn[side].has(getCardKey(p)) && sharesPosition(p, incoming)) outIdxs.push(i);
      });
      if (outIdxs.length === 0) continue; // aucun titulaire compatible : on essaie un autre remplaçant

      const outIdx = outIdxs[Math.floor(Math.random() * outIdxs.length)];
      const outgoing = active[outIdx];
      usedSubs[side].add(getCardKey(incoming));
      cameOn[side].add(getCardKey(incoming));
      active[outIdx] = incoming;
      TR[side].endStint(outgoing, minute);
      TR[side].startStint(incoming, minute);

      events.push({
        minute,
        text: `🔄 Changement chez ${label} : <strong>${incoming.name}</strong> remplace <strong>${outgoing.name}</strong>.`,
        team: side, points: 0, important: false, isSub: true
      });
      return;
    }
  }

  function pickSubMinutes(banc) {
    if (!banc || banc.length === 0) return [];
    const maxSubs = Math.min(banc.length, 1 + Math.floor(Math.random() * 3));
    const used = new Set();
    while (used.size < maxSubs) {
      used.add(45 + Math.floor(Math.random() * 30));
    }
    return Array.from(used);
  }

  // ---------------------------------------------------------
  // CARTONS : jaune = le joueur sort 10 minutes puis revient ;
  // rouge (ou 2e jaune) = sortie définitive, l'équipe finit à 14.
  // ---------------------------------------------------------
  function giveCard(minute, side, kind) {
    const active = side === "user" ? activeUser : activeCpu;
    const label = side === "user" ? userName : cpuName;
    if (active.length <= 11) return; // sécurité : jamais moins de 11 joueurs

    const [role, tpl] = randomOf(T[kind]);
    const player = pickPlayerObj(active, role);
    if (!player) return;
    const key = getCardKey(player);

    let isRed = kind === "carton_rouge";
    let text;
    if (!isRed && yellowCarded[side].has(key)) {
      isRed = true; // deuxième jaune = rouge
      text = `🟥 Deuxième carton jaune pour <strong>${player.name}</strong> : c'est un carton rouge, sortie définitive !`;
    } else {
      text = withName(tpl, player.name);
    }

    active.splice(active.indexOf(player), 1);
    TR[side].addStat(player, isRed ? "rouges" : "jaunes");
    TR[side].endStint(player, minute);

    if (isRed) {
      text += ` ${label} terminera le match à ${active.length}.`;
    } else {
      yellowCarded[side].add(key);
      if (minute + 10 <= 79) {
        text += ` ${label} évolue à ${active.length} pendant 10 minutes.`;
        queue.push({ minute: minute + 10, order: 0, kind: "return", side, player });
      } else {
        text += ` ${label} évolue à ${active.length} jusqu'à la fin du match.`;
      }
    }

    events.push({ minute, text, team: side, points: 0, important: true, field: fieldCounts(), isCard: true });
  }

  function returnFromBin(minute, side, player) {
    const active = side === "user" ? activeUser : activeCpu;
    const label = side === "user" ? userName : cpuName;
    active.push(player);
    TR[side].startStint(player, minute);
    events.push({
      minute,
      text: `⏱️ Dix minutes écoulées : <strong>${player.name}</strong> revient sur le terrain. ${label} est de nouveau à ${active.length}.`,
      team: side, points: 0, important: false, field: fieldCounts()
    });
  }

  // ---------------------------------------------------------
  // UN TEMPS FORT DU MATCH
  // ---------------------------------------------------------
  function playMoment(minute) {
    const isUser = Math.random() < currentAdvantage();
    const team = isUser ? "user" : "cpu";
    const active = isUser ? activeUser : activeCpu;
    const teamName = isUser ? userName : cpuName;
    const phase = pickPhase();

    if (phase === "arbitre") {
      events.push({ minute, text: randomOf(T.arbitre), team: null, points: 0, important: false });
      return;
    }

    if (phase === "carton_jaune" || phase === "carton_rouge") {
      // le carton sanctionne l'équipe qui commet la faute : on tire l'équipe fautive au hasard
      giveCard(minute, Math.random() < 0.5 ? "user" : "cpu", phase);
      return;
    }

    if (phase === "essai_penalite") {
      events.push({
        minute,
        text: `Geste d'antijeu manifeste pour empêcher une action d'essai... Essai de pénalité accordé à <strong>${teamName}</strong> !`,
        team, points: 7, important: true, kind: "essai_penalite"
      });
      return;
    }

    if (phase === "essai") {
      const pool = Math.random() < 0.35 ? T.essai_avant : T.essai_arriere;
      const [role, tpl] = randomOf(pool);
      const points = Math.random() < 0.75 ? 7 : 5; // transformé ou non
      const scorer = pickPlayerObj(active, role);
      let text = withName(tpl, (scorer && scorer.name) || teamName);
      if (points === 7) {
        const kicker = pickPlayerObj(active, "kicker");
        if (kicker) text += ` Transformation réussie par <strong>${kicker.name}</strong>.`;
        TR[team].addStat(kicker, "transformations");
      } else {
        text += " (transformation manquée)";
      }
      const S = TR[team];
      S.addStat(scorer, "essais");
      S.addStat(scorer, "metres", randInt(5, 45));
      if (role === "finisher" && Math.random() < 0.5) S.addStat(scorer, "cassees");
      events.push({ minute, text, team, points, important: true, kind: "essai" });
      return;
    }

    if (phase === "penalite" || phase === "dropgoal") {
      const [role, tpl] = randomOf(T[phase]);
      const kicker = pickPlayerObj(active, role);
      TR[team].addStat(kicker, phase === "dropgoal" ? "drops" : "penalites");
      events.push({
        minute,
        text: withName(tpl, (kicker && kicker.name) || teamName),
        team, points: 3, important: phase === "dropgoal", kind: phase === "dropgoal" ? "drop" : "penalite"
      });
      return;
    }

    // Phases sans points : conquête, jeu courant, jeu au pied, défense, erreurs
    const [role, tpl] = randomOf(T[phase]);
    const actor = pickPlayerObj(active, role);
    TR[team].applyTag(actor, tpl);
    events.push({ minute, text: withName(tpl, (actor && actor.name) || teamName), team, points: 0, important: false });
  }

  // ---------------------------------------------------------
  // DÉROULÉ CHRONOLOGIQUE : temps forts + remplacements dans l'ordre,
  // pour que les remplaçants entrés en jeu puissent ensuite être cités.
  // ---------------------------------------------------------
  let m = 3;
  while (m < 80) {
    queue.push({ minute: m, order: 1, kind: "play" });
    m += 4 + Math.floor(Math.random() * 8);
  }
  pickSubMinutes(userBanc).forEach(min => queue.push({ minute: min, order: 0, kind: "sub-user" }));
  pickSubMinutes(cpuBanc).forEach(min => queue.push({ minute: min, order: 0, kind: "sub-cpu" }));

  while (queue.length > 0) {
    queue.sort((a, b) => a.minute - b.minute || a.order - b.order);
    const item = queue.shift();
    if (item.kind === "sub-user") applySub(item.minute, "user");
    else if (item.kind === "sub-cpu") applySub(item.minute, "cpu");
    else if (item.kind === "return") returnFromBin(item.minute, item.side, item.player);
    else playMoment(item.minute);
  }

  // ---------------------------------------------------------
  // COUP DE SIFFLET FINAL + ambiance de fin de match selon le résultat
  // ---------------------------------------------------------
  activeUser.forEach(p => TR.user.endStint(p, 80));   // les joueurs encore sur le terrain au coup de sifflet final
  activeCpu.forEach(p => TR.cpu.endStint(p, 80));
  TR.user.addBaselineStats();
  TR.cpu.addBaselineStats();

  let userPts = 0, cpuPts = 0;
  events.forEach(e => {
    if (e.points) {
      if (e.team === "user") userPts += e.points;
      else cpuPts += e.points;
    }
  });

  events.push({ minute: 80, text: "Coup de sifflet final ! 🏉", team: null, points: 0, important: true });
  events.push({ minute: 80, text: randomOf(T.apres_match), team: null, points: 0, important: false });

  if (userPts !== cpuPts) {
    const winner = userPts > cpuPts ? userName : cpuName;
    const loser = userPts > cpuPts ? cpuName : userName;
    const text = Math.random() < 0.5
      ? `Une victoire fêtée comme il se doit dans le vestiaire de <strong>${winner}</strong> : les chants résonnent dans tout le stade !`
      : `Conférence de presse électrique chez <strong>${loser}</strong> : le coach n'a pas du tout apprécié la prestation de ses avants.`;
    events.push({ minute: 80, text, team: null, points: 0, important: false });
  }

  events.playerStats = TR.user.ustats;      // statistiques individuelles de l'équipe de l'utilisateur pour ce match
  events.cpuPlayerStats = TR.cpu.ustats;    // et de l'équipe adverse (utilisée par le Match Versus)
  return events;
}


// =========================================================
// MATCH VERSUS — match en direct entre deux joueurs connectés
// ===== VERSUS : DEBUT =====
//
// Déroulement : défi (document « versus/<id> » dans Firestore) -> acceptation -> l'hôte (celui qui a lancé le défi)
// simule le match UNE fois et l'enregistre -> les deux écrans rejouent le même commentaire au même moment.
//
// HORLOGE COMMUNE : les deux appareils n'ont jamais exactement la même heure. Toutes les dates du match (coup d'envoi,
// durée de validité du défi, battements de cœur) sont donc exprimées en HEURE DU SERVEUR : chaque appareil mesure son
// écart avec le serveur Firebase (versusMeasureClock) et lit le match sur cette horloge commune.
//
// ABANDON : chaque écran envoie un « battement de cœur » toutes les HB_MS. Un joueur n'est déclaré parti que si son
// battement n'a PAS changé pendant STALE_MS, mesuré sur l'horloge de l'appareil qui observe (aucun écart d'horloge possible).
// Un joueur encore en ligne n'est jamais mis en défaite : on attend qu'il ait terminé de regarder le match.
// =========================================================
const VERSUS_CFG = Object.assign({
  HB_MS: 4000,             // battement de cœur envoyé pendant un défi ou un match
  STALE_MS: 30000,         // sans nouveau battement de l'adversaire pendant ce délai (et après vérification auprès du serveur) : il a quitté la partie
  POLL_MS: 9000,           // sans message du serveur pendant ce délai, on interroge directement le serveur toutes les POLL_MS/2
  HARD_CAP_MS: 60000,      // fin du match + ce délai : si l'adversaire est toujours en ligne, le résultat normal est validé
  EXPIRE_MS: 60000,        // durée de validité d'un défi
  START_DELAY_MS: 4000,    // délai avant le coup d'envoi (les deux écrans démarrent ensemble)
  DELAY_SCALE: 1,          // 1 = vitesse normale du commentaire
  FORFEIT_SCORE: 28,       // score d'une victoire par forfait
  REWARD: 300,             // RUGBIZ gagnés par victoire
  REWARD_ON_FORFEIT: false,// une victoire par forfait rapporte-t-elle des RUGBIZ ? (non : évite les échanges entre deux comptes)
  DAILY_REWARDS_MAX: 5,    // victoires récompensées par jour (même jour de référence que les packs quotidiens)
  PRESENCE_FRESH_MS: 90000 // un joueur est « connecté » s'il a donné signe de vie dans ce délai (sa présence est renouvelée toutes les 25 s)
}, (typeof window !== "undefined" && window.__VERSUS_CFG) || {});

// ---- État (une partie des données est enregistrée dans le compte : voir saveData) ----
let versusActive = null;                  // id du défi / match en cours (enregistré : permet de retrouver un match après une déconnexion)
let versusRecord = { played: 0, wins: 0, draws: 0, losses: 0 };
let versusHistory = [];                   // derniers matchs Versus
let versusPlayerStats = {};               // statistiques cumulées des joueurs en Versus (tableau à part)
let versusStatsVersion = 0;
let versusRewardState = { day: "", n: 0 }; // victoires récompensées aujourd'hui

let versusDoc = null;                     // dernier état connu du document du défi / match
let versusUnsub = null;                   // écoute du document
let versusIncomingUnsub = null;           // écoute des défis reçus
let versusLobbyUnsub = null;              // écoute des joueurs connectés
let versusTimer = null;                   // horloge : battement, lecture du match, délais
let versusSeen = { value: null, at: 0 };  // dernier battement de l'adversaire observé (et quand, sur l'horloge de CET appareil)
let versusLastHb = 0;
let versusSimulating = false, versusForfeiting = false, versusMarkingDone = false;
let versusShown = 0;                      // nombre de lignes de commentaire déjà affichées
let versusIncoming = [];                  // défis reçus en attente
let versusLobby = [];                     // joueurs connectés
let versusLobbyError = "";                // lecture de la liste impossible (règles Firestore...)
let versusRulesError = "";                // écoute des défis impossible (règles Firestore...)
let versusLobbyInfo = { seen: 0, self: 0, stale: 0 };   // ce que le jeu a lu dans « presence »
let versusNotice = "";                    // message affiché (refus, expiration...)
let versusLastResult = null;              // dernier résultat, affiché jusqu'au prochain défi
let versusServerOffset = 0;               // heure du serveur - heure de cet appareil (ms)
let versusClockInfo = null;               // dernière mesure : { offset, rtt }
const VERSUS_BUILD = "2026-12-20-c";      // identifiant de version, repris dans le rapport technique
let versusLog = [];                       // journal technique (visible dans « Détails techniques »)
let versusLastSnapAt = 0, versusLastPoll = 0, versusPolling = false;   // dernier signe reçu du serveur pour ce match
let versusDoneIds = [];                   // matchs déjà comptés : un match n'est jamais compté deux fois
let versusWakeLock = null;                // empêche l'écran de s'éteindre pendant un match (téléphone)
let versusTechOpen = false;
let versusEventsBound = false;
function versusLogEvent(code) {
  versusLog.push([new Date().toLocaleTimeString("fr-FR"), code]);
  if (versusLog.length > 80) versusLog.shift();
}
const versusApplied = new Set();
let matchSub = "pve";                     // sous-onglet de « Match » : "pve" (contre l'IA) ou "versus"

const versusMyUid = () => (currentUser && currentUser.uid) || null;
const versusMyName = () => (currentUser && (currentUser.displayName || (currentUser.email || "").split("@")[0])) || "Joueur";
const versusRef = id => db.collection("versus").doc(id);
const versusSide = d => (d.fromUid === versusMyUid() ? "from" : "to");
// Tant qu'un défi ou un match est en cours, la composition (titulaires, remplaçants, type de banc) est verrouillée
function versusLocked() { return !!versusActive; }

// ---- Horloge commune (heure du serveur) ----
const versusNow = () => Date.now() + versusServerOffset;

// Mesure l'écart entre l'horloge de cet appareil et celle du serveur Firebase (3 essais, on garde le plus rapide)
async function versusMeasureClock() {
  const uid = versusMyUid();
  if (!uid) return;
  const ref = db.collection("versus").doc("clock-" + uid);
  let best = null;
  const measure = async () => {
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await ref.set({ uid, at: firebase.firestore.FieldValue.serverTimestamp() });
      const snap = await ref.get({ source: "server" });
      const t1 = Date.now();
      const ts = snap.exists ? snap.data().at : null;
      const ms = ts && ts.toMillis ? ts.toMillis() : null;
      if (ms !== null && (!best || t1 - t0 < best.rtt)) best = { rtt: t1 - t0, offset: ms - Math.round((t0 + t1) / 2) };
    }
  };
  try { await Promise.race([measure(), new Promise((_, rej) => setTimeout(() => rej(new Error("délai dépassé")), 4000))]); } catch (e) { /* on garde la meilleure mesure obtenue, sinon l'ancienne */ }
  if (best) { versusServerOffset = best.offset; versusClockInfo = best; versusLogEvent(`horloge : écart ${(best.offset / 1000).toFixed(1)} s (aller-retour ${best.rtt} ms)`); }
  else versusLogEvent("horloge : mesure impossible");
}

// ---- Compositions ----
function snapPlayer(p, captain = false) {
  const o = { name: p.name, team: p.team, rarity: p.rarity, positions: [...(p.positions || [])], nat: p.nat || "FRA",
    note: getPlayerNote(p) + (captain ? CAPTAIN_BONUS : 0), stats: getPlayerStats(p) };
  if (captain) o.captain = true;   // le brassard apparaît sur la carte, chez les deux joueurs
  return o;
}

function versusRosterReady() {
  const missing = EQUIPE_SLOTS.filter(s => !s.remplacant && !equipe[s.id]).length;
  const bench = getBancSlots();
  return { ok: missing === 0, missing, benchFilled: bench.filter(s => equipe[s.id]).length, benchTotal: bench.length };
}

// Photo de ta composition au moment du défi : le match se joue sur cette copie
function buildVersusRoster() {
  return {
    banc: currentBanc,
    titulaires: EQUIPE_SLOTS.filter(s => !s.remplacant).map(s => ({ id: s.id, p: snapPlayer(equipe[s.id], getCardKey(equipe[s.id]) === currentCaptainKey()) })),
    bench: getBancSlots().filter(s => equipe[s.id]).map(s => ({ id: s.id, p: snapPlayer(equipe[s.id]) }))
  };
}

function versusRosterLists(r) {
  const mk = e => ({ ...e.p, _snap: true });
  return { titulaires: r.titulaires.map(mk), bench: r.bench.map(mk) };
}

// ---- Simulation (faite une seule fois, par l'hôte) ----
function simulateVersus(d) {
  const f = versusRosterLists(d.rosterFrom), t = versusRosterLists(d.rosterTo);
  const rf = computeTeamRating(f.titulaires), rt = computeTeamRating(t.titulaires);
  const adv = 0.5 + Math.max(-0.3, Math.min(0.3, (rf - rt) / 100));
  const ev = generateMatchEvents(d.from.name, d.to.name, adv, f.titulaires, f.bench, t.titulaires, t.bench);
  let fs = 0, ts = 0, at = 0;
  const schedule = [];
  const events = ev.map(e => {
    schedule.push(Math.round(at));
    at += (e.important ? 1100 : 550) * VERSUS_CFG.DELAY_SCALE;
    if (e.points) { if (e.team === "user") fs += e.points; else ts += e.points; }
    const o = { minute: e.minute, text: e.text, team: e.team || null, points: e.points || 0, important: !!e.important };
    if (e.isSub) o.isSub = true;
    if (e.isCard) o.isCard = true;
    if (e.field) o.field = e.field;
    return o;
  });
  return {
    events, schedule, duration: Math.round(at),
    result: { fromScore: fs, toScore: ts, winner: fs > ts ? "from" : (ts > fs ? "to" : "draw") },
    statsFrom: serializeStatsObj(ev.playerStats), statsTo: serializeStatsObj(ev.cpuPlayerStats)
  };
}

// ---- Défi ----
function versusErrorText(e, what) {
  if (e && e.code === "permission-denied") return `Impossible ${what} : les règles Firestore refusent l'accès à la collection « versus ».`;
  return `Impossible ${what} : ${e && e.message ? e.message : "erreur"}`;
}

function versusStatusMessage(d) {
  const side = versusSide(d), opp = side === "from" ? d.to.name : d.from.name;
  if (d.status === "declined") {
    if (d.reason === "busy") return `${opp} est déjà en match ou en défi.`;
    if (d.reason === "team_incomplete") return `${opp} n'a pas encore une composition complète.`;
    return `${opp} a refusé ton défi.`;
  }
  if (d.status === "expired") return "Défi expiré : pas de réponse.";
  if (d.status === "cancelled") return d.reason === "host_left" ? "Ton adversaire a quitté avant le coup d'envoi : match annulé." : (side === "from" ? "Défi annulé." : `${opp} a annulé son défi.`);
  return "";
}

async function versusSendChallenge(uid, name) {
  if (versusLocked() || matchInProgress) { versusNotice = "Tu as déjà un match ou un défi en cours."; renderVersusIfVisible(); return; }
  const ready = versusRosterReady();
  if (!ready.ok) { versusNotice = `Ta composition est incomplète : il te manque ${ready.missing} titulaire${ready.missing > 1 ? "s" : ""} dans « Mon Équipe ».`; renderVersusIfVisible(); return; }
  await versusMeasureClock();
  const me = versusMyUid(), now = versusNow();
  const id = now.toString(36) + "-" + me.slice(0, 6);
  const d = {
    id, fromUid: me, toUid: uid, participants: [me, uid], from: { uid: me, name: versusMyName() }, to: { uid, name },
    status: "pending", createdAt: now, expiresAt: now + VERSUS_CFG.EXPIRE_MS, rosterFrom: buildVersusRoster(), hbFrom: now
  };
  versusNotice = ""; versusLastResult = null;
  try { await versusRef(id).set(d); }
  catch (e) { versusNotice = versusErrorText(e, "d'envoyer le défi"); renderVersusIfVisible(); return; }
  versusActive = id;
  versusLogEvent("défi envoyé");
  saveToFirebase();
  versusWatch(id);
  updateEquipeLockNote();
  renderVersusIfVisible();
}

async function versusCancelChallenge() {
  const d = versusDoc;
  if (!d || d.status !== "pending" || versusSide(d) !== "from") return;
  try { await versusRef(d.id).update({ status: "cancelled", reason: "host_cancel" }); } catch (e) { /* le document sera nettoyé à la prochaine mise à jour */ }
}

async function versusAccept(d) {
  const ready = versusRosterReady();
  if (!ready.ok) { versusDecline(d, "team_incomplete"); versusNotice = "Ton adversaire a été prévenu : ta composition est incomplète."; renderVersusIfVisible(); return; }
  if (versusLocked() || matchInProgress) { versusDecline(d, "busy"); return; }
  await versusMeasureClock();
  try {
    const snap = await versusRef(d.id).get();
    const cur = snap.exists ? snap.data() : null;
    if (!cur || cur.status !== "pending" || versusNow() > cur.expiresAt) { versusNotice = "Ce défi n'est plus valable."; versusIncoming = []; versusShowIncoming(); renderVersusIfVisible(); return; }
    await versusRef(d.id).update({ status: "accepted", acceptedAt: versusNow(), rosterTo: buildVersusRoster(), hbTo: versusNow() });
  } catch (e) { versusNotice = versusErrorText(e, "d'accepter le défi"); renderVersusIfVisible(); return; }
  versusActive = d.id; versusNotice = ""; versusLastResult = null;
  versusLogEvent("défi accepté");
  saveToFirebase();
  versusWatch(d.id);
  versusIncoming = []; versusShowIncoming();
  updateEquipeLockNote();
  versusOpenTab();
}

function versusDecline(d, reason = "refused") {
  versusRef(d.id).update({ status: "declined", reason }).catch(() => {});
  versusIncoming = versusIncoming.filter(x => x.id !== d.id);
  versusShowIncoming();
}

// ---- Écoute du match ----
function versusWatch(id) {
  versusStopWatch();
  versusSeen = { value: null, at: Date.now() };
  versusShown = 0; versusLastHb = 0; versusSimulating = false; versusForfeiting = false; versusMarkingDone = false;
  versusLastSnapAt = Date.now();
  versusLogEvent("écoute du match " + id);
  versusSubscribe(id, 0);
  if (!versusTimer) versusTimer = setInterval(versusTick, 250);
}

function versusSubscribe(id, tries) {
  versusUnsub = versusRef(id).onSnapshot(snap => {
    const meta = snap.metadata || {};
    if (!snap.exists) {
      // Un document « absent » venant du cache local veut seulement dire que le serveur n'a pas encore répondu
      // (connexion lente ou coupée). On attend : ce n'est PAS une suppression.
      versusLogEvent("message : document absent" + (meta.fromCache ? " (cache local, serveur pas encore joint)" : " (serveur)"));
      if (meta.fromCache) return;
      versusRef(id).get({ source: "server" }).then(s2 => { if (!s2.exists && versusActive === id) versusClear("Le défi n'existe plus."); }).catch(() => {});
      return;
    }
    if (!meta.hasPendingWrites) versusLastSnapAt = Date.now();
    versusOnDoc(snap.data());
  }, err => {
    versusLogEvent("écoute interrompue : " + ((err && err.code) || "?"));
    versusStopWatch();
    if (tries < 20) setTimeout(() => { if (versusActive === id && !versusUnsub) versusSubscribe(id, tries + 1); }, 2000);   // on se réabonne
  });
}

// Interrogation directe du serveur : prend le relais si l'écoute en temps réel est en retard ou interrompue
async function versusPoll(id) {
  if (versusPolling) return;
  versusPolling = true;
  try {
    const snap = await versusRef(id).get({ source: "server" });
    versusLastPoll = Date.now();
    if (snap.exists && versusActive === id) { versusLogEvent("relevé direct du serveur"); versusLastSnapAt = Date.now(); versusOnDoc(snap.data()); }
  } catch (e) { versusLastPoll = Date.now(); versusLogEvent("relevé direct impossible : " + ((e && e.code) || "?")); }
  finally { versusPolling = false; }
}

// Garde l'écran allumé pendant un match (sur téléphone, un écran qui s'éteint coupe la connexion)
async function versusKeepAwake(on) {
  try {
    if (on && navigator.wakeLock && !versusWakeLock) {
      versusWakeLock = await navigator.wakeLock.request("screen");
      versusWakeLock.addEventListener("release", () => { versusWakeLock = null; });
      versusLogEvent("écran maintenu allumé");
    } else if (!on && versusWakeLock) { await versusWakeLock.release(); versusWakeLock = null; }
  } catch (e) { versusLogEvent("écran : maintien impossible"); }
}

function versusBindEvents() {
  if (versusEventsBound) return;
  versusEventsBound = true;
  document.addEventListener("visibilitychange", () => {
    versusLogEvent("page " + (document.visibilityState === "visible" ? "visible" : "masquée"));
    if (document.visibilityState === "visible" && versusDoc) {
      versusLastHb = 0;                                  // signe de vie immédiat
      versusPoll(versusDoc.id);                          // état à jour
      if (versusDoc.status === "running") versusKeepAwake(true);
    }
  });
  window.addEventListener("online", () => { versusLogEvent("réseau rétabli"); versusLastHb = 0; if (versusDoc) versusPoll(versusDoc.id); });
  window.addEventListener("offline", () => versusLogEvent("réseau perdu"));
}

function versusStopWatch() {
  if (versusUnsub) { versusUnsub(); versusUnsub = null; }
}

function versusClear(msg) {
  versusStopWatch();
  versusDoc = null; versusShown = 0;
  versusKeepAwake(false);
  versusLogEvent("match fermé : " + (msg || "—"));
  if (msg !== undefined) versusNotice = msg;
  if (versusActive) { versusActive = null; saveToFirebase(); }
  updateEquipeLockNote();
  renderVersusIfVisible();
}

function versusOnDoc(d) {
  const prev = versusDoc;
  versusDoc = d;
  const side = versusSide(d), oppHb = side === "from" ? d.hbTo : d.hbFrom;
  if (oppHb !== versusSeen.value) versusSeen = { value: oppHb, at: Date.now() };   // l'adversaire vient de donner signe de vie
  if (!prev || prev.status !== d.status) versusLogEvent("statut : " + d.status);
  if (d.status === "finished") { versusApplyResult(d); return; }
  if (d.status === "declined" || d.status === "expired" || d.status === "cancelled") { versusClear(versusStatusMessage(d)); return; }
  if (d.status === "accepted" && side === "from" && !versusSimulating) versusStartSimulation(d);
  if (d.status === "running" && (!prev || prev.status !== "running")) {
    versusKeepAwake(true);
    if (!versusTabVisible()) versusOpenTab();   // le match démarre : on y amène le joueur
  }
  if (!prev || prev.status !== d.status) renderVersusIfVisible();
  else if (d.status === "running") renderVersusLive();
}

async function versusStartSimulation(d) {
  versusSimulating = true;
  try {
    const snap = await versusRef(d.id).get();
    if (!snap.exists || snap.data().status !== "accepted") return;
    const sim = simulateVersus(snap.data());
    await versusRef(d.id).update({
      status: "running", startAt: versusNow() + VERSUS_CFG.START_DELAY_MS, schedule: sim.schedule, events: sim.events,
      duration: sim.duration, result: sim.result, statsFrom: sim.statsFrom, statsTo: sim.statsTo, hbFrom: versusNow()
    });
  } catch (e) { console.error("Simulation Versus :", e); versusSimulating = false; }
}

// ---- Horloge : battement, lecture du match, fin, abandons ----
function versusTick() {
  versusTickIncoming();
  const d = versusDoc;
  if (!d) return;
  const now = versusNow(), local = Date.now(), side = versusSide(d), mine = side === "from" ? "hbFrom" : "hbTo";
  if ((d.status === "pending" || d.status === "accepted" || d.status === "running") && local - versusLastHb >= VERSUS_CFG.HB_MS) {
    versusLastHb = local;
    versusRef(d.id).update({ [mine]: now }).catch(e => versusLogEvent("battement non envoyé : " + ((e && e.code) || "?")));
  }
  if ((d.status === "accepted" || d.status === "running") && !versusPolling && local - versusLastSnapAt > VERSUS_CFG.POLL_MS && local - versusLastPoll > VERSUS_CFG.POLL_MS / 2) versusPoll(d.id);
  if (d.status === "pending") {
    if (side === "from") {
      if (now > d.expiresAt) versusRef(d.id).update({ status: "expired" }).catch(() => {});
      else renderVersusWaitTimer(d);
    }
  } else if (d.status === "accepted") {
    // l'hôte lance la simulation dès qu'il voit l'acceptation ; s'il a quitté, le match est annulé
    if (side === "to" && local - versusSeen.at > VERSUS_CFG.STALE_MS) versusCancelIfHostGone(d);
  } else if (d.status === "running") {
    versusTickRunning(d, now, local, side);
  }
}

function versusTickRunning(d, now, local, side) {
  const elapsed = now - d.startAt;
  let n = 0;
  while (n < d.schedule.length && d.schedule[n] <= elapsed) n++;
  if (n !== versusShown) { versusShown = n; renderVersusLive(); }
  else if (elapsed < 0) renderVersusLive();   // compte à rebours avant le coup d'envoi
  updateVersusSync();

  const end = d.startAt + d.duration;
  const doneMine = side === "from" ? d.doneFrom : d.doneTo;
  const oppSilent = local - versusSeen.at > VERSUS_CFG.STALE_MS;   // aucun nouveau battement de l'adversaire depuis STALE_MS
  if (d.doneFrom && d.doneTo) { versusFinishNormally(d); return; }
  if (now < end) {
    // pendant le match : sans nouvelles de l'adversaire, il a quitté -> défaite pour lui
    if (oppSilent) versusForfeit(d, side === "from" ? "to" : "from", `plus aucun signe de vie de l'adversaire depuis ${Math.round(VERSUS_CFG.STALE_MS / 1000)} s`);
    return;
  }
  if (!doneMine && !versusMarkingDone && now >= end + 400) {
    versusMarkingDone = true;
    versusRef(d.id).update({ [side === "from" ? "doneFrom" : "doneTo"]: true }).catch(() => { versusMarkingDone = false; });
  }
  // fin du match : on attend que l'autre écran ait lui aussi terminé. Un adversaire encore en ligne n'est jamais pénalisé.
  if (oppSilent) versusForfeit(d, versusChooseLoser(d), "adversaire déconnecté avant la fin du match");
  else if (now >= end + VERSUS_CFG.HARD_CAP_MS) versusFinishNormally(d);
}

function versusChooseLoser(d) {
  if (d.doneFrom && !d.doneTo) return "to";
  if (d.doneTo && !d.doneFrom) return "from";
  return (d.hbFrom || 0) <= (d.hbTo || 0) ? "from" : "to";   // personne n'a terminé : le premier parti perd
}

async function versusFinishNormally(d) {
  if (versusForfeiting) return;
  versusForfeiting = true;
  try {
    const snap = await versusRef(d.id).get();
    if (snap.exists && snap.data().status === "running") await versusRef(d.id).update({ status: "finished", finishedAt: versusNow() });
  } catch (e) { versusForfeiting = false; }
}

// Annule un match non démarré si l'hôte a disparu (après vérification auprès du serveur)
async function versusCancelIfHostGone(d) {
  if (versusForfeiting) return;
  versusForfeiting = true;
  let final = false;
  try {
    const snap = await versusRef(d.id).get({ source: "server" });
    const cur = snap.exists ? snap.data() : null;
    if (!cur || cur.status !== "accepted") return;
    if (cur.hbFrom !== versusSeen.value) { versusSeen = { value: cur.hbFrom, at: Date.now() }; versusLogEvent("annulation évitée : l'hôte est en ligne"); return; }
    await versusRef(d.id).update({ status: "cancelled", reason: "host_left" });
    final = true;
  } catch (e) { versusLogEvent("annulation impossible : " + ((e && e.code) || "?")); }
  finally { if (!final) versusForfeiting = false; }
}

// Défaite par forfait : seulement si le serveur confirme que l'adversaire est réellement silencieux
async function versusForfeit(d, loserSide, reason) {
  if (versusForfeiting) return;
  versusForfeiting = true;
  let final = false;
  try {
    const snap = await versusRef(d.id).get({ source: "server" });
    const cur = snap.exists ? snap.data() : null;
    if (!cur || cur.status !== "running") { final = !!cur; return; }
    const oppHb = versusSide(cur) === "from" ? cur.hbTo : cur.hbFrom;
    if (oppHb !== versusSeen.value) { versusSeen = { value: oppHb, at: Date.now() }; versusLogEvent("forfait évité : l'adversaire est en ligne (vérifié auprès du serveur)"); return; }
    const F = VERSUS_CFG.FORFEIT_SCORE;
    versusLogEvent("forfait : " + (reason || ""));
    await versusRef(d.id).update({
      status: "finished", finishedAt: versusNow(), forfeitBy: loserSide === "from" ? cur.fromUid : cur.toUid, forfeitReason: reason || "",
      result: { fromScore: loserSide === "from" ? 0 : F, toScore: loserSide === "to" ? 0 : F, winner: loserSide === "from" ? "to" : "from" }
    });
    final = true;
  } catch (e) { versusLogEvent("forfait impossible : " + ((e && e.code) || "?")); }
  finally { if (!final) versusForfeiting = false; }
}

// ---- Résultat : appliqué une seule fois à ce compte ----
function versusApplyResult(d) {
  if (versusApplied.has(d.id)) return;
  versusApplied.add(d.id);
  if (versusDoneIds.includes(d.id)) {   // déjà compté lors d'une session précédente : on nettoie seulement
    versusLogEvent("match déjà compté : ignoré");
    versusStopWatch(); versusKeepAwake(false);
    versusDoc = null; versusShown = 0;
    if (versusActive) { versusActive = null; saveToFirebase(); }
    updateEquipeLockNote(); renderVersusIfVisible();
    return;
  }
  const side = versusSide(d), forfeit = !!d.forfeitBy, r = d.result;
  const myScore = side === "from" ? r.fromScore : r.toScore, oppScore = side === "from" ? r.toScore : r.fromScore;
  const result = r.winner === "draw" ? "draw" : (r.winner === side ? "win" : "loss");
  const opponent = side === "from" ? d.to.name : d.from.name;

  versusRecord.played++;
  if (result === "win") versusRecord.wins++; else if (result === "loss") versusRecord.losses++; else versusRecord.draws++;

  // statistiques des joueurs : seulement si le match est allé à son terme
  if (!forfeit) {
    const mine = playerStatsFromArray(side === "from" ? d.statsFrom : d.statsTo);
    Object.entries(mine).forEach(([key, st]) => {
      if (!versusPlayerStats[key]) versusPlayerStats[key] = zeroPlayerStats();
      addPlayerStats(versusPlayerStats[key], st);
    });
    versusStatsVersion++;
  }

  // RUGBIZ : victoire seulement ; pas de gain sur un forfait ; plafond quotidien
  let reward = 0, rewardNote = "";
  if (result === "win") {
    if (forfeit && !VERSUS_CFG.REWARD_ON_FORFEIT) rewardNote = "Victoire par forfait : pas de RUGBIZ.";
    else {
      const today = getTodayStr();
      if (versusRewardState.day !== today) versusRewardState = { day: today, n: 0 };
      if (versusRewardState.n >= VERSUS_CFG.DAILY_REWARDS_MAX) rewardNote = `Limite atteinte : ${VERSUS_CFG.DAILY_REWARDS_MAX} victoires récompensées par jour.`;
      else { versusRewardState.n++; reward = VERSUS_CFG.REWARD; coins += reward; }
    }
  }

  versusHistory.unshift({ result, myScore, oppScore, opponent, forfeit, reward, at: Date.now() });
  if (versusHistory.length > 10) versusHistory.length = 10;
  versusLastResult = { result, myScore, oppScore, opponent, forfeit, reward, rewardNote, forfeitByMe: forfeit && d.forfeitBy === versusMyUid(), forfeitReason: d.forfeitReason || "" };
  versusNotice = "";

  versusDoneIds.push(d.id);
  if (versusDoneIds.length > 20) versusDoneIds.shift();
  renderVersusStatsTable();
  versusLogEvent(`résultat : ${result} ${myScore}-${oppScore}${forfeit ? " (forfait" + (d.forfeitReason ? " : " + d.forfeitReason : "") + ")" : ""}`);
  versusStopWatch(); versusKeepAwake(false);
  versusDoc = null; versusShown = 0; versusActive = null;
  saveToFirebase();
  updateCoinsDisplay();
  updateEquipeLockNote();
  renderVersusIfVisible();
}

// ---- Démarrage : retrouver un défi ou un match en cours (reconnexion, rechargement) ----
async function versusInit() {
  versusListenIncoming();
  if (!versusTimer) versusTimer = setInterval(versusTick, 250);
  versusBindEvents();
  await versusMeasureClock();
  if (!versusActive) return;
  try {
    let snap;
    try { snap = await versusRef(versusActive).get({ source: "server" }); } catch (e) { snap = await versusRef(versusActive).get(); }
    if (!snap.exists) { versusClear(""); return; }
    const d = snap.data();
    if (d.status === "finished") { versusDoc = d; versusApplyResult(d); return; }
    versusWatch(versusActive);
  } catch (e) { /* on réessaiera à la prochaine ouverture */ }
}

function versusReset() {   // déconnexion
  versusStopWatch();
  if (versusIncomingUnsub) { versusIncomingUnsub(); versusIncomingUnsub = null; }
  versusStopLobby();
  if (versusTimer) { clearInterval(versusTimer); versusTimer = null; }
  versusDoc = null; versusIncoming = []; versusLobby = []; versusNotice = ""; versusLastResult = null; versusShown = 0;
  const box = document.getElementById("versus-challenge-modal");
  if (box) box.remove();
}

// ---- Défis reçus et joueurs connectés ----
function versusListenIncoming() {
  if (versusIncomingUnsub) versusIncomingUnsub();
  const uid = versusMyUid();
  if (!uid) return;
  versusIncomingUnsub = db.collection("versus").where("toUid", "==", uid).where("status", "==", "pending").onSnapshot(snap => {
    versusRulesError = "";
    const list = [];
    snap.forEach(doc => list.push(doc.data()));
    versusIncoming = list.filter(d => versusNow() < d.expiresAt);
    versusShowIncoming();
  }, err => {
    versusRulesError = (err && err.code === "permission-denied") ? "denied" : ((err && err.message) || "erreur");
    renderVersusIfVisible();
  });
}

function versusStartLobby() {
  if (versusLobbyUnsub) return;
  versusLobbyUnsub = db.collection("presence").onSnapshot(snap => {
    const docs = [];
    snap.forEach(doc => docs.push({ id: doc.id, d: doc.data() || {} }));
    const msOf = ts => (ts && ts.toMillis ? ts.toMillis() : (typeof ts === "number" ? ts : null));
    // Référence = l'heure la plus récente vue sur le serveur (ta propre présence est renouvelée toutes les 25 s) :
    // aucun écart avec l'horloge de ton appareil ne peut faire passer les autres joueurs pour inactifs.
    const times = docs.map(x => msOf(x.d.lastSeen)).filter(x => x !== null);
    const ref = times.length ? Math.max(...times) : Date.now();
    let stale = 0, self = 0;
    const list = [];
    docs.forEach(({ id, d }) => {
      if (id === versusMyUid()) { self++; return; }
      const ms = msOf(d.lastSeen);
      if (ms !== null && ref - ms >= VERSUS_CFG.PRESENCE_FRESH_MS) { stale++; return; }
      list.push({ uid: id, name: d.username || "Joueur" });
    });
    list.sort((a, b) => a.name.localeCompare(b.name));
    versusLobby = list;
    versusLobbyInfo = { seen: docs.length, self, stale };
    versusLobbyError = "";
    renderVersusLobby();
  }, err => {
    versusLobby = [];
    versusLobbyError = (err && err.code === "permission-denied") ? "denied" : ((err && err.message) || "erreur");
    renderVersusLobby();
  });
}

function versusStopLobby() {
  if (versusLobbyUnsub) { versusLobbyUnsub(); versusLobbyUnsub = null; }
}
// ===== VERSUS : FIN =====

// =========================================================
// MATCH VERSUS — interface
// ===== VERSUS UI : DEBUT =====
// =========================================================
let matchSubtabsBound = false;

function setupMatchSubtabs() {
  if (matchSubtabsBound) return;
  matchSubtabsBound = true;
  document.querySelectorAll(".match-subtab").forEach(b => b.addEventListener("click", () => setMatchSub(b.dataset.sub)));
}

function setMatchSub(sub) {
  matchSub = sub;
  document.querySelectorAll(".match-subtab").forEach(b => b.classList.toggle("active", b.dataset.sub === sub));
  const pve = document.getElementById("match-container"), vs = document.getElementById("versus-container");
  if (pve) pve.classList.toggle("hidden", sub !== "pve");
  if (vs) vs.classList.toggle("hidden", sub !== "versus");
  renderMatchTab();
}

// Affiche le contenu du sous-onglet actif (appelé à l'ouverture de l'onglet Match)
function renderMatchTab() {
  if (matchSub === "versus") { versusStartLobby(); renderVersus(); }
  else { versusStopLobby(); renderMatch(); }
}

function versusOpenTab() {
  const nav = document.querySelector('.nav-btn[data-tab="match"]');
  if (nav) nav.click();
  setMatchSub("versus");
}

function versusTabVisible() {
  const tab = document.getElementById("tab-match");
  return matchSub === "versus" && !!tab && tab.classList.contains("active");
}
function renderVersusIfVisible() { if (versusTabVisible()) renderVersus(); }

// Bandeau « composition verrouillée » dans Mon Équipe
function updateEquipeLockNote() {
  const el = document.getElementById("equipe-lock");
  if (!el) return;
  el.classList.toggle("hidden", !versusLocked());
  el.textContent = versusLocked() ? "🔒 Match Versus en cours : ta composition (titulaires, remplaçants et type de banc) est verrouillée jusqu'à la fin du match." : "";
}

// ---- Défi reçu (fenêtre visible depuis n'importe quel onglet) ----
function versusShowIncoming() {
  let box = document.getElementById("versus-challenge-modal");
  const list = versusIncoming.filter(d => versusNow() < d.expiresAt);
  if (!list.length) { if (box) box.remove(); return; }
  if (versusLocked() || matchInProgress) {   // déjà occupé : on prévient l'adversaire
    list.forEach(d => versusRef(d.id).update({ status: "declined", reason: "busy" }).catch(() => {}));
    versusIncoming = [];
    if (box) box.remove();
    return;
  }
  const d = list[0], ready = versusRosterReady();
  if (!box) {
    box = document.createElement("div");
    box.id = "versus-challenge-modal";
    box.className = "versus-challenge-modal";
    document.body.appendChild(box);
  }
  box.innerHTML = `
    <div class="versus-challenge-card">
      <div class="versus-challenge-title">⚔️ Défi Match Versus</div>
      <p><strong>${escapeHtml(d.from.name)}</strong> te défie ! <span id="versus-challenge-timer" class="versus-timer"></span></p>
      ${ready.ok
        ? `<p class="versus-sub">Ta composition actuelle sera utilisée et verrouillée jusqu'à la fin du match.</p>`
        : `<p class="versus-warn">Ta composition est incomplète (${ready.missing} titulaire${ready.missing > 1 ? "s" : ""} manquant${ready.missing > 1 ? "s" : ""}) : complète « Mon Équipe » pour pouvoir accepter.</p>`}
      <div class="versus-challenge-actions">
        <button id="versus-accept-btn" class="admin-btn" ${ready.ok ? "" : "disabled"}>✅ Accepter</button>
        <button id="versus-decline-btn" class="admin-btn admin-btn-secondary">❌ Refuser</button>
      </div>
    </div>`;
  document.getElementById("versus-accept-btn").onclick = () => versusAccept(d);
  document.getElementById("versus-decline-btn").onclick = () => versusDecline(d, "refused");
  versusTickIncoming();
}

function versusTickIncoming() {
  if (!versusIncoming.length) return;
  const now = versusNow(), before = versusIncoming.length;
  versusIncoming = versusIncoming.filter(d => now < d.expiresAt);
  if (versusIncoming.length !== before) { versusShowIncoming(); return; }
  const t = document.getElementById("versus-challenge-timer");
  if (t) t.textContent = `(${Math.max(0, Math.ceil((versusIncoming[0].expiresAt - now) / 1000))} s)`;
}

// ---- Sous-onglet « Match Versus » ----
function versusRecordHtml() {
  const r = versusRecord;
  const rows = versusHistory.length === 0
    ? `<div class="match-history-empty">Aucun match Versus pour l'instant.</div>`
    : versusHistory.map(m => {
        const icon = { win: "🏆", draw: "🤝", loss: "❌" }[m.result], label = { win: "Victoire", draw: "Nul", loss: "Défaite" }[m.result];
        const cls = { win: "match-history-win", draw: "match-history-draw", loss: "match-history-loss" }[m.result];
        const extra = [m.forfeit ? "forfait" : "", m.reward ? `+${m.reward} RUGBIZ` : ""].filter(Boolean).join(" · ");
        return `<div class="match-history-row ${cls}"><span class="match-history-icon">${icon}</span>
          <span class="match-history-label">${label} <span class="match-history-opp">vs ${escapeHtml(m.opponent)}${extra ? " · " + extra : ""}</span></span>
          <span class="match-history-score">${m.myScore} - ${m.oppScore}</span></div>`;
      }).join("");
  return `
    <div class="match-history-title">Bilan Versus</div>
    <div class="match-stats-grid">
      <div class="match-stat-box"><div class="match-stat-value">${r.played}</div><div class="match-stat-label">Joués</div></div>
      <div class="match-stat-box match-stat-win"><div class="match-stat-value">${r.wins}</div><div class="match-stat-label">Victoires</div></div>
      <div class="match-stat-box match-stat-draw"><div class="match-stat-value">${r.draws}</div><div class="match-stat-label">Nuls</div></div>
      <div class="match-stat-box match-stat-loss"><div class="match-stat-value">${r.losses}</div><div class="match-stat-label">Défaites</div></div>
    </div>
    <div class="match-history-title">Derniers matchs</div>
    <div class="match-history-list">${rows}</div>`;
}

function versusResultHtml() {
  const r = versusLastResult;
  if (!r) return "";
  const title = { win: "🏆 Victoire !", draw: "🤝 Match nul", loss: "❌ Défaite" }[r.result];
  const cls = { win: "match-result-win", draw: "match-result-draw", loss: "match-result-lose" }[r.result];
  let line = "";
  if (r.forfeit) line = r.forfeitByMe ? "Tu as quitté la partie : défaite par forfait." : `${escapeHtml(r.opponent)} a quitté la partie : victoire par forfait.`;
  if (r.forfeit && r.forfeitReason) line += `<br><span class="versus-sub">Raison : ${escapeHtml(r.forfeitReason)}</span>`;
  if (r.reward) line += `${line ? "<br>" : ""}+${r.reward} <span class="rubiz-symbol"></span> RUGBIZ gagnés !`;
  else if (r.rewardNote) line += `${line ? "<br>" : ""}${escapeHtml(r.rewardNote)}`;
  return `<div class="match-result"><div class="match-result-title ${cls}">${title}</div>
    <div class="match-result-score">${r.myScore} - ${r.oppScore}</div>
    <div class="match-result-reward" style="display:block">contre ${escapeHtml(r.opponent)}${line ? "<br>" + line : ""}</div>
    <button id="versus-result-close" class="banc-btn" style="margin-top:.6rem">OK</button></div>`;
}

function versusLobbyHtml(ready) {
  return `
    <div class="versus-ready ${ready.ok ? "ok" : "warn"}">
      ${ready.ok
        ? `✅ Ton équipe est prête : 15/15 titulaires · banc ${escapeHtml(bancLabel(currentBanc))} (${ready.benchFilled}/${ready.benchTotal} remplaçants)`
        : `⚠️ Composition incomplète : il te manque ${ready.missing} titulaire${ready.missing > 1 ? "s" : ""} dans « Mon Équipe ».`}
      <div class="versus-sub">Prépare tes titulaires, tes remplaçants et ton type de banc à l'avance : une fois le défi lancé, plus rien ne peut être modifié.</div>
    </div>
    <div class="versus-lobby-title">Joueurs connectés</div>
    <div id="versus-lobby" class="versus-lobby"></div>`;
}

function versusLobbyProblemHtml() {
  const warn = t => `<div class="versus-ready warn">⚠️ ${t}</div>`;
  let html = "";
  if (versusLobbyError === "denied") html += warn("Le jeu n'a pas le droit de lire la liste des joueurs connectés : les règles Firestore refusent l'accès à la collection « presence ». Il faut les compléter dans la console Firebase.");
  else if (versusLobbyError) html += warn(`Impossible de lire la liste des joueurs connectés (${escapeHtml(versusLobbyError)}).`);
  if (presenceWriteError) html += warn(`Ta propre présence n'est pas enregistrée (${escapeHtml(presenceWriteError)}) : les autres joueurs ne peuvent pas te voir. Vérifie les règles Firestore de la collection « presence ».`);
  if (versusRulesError) html += warn(`Les défis reçus ne peuvent pas être écoutés (${versusRulesError === "denied" ? "règles Firestore : accès refusé à la collection « versus »" : escapeHtml(versusRulesError)}) : tu ne verrais pas les défis qu'on t'envoie.`);
  return html;
}

function renderVersusLobby() {
  const box = document.getElementById("versus-lobby");
  if (!box) return;
  const ready = versusRosterReady();
  const problems = versusLobbyProblemHtml();
  let list;
  if (versusLobby.length) {
    list = versusLobby.map(p => `<div class="versus-player"><span class="versus-player-name">🟢 ${escapeHtml(p.name)}</span>
        <button class="admin-btn versus-challenge-btn" data-uid="${escapeHtml(p.uid)}" data-name="${escapeHtml(p.name)}" ${ready.ok ? "" : "disabled"}>⚔️ Défier</button></div>`).join("");
  } else if (!versusLobbyError) {
    const i = versusLobbyInfo;
    list = `<div class="match-history-empty">Aucun autre joueur connecté pour l'instant.
      <div class="versus-sub">Présences lues : ${i.seen} (toi : ${i.self ? "oui" : "non"}${i.stale ? `, inactives : ${i.stale}` : ""}).<br>
      Pour tester seul, connecte-toi avec un <strong>second compte</strong> : le même compte ouvert dans deux onglets ne compte pas comme un autre joueur.</div></div>`;
  } else list = "";
  box.innerHTML = problems + list;
  box.querySelectorAll(".versus-challenge-btn").forEach(b => b.addEventListener("click", () => versusSendChallenge(b.dataset.uid, b.dataset.name)));
}

function versusLineupHtml(roster, title, who) {
  const cfg = BANC_CONFIGS[roster.banc];
  const benchSlot = id => (cfg && cfg.slots.find(s => s.id === id)) || { num: "" };
  const tiles = (list, slotOf) => list.map(e => `<div class="match-lineup-slot">${buildMiniCard({ ...e.p, _snap: true }, slotOf(e.id))}</div>`).join("");
  return `<div class="match-lineup-col">
    <div class="match-lineup-title ${who === "me" ? "match-lineup-title-user" : "match-lineup-title-cpu"}">${escapeHtml(title)} (${escapeHtml(bancLabel(roster.banc))})</div>
    <div class="match-lineup-subtitle">Titulaires</div>
    <div class="match-lineup-grid">${tiles(roster.titulaires, id => EQUIPE_SLOTS.find(s => s.id === id) || { num: "" })}</div>
    <div class="match-lineup-subtitle">Remplaçants</div>
    <div class="match-lineup-grid">${tiles(roster.bench, benchSlot)}</div></div>`;
}

function versusActiveHtml(d) {
  const side = versusSide(d), me = versusMyName(), opp = side === "from" ? d.to.name : d.from.name;
  if (d.status === "pending") {
    return `<div class="versus-state">⏳ Défi envoyé à <strong>${escapeHtml(opp)}</strong>… <span id="versus-wait" class="versus-timer"></span>
      <div class="versus-sub">Ta composition est verrouillée le temps du défi.</div>
      <button id="versus-cancel-btn" class="admin-btn admin-btn-secondary" style="margin-top:.8rem">Annuler le défi</button></div>`;
  }
  if (d.status === "accepted") {
    return `<div class="versus-state">🤝 ${side === "from" ? `<strong>${escapeHtml(opp)}</strong> a accepté ton défi` : `Tu as accepté le défi de <strong>${escapeHtml(opp)}</strong>`} — préparation du match…</div>`;
  }
  // match en cours
  const mine = side === "from" ? d.rosterFrom : d.rosterTo, theirs = side === "from" ? d.rosterTo : d.rosterFrom;
  const rating = r => computeTeamRating(versusRosterLists(r).titulaires);
  return `
    <div class="match-setup">
      <div class="match-team-card match-team-user"><div class="match-team-label">Ton équipe</div><div class="match-team-name">${escapeHtml(me)}</div><div class="match-team-rating">Collectif : ${rating(mine)}</div></div>
      <div class="match-vs">VS</div>
      <div class="match-team-card match-team-cpu"><div class="match-team-label">Adversaire</div><div class="match-team-name">${escapeHtml(opp)}</div><div class="match-team-rating">Collectif : ${rating(theirs)}</div></div>
    </div>
    <div id="versus-countdown" class="versus-state versus-countdown"></div>
    <div id="versus-sync" class="versus-sub versus-sync"></div>
    <div id="versus-log" class="match-log"></div>
    <div class="match-lineups">${versusLineupHtml(mine, me, "me")}${versusLineupHtml(theirs, opp, "opp")}</div>`;
}

// Rapport technique : à envoyer si un problème survient (il dit ce que le jeu a vu, et quand)
function versusReportText() {
  const d = versusDoc, L = [];
  L.push(`Rapport Match Versus — version ${VERSUS_BUILD}`);
  L.push(`Joueur : ${versusMyName()} (${(versusMyUid() || "").slice(0, 6)}) · ${navigator.userAgent.slice(0, 100)}`);
  L.push(`Horloge : ${versusClockInfo ? `écart ${(versusServerOffset / 1000).toFixed(1)} s (aller-retour ${versusClockInfo.rtt} ms)` : "NON MESURÉE"} · battement ${VERSUS_CFG.HB_MS / 1000} s · silence toléré ${VERSUS_CFG.STALE_MS / 1000} s`);
  if (d) {
    L.push(`Match ${d.id} · statut ${d.status} · côté ${versusSide(d)} · coup d'envoi ${d.startAt ? Math.round((d.startAt - versusNow()) / 1000) + " s" : "—"} · durée ${d.duration ? Math.round(d.duration / 1000) + " s" : "—"}`);
    L.push(`Dernier signe de vie de l'adversaire : il y a ${Math.round((Date.now() - versusSeen.at) / 1000)} s · dernier message du serveur : il y a ${Math.round((Date.now() - versusLastSnapAt) / 1000)} s`);
  } else L.push(`Aucun match en cours (match actif enregistré : ${versusActive || "aucun"})`);
  L.push("Journal :");
  versusLog.slice(-60).forEach(([t, c]) => L.push(`  ${t}  ${c}`));
  return L.join("\n");
}

// Ligne technique sous le compte à rebours : permet de vérifier que les deux écrans sont bien synchronisés
function updateVersusSync() {
  const el = document.getElementById("versus-sync");
  if (!el || !versusDoc) return;
  const silent = Math.round((Date.now() - versusSeen.at) / 1000);
  const off = versusClockInfo ? `${(versusServerOffset / 1000).toFixed(1)} s` : "non mesuré";
  el.textContent = `Synchronisation : écart d'horloge corrigé (${off}) · dernier signe de vie de l'adversaire il y a ${silent} s`;
  const pre = document.getElementById("versus-tech-log");
  if (pre && versusTechOpen) pre.textContent = versusReportText();
}

function renderVersusWaitTimer(d) {
  const el = document.getElementById("versus-wait");
  if (el) el.textContent = `(${Math.max(0, Math.ceil((d.expiresAt - versusNow()) / 1000))} s)`;
}

// Met à jour le score et le commentaire du match en cours (sans tout redessiner)
function renderVersusLive() {
  const d = versusDoc;
  const log = document.getElementById("versus-log");
  if (!d || d.status !== "running" || !log) return;
  const side = versusSide(d), mineTeam = side === "from" ? "user" : "cpu", oppTeam = side === "from" ? "cpu" : "user";
  const me = versusMyName(), opp = side === "from" ? d.to.name : d.from.name;
  const cd = document.getElementById("versus-countdown"), left = d.startAt - versusNow();
  if (cd) cd.textContent = left > 0 ? `Coup d'envoi dans ${Math.ceil(left / 1000)} s…` : "";
  let myPts = 0, oppPts = 0, field = null;
  const lines = [];
  for (let i = 0; i < versusShown && i < d.events.length; i++) {
    const e = d.events[i];
    if (e.points) { if (e.team === mineTeam) myPts += e.points; else oppPts += e.points; }
    if (e.field) field = e.field;
    const cls = e.team === mineTeam ? "match-log-user" : (e.team === oppTeam ? "match-log-cpu" : "");
    lines.push(`<div class="match-log-line ${cls}${e.isSub ? " match-log-sub" : ""}"><span class="match-log-minute">${e.minute}'</span> ${e.text}</div>`);
  }
  const size = d.rosterFrom.titulaires.length;
  const fm = field && field[mineTeam] < size ? ` <span class="match-live-field">(${field[mineTeam]})</span>` : "";
  const fo = field && field[oppTeam] < size ? ` <span class="match-live-field">(${field[oppTeam]})</span>` : "";
  log.innerHTML = `<div class="match-live-score"><span class="match-live-team">${escapeHtml(me)}${fm}</span>
    <span class="match-live-points">${myPts}</span><span class="match-live-sep">-</span><span class="match-live-points">${oppPts}</span>
    <span class="match-live-team">${escapeHtml(opp)}${fo}</span></div>${lines.join("")}`;
  log.scrollTop = log.scrollHeight;
}

function renderVersus() {
  const c = document.getElementById("versus-container");
  if (!c) return;
  const d = versusDoc, active = d && (d.status === "pending" || d.status === "accepted" || d.status === "running");
  c.innerHTML = `
    ${versusNotice ? `<div class="match-conditions-note">${escapeHtml(versusNotice)} <button id="versus-notice-close" class="versus-x" title="Fermer">✕</button></div>` : ""}
    ${!active && versusLastResult ? versusResultHtml() : ""}
    <div class="match-top-row">
      <div class="match-main-col">${active ? versusActiveHtml(d) : versusLobbyHtml(versusRosterReady())}</div>
      <div class="match-history-panel">${versusRecordHtml()}</div>
    </div>
    <details class="versus-tech" ${versusTechOpen ? "open" : ""}>
      <summary>🔧 Détails techniques (à envoyer si un problème survient)</summary>
      <pre id="versus-tech-log" class="versus-tech-log"></pre>
      <button id="versus-copy-btn" class="admin-btn admin-btn-secondary">📋 Copier le rapport</button>
    </details>`;
  const tech = c.querySelector(".versus-tech");
  if (tech) tech.addEventListener("toggle", () => { versusTechOpen = tech.open; const pre = document.getElementById("versus-tech-log"); if (pre && tech.open) pre.textContent = versusReportText(); });
  const pre0 = document.getElementById("versus-tech-log");
  if (pre0 && versusTechOpen) pre0.textContent = versusReportText();
  const copyBtn = document.getElementById("versus-copy-btn");
  if (copyBtn) copyBtn.onclick = async () => {
    const txt = versusReportText();
    try { await navigator.clipboard.writeText(txt); copyBtn.textContent = "✅ Rapport copié"; }
    catch (e) { const pre = document.getElementById("versus-tech-log"); if (pre) { pre.textContent = txt; versusTechOpen = true; tech.open = true; } copyBtn.textContent = "Sélectionne le texte ci-dessus et copie-le"; }
  };
  const close = document.getElementById("versus-notice-close");
  if (close) close.onclick = () => { versusNotice = ""; renderVersus(); };
  const rc = document.getElementById("versus-result-close");
  if (rc) rc.onclick = () => { versusLastResult = null; renderVersus(); };
  const cancel = document.getElementById("versus-cancel-btn");
  if (cancel) cancel.onclick = versusCancelChallenge;
  if (!active) renderVersusLobby();
  if (d && d.status === "pending") renderVersusWaitTimer(d);
  if (d && d.status === "running") renderVersusLive();
}
// ===== VERSUS UI : FIN =====

// ---------------------------------------------------------
// PANNEAU ADMIN (ChocoDeLaVega uniquement)
// ---------------------------------------------------------

// Enregistre une action admin dans Firestore
async function logAdminAction(type, details) {
  try {
    await db.collection("adminLogs").add({
      type,
      details,
      at: firebase.firestore.FieldValue.serverTimestamp(),
      by: "ChocoDeLaVega"
    });
  } catch(e) {
    console.warn("Log admin non enregistré (permissions):", e.message);
  }
}
let adminUsers = [];

async function renderAdmin() {
  if (!isAdmin()) return;
  const container = document.getElementById("admin-container");
  container.innerHTML = `<div class="admin-loading">⏳ Chargement...</div>`;

  try {
    const snapshot = await db.collection("users").get();
    adminUsers = [];
    snapshot.forEach(doc => adminUsers.push({ uid: doc.id, ...doc.data() }));
  } catch(e) {
    container.innerHTML = `<div class="admin-error">❌ Erreur : ${e.message}</div>`;
    return;
  }

  const totalCoins = adminUsers.reduce((s,u) => s+(u.coins||0), 0);
  const totalCards = adminUsers.reduce((s,u) => {
    if (!u.collection) return s;
    return s + Object.values(u.collection).reduce((a,e) => a + (typeof e==="object"?(e.count||1):e), 0);
  }, 0);

  const userOptions = adminUsers.map(u =>
    `<option value="${u.uid}">${u.uid===currentUser.uid?"👑":""} ${u.username||"?"} — ${u.coins||0} R</option>`
  ).join("");

  container.innerHTML = `
    <div class="admin-grid">

      <div class="admin-card">
        <h3>📊 Statistiques</h3>
        <div class="admin-stat"><span>Joueurs inscrits</span><strong>${adminUsers.length}</strong></div>
        <div class="admin-stat">
          <span>🟢 Joueurs connectés</span>
          <strong id="admin-online-count" style="color:#05DF72">—</strong>
        </div>
        <div class="admin-stat"><span>RUGBIZ en circulation</span><strong>${totalCoins}</strong></div>
        <div class="admin-stat"><span>Cartes obtenues</span><strong>${totalCards}</strong></div>
        <div class="admin-stat"><span>Joueurs en base</span><strong>${PLAYERS.length}</strong></div>
        <div class="admin-stat"><span>DEV_MODE</span>
          <div style="display:flex;align-items:center;gap:0.6rem">
            <strong id="devmode-label" style="color:${DEV_MODE?"#05DF72":"#ff6b6b"}">${DEV_MODE?"ON":"OFF"}</strong>
            <button id="devmode-toggle-btn" class="admin-btn" style="padding:0.25rem 0.7rem;font-size:0.75rem">${DEV_MODE?"Désactiver":"Activer"}</button>
          </div>
        </div>
      </div>

      ${adminClubPackCardHtml()}

      ${adminDropRatesCardHtml()}

      <div class="admin-card">
        <h3>💰 Envoyer des RUGBIZ</h3>
        <div class="admin-form">
          <select id="admin-send-coins-user" class="admin-select"><option value="">-- Joueur --</option>${userOptions}</select>
          <div class="admin-row">
            <input type="number" id="admin-coins-amount" class="admin-input" placeholder="Montant" min="1" value="500">
            <button id="admin-send-coins-btn" class="admin-btn">Envoyer</button>
          </div>
          <div id="admin-coins-status" class="admin-status"></div>
        </div>
      </div>

      <div class="admin-card">
        <h3>📦 Envoyer un Pack</h3>
        <div class="admin-form">
          <select id="admin-send-pack-user" class="admin-select"><option value="">-- Joueur --</option>${userOptions}</select>
          <select id="admin-pack-select" class="admin-select">
            ${PACKS.map(p=>`<option value="${p.id}">${p.name}</option>`).join("")}
          </select>
          <button id="admin-send-pack-btn" class="admin-btn">Envoyer le pack</button>
          <div id="admin-pack-status" class="admin-status"></div>
        </div>
      </div>

      <div class="admin-card">
        <h3>🃏 Envoyer une carte</h3>
        <div class="admin-form">
          <select id="admin-send-card-user" class="admin-select"><option value="">-- Joueur --</option>${userOptions}</select>
          <input type="text" id="admin-card-search" class="admin-input" placeholder="🔍 Rechercher (ex: Dupont)">
          <select id="admin-card-select" class="admin-select" size="8" style="height:200px"></select>
          <button id="admin-send-card-btn" class="admin-btn">Envoyer la carte</button>
          <div id="admin-card-status" class="admin-status"></div>
        </div>
      </div>

      <div class="admin-card admin-card-full">
        <h3>⚽ Base de données joueurs</h3>
        <div class="photo-diag">
          <button id="admin-photo-diag-btn" class="admin-btn admin-btn-secondary">📷 Diagnostic photos</button>
          <div id="admin-photo-diag-out" class="photo-diag-out"></div>
        </div>
        <div class="admin-db-tabs">
          <button class="admin-db-tab active" id="admin-tab-add">➕ Ajouter</button>
          <button class="admin-db-tab" id="admin-tab-remove">🗑️ Supprimer</button>
          <button class="admin-db-tab" id="admin-tab-edit">✏️ Modifier</button>
          <button class="admin-db-tab" id="admin-tab-note">⭐ Notes</button>
        </div>
        <!-- Filtres communs aux onglets Supprimer / Modifier / Notes -->
        <div id="admin-db-filters" class="admin-db-filters hidden">
          <select id="admin-filter-club" class="admin-select">
            <option value="all">Tous les clubs</option>
            ${Object.entries(TEAMS).map(([k,v])=>`<option value="${k}">${v.name}</option>`).join("")}
          </select>
          <select id="admin-filter-rarity" class="admin-select">
            <option value="all">Toutes les raretés</option>
            ${Object.entries(RARITIES).map(([k,v])=>`<option value="${k}">${v.label}</option>`).join("")}
          </select>
        </div>
        <!-- Formulaire notes -->
        <div id="admin-form-note" class="admin-db-form hidden">
          <input type="text" id="note-player-search" class="admin-input" placeholder="🔍 Rechercher un joueur">
          <select id="note-player-select" class="admin-select" size="8" style="height:200px"></select>
          <div id="note-player-fields" class="hidden">

            <div class="admin-edit-sep">Sous-statistiques (30-99) :</div>
            <div class="admin-stats-grid">
              <label class="admin-stat-field">
                <span>⚡ Vitesse</span>
                <input type="number" id="stat-vitesse-input" class="admin-input" min="30" max="99">
              </label>
              <label class="admin-stat-field">
                <span>💪 Puissance</span>
                <input type="number" id="stat-puissance-input" class="admin-input" min="30" max="99">
              </label>
              <label class="admin-stat-field">
                <span>🛡️ Défense</span>
                <input type="number" id="stat-defense-input" class="admin-input" min="30" max="99">
              </label>
              <label class="admin-stat-field">
                <span>🎯 Passe</span>
                <input type="number" id="stat-passe-input" class="admin-input" min="30" max="99">
              </label>
              <label class="admin-stat-field">
                <span>✨ Technique</span>
                <input type="number" id="stat-technique-input" class="admin-input" min="30" max="99">
              </label>
            </div>

            <div class="admin-edit-sep">Note générale :</div>
            <div class="admin-row" style="align-items:center;gap:1rem">
              <input type="number" id="note-value-input" class="admin-input" min="30" max="99" placeholder="Auto (calculée)" style="max-width:160px">
              <span id="note-label-preview" style="font-size:0.82rem;color:var(--text-muted)"></span>
            </div>
            <p class="admin-note" style="margin:0.2rem 0 0.6rem">La note générale est calculée automatiquement à partir des sous-statistiques et du poste principal. Tu peux aussi la forcer manuellement en la saisissant ci-dessus (elle prendra alors le pas sur le calcul).</p>

            <button id="admin-save-note-btn" class="admin-btn">💾 Sauvegarder pour tous</button>
            <button id="admin-reset-note-btn" class="admin-btn" style="background:rgba(255,255,255,0.08);color:var(--text-muted);margin-top:0.3rem">🔄 Réinitialiser (valeurs automatiques)</button>
            <div id="admin-note-status" class="admin-status"></div>
          </div>
          <p class="admin-note">⚠️ Les modifications s'appliquent définitivement pour tous les joueurs via Firestore.</p>
        </div>
        <!-- Formulaire modification -->
        <div id="admin-form-edit" class="admin-db-form hidden">
          <input type="text" id="edit-player-search" class="admin-input" placeholder="🔍 Rechercher un joueur à modifier">
          <select id="edit-player-select" class="admin-select" size="8" style="height:200px"></select>
          <div id="edit-player-fields" class="hidden">
            <div class="admin-edit-sep">Modifier les champs :</div>
            <input type="text" id="edit-player-name" class="admin-input" placeholder="Prénom et nom du joueur (pour corriger une faute d'orthographe)">
            <div class="admin-row">
              <select id="edit-player-team" class="admin-select">
                ${Object.entries(TEAMS).map(([k,v])=>`<option value="${k}">${v.name}</option>`).join("")}
              </select>
              <select id="edit-player-rarity" class="admin-select">
                ${Object.entries(RARITIES).map(([k,v])=>`<option value="${k}">${v.label}</option>`).join("")}
              </select>
            </div>
            <input type="text" id="edit-player-positions" class="admin-input" placeholder="Poste(s) — sépare par | (ex: Pilier|Talonneur)">
            <select id="edit-player-nat" class="admin-select">
              ${Object.entries(NATIONALITIES).map(([k,v])=>`<option value="${k}">${v}</option>`).join("")}
            </select>
            <button id="admin-edit-player-btn" class="admin-btn">💾 Sauvegarder pour tous</button>
            <div id="admin-edit-player-status" class="admin-status"></div>
          </div>
          <p class="admin-note">⚠️ La modification s'applique définitivement pour tous les joueurs via Firestore.</p>
        </div>
        <div id="admin-form-add" class="admin-db-form">
          <div class="admin-row">
            <input type="text" id="new-player-firstname" class="admin-input" placeholder="Prénom">
            <input type="text" id="new-player-lastname" class="admin-input" placeholder="Nom">
          </div>
          <div class="admin-row">
            <select id="new-player-team" class="admin-select">
              ${Object.entries(TEAMS).map(([k,v])=>`<option value="${k}">${v.name}</option>`).join("")}
            </select>
            <select id="new-player-rarity" class="admin-select">
              ${Object.entries(RARITIES).map(([k,v])=>`<option value="${k}">${v.label}</option>`).join("")}
            </select>
          </div>
          <input type="text" id="new-player-positions" class="admin-input" placeholder="Poste(s) — sépare par | (ex: Pilier|Talonneur)">
          <div id="new-player-clubs-row" class="hidden">
            <input type="text" id="new-player-clubs" class="admin-input" placeholder="Club(s) de carrière — sépare par / (ex: toulouse/toulon)">
          </div>
          <input type="text" id="new-player-nat" class="admin-input" placeholder="Nationalité (ex: FRA)">

          <div class="admin-edit-sep">Sous-statistiques (30-99, optionnel) :</div>
          <div class="admin-stats-grid">
            <label class="admin-stat-field">
              <span>⚡ Vitesse</span>
              <input type="number" id="new-player-stat-vitesse" class="admin-input" min="30" max="99" placeholder="Auto">
            </label>
            <label class="admin-stat-field">
              <span>💪 Puissance</span>
              <input type="number" id="new-player-stat-puissance" class="admin-input" min="30" max="99" placeholder="Auto">
            </label>
            <label class="admin-stat-field">
              <span>🛡️ Défense</span>
              <input type="number" id="new-player-stat-defense" class="admin-input" min="30" max="99" placeholder="Auto">
            </label>
            <label class="admin-stat-field">
              <span>🎯 Passe</span>
              <input type="number" id="new-player-stat-passe" class="admin-input" min="30" max="99" placeholder="Auto">
            </label>
            <label class="admin-stat-field">
              <span>✨ Technique</span>
              <input type="number" id="new-player-stat-technique" class="admin-input" min="30" max="99" placeholder="Auto">
            </label>
          </div>

          <div class="admin-edit-sep">Note générale (optionnel) :</div>
          <input type="number" id="new-player-note" class="admin-input" min="30" max="99" placeholder="Note générale — laisse vide pour calcul automatique">

          <button id="admin-add-player-btn" class="admin-btn">Ajouter</button>
          <div id="admin-add-player-status" class="admin-status"></div>
          <p class="admin-note">⚠️ Ajout en mémoire uniquement. Modification sauvegardée dans Firestore pour tous les joueurs. Si tu laisses les sous-stats vides, elles seront générées automatiquement ; la note générale sera alors calculée à partir d'elles selon le poste.</p>
        </div>
        <div id="admin-form-remove" class="admin-db-form hidden">
          <input type="text" id="remove-player-search" class="admin-input" placeholder="🔍 Rechercher un joueur">
          <select id="remove-player-select" class="admin-select" size="8" style="height:200px"></select>
          <button id="admin-remove-player-btn" class="admin-btn" style="background:#cc0000;color:#fff">Supprimer</button>
          <div id="admin-remove-player-status" class="admin-status"></div>
          <p class="admin-note">⚠️ Suppression en mémoire uniquement. Suppression sauvegardée dans Firestore pour tous les joueurs.</p>
        </div>
      </div>

      <div class="admin-card admin-card-full">
        <h3>💾 Exporter / importer la base de données</h3>
        <p class="admin-note" style="margin-top:0;margin-bottom:0.8rem">
          Génère un fichier <code>data.js</code> à jour incluant tous les ajouts, suppressions, modifications de postes/clubs/raretés et notes personnalisées effectués depuis ce panneau. Télécharge-le et remplace le fichier existant sur ton hébergement pour rendre les changements permanents dans le code source.
        </p>
        <button id="admin-export-data-btn" class="admin-btn">⬇️ Télécharger data.js à jour</button>
        <div id="admin-export-status" class="admin-status"></div>

        <div class="admin-edit-sep">Importer un fichier data.js</div>
        <p class="admin-note" style="margin-top:0;margin-bottom:0.8rem">
          Choisis un fichier <code>data.js</code> (par exemple un export que tu as retouché à la main). Un aperçu des changements s'affiche avant toute modification : ajouts et suppressions de joueurs, changements de club, de poste, de rareté ou de nationalité, notes et sous-notes. Le fichier est analysé sans être exécuté.
        </p>
        <input type="file" id="admin-import-file" class="admin-input" accept=".js,text/javascript,application/javascript">
        <div id="admin-import-preview" class="admin-import-preview hidden"></div>
        <div id="admin-import-status" class="admin-status"></div>
      </div>

      <div class="admin-card admin-card-full">
        <h3>📋 Historique des actions</h3>
        <div id="admin-history-list" class="admin-history-list">
          <div class="admin-loading">⏳ Chargement de l'historique...</div>
        </div>
      </div>

      <div class="admin-card admin-card-full">
        <h3>👥 Comptes joueurs</h3>
        <div class="admin-users-list">
          ${adminUsers.map(u => {
            const cardCount = u.collection
              ? Object.values(u.collection).reduce((a,e)=>a+(typeof e==="object"?(e.count||1):e),0)
              : 0;
            const isMe = u.uid === currentUser.uid;
            const last = u.lastSaved?.seconds
              ? new Date(u.lastSaved.seconds*1000).toLocaleDateString("fr-FR")
              : "jamais";
            return `<div class="admin-user-row ${isMe?"admin-user-me":""}">
              <span class="admin-user-pseudo">${isMe?"👑":"👤"} <strong>${u.username||"?"}</strong></span>
              <span class="admin-user-email">${u.email||"—"}</span>
              <span class="admin-user-stat">${u.coins||0} R</span>
              <span class="admin-user-stat">${cardCount} cartes</span>
              <span class="admin-user-stat">🕐 ${last}</span>
            </div>`;
          }).join("")}
        </div>
      </div>

    </div>
  `;

  // Pré-remplir la liste de cartes
  refreshAdminCardList("");
  refreshRemovePlayerList("");
  bindAdminEvents();

  // Listener temps réel pour les joueurs connectés (ne compte que les présences fraîches)
  if (presenceListenerUnsubscribe) presenceListenerUnsubscribe(); // éviter les doublons
  presenceListenerUnsubscribe = db.collection("presence").onSnapshot(snap => {
    const el = document.getElementById("admin-online-count");
    if (!el) return;
    const now = Date.now();
    let onlineCount = 0;
    snap.forEach(doc => {
      const data = doc.data();
      const lastSeenMs = data.lastSeen?.toMillis ? data.lastSeen.toMillis() : 0;
      if (now - lastSeenMs < PRESENCE_STALE_MS) onlineCount++;
    });
    el.textContent = onlineCount;
  }, err => {
    console.warn("Listener présence indisponible:", err.message);
    const el = document.getElementById("admin-online-count");
    if (el) el.textContent = "?";
  });
}

function refreshAdminCardList(q) {
  const sel = document.getElementById("admin-card-select");
  if (!sel) return;
  const filtered = PLAYERS.filter(p =>
    !q || p.name.toLowerCase().includes(q.toLowerCase()) ||
    (TEAMS[p.team]?.name||"").toLowerCase().includes(q.toLowerCase())
  ).slice(0, 60);
  sel.innerHTML = filtered.map(p =>
    `<option value="${getCardKey(p)}">${p.name} — ${TEAMS[p.team]?.name||p.team} [${RARITIES[p.rarity]?.label||p.rarity}]</option>`
  ).join("");
}

// Récupère les filtres actifs dans l'admin DB
function getAdminFilters() {
  const club = document.getElementById("admin-filter-club")?.value || "all";
  const rarity = document.getElementById("admin-filter-rarity")?.value || "all";
  return { club, rarity };
}

// Filtre un tableau de joueurs selon les filtres admin + recherche texte
function applyAdminFilters(players, q) {
  const { club, rarity } = getAdminFilters();
  return players.filter(p => {
    if (club !== "all" && p.team !== club) return false;
    if (rarity !== "all" && p.rarity !== rarity) return false;
    if (q && !p.name.toLowerCase().includes(q.toLowerCase()) &&
        !(TEAMS[p.team]?.name||"").toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  }).slice(0, 100);
}

function refreshRemovePlayerList(q) {
  const sel = document.getElementById("remove-player-select");
  if (!sel) return;
  const filtered = applyAdminFilters(PLAYERS, q || "");
  sel.innerHTML = filtered.map(p =>
    `<option value="${getCardKey(p)}">${p.name} — ${TEAMS[p.team]?.name||p.team} [${RARITIES[p.rarity]?.label||p.rarity}]</option>`
  ).join("");
}

// Applique un renommage dans l'état local de l'admin : cartes possédées, notes et sous-notes suivent le joueur
function applyLocalRename(oldKey, newKey) {
  registerKeyRename(oldKey, newKey);
  if (noteOverrides[oldKey] !== undefined) { noteOverrides[newKey] = noteOverrides[oldKey]; delete noteOverrides[oldKey]; }
  if (statsOverrides[oldKey] !== undefined) { statsOverrides[newKey] = statsOverrides[oldKey]; delete statsOverrides[oldKey]; }
  if (migrateKeys(collection)) saveData();
}

function refreshEditPlayerList(q) {
  const sel = document.getElementById("edit-player-select");
  if (!sel) return;
  const filtered = applyAdminFilters(PLAYERS, q || "");
  sel.innerHTML = filtered.map(p =>
    `<option value="${getCardKey(p)}">${p.name} — ${TEAMS[p.team]?.name||p.team} [${RARITIES[p.rarity]?.label||p.rarity}]</option>`
  ).join("");
  document.getElementById("edit-player-fields").classList.add("hidden");
}

async function loadAdminHistory() {
  const el = document.getElementById("admin-history-list");
  if (!el) return;

  try {
    const snap = await db.collection("adminLogs")
      .orderBy("at", "desc")
      .limit(50)
      .get();

    if (snap.empty) {
      el.innerHTML = `<div class="admin-history-empty">Aucune action enregistrée.</div>`;
      return;
    }

    const icons = {
      "rugbiz":           "💰",
      "pack":             "📦",
      "carte":            "🃏",
      "joueur_ajouté":    "➕",
      "joueur_supprimé":  "🗑️"
    };

    el.innerHTML = snap.docs.map(doc => {
      const d = doc.data();
      const date = d.at?.seconds
        ? new Date(d.at.seconds * 1000).toLocaleString("fr-FR")
        : "—";
      const icon = icons[d.type] || "📋";
      return `
        <div class="admin-history-row">
          <span class="admin-history-icon">${icon}</span>
          <span class="admin-history-detail">${d.details}</span>
          <span class="admin-history-date">${date}</span>
        </div>`;
    }).join("");
  } catch(e) {
    el.innerHTML = `<div class="admin-loading">❌ ${e.message}</div>`;
  }
}

function bindAdminEvents() {
  startAdminClubPackCountdown();
  bindDropRatesEvents();
  // Charger l'historique
  loadAdminHistory();

  // Importer un data.js
  bindDataImport();

  // Exporter data.js à jour
  document.getElementById("admin-export-data-btn").onclick = () => {
    const st = document.getElementById("admin-export-status");
    try {
      const fileContent = generateDataJsFile();
      const blob = new Blob([fileContent], { type: "text/javascript;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "data.js";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      st.textContent = `✓ data.js téléchargé (${PLAYERS.length} joueurs).`;
    } catch(e) {
      st.textContent = `❌ Erreur export : ${e.message}`;
    }
  };

  // Envoyer RUGBIZ
  document.getElementById("admin-send-coins-btn").onclick = async () => {
    const uid = document.getElementById("admin-send-coins-user").value;
    const amount = parseInt(document.getElementById("admin-coins-amount").value, 10);
    const st = document.getElementById("admin-coins-status");
    if (!uid) { st.textContent = "⚠️ Sélectionne un joueur."; return; }
    if (!amount || amount <= 0) { st.textContent = "⚠️ Montant invalide."; return; }
    st.textContent = "Envoi...";
    try {
      const doc = await db.collection("users").doc(uid).get();
      const newCoins = (doc.data().coins||0) + amount;
      await db.collection("users").doc(uid).update({ coins: newCoins });
      if (uid === currentUser.uid) { coins = newCoins; updateCoinsDisplay(); }
      const pseudo = adminUsers.find(u=>u.uid===uid)?.username||"?";
      st.textContent = `✓ +${amount} RUGBIZ → ${pseudo}`;
      setTimeout(() => renderAdmin(), 2000);
      try { await db.collection("users").doc(uid).collection("gifts").add({ type: "coins", amount, seen: false, sentAt: firebase.firestore.FieldValue.serverTimestamp() }); } catch(_){}
      try { await logAdminAction("rugbiz", `+${amount} RUGBIZ → ${pseudo}`); } catch(_){}
    } catch(e) { st.textContent = "❌ " + e.message; }
  };

  // Envoyer un Pack
  document.getElementById("admin-send-pack-btn").onclick = async () => {
    const uid = document.getElementById("admin-send-pack-user").value;
    const packId = document.getElementById("admin-pack-select").value;
    const st = document.getElementById("admin-pack-status");
    if (!uid) { st.textContent = "⚠️ Sélectionne un joueur."; return; }
    const pack = PACKS.find(p=>p.id===packId);
    if (!pack) return;
    st.textContent = "Envoi...";
    try {
      const doc = await db.collection("users").doc(uid).get();
      const userCollection = doc.data()?.collection || {};
      const drawn = [];

      // XV Démarrage : tirage positionnel spécial
      if (pack.id === "xv_demarrage") {
        const xvCards = drawXVDemarrage();
        drawn.push(...xvCards);
      }
      // Coup d'Envoi : tirage avec les probabilités du pack quotidien
      else if (pack.id === "coup_envoi") {
        const result = drawCoupEnvoi();
        drawn.push(...result.cards);
        // Bonus RUGBIZ aussi
        const userCoins = (doc.data()?.coins || 0) + result.bonus;
        await db.collection("users").doc(uid).update({ coins: userCoins });
      }
      // Pack Club : cartes du club du jour (sans légendes)
      else if (pack.id === "club") {
        const clubKey = getClubOfTheDay();
        if (clubKey) drawn.push(...drawClubPackCards(pack, clubKey));
      }
      // Autres packs : tirage normal
      else {
        for (let i = 0; i < pack.cardsCount; i++) {
          drawn.push(drawRandomCard(pack));
        }
      }

      const cardKeys = [];
      drawn.forEach(card => {
        const key = getCardKey(card);
        cardKeys.push(key);
        const ex = userCollection[key] || { count:0, lockedCount:0 };
        userCollection[key] = { count:(ex.count||0)+1, lockedCount: pack.locked ? (ex.lockedCount||0)+1 : ex.lockedCount||0 };
      });
      await db.collection("users").doc(uid).update({ collection: userCollection });
      const pseudo = adminUsers.find(u=>u.uid===uid)?.username||"?";
      st.textContent = `✓ ${pack.name} (${drawn.length} cartes) → ${pseudo}`;
      try { await db.collection("users").doc(uid).collection("gifts").add({ type: "pack", packId, cards: cardKeys, seen: false, sentAt: firebase.firestore.FieldValue.serverTimestamp() }); } catch(_){}
      try { await logAdminAction("pack", `${pack.name} (${drawn.length} cartes) → ${pseudo}`); } catch(_){}
    } catch(e) { st.textContent = "❌ " + e.message; }
  };

  // Recherche carte
  document.getElementById("admin-card-search").oninput = (e) => refreshAdminCardList(e.target.value);

  // Envoyer une carte
  document.getElementById("admin-send-card-btn").onclick = async () => {
    const uid = document.getElementById("admin-send-card-user").value;
    const cardKey = document.getElementById("admin-card-select").value;
    const st = document.getElementById("admin-card-status");
    if (!uid) { st.textContent = "⚠️ Sélectionne un joueur."; return; }
    if (!cardKey) { st.textContent = "⚠️ Sélectionne une carte."; return; }
    st.textContent = "Envoi...";
    try {
      const doc = await db.collection("users").doc(uid).get();
      const userCollection = doc.data()?.collection || {};
      const ex = userCollection[cardKey] || { count:0, lockedCount:0 };
      userCollection[cardKey] = { count:(ex.count||0)+1, lockedCount:ex.lockedCount||0 };
      await db.collection("users").doc(uid).update({ collection: userCollection });
      const player = PLAYERS.find(p=>getCardKey(p)===cardKey);
      const pseudo = adminUsers.find(u=>u.uid===uid)?.username||"?";
      st.textContent = `✓ ${player?.name} → ${pseudo}`;
      try { await db.collection("users").doc(uid).collection("gifts").add({ type: "card", cardKey, seen: false, sentAt: firebase.firestore.FieldValue.serverTimestamp() }); } catch(_){}
      try { await logAdminAction("carte", `${player?.name} → ${pseudo}`); } catch(_){}
      await logAdminAction("carte", `${player?.name} \u2192 ${pseudo}`);
      st.textContent = `✓ ${player?.name} → ${pseudo}`;
    } catch(e) { st.textContent = "❌ " + e.message; }
  };

  // Toggle DEV_MODE
  document.getElementById("devmode-toggle-btn").onclick = () => {
    DEV_MODE = !DEV_MODE;
    document.getElementById("devmode-label").textContent = DEV_MODE ? "ON" : "OFF";
    document.getElementById("devmode-label").style.color = DEV_MODE ? "#05DF72" : "#ff6b6b";
    document.getElementById("devmode-toggle-btn").textContent = DEV_MODE ? "Désactiver" : "Activer";
    // (bouton +100 supprimé définitivement)
  };

  // Tabs add/remove
  document.getElementById("admin-tab-add").onclick = () => {
    document.getElementById("admin-tab-add").classList.add("active");
    ["admin-tab-remove","admin-tab-edit","admin-tab-note"].forEach(id => document.getElementById(id).classList.remove("active"));
    document.getElementById("admin-form-add").classList.remove("hidden");
    ["admin-form-remove","admin-form-edit","admin-form-note"].forEach(id => document.getElementById(id).classList.add("hidden"));
    document.getElementById("admin-db-filters").classList.add("hidden");
  };
  document.getElementById("admin-tab-remove").onclick = () => {
    document.getElementById("admin-tab-remove").classList.add("active");
    ["admin-tab-add","admin-tab-edit","admin-tab-note"].forEach(id => document.getElementById(id).classList.remove("active"));
    document.getElementById("admin-form-remove").classList.remove("hidden");
    ["admin-form-add","admin-form-edit","admin-form-note"].forEach(id => document.getElementById(id).classList.add("hidden"));
    document.getElementById("admin-db-filters").classList.remove("hidden");
    refreshRemovePlayerList("");
  };
  document.getElementById("admin-tab-edit").onclick = () => {
    document.getElementById("admin-tab-edit").classList.add("active");
    ["admin-tab-add","admin-tab-remove","admin-tab-note"].forEach(id => document.getElementById(id).classList.remove("active"));
    document.getElementById("admin-form-edit").classList.remove("hidden");
    ["admin-form-add","admin-form-remove","admin-form-note"].forEach(id => document.getElementById(id).classList.add("hidden"));
    document.getElementById("admin-db-filters").classList.remove("hidden");
    refreshEditPlayerList("");
  };
  document.getElementById("admin-tab-note").onclick = () => {
    document.getElementById("admin-tab-note").classList.add("active");
    ["admin-tab-add","admin-tab-remove","admin-tab-edit"].forEach(id => document.getElementById(id).classList.remove("active"));
    document.getElementById("admin-form-note").classList.remove("hidden");
    ["admin-form-add","admin-form-remove","admin-form-edit"].forEach(id => document.getElementById(id).classList.add("hidden"));
    document.getElementById("admin-db-filters").classList.remove("hidden");
    refreshNotePlayerList("");
  };

  // Filtres club + rareté — rafraîchit la liste active
  const refreshActiveList = () => {
    if (!document.getElementById("admin-form-remove").classList.contains("hidden")) {
      refreshRemovePlayerList(document.getElementById("remove-player-search")?.value || "");
    } else if (!document.getElementById("admin-form-edit").classList.contains("hidden")) {
      refreshEditPlayerList(document.getElementById("edit-player-search")?.value || "");
    } else if (!document.getElementById("admin-form-note").classList.contains("hidden")) {
      refreshNotePlayerList(document.getElementById("note-player-search")?.value || "");
    }
  };
  document.getElementById("admin-filter-club").addEventListener("change", refreshActiveList);
  document.getElementById("admin-filter-rarity").addEventListener("change", refreshActiveList);

  // Afficher champ clubs si rareté = legendaire
  document.getElementById("new-player-rarity").onchange = (e) => {
    const clubsRow = document.getElementById("new-player-clubs-row");
    if (clubsRow) clubsRow.classList.toggle("hidden", e.target.value !== "legendaire");
  };

  // Ajouter joueur (prénom + nom + clubs + sous-stats)
  document.getElementById("admin-photo-diag-btn").onclick = () => runPhotoDiagnostic(document.getElementById("admin-photo-diag-out"));

  document.getElementById("admin-add-player-btn").onclick = async () => {
    const firstname = document.getElementById("new-player-firstname").value.trim();
    const lastname  = document.getElementById("new-player-lastname").value.trim();
    const name = [firstname, lastname].filter(Boolean).join(" ");
    const team = document.getElementById("new-player-team").value;
    const rarity = document.getElementById("new-player-rarity").value;
    const positions = document.getElementById("new-player-positions").value.split("|").map(p=>p.trim()).filter(Boolean);
    const nat = document.getElementById("new-player-nat").value.trim() || "FRA";
    const noteInput = parseInt(document.getElementById("new-player-note").value, 10);
    const customNote = !isNaN(noteInput) && noteInput >= 30 && noteInput <= 99 ? noteInput : null;
    const clubsInput = document.getElementById("new-player-clubs");
    const clubs = (rarity === "legendaire" && clubsInput?.value)
      ? clubsInput.value.split("/").map(c=>c.trim()).filter(Boolean)
      : undefined;
    const st = document.getElementById("admin-add-player-status");

    if (!name) { st.textContent = "⚠️ Entre un prénom ou un nom."; return; }
    if (!positions.length) { st.textContent = "⚠️ Entre au moins un poste."; return; }

    // Sous-stats saisies manuellement (si vides → génération auto plus tard)
    const statInputs = {
      vitesse:   document.getElementById("new-player-stat-vitesse").value,
      puissance: document.getElementById("new-player-stat-puissance").value,
      defense:   document.getElementById("new-player-stat-defense").value,
      passe:     document.getElementById("new-player-stat-passe").value,
      technique: document.getElementById("new-player-stat-technique").value
    };
    const customStats = {};
    let hasCustomStats = false;
    for (const [k, v] of Object.entries(statInputs)) {
      if (v !== "") {
        const n = parseInt(v, 10);
        if (isNaN(n) || n < 30 || n > 99) { st.textContent = `⚠️ ${k} doit être entre 30 et 99.`; return; }
        customStats[k] = n;
        hasCustomStats = true;
      }
    }

    const newPlayer = { name, team, positions, rarity, nat };
    if (clubs?.length) newPlayer.clubs = clubs;

    st.textContent = "Sauvegarde en cours...";
    try {
      const doc = await db.collection("playersOverrides").doc("data").get();
      const existing = doc.exists ? doc.data() : { added: [], removed: [] };
      const added = existing.added || [];
      const removed = existing.removed || [];
      const notes = existing.notes || {};
      const statsMap = existing.stats || {};

      const newKey = getCardKey(newPlayer);
      if (added.some(p => getCardKey(p) === newKey)) {
        st.textContent = "⚠️ Ce joueur existe déjà dans les ajouts.";
        return;
      }

      added.push(newPlayer);

      // Sous-stats personnalisées (fusionnées avec les valeurs auto pour les champs vides)
      if (hasCustomStats) {
        const autoStats = generateBaseStats(newPlayer);
        const finalStats = { ...autoStats, ...customStats };
        statsMap[newKey] = finalStats;
        statsOverrides[newKey] = finalStats;
      }

      // Note générale forcée si fournie
      if (customNote !== null) {
        notes[newKey] = customNote;
        noteOverrides[newKey] = customNote;
      }

      await db.collection("playersOverrides").doc("data").set(
        { ...existing, added, removed, notes, stats: statsMap, updatedAt: firebase.firestore.FieldValue.serverTimestamp() },
        { merge: true }
      );

      PLAYERS.push(newPlayer);
      const displayNote = customNote !== null
        ? customNote
        : calculerNoteGenerale(newPlayer, hasCustomStats ? statsOverrides[newKey] : generateBaseStats(newPlayer));
      st.textContent = `✓ ${name} (${TEAMS[team]?.name||team}, ${rarity}, note ${displayNote}) ajouté pour tous !`;
      try { await logAdminAction("joueur_ajouté", `${name} — ${TEAMS[team]?.name||team} [${rarity}, note ${displayNote}]`); } catch(_) {}
    } catch(e) {
      st.textContent = `❌ Erreur : ${e.message}`;
    }

    // Reset form
    document.getElementById("new-player-firstname").value = "";
    document.getElementById("new-player-lastname").value = "";
    document.getElementById("new-player-positions").value = "";
    document.getElementById("new-player-nat").value = "";
    document.getElementById("new-player-note").value = "";
    ["new-player-stat-vitesse","new-player-stat-puissance","new-player-stat-defense","new-player-stat-passe","new-player-stat-technique"]
      .forEach(id => document.getElementById(id).value = "");
    if (clubsInput) clubsInput.value = "";
  };

  // Recherche suppression
  document.getElementById("remove-player-search").oninput = (e) => refreshRemovePlayerList(e.target.value);

  // Supprimer joueur
  document.getElementById("admin-remove-player-btn").onclick = async () => {
    const key = document.getElementById("remove-player-select").value;
    const st = document.getElementById("admin-remove-player-status");
    if (!key) { st.textContent = "⚠️ Sélectionne un joueur."; return; }
    const idx = PLAYERS.findIndex(p => getCardKey(p) === key);
    if (idx === -1) { st.textContent = "⚠️ Introuvable."; return; }
    const name = PLAYERS[idx].name;

    st.textContent = "Sauvegarde en cours...";
    try {
      const doc = await db.collection("playersOverrides").doc("data").get();
      const existing = doc.exists ? doc.data() : { added: [], removed: [] };
      let added = existing.added || [];
      const removed = existing.removed || [];

      // Retirer des ajouts si c'était un joueur ajouté par l'admin
      added = added.filter(p => getCardKey(p) !== key);

      // Ajouter à la liste des suppressions (seulement si pas déjà dedans)
      if (!removed.includes(key)) removed.push(key);

      await savePlayersOverrides(added, removed);

      // Appliquer localement
      PLAYERS.splice(idx, 1);
      st.textContent = `✓ ${name} supprimé pour tous !`;
      try { await logAdminAction("joueur_supprimé", `${name}`); } catch(_) {}
      refreshRemovePlayerList("");
    } catch(e) {
      st.textContent = `❌ Erreur : ${e.message}`;
    }
  };

  // === Modifier joueur ===
  document.getElementById("edit-player-search").oninput = (e) => refreshEditPlayerList(e.target.value);

  document.getElementById("edit-player-select").onchange = () => {
    const key = document.getElementById("edit-player-select").value;
    if (!key) { document.getElementById("edit-player-fields").classList.add("hidden"); return; }
    const player = PLAYERS.find(p => `${p.name}|${p.team}` === key);
    if (!player) return;

    // Pré-remplir les champs avec les valeurs actuelles
    document.getElementById("edit-player-name").value = player.name;
    document.getElementById("edit-player-team").value = player.team;
    document.getElementById("edit-player-rarity").value = player.rarity;
    document.getElementById("edit-player-positions").value = (player.positions||[]).join("|");
    document.getElementById("edit-player-nat").value = (player.nat || "FRA").toUpperCase();
    document.getElementById("edit-player-fields").classList.remove("hidden");
    document.getElementById("admin-edit-player-status").textContent = "";
  };

  document.getElementById("admin-edit-player-btn").onclick = async () => {
    const key = document.getElementById("edit-player-select").value;
    const st = document.getElementById("admin-edit-player-status");
    if (!key) { st.textContent = "⚠️ Sélectionne un joueur."; return; }

    const newTeam = document.getElementById("edit-player-team").value;
    const newRarity = document.getElementById("edit-player-rarity").value;
    const newPositions = document.getElementById("edit-player-positions").value
      .split("|").map(p=>p.trim()).filter(Boolean);
    const newNat = document.getElementById("edit-player-nat").value;
    const newName = document.getElementById("edit-player-name").value.replace(/\s+/g, " ").trim();

    if (!newName) { st.textContent = "⚠️ Le nom du joueur ne peut pas être vide."; return; }
    if (!newPositions.length) { st.textContent = "⚠️ Entre au moins un poste."; return; }

    const current = PLAYERS.find(p => getCardKey(p) === key);
    const newKey = `${newName}|${newTeam}`;
    if (newKey !== key && PLAYERS.some(p => p !== current && getCardKey(p) === newKey)) {
      st.textContent = `⚠️ Un joueur « ${newName} » existe déjà dans ce club.`;
      return;
    }
    const oldName = current ? current.name : key.split("|")[0];

    st.textContent = "Sauvegarde en cours...";
    try {
      // Charger les overrides existants
      const doc = await db.collection("playersOverrides").doc("data").get();
      const existing = doc.exists ? doc.data() : { added: [], removed: [] };
      const added = existing.added || [];
      const removed = existing.removed || [];

      // Stocker les modifications dans un champ "edited"
      const edited = existing.edited || [];
      const editIdx = edited.findIndex(e => e.key === key);
      const editEntry = { key, name: newName, team: newTeam, rarity: newRarity, positions: newPositions, nat: newNat };
      if (editIdx >= 0) edited[editIdx] = editEntry;
      else edited.push(editEntry);

      // Renommage : on garde « ancienne clé -> nouvelle clé » pour que les cartes déjà possédées suivent le joueur
      let renames = Array.isArray(existing.renames) ? existing.renames.filter(r => r && r.from !== key) : [];
      if (newKey !== key) {
        renames.forEach(r => { if (r.to === key) r.to = newKey; });
        renames.push({ from: key, to: newKey });
      }

      await db.collection("playersOverrides").doc("data").set(
        { added, removed, edited, renames, updatedAt: firebase.firestore.FieldValue.serverTimestamp(), updatedBy: "ChocoDeLaVega" },
        { merge: true }
      );

      // Appliquer localement immédiatement
      const idx = PLAYERS.findIndex(p => `${p.name}|${p.team}` === key);
      if (idx >= 0) {
        PLAYERS[idx].name = newName;
        PLAYERS[idx].team = newTeam;
        PLAYERS[idx].rarity = newRarity;
        PLAYERS[idx].positions = newPositions;
        PLAYERS[idx].nat = newNat;
      }
      if (newKey !== key) applyLocalRename(key, newKey);

      // Rafraîchit les listes du panneau Admin (le nom a pu changer) et garde le joueur sélectionné
      const searchEl = document.getElementById("edit-player-search");
      if (searchEl && newKey !== key) searchEl.value = newName;   // pour retrouver le joueur renommé dans la liste
      refreshEditPlayerList(searchEl?.value || "");
      const sel = document.getElementById("edit-player-select");
      if (sel && [...sel.options].some(o => o.value === newKey)) {
        sel.value = newKey;
        sel.dispatchEvent(new Event("change"));
      }
      refreshRemovePlayerList(document.getElementById("remove-player-search")?.value || "");

      const renamed = newKey !== key && oldName !== newName;
      st.textContent = renamed ? `✓ ${oldName} renommé « ${newName} » pour tous (les cartes déjà possédées suivent le joueur) !` : `✓ ${newName} modifié pour tous !`;
      try { await logAdminAction("joueur_modifié", `${renamed ? oldName + " → " + newName + ", " : newName + " → "}club:${TEAMS[newTeam]?.name||newTeam}, rareté:${newRarity}, nat:${newNat}`); } catch(_) {}
    } catch(e) {
      st.textContent = `❌ Erreur : ${e.message}`;
    }
  };

  // === Notes joueurs (sous-stats + note générale) ===
  document.getElementById("note-player-search").oninput = (e) => refreshNotePlayerList(e.target.value);

  document.getElementById("note-player-select").onchange = () => {
    const key = document.getElementById("note-player-select").value;
    if (!key) { document.getElementById("note-player-fields").classList.add("hidden"); return; }
    const player = PLAYERS.find(p => `${p.name}|${p.team}` === key);
    if (!player) return;

    const stats = getPlayerStats(player);
    document.getElementById("stat-vitesse-input").value = stats.vitesse;
    document.getElementById("stat-puissance-input").value = stats.puissance;
    document.getElementById("stat-defense-input").value = stats.defense;
    document.getElementById("stat-passe-input").value = stats.passe;
    document.getElementById("stat-technique-input").value = stats.technique;

    // Note générale : si forcée manuellement, l'afficher ; sinon laisser vide (auto)
    const forcedNote = noteOverrides[key];
    document.getElementById("note-value-input").value = forcedNote !== undefined ? forcedNote : "";
    const displayedNote = forcedNote !== undefined ? forcedNote : calculerNoteGenerale(player, stats);
    updateNotePreview(displayedNote);

    document.getElementById("note-player-fields").classList.remove("hidden");
    document.getElementById("admin-note-status").textContent = "";
  };

  // Recalcule la note générale en direct quand une sous-stat change (si note pas forcée)
  const recomputeLiveNote = () => {
    const key = document.getElementById("note-player-select").value;
    const player = PLAYERS.find(p => `${p.name}|${p.team}` === key);
    if (!player) return;
    const forcedVal = document.getElementById("note-value-input").value;
    if (forcedVal !== "") { updateNotePreview(parseInt(forcedVal, 10)); return; }
    const stats = {
      vitesse:   parseInt(document.getElementById("stat-vitesse-input").value, 10) || 60,
      puissance: parseInt(document.getElementById("stat-puissance-input").value, 10) || 60,
      defense:   parseInt(document.getElementById("stat-defense-input").value, 10) || 60,
      passe:     parseInt(document.getElementById("stat-passe-input").value, 10) || 60,
      technique: parseInt(document.getElementById("stat-technique-input").value, 10) || 60
    };
    updateNotePreview(calculerNoteGenerale(player, stats));
  };
  ["stat-vitesse-input","stat-puissance-input","stat-defense-input","stat-passe-input","stat-technique-input"]
    .forEach(id => document.getElementById(id).oninput = recomputeLiveNote);

  document.getElementById("note-value-input").oninput = (e) => {
    const val = e.target.value;
    if (val === "") { recomputeLiveNote(); return; }
    updateNotePreview(parseInt(val, 10) || 0);
  };

  document.getElementById("admin-save-note-btn").onclick = async () => {
    const key = document.getElementById("note-player-select").value;
    const st = document.getElementById("admin-note-status");
    if (!key) { st.textContent = "⚠️ Sélectionne un joueur."; return; }

    const stats = {
      vitesse:   parseInt(document.getElementById("stat-vitesse-input").value, 10),
      puissance: parseInt(document.getElementById("stat-puissance-input").value, 10),
      defense:   parseInt(document.getElementById("stat-defense-input").value, 10),
      passe:     parseInt(document.getElementById("stat-passe-input").value, 10),
      technique: parseInt(document.getElementById("stat-technique-input").value, 10)
    };
    for (const [k, v] of Object.entries(stats)) {
      if (isNaN(v) || v < 30 || v > 99) { st.textContent = `⚠️ ${k} doit être entre 30 et 99.`; return; }
    }

    const forcedNoteVal = document.getElementById("note-value-input").value;
    const forcedNote = forcedNoteVal !== "" ? parseInt(forcedNoteVal, 10) : null;
    if (forcedNote !== null && (forcedNote < 30 || forcedNote > 99)) {
      st.textContent = "⚠️ Note générale doit être entre 30 et 99."; return;
    }

    st.textContent = "Sauvegarde...";
    try {
      const doc = await db.collection("playersOverrides").doc("data").get();
      const existing = doc.exists ? doc.data() : {};
      const notesMap = existing.notes || {};
      const statsMap = existing.stats || {};

      statsMap[key] = stats;
      statsOverrides[key] = stats;

      if (forcedNote !== null) {
        notesMap[key] = forcedNote;
        noteOverrides[key] = forcedNote;
      } else {
        delete notesMap[key];
        delete noteOverrides[key];
      }

      await db.collection("playersOverrides").doc("data").set(
        { ...existing, notes: notesMap, stats: statsMap, updatedAt: firebase.firestore.FieldValue.serverTimestamp() },
        { merge: true }
      );

      const playerName = key.split("|")[0];
      const player = PLAYERS.find(p => `${p.name}|${p.team}` === key);
      const finalNote = forcedNote !== null ? forcedNote : calculerNoteGenerale(player, stats);
      st.textContent = `✓ ${playerName} → note ${finalNote} (${getNoteLabel(finalNote)}) pour tous !`;
      try { await logAdminAction("note", `${playerName} → ${finalNote} (${getNoteLabel(finalNote)}) [V:${stats.vitesse} P:${stats.puissance} D:${stats.defense} Pa:${stats.passe} T:${stats.technique}]`); } catch(_) {}
    } catch(e) { st.textContent = `❌ ${e.message}`; }
  };

  document.getElementById("admin-reset-note-btn").onclick = async () => {
    const key = document.getElementById("note-player-select").value;
    const st = document.getElementById("admin-note-status");
    if (!key) { st.textContent = "⚠️ Sélectionne un joueur."; return; }
    st.textContent = "Réinitialisation...";
    try {
      const doc = await db.collection("playersOverrides").doc("data").get();
      const existing = doc.exists ? doc.data() : {};
      const notesMap = existing.notes || {};
      const statsMap = existing.stats || {};
      delete notesMap[key];
      delete statsMap[key];
      await db.collection("playersOverrides").doc("data").set(
        { ...existing, notes: notesMap, stats: statsMap, updatedAt: firebase.firestore.FieldValue.serverTimestamp() },
        { merge: true }
      );
      delete noteOverrides[key];
      delete statsOverrides[key];
      const playerName = key.split("|")[0];
      st.textContent = `✓ ${playerName} → valeurs automatiques restaurées.`;
      // Recharger l'affichage avec les valeurs auto
      document.getElementById("note-player-select").dispatchEvent(new Event("change"));
    } catch(e) { st.textContent = `❌ ${e.message}`; }
  };
}

// ---------------------------------------------------------
// IMPORT data.js (panneau Admin)
// ===== IMPORT data.js : DEBUT =====
// Le fichier est ANALYSÉ (jamais exécuté) : aucun code du fichier ne tourne dans le navigateur.
// ---------------------------------------------------------

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Analyse un littéral JavaScript (objets, tableaux, chaînes, nombres, commentaires)
function parseJsLiteral(text, start) {
  let i = start;
  const fail = msg => { throw new Error(`${msg} (position ${i})`); };

  function skip() {
    for (;;) {
      const c = text[i];
      if (c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\ufeff") { i++; continue; }
      if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
      if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end < 0) fail("Commentaire non fermé");
        i = end + 2;
        continue;
      }
      break;
    }
  }

  function parseString() {
    const q = text[i];
    i++;
    let out = "";
    const esc = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
    while (i < text.length) {
      const c = text[i];
      if (c === q) { i++; return out; }
      if (c === "\\") {
        const n = text[i + 1];
        if (n === "u") { out += String.fromCharCode(parseInt(text.substr(i + 2, 4), 16)); i += 6; continue; }
        out += Object.prototype.hasOwnProperty.call(esc, n) ? esc[n] : n;
        i += 2;
        continue;
      }
      if (c === "\n") fail("Chaîne non fermée");
      out += c;
      i++;
    }
    return fail("Chaîne non fermée");
  }

  function parseValue() {
    skip();
    const c = text[i];
    if (c === "[") {
      i++;
      const arr = [];
      for (;;) {
        skip();
        if (text[i] === "]") { i++; return arr; }
        arr.push(parseValue());
        skip();
        if (text[i] === ",") i++;
        else if (text[i] !== "]") fail("',' ou ']' attendu");
      }
    }
    if (c === "{") {
      i++;
      const obj = {};
      for (;;) {
        skip();
        if (text[i] === "}") { i++; return obj; }
        let key;
        if (text[i] === '"' || text[i] === "'") key = parseString();
        else {
          const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 80));
          if (!m) fail("Nom de champ attendu");
          key = m[0];
          i += key.length;
        }
        if (key === "__proto__") fail("Champ interdit");
        skip();
        if (text[i] !== ":") fail("':' attendu");
        i++;
        obj[key] = parseValue();
        skip();
        if (text[i] === ",") i++;
        else if (text[i] !== "}") fail("',' ou '}' attendu");
      }
    }
    if (c === '"' || c === "'") return parseString();
    const num = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 40));
    if (num) { i += num[0].length; return Number(num[0]); }
    for (const [word, val] of [["true", true], ["false", false], ["null", null], ["undefined", null]]) {
      if (text.startsWith(word, i)) { i += word.length; return val; }
    }
    return fail("Valeur inattendue");
  }

  return parseValue();
}

// Trouve "const|let|var NOM = ..." dans le fichier et analyse sa valeur
function extractJsAssignment(text, name) {
  const m = new RegExp("(?:const|let|var)\\s+" + name + "\\s*=\\s*").exec(text);
  if (!m) throw new Error(`« ${name} » est introuvable dans ce fichier`);
  return parseJsLiteral(text, m.index + m[0].length);
}

// Lit PLAYERS ainsi que les listes ajoutées par « PLAYERS.push(...LEGENDS) » (structure du data.js d'origine)
function extractAllPlayers(text) {
  const list = extractJsAssignment(text, "PLAYERS");
  if (!Array.isArray(list)) return list;
  const all = [...list];
  const re = /PLAYERS\s*\.\s*push\s*\(\s*\.\.\.\s*([A-Za-z_$][\w$]*)\s*\)/g;
  let m;
  while ((m = re.exec(text))) {
    const extra = extractJsAssignment(text, m[1]);
    if (!Array.isArray(extra)) throw new Error(`« ${m[1]} » n'est pas une liste de joueurs`);
    all.push(...extra);
  }
  return all;
}

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

// Poste mal orthographié (ex. « Trosième ligne ») : renvoie le poste connu le plus proche, s'il est unique
function closestKnownPosition(x) {
  if (typeof x !== "string") return null;
  let best = null, bestD = 3, tie = false;
  Object.keys(COEFFS_POSTES).forEach(k => {
    const d = editDistance(x.toLowerCase(), k.toLowerCase());
    if (d < bestD) { best = k; bestD = d; tie = false; }
    else if (d === bestD) tie = true;
  });
  return best && !tie ? best : null;
}

// Vérifie chaque joueur du fichier. Toute erreur bloque l'import :
// un joueur ignoré serait sinon considéré comme "supprimé".
function normalizeImportedPlayers(list) {
  const errors = [];
  const warnings = [];
  const players = [];
  const seen = new Map();
  const knownPos = Object.keys(COEFFS_POSTES);
  if (!Array.isArray(list)) return { errors: ["PLAYERS n'est pas une liste de joueurs"], players, warnings };

  list.forEach((raw, idx) => {
    const where = `Joueur n°${idx + 1}${raw && raw.name ? " (" + raw.name + ")" : ""}`;
    if (!raw || typeof raw !== "object") { errors.push(`${where} : entrée invalide`); return; }
    let ok = true;
    const bad = msg => { errors.push(`${where} : ${msg}`); ok = false; };

    const p = {
      name: String(raw.name || ""), // conservé tel quel : le nom fait partie de l'identifiant des cartes
      team: raw.team,
      positions: raw.positions,
      rarity: raw.rarity,
      nat: String(raw.nat || "FRA").toUpperCase().trim()
    };
    if (!p.name.trim()) bad("nom manquant");
    if (!TEAMS[p.team]) bad(`club inconnu « ${p.team} »`);
    if (!RARITIES[p.rarity]) bad(`rareté inconnue « ${p.rarity} »`);
    if (!Array.isArray(p.positions) || !p.positions.length) bad("postes manquants");
    else {
      p.positions = p.positions.map(x => {
        if (knownPos.includes(x)) return x;
        const fixed = closestKnownPosition(x);
        if (fixed) {
          warnings.push(`${p.name || "Joueur n°" + (idx + 1)} : poste « ${x} » corrigé en « ${fixed} »`);
          return fixed;
        }
        bad(`poste inconnu « ${x} »`);
        return x;
      });
    }

    if (raw.clubs !== undefined && raw.clubs !== null) {
      if (Array.isArray(raw.clubs) && raw.clubs.every(c => typeof c === "string")) p.clubs = raw.clubs;
      else bad("clubs de carrière invalides");
    }
    if (raw.stats !== undefined && raw.stats !== null) {
      const st = raw.stats;
      if (typeof st === "object" && STAT_KEYS.every(k => Number.isFinite(st[k]) && st[k] >= 20 && st[k] <= 99)) {
        p.stats = Object.fromEntries(STAT_KEYS.map(k => [k, Math.round(st[k])]));
      } else bad("sous-notes invalides (5 valeurs entre 20 et 99 attendues)");
    }
    if (raw.note !== undefined && raw.note !== null) {
      if (Number.isFinite(raw.note) && raw.note >= 30 && raw.note <= 99) p.note = Math.round(raw.note);
      else bad("note générale invalide (entre 30 et 99)");
    }

    const key = `${p.name}|${p.team}`;
    if (seen.has(key)) {
      const first = seen.get(key);
      if (sameJson(first, p)) { warnings.push(`${p.name} : doublon identique ignoré`); return; }
      bad(`« ${p.name} » apparaît deux fois pour ce club avec des valeurs différentes (${first.rarity}, ${first.positions.join("|")} / ${p.rarity}, ${p.positions.join("|")}) : garde une seule ligne dans le fichier`);
    } else if (ok) {
      seen.set(key, p);
    }
    if (ok) players.push(p);
  });
  return { errors, players, warnings };
}

const sameJson = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

function fieldsDiffer(a, b) {
  return a.rarity !== b.rarity
    || !sameJson(a.positions, b.positions)
    || String(a.nat || "FRA").toUpperCase() !== String(b.nat || "FRA").toUpperCase()
    || !sameJson(a.clubs, b.clubs);
}

// Compare deux listes de joueurs (clé = « nom|club »)
function diffPlayerLists(fromList, toList) {
  const keyOf = p => `${p.name}|${p.team}`;
  const fromMap = new Map(fromList.map(p => [keyOf(p), p]));
  const toMap = new Map(toList.map(p => [keyOf(p), p]));
  const removed = [];
  const added = [];
  const edits = [];
  fromMap.forEach((p, k) => { if (!toMap.has(k)) removed.push(p); });
  toMap.forEach((p, k) => { if (!fromMap.has(k)) added.push(p); });
  toMap.forEach((p, k) => {
    const old = fromMap.get(k);
    if (old && fieldsDiffer(old, p)) edits.push({ from: old, to: p });
  });

  // Changement de club : même nom, un seul joueur retiré ET un seul ajouté.
  // On le traite comme une modification (les notes suivent le joueur) et non comme suppression + ajout.
  const group = list => {
    const m = new Map();
    list.forEach(p => { const n = p.name.toLowerCase(); m.set(n, [...(m.get(n) || []), p]); });
    return m;
  };
  const remBy = group(removed);
  const addBy = group(added);
  const transfers = [];
  const pairedRemoved = new Set();
  const pairedAdded = new Set();
  remBy.forEach((rems, n) => {
    const adds = addBy.get(n);
    if (adds && rems.length === 1 && adds.length === 1) {
      transfers.push({ from: rems[0], to: adds[0] });
      pairedRemoved.add(rems[0]);
      pairedAdded.add(adds[0]);
    }
  });

  return {
    removed: removed.filter(p => !pairedRemoved.has(p)),
    added: added.filter(p => !pairedAdded.has(p)),
    transfers, edits, fromMap, toMap
  };
}

// Ce qui doit être stocké dans Firestore pour que « base d'origine + modifications » = fichier importé
function buildImportOverrides(basePlayers, importedPlayers) {
  const d = diffPlayerLists(basePlayers, importedPlayers);
  const strip = p => {
    const o = { name: p.name, team: p.team, positions: [...p.positions], rarity: p.rarity, nat: p.nat };
    if (p.clubs) o.clubs = [...p.clubs];
    return o;
  };
  const editEntry = (from, to) => ({
    key: `${from.name}|${from.team}`,
    team: to.team, rarity: to.rarity, positions: [...to.positions], nat: to.nat,
    clubs: to.clubs ? [...to.clubs] : null
  });

  const added = d.added.map(strip);
  const removed = d.removed.map(p => `${p.name}|${p.team}`);
  const edited = [...d.transfers.map(t => editEntry(t.from, t.to)), ...d.edits.map(e => editEntry(e.from, e.to))];

  // Notes et sous-notes (rangées sous la clé finale « nom|club »)
  const baseOf = new Map();
  d.toMap.forEach((p, k) => { if (d.fromMap.has(k)) baseOf.set(k, d.fromMap.get(k)); });
  d.transfers.forEach(t => baseOf.set(`${t.to.name}|${t.to.team}`, t.from));
  const notes = {};
  const stats = {};
  d.toMap.forEach((p, k) => {
    const b = baseOf.get(k);
    if (p.note !== undefined && (!b || b.note !== p.note)) notes[k] = p.note;
    if (p.stats !== undefined && (!b || !sameJson(b.stats, p.stats))) stats[k] = p.stats;
  });
  return { added, removed, edited, notes, stats };
}

// Aperçu : ce qui va changer dans le jeu par rapport à l'état actuel
function buildImportPreview(currentPlayers, importedPlayers) {
  const d = diffPlayerLists(currentPlayers, importedPlayers);
  const clubName = t => (TEAMS[t] && TEAMS[t].name) || t;
  const label = p => `${p.name} (${clubName(p.team)})`;
  const baseByKey = new Map(BASE_PLAYERS.map(p => [`${p.name}|${p.team}`, p]));

  const describeEdit = (from, to) => {
    const parts = [];
    if (from.rarity !== to.rarity) parts.push(`rareté ${from.rarity} → ${to.rarity}`);
    if (!sameJson(from.positions, to.positions)) parts.push(`postes ${(from.positions || []).join("|")} → ${to.positions.join("|")}`);
    if (String(from.nat || "FRA").toUpperCase() !== String(to.nat || "FRA").toUpperCase()) parts.push(`nationalité ${from.nat || "FRA"} → ${to.nat}`);
    if (!sameJson(from.clubs, to.clubs)) parts.push("clubs de carrière");
    return `${to.name} : ${parts.join(", ")}`;
  };

  const lists = {
    added: d.added.map(label),
    removed: d.removed.map(label),
    transfers: d.transfers.map(t => `${t.from.name} : ${clubName(t.from.team)} → ${clubName(t.to.team)}`),
    edits: d.edits.map(e => describeEdit(e.from, e.to)),
    notes: [], stats: [], cleared: []
  };

  const pairs = [];
  d.toMap.forEach((imp, k) => { const cur = d.fromMap.get(k); if (cur) pairs.push([cur, imp]); });
  d.transfers.forEach(t => pairs.push([t.from, t.to]));
  pairs.forEach(([cur, imp]) => {
    const ck = `${cur.name}|${cur.team}`;
    const curNote = noteOverrides[ck] !== undefined ? noteOverrides[ck] : cur.note;
    const curStats = statsOverrides[ck] !== undefined ? statsOverrides[ck] : cur.stats;
    const base = baseByKey.get(ck);
    if (imp.note !== undefined && imp.note !== curNote) lists.notes.push(`${imp.name} : ${curNote === undefined ? "auto" : curNote} → ${imp.note}`);
    if (imp.note === undefined && noteOverrides[ck] !== undefined && !(base && base.note !== undefined)) lists.cleared.push(`${imp.name} : note personnalisée ${noteOverrides[ck]} retirée`);
    if (imp.stats !== undefined && !sameJson(imp.stats, curStats)) lists.stats.push(`${imp.name} : sous-notes modifiées`);
    if (imp.stats === undefined && statsOverrides[ck] !== undefined && !(base && base.stats !== undefined)) lists.cleared.push(`${imp.name} : sous-notes personnalisées retirées`);
  });
  return lists;
}

function planDataImport(text) {
  const rawList = extractAllPlayers(text);
  const { errors, players, warnings } = normalizeImportedPlayers(rawList);
  if (errors.length) return { errors };
  return {
    errors: [],
    warnings,
    count: players.length,
    preview: buildImportPreview(PLAYERS, players),
    overrides: buildImportOverrides(BASE_PLAYERS, players)
  };
}
// ===== IMPORT data.js : FIN =====

// ---------------------------------------------------------
// IMPORT data.js — interface (aperçu, confirmation, application)
// ---------------------------------------------------------
let pendingDataImport = null;

function renderImportPreview(plan) {
  const box = document.getElementById("admin-import-preview");
  if (!box) return;
  const L = plan.preview;
  const sections = [
    ["➕ Joueurs ajoutés", L.added],
    ["🗑️ Joueurs supprimés", L.removed],
    ["🔁 Changements de club", L.transfers],
    ["✏️ Modifications (poste, rareté, nationalité…)", L.edits],
    ["⭐ Notes générales modifiées", L.notes],
    ["📊 Sous-notes modifiées", L.stats],
    ["♻️ Notes / sous-notes personnalisées retirées", L.cleared]
  ];
  const total = sections.reduce((n, s) => n + s[1].length, 0);

  let html = `<div class="admin-import-summary">Fichier lu : <strong>${plan.count}</strong> joueurs.</div>`;
  if (plan.warnings && plan.warnings.length) {
    const w = plan.warnings.slice(0, 30).map(t => `<li>${escapeHtml(t)}</li>`).join("");
    html += `<details class="admin-import-section" open><summary>🛠️ Corrections automatiques <strong>(${plan.warnings.length})</strong></summary><ul>${w}</ul></details>`;
  }
  if (total === 0) {
    html += `<p class="admin-note">Aucune différence : la base du jeu est déjà identique à ce fichier.</p>
             <button id="admin-import-cancel-btn" class="admin-btn admin-btn-secondary">Fermer</button>`;
  } else {
    if (L.removed.length > 10) {
      html += `<p class="admin-import-warning">⚠️ ${L.removed.length} joueurs vont être supprimés. Vérifie que ce fichier est bien la version la plus récente.</p>`;
    }
    sections.forEach(([title, items]) => {
      if (!items.length) return;
      const shown = items.slice(0, 30).map(t => `<li>${escapeHtml(t)}</li>`).join("");
      const more = items.length > 30 ? `<li>… et ${items.length - 30} autres</li>` : "";
      html += `<details class="admin-import-section"><summary>${title} <strong>(${items.length})</strong></summary><ul>${shown}${more}</ul></details>`;
    });
    html += `<p class="admin-note">Les modifications remplaceront les ajouts, suppressions, changements et notes enregistrés jusqu'ici dans la base partagée. Une copie de sécurité de l'état actuel est conservée.</p>
             <div class="admin-import-actions">
               <button id="admin-import-apply-btn" class="admin-btn">✅ Appliquer pour tous</button>
               <button id="admin-import-cancel-btn" class="admin-btn admin-btn-secondary">Annuler</button>
             </div>`;
  }
  box.innerHTML = html;
  box.classList.remove("hidden");

  const cancel = document.getElementById("admin-import-cancel-btn");
  if (cancel) cancel.onclick = resetDataImport;
  const apply = document.getElementById("admin-import-apply-btn");
  if (apply) apply.onclick = () => applyDataImport(plan);
}

function resetDataImport() {
  pendingDataImport = null;
  const box = document.getElementById("admin-import-preview");
  if (box) { box.innerHTML = ""; box.classList.add("hidden"); }
  const input = document.getElementById("admin-import-file");
  if (input) input.value = "";
}

async function applyDataImport(plan) {
  const st = document.getElementById("admin-import-status");
  const apply = document.getElementById("admin-import-apply-btn");
  if (apply) apply.disabled = true;
  st.textContent = "Import en cours...";
  try {
    const ref = db.collection("playersOverrides").doc("data");
    const previous = await ref.get();
    if (previous.exists) {
      // Copie de sécurité de l'état d'avant import
      await db.collection("playersOverrides").doc("backup").set({
        ...previous.data(),
        backedUpAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    }
    const o = JSON.parse(JSON.stringify(plan.overrides)); // retire les valeurs « undefined »
    await ref.set({
      added: o.added, removed: o.removed, edited: o.edited, notes: o.notes, stats: o.stats,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedBy: "ChocoDeLaVega"
    });
    const L = plan.preview;
    try {
      await logAdminAction("import", `data.js importé : +${L.added.length} / -${L.removed.length} joueurs, ${L.transfers.length} clubs, ${L.edits.length} modifs, ${L.notes.length} notes, ${L.stats.length} sous-notes`);
    } catch (_) {}
    st.innerHTML = `✓ Import appliqué pour tous les joueurs (visible à leur prochaine connexion). <button id="admin-import-reload-btn" class="admin-btn">🔄 Recharger la page</button>`;
    document.getElementById("admin-import-reload-btn").onclick = () => location.reload();
    resetDataImport();
  } catch (e) {
    st.textContent = `❌ Erreur : ${e.message}`;
    if (apply) apply.disabled = false;
  }
}

function bindDataImport() {
  const input = document.getElementById("admin-import-file");
  const st = document.getElementById("admin-import-status");
  if (!input) return;
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    st.textContent = "Lecture du fichier...";
    const box = document.getElementById("admin-import-preview");
    box.classList.add("hidden");
    try {
      const plan = planDataImport(await file.text());
      if (plan.errors.length) {
        const list = plan.errors.slice(0, 20).map(e => `<li>${escapeHtml(e)}</li>`).join("");
        const more = plan.errors.length > 20 ? `<li>… et ${plan.errors.length - 20} autres erreurs</li>` : "";
        box.innerHTML = `<p class="admin-import-warning">❌ Import impossible : le fichier contient des erreurs. Rien n'a été modifié.</p><ul>${list}${more}</ul>`;
        box.classList.remove("hidden");
        st.textContent = "";
        return;
      }
      pendingDataImport = plan;
      st.textContent = "";
      renderImportPreview(plan);
    } catch (e) {
      st.textContent = `❌ Fichier illisible : ${e.message}`;
    }
  };
}

// ---------------------------------------------------------
// EXPORT data.js — génère le fichier complet à jour
// ---------------------------------------------------------
function generateDataJsFile() {
  // Sérialise un joueur en respectant le format existant du fichier data.js
  function serializePlayer(p) {
    const parts = [];
    parts.push(`name: ${JSON.stringify(p.name)}`);
    parts.push(`team: ${JSON.stringify(p.team)}`);
    if (p.clubs && p.clubs.length) {
      parts.push(`clubs: ${JSON.stringify(p.clubs)}`);
    }
    parts.push(`positions: ${JSON.stringify(p.positions || [])}`);
    parts.push(`rarity: ${JSON.stringify(p.rarity)}`);
    parts.push(`nat: ${JSON.stringify(p.nat || "FRA")}`);
    const key = `${p.name}|${p.team}`;
    // Sous-notes : modification admin en priorité, sinon celles déjà présentes dans data.js
    const exportStats = statsOverrides[key] || p.stats;
    if (exportStats) {
      parts.push(`stats: ${JSON.stringify(exportStats)}`);
    }
    // Note générale forcée : modification admin en priorité, sinon celle de data.js
    const exportNote = noteOverrides[key] !== undefined ? noteOverrides[key] : p.note;
    if (exportNote !== undefined) {
      parts.push(`note: ${exportNote}`);
    }
    return `  { ${parts.join(", ")} },`;
  }

  const playersLines = PLAYERS.map(serializePlayer).join("\n");

  // Sérialise TEAMS
  const teamsLines = Object.entries(TEAMS).map(([key, val]) =>
    `  ${JSON.stringify(key)}: { name: ${JSON.stringify(val.name)}, color: ${JSON.stringify(val.color)} },`
  ).join("\n");

  // Sérialise RARITIES
  const raritiesLines = Object.entries(RARITIES).map(([key, val]) => {
    const fields = [
      `label: ${JSON.stringify(val.label)}`,
      `color: ${JSON.stringify(val.color)}`,
      `weight: ${val.weight}`,
      `sellValue: ${val.sellValue}`,
      `noteMin: ${val.noteMin}`,
      `noteMax: ${val.noteMax}`
    ];
    return `  ${JSON.stringify(key)}: { ${fields.join(", ")} },`;
  }).join("\n");

  // Sérialise PACKS
  function serializePack(p) {
    const fields = [];
    for (const [k, v] of Object.entries(p)) {
      fields.push(`${k}: ${JSON.stringify(v)}`);
    }
    return `  { ${fields.join(", ")} },`;
  }
  const packsLines = PACKS.map(serializePack).join("\n");

  const now = new Date().toLocaleString("fr-FR");

  return `// =========================================================
// RUGBIX — BASE DE DONNÉES
// Fichier exporté automatiquement depuis le panneau Admin
// Généré le : ${now}
// Contient tous les ajouts, suppressions, modifications et notes
// personnalisées effectués depuis le jeu.
// =========================================================

const TEAMS = {
${teamsLines}
};

let PLAYERS = [
${playersLines}
];

const RARITIES = {
${raritiesLines}
};

const PACKS = [
${packsLines}
];
`;
}


function refreshNotePlayerList(q) {
  const sel = document.getElementById("note-player-select");
  if (!sel) return;
  const filtered = applyAdminFilters(PLAYERS, q || "");
  sel.innerHTML = filtered.map(p => {
    const note = getPlayerNote(p);
    return `<option value="${getCardKey(p)}">${p.name} — ${TEAMS[p.team]?.name||p.team} [${note}]</option>`;
  }).join("");
  document.getElementById("note-player-fields").classList.add("hidden");
}

function updateNotePreview(note) {
  const el = document.getElementById("note-label-preview");
  if (!el || !note) return;
  el.textContent = `${note} — ${getNoteLabel(note)}`;
  el.style.background = getNoteColor(note);
  el.style.webkitBackgroundClip = "text";
  el.style.webkitTextFillColor = "transparent";
  el.style.backgroundClip = "text";
  el.style.fontWeight = "900";
}
setupAuth();
setupLegalModals();

function setupLegalModals() {
  // Boutons du footer principal (jeu)
  const mentionsHandler = () => document.getElementById("mentions-modal").classList.remove("hidden");
  const privacyHandler  = () => document.getElementById("privacy-modal").classList.remove("hidden");
  const contactHandler  = () => {
    if (currentUser) {
      const pseudo = currentUser.displayName || currentUser.email.split("@")[0];
      document.getElementById("contactName").value = pseudo;
      document.getElementById("contactEmail").value = currentUser.email;
    }
    document.getElementById("contactSuccess").classList.add("hidden");
    document.getElementById("contact-modal").classList.remove("hidden");
  };

  // Footer du jeu
  document.getElementById("footer-mentions-btn").addEventListener("click", mentionsHandler);
  document.getElementById("footer-privacy-btn").addEventListener("click", privacyHandler);
  document.getElementById("footer-contact-btn").addEventListener("click", contactHandler);

  // Footer de la page de connexion (mêmes modales)
  document.getElementById("auth-footer-mentions-btn").addEventListener("click", mentionsHandler);
  document.getElementById("auth-footer-privacy-btn").addEventListener("click", privacyHandler);
  document.getElementById("auth-footer-contact-btn").addEventListener("click", () => {
    document.getElementById("contactSuccess").classList.add("hidden");
    document.getElementById("contact-modal").classList.remove("hidden");
  });
  document.getElementById("close-mentions-btn").addEventListener("click", () => {
    document.getElementById("mentions-modal").classList.add("hidden");
  });

  // Confidentialité
  document.getElementById("footer-privacy-btn").addEventListener("click", () => {
    document.getElementById("privacy-modal").classList.remove("hidden");
  });
  // Fermer les modales
  document.getElementById("close-mentions-btn").addEventListener("click", () => {
    document.getElementById("mentions-modal").classList.add("hidden");
  });
  document.getElementById("close-privacy-btn").addEventListener("click", () => {
    document.getElementById("privacy-modal").classList.add("hidden");
  });
  document.getElementById("close-contact-btn").addEventListener("click", () => {
    document.getElementById("contact-modal").classList.add("hidden");
  });

  // Soumission du formulaire contact via FormSubmit (AJAX)
  document.getElementById("contactForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector(".contact-submit-btn");
    btn.textContent = "Envoi en cours...";
    btn.disabled = true;

    try {
      await fetch(form.action, {
        method: "POST",
        body: new FormData(form),
        headers: { "Accept": "application/json" }
      });
      form.reset();
      document.getElementById("contactSuccess").classList.remove("hidden");
    } catch(err) {
      document.getElementById("contactSuccess").textContent = "❌ Erreur d'envoi. Réessaie plus tard.";
      document.getElementById("contactSuccess").classList.remove("hidden");
    }
    btn.textContent = "Envoyer";
    btn.disabled = false;
  });

  // Fermer en cliquant sur le fond
  ["mentions-modal", "privacy-modal", "contact-modal"].forEach(id => {
    document.getElementById(id).addEventListener("click", (e) => {
      if (e.target === e.currentTarget) e.currentTarget.classList.add("hidden");
    });
  });
}

const fs = require("fs");
const { launch } = require("./vs_harness.js");
let fails = 0;
const check = (name, cond, extra) => { console.log((cond ? "OK   " : "FAIL ") + name + (extra ? "  " + extra : "")); if (!cond) fails++; };
const names = ["Benjamin Urdapilleta","Clément Poitrenaud","Mako Vunipola","Mike Phillips","Clement Poitrenau"];
(async () => {
  const H = await launch(); const { backend, wait, waitFor, client } = H;
  backend.docs.set("playersOverrides/data", { added: names.map(n => ({ name: n, team: "toulouse", positions: ["Arrière"], rarity: "legendaire", nat: "FRA" })), removed: [], edited: [], notes: {}, stats: {} });
  const admin = await client("Nico", "uAdm", {}, { compose: false, email: "n.totaro31@gmail.com" });
  await admin.click('[data-tab="admin"]'); await wait(600);
  check("le bouton « Diagnostic photos » est dans l'Admin", await admin.evaluate(() => !!document.getElementById("admin-photo-diag-btn")));
  check("les joueurs ajoutés sont bien dans le jeu", await admin.evaluate(() => ["Mako Vunipola", "Clement Poitrenau"].every(n => PLAYERS.some(p => p.name === n))));

  // situation : photos.js pas à jour (Mako absent) + fichier image absent (Mike) + faute de frappe (Poitrenau)
  fs.renameSync("photos/mike-phillips.webp", "photos/mike-phillips.webp.off");
  await admin.evaluate(() => { delete PLAYER_PHOTOS["mako vunipola"]; });
  await admin.click("#admin-photo-diag-btn");
  await waitFor(admin, () => /joueurs ajoutés ont leur photo/.test(document.getElementById("admin-photo-diag-out").textContent), 20000);
  const txt = await admin.evaluate(() => document.getElementById("admin-photo-diag-out").textContent.replace(/\s+/g, " "));
  fs.renameSync("photos/mike-phillips.webp.off", "photos/mike-phillips.webp");
  console.log("   >>", txt.slice(0, 900));
  check("compte les photos déclarées dans photos.js", /photos\.js : 746 photos déclarées/.test(txt));
  check("le dossier photos/ est reconnu comme accessible", /Dossier photos\/ : accessible/.test(txt));
  check("photos.js pas à jour : Mako sans photo, avec explication", /Mako Vunipola : pas de photo pour la clé « mako vunipola »/.test(txt) && /photos\.js n'est peut-être pas à jour/.test(txt));
  check("faute de frappe : le nom proche est suggéré", /Clement Poitrenau : pas de photo/.test(txt) && /Nom proche dans photos\.js : « clement poitrenaud »/.test(txt));
  check("fichier image absent : signalé", /Mike Phillips : photo déclarée .* introuvable/.test(txt));
  check("les joueurs corrects sont comptés (2 sur 5)", /2 \/ 5 joueurs ajoutés ont leur photo/.test(txt));
  check("rappel sur les petites cartes", /pas sur les petites cartes/.test(txt));

  // situation : dossier photos/ mal placé
  await admin.evaluate(() => { const k = Object.keys(PLAYER_PHOTOS)[0]; PLAYER_PHOTOS[k] = "mauvais-dossier/introuvable.webp"; });
  await admin.click("#admin-photo-diag-btn");
  await waitFor(admin, () => /Dossier photos\//.test(document.getElementById("admin-photo-diag-out").textContent) && /joueurs ajoutés ont leur photo/.test(document.getElementById("admin-photo-diag-out").textContent), 20000);
  const txt2 = await admin.evaluate(() => document.getElementById("admin-photo-diag-out").textContent.replace(/\s+/g, " "));
  check("dossier mal placé : explication claire", /image test .* est introuvable/.test(txt2) && /dézippé dans un dossier photos placé à côté de index\.html/.test(txt2), txt2.slice(0, 260));
  await admin.close();

  // photos.js toujours rechargé frais (anti-cache)
  const p = await H.browser.newPage();
  await p.goto("file:///home/claude/rugbix5/index.html"); await wait(1500);
  const fresh = await p.evaluate(() => ({ n: typeof PLAYER_PHOTOS !== "undefined" ? Object.keys(PLAYER_PHOTOS).length : -1, src: [...document.scripts].map(s => s.src).filter(s => /photos\.js/.test(s)) }));
  check("photos.js est chargé avec un paramètre anti-cache, avant script.js", fresh.n === 747 && fresh.src.length === 1 && /photos\.js\?t=\d+/.test(fresh.src[0]), JSON.stringify(fresh));
  const real = H.errors.filter(e => !/not implemented/i.test(e));
  check("aucune erreur JavaScript", real.length === 0, real.slice(0, 3).join(" | "));
  console.log(fails === 0 ? "\nTOUS LES TESTS PASSENT" : "\n" + fails + " ÉCHEC(S)");
  await H.browser.close(); process.exit(fails ? 1 : 0);
})().catch(e => { try { fs.renameSync("photos/mike-phillips.webp.off", "photos/mike-phillips.webp"); } catch (x) {} console.log("ÉCHEC:", e.stack.slice(0, 700)); process.exit(1); });

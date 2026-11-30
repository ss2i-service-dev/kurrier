// Archivage apres envoi (docs/plans/archive-apres-envoi.md, MT9) : le worker range le fil envoye hors de l'Inbox,
// mais la liste ne se rafraichissait que sur un nouveau mail (kInboxPulse.latest) : le fil restait affiche.
// Le pouls rend aussi le nombre de fils de l'Inbox ; un changement sans nouveau mail rafraichit sans son.
// Lancement : docker compose -f compose.tools.yml exec -T node scripts/test.sh web apps/web/test/pulse-refresh.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pulseRefreshReason } from "../lib/pulse-refresh";

const t0 = "2026-11-30T06:00:00.000Z";
const t1 = "2026-11-30T06:05:00.000Z";

// 1) Premier pulse : rien a comparer.
assert.equal(pulseRefreshReason(undefined, { latest: t0, threads: 12 }), null);

// 2) Message plus recent -> « new » (son), meme si le nombre de fils change aussi.
assert.equal(pulseRefreshReason({ latest: t0, threads: 12 }, { latest: t1, threads: 13 }), "new");
assert.equal(pulseRefreshReason({ latest: null, threads: 0 }, { latest: t0, threads: 1 }), "new");

// 3) Meme latest, fils 12 -> 11 (rangement par le worker, regle, nettoyage) et 11 -> 12 (desarchivage) -> « moved ».
assert.equal(pulseRefreshReason({ latest: t0, threads: 12 }, { latest: t0, threads: 11 }), "moved");
assert.equal(pulseRefreshReason({ latest: t0, threads: 11 }, { latest: t0, threads: 12 }), "moved");

// 4) Rien ne change -> null ; latest qui recule (message supprime) sans changement de fils -> null.
assert.equal(pulseRefreshReason({ latest: t0, threads: 12 }, { latest: t0, threads: 12 }), null);
assert.equal(pulseRefreshReason({ latest: t1, threads: 12 }, { latest: t0, threads: 12 }), null);

// 5) Cablage : le pouls rend `threads`, le notifier passe par pulseRefreshReason et ne joue le son que sur « new ».
const root = join(__dirname, "..");
const pulse = readFileSync(join(root, "lib/actions/k-pulse.ts"), "utf8");
assert.match(pulse, /threads: number/);
assert.match(pulse, /as threads/);
const notifier = readFileSync(join(root, "components/k/new-mail-notifier.tsx"), "utf8");
assert.match(notifier, /pulseRefreshReason\(/);
assert.match(notifier, /reason === "new"[\s\S]{0,80}playChime\(\)/);
assert.doesNotMatch(notifier, /const isNew\b/);

console.log("pulse-refresh : ok");

// Archivage apres envoi (docs/plans/archive-apres-envoi.md, MT10) : le worker range le fil quelques secondes apres
// l'envoi accepte, souvent apres la fin du suivi (useSendRefresh). Deux actualisations de traine (2 s et 6 s) suivent la
// fin du suivi ; lecture du source, comme les autres tests de composants client.
// Lancement : docker compose -f compose.tools.yml exec -T node scripts/test.sh web apps/web/test/send-trail-refresh.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(join(__dirname, "..", "components/mailbox/default/draft-send-status.tsx"), "utf8");

// 1) Les delais.
assert.match(src, /export const SEND_TRAIL_MS = \[2000, 6000\];/);

// 2) trailRefresh : fonction de module, timers en variable de module, annules avant d'en poser, un setTimeout par delai.
const fn = src.match(/function trailRefresh\(router[^)]*\)[^{]*\{([\s\S]*?)\n\}/);
assert.ok(fn, "trailRefresh(router) absent");
assert.match(src, /^let trailTimers\b/m);
assert.match(fn[1], /clearTimeout/);
assert.ok(fn[1].indexOf("clearTimeout") < fn[1].indexOf("setTimeout("), "les timers precedents sont annules avant d'en poser");
assert.match(fn[1], /SEND_TRAIL_MS\.map\(/);
assert.match(fn[1], /router\.refresh\(\)/);

// 3) useSendRefresh : le cleanup de l'effet `active` lance la traine (passage a faux ou demontage pendant le suivi) ;
//    les timers de traine ne sont pas annules au demontage.
const hook = src.match(/export function useSendRefresh\([\s\S]*?\n\}/);
assert.ok(hook, "useSendRefresh absent");
assert.match(
	hook[0],
	/const t = setInterval\(\(\) => router\.refresh\(\), SEND_REFRESH_MS\);(?:\s*\/\/[^\n]*)*\s*return \(\) => \{\s*clearInterval\(t\);\s*trailRefresh\(router\);\s*\};/,
);
assert.doesNotMatch(hook[0], /clearTrail|trailTimers/);

// 4) L'effet `wakeAt` est inchange.
assert.match(
	hook[0],
	/const t = setTimeout\(\(\) => \{\s*if \(Date\.now\(\) >= wakeAt\) \{\s*firedFor\.current = wakeAt;\s*router\.refresh\(\);\s*\}\s*setWakes\(\(n\) => n \+ 1\);\s*\}, wait\);\s*return \(\) => clearTimeout\(t\);/,
);

console.log("send-trail-refresh : ok");

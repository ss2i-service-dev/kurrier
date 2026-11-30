// Relance sans reponse (plan archive-apres-envoi.md, MT25) : la ligne d'un fil revenu porte la
// mention « Pas de reponse depuis le JJ/MM » dans les trois listes (nouvelle interface et classique,
// bureau et mobile), et dans la liste classique elle remplace le badge « Snoozed back ». Pur et
// lecture des sources, aucune base, aucun reseau. Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-mention.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { noReplyMention } from "../lib/follow-up-mention";

let failed = 0;
function test(name: string, fn: () => void) {
	try {
		fn();
		console.log(`ok   ${name}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${name}\n${(e as Error).stack}`);
	}
}

const WEB = join(__dirname, "..");
const src = (p: string) => readFileSync(join(WEB, p), "utf8");
// Source sans commentaires : un commentaire qui cite « Snoozed back » ne doit pas compter.
const code = (p: string) => src(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("noReplyMention : absent ou date invalide -> null", () => {
	assert.equal(noReplyMention(null), null);
	assert.equal(noReplyMention(undefined), null);
	assert.equal(noReplyMention(""), null);
	assert.equal(noReplyMention("x"), null);
	assert.equal(noReplyMention(new Date("x")), null);
});

test("noReplyMention : JJ/MM a Paris, anglais et francais", () => {
	assert.deepEqual(noReplyMention("2026-11-30T05:55:00Z"), {
		en: "No reply since 30/11",
		fr: "Pas de réponse depuis le 30/11",
	});
	assert.deepEqual(noReplyMention(new Date("2026-12-03T06:00:00Z")), {
		en: "No reply since 03/12",
		fr: "Pas de réponse depuis le 03/12",
	});
	// 23:30 UTC le 1er = 00:30 le 2 a Paris.
	assert.equal(noReplyMention("2026-12-01T23:30:00Z")?.fr, "Pas de réponse depuis le 02/12");
});

test("les trois listes appellent noReplyMention sur noReplySince", () => {
	for (const f of [
		"components/k/thread-row.tsx",
		"components/mailbox/default/webmail-list-item.tsx",
		"components/mailbox/default/webmail-list-item-mobile.tsx",
	]) {
		const s = code(f);
		assert.match(s, /noReplyMention\(/, `${f} appelle noReplyMention`);
		assert.match(s, /noReplySince/, `${f} lit noReplySince`);
		assert.match(s, /@\/lib\/follow-up-mention/, `${f} importe le module`);
	}
});

test("liste classique : la mention remplace le badge « Snoozed back »", () => {
	const s = code("components/mailbox/default/webmail-list-item.tsx");
	// Le badge n'est construit que sans mention (garde sur noReplySince avant la branche unsnoozedAt).
	assert.match(s, /if \(item\.unsnoozedAt && !item\.noReplySince\)/, "badge garde par noReplySince");
	assert.match(s, /Snoozed back/, "le badge existe toujours sans mention");
});

if (failed) {
	console.error(`${failed} echec(s)`);
	process.exit(1);
}

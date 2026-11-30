// Bandeau de relance du fil ouvert (docs/plans/archive-apres-envoi.md, MT26) : la partie pure (jours proposes par
// « Changer la date ») et la lecture des sources du composant et des trois pages qui le rendent. Aucune base,
// aucun reseau. Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-notice.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { followUpPresets } from "../lib/follow-up-presets";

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
// Source sans commentaires : un commentaire qui cite un nom ne doit pas compter.
const code = (p: string) => src(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const days = (now: string) => followUpPresets(new Date(now)).map((p) => p.day);

const PAGES = [
	"components/k/thread-page.tsx",
	"app/[locale]/w/[wPublicId]/dashboard/(unified)/(mail)/mail/[identityPublicId]/[mailboxSlug]/threads/[threadId]/page.tsx",
	"app/[locale]/w/[wPublicId]/dashboard/(unified)/(mail)/mail/[identityPublicId]/[mailboxSlug]/@thread/(.)threads/[threadId]/page.tsx",
];

test("presets : lundi -> demain mardi, trois jours ouvres jeudi, une semaine lundi suivant", () => {
	assert.deepEqual(days("2026-11-30T08:00:00Z"), ["2026-12-01", "2026-12-03", "2026-12-07"]);
});

test("presets : vendredi -> lundi, mercredi, vendredi suivant", () => {
	assert.deepEqual(days("2026-12-04T10:00:00Z"), ["2026-12-07", "2026-12-09", "2026-12-11"]);
});

test("presets : samedi -> la semaine retombe un samedi, ramenee au lundi", () => {
	assert.deepEqual(days("2026-12-05T10:00:00Z"), ["2026-12-07", "2026-12-09", "2026-12-14"]);
});

test("presets : le jour est celui de Paris (lundi 23:30 UTC = mardi a Paris)", () => {
	assert.deepEqual(days("2026-11-30T23:30:00Z"), ["2026-12-02", "2026-12-04", "2026-12-08"]);
});

test("presets : libelles francais et anglais de la consigne", () => {
	const p = followUpPresets(new Date("2026-11-30T08:00:00Z"));
	assert.deepEqual(
		p.map((x) => x.fr),
		["Demain matin", "Dans 3 jours ouvrés", "Dans une semaine"],
	);
	assert.deepEqual(
		p.map((x) => x.en),
		["Tomorrow morning", "In 3 working days", "In a week"],
	);
});

test("composant : libelles, actions, rafraichissement, etat visible, jamais AM/PM", () => {
	const s = code("components/k/follow-up-notice.tsx");
	for (const t of [
		"Relance le",
		"à 07:00 si personne ne répond.",
		"Changer la date",
		"Annuler la relance",
		"Relance déplacée au",
		"Relance annulée.",
		"Pas de réponse depuis le",
	])
		assert.ok(s.includes(t), t);
	for (const t of ["Follow-up on", "Change the date", "Cancel the follow-up", "Follow-up cancelled.", "No reply since"])
		assert.ok(s.includes(t), t);
	assert.ok(s.includes("rescheduleFollowUp"));
	assert.ok(s.includes("cancelFollowUp"));
	assert.ok(s.includes("router.refresh()"));
	assert.ok(s.includes('type="date"'));
	assert.ok(s.includes("followUpPresets("));
	assert.match(s, /try \{[\s\S]*catch[\s\S]*finally \{/);
	assert.ok(s.includes("toast.error"));
	assert.ok(s.includes("<Loader"));
	assert.ok(!/\b[AP]M\b/.test(s.replace(/"[^"]*"/g, "")), "jamais d'heure AM/PM");
});

test("composant : les erreurs du serveur sont des codes traduits par k(), jamais un texte du serveur", () => {
	const s = code("components/k/follow-up-notice.tsx");
	assert.ok(!/fail\(res\.error\)/.test(s), "pas de texte du serveur affiche tel quel");
	for (const c of ["weekday", "range", "gone", "auth"]) assert.ok(s.includes(`"${c}"`), c);
	for (const t of [
		"Choisissez un jour du lundi au vendredi.",
		"La date doit être à venir, à un an au plus.",
		"Cette relance n'est plus en attente.",
		"Pick a weekday, Monday to Friday.",
		"The date must be in the future, within a year.",
		"This follow-up is no longer pending.",
	])
		assert.ok(s.includes(t), t);
});

test("composant : un echec d'action est toujours le message traduit, jamais e.message", () => {
	const s = code("components/k/follow-up-notice.tsx");
	assert.ok(!/e\?\.message/.test(s), "pas de message d'exception affiche");
	assert.equal((s.match(/fail\(k\("The update failed", "La mise à jour a échoué"\)\)/g) ?? []).length, 2, "reschedule et cancel");
});

test("pages : aucune propriete JSX collee a la precedente", () => {
	for (const p of PAGES) assert.ok(!/=\{[^}\n]*\}[A-Za-z]+=/.test(code(p)), p);
});

// MT42 : la pastille « Reponse attendue » remplace la ligne « Attendu : ... » de MT26.
test("pastille : constantes, libelles, trois infobulles, meme teinte et icone que le bouton", () => {
	const s = code("components/k/follow-up-notice.tsx");
	assert.ok(s.includes("FOLLOW_UP_FORCED_REASON"));
	assert.ok(s.includes("FOLLOW_UP_LEARNED_PREFIX"));
	assert.match(s, /from "@common\/follow-up-learn"/);
	for (const t of ["Réponse attendue", "À votre demande, à l'envoi.", "Règle apprise : ", "Demande détectée : "]) assert.ok(s.includes(t), t);
	for (const t of ["Reply expected", "As you asked when sending.", "Learned rule: ", "Request detected: "]) assert.ok(s.includes(t), t);
	assert.ok(s.includes('color="green"'), "meme teinte que le bouton de l'editeur");
	assert.ok(s.includes("<Check "), "meme icone que le bouton de l'editeur");
	assert.ok(!s.includes("Attendu : ") && !s.includes("Expected: "), "la ligne de MT26 est remplacee");
	assert.ok(!/<Badge[^>]*onClick/.test(s), "pastille non cliquable");
});

test("les trois pages lisent la relance et rendent le bandeau", () => {
	for (const p of PAGES) {
		const s = code(p);
		assert.match(s, /fetchThreadFollowUp\(threadId, activeMailbox\.identityId\)/, p);
		assert.match(s, /<KFollowUpNotice[\s\S]*?\/>/, p);
		assert.ok(s.indexOf("<KFollowUpNotice") > s.indexOf("<KMovedNotice"), `${p} : sous KMovedNotice`);
	}
});

if (failed) {
	console.error(`${failed} test(s) en echec`);
	process.exit(1);
}
console.log("tout passe");

// ss2i : relance sans reponse, regles apprises (compilateur de motif, detection, jugement d'un motif propose ; cf.
// docs/plans/archive-apres-envoi.md sections 19 et 22, MT30). Pure et synchrone : aucun reseau, aucune cle, aucune base.
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/follow-up-rules.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { FOLLOW_UP_NEGATIVE_CORPUS } from "../../../packages/common/src/follow-up-corpus";
import { detectFollowUp, followUpCitedDueDate, learnedFollowUpMatch } from "../../../packages/common/src/follow-up-detect";
import { judgeProposedRule } from "../../../packages/common/src/follow-up-judge";
import {
	compileLearnedRule,
	FOLLOW_UP_LEARNED_PREFIX,
	followUpFold,
	learnedRuleHit,
	normalizeLearnedRule,
	type LearnedFollowUpRule,
} from "../../../packages/common/src/follow-up-learn";

let failures = 0;
const test = (label: string, fn: () => void) => {
	try {
		fn();
		console.log(`ok    ${label}`);
	} catch (e) {
		failures++;
		console.log(`FAIL  ${label}\n      ${(e as Error).message}`);
	}
};

// Lundi 30/11/2026, 10:00 a Paris.
const SENT = new Date("2026-11-30T09:00:00Z");
const rule = (pattern: string, id = pattern): LearnedFollowUpRule => ({ id, pattern, lang: "fr" });

// --- compileLearnedRule : forme de la regex ------------------------------------------------

const VALIDES: [pattern: string, source: string][] = [
	["tu me dis * (demain|lundi)", String.raw`\btu\s+me\s+dis\s+(?:\S+\s+){0,3}?(?:demain|lundi)\b`],
	["j'attends * (retour|reponse)", String.raw`\bj'attends\s+(?:\S+\s+){0,3}?(?:retour|reponse)\b`],
	["(keep|let) me posted", String.raw`\b(?:keep|let)\s+me\s+posted\b`],
];

for (const [pattern, source] of VALIDES) {
	test(`compile ${JSON.stringify(pattern)} : source exacte, sans flag`, () => {
		const re = compileLearnedRule(pattern);
		assert.ok(re instanceof RegExp);
		assert.equal(re.source, source);
		assert.equal(re.flags, "");
	});
}

// Voisins valides des refus ci-dessous : chaque refus ne viole qu'une contrainte.
const W9 = "abcdefghi";
const LIMITES: [label: string, pattern: string][] = [
	["80 caracteres, 8 tokens", `${Array(7).fill(W9).join(" ")} abcdefghij`],
	["8 tokens", "aaaa bbbb cccc dddd eeee ffff gggg hhhh"],
	["2 trous", "tu * dis * demain"],
	["groupe de 5 mots", "(aaaa|bbbb|cccc|dddd|eeee) retour"],
	["mot de 25 lettres", `${"a".repeat(25)} retour`],
	["mot a un seul caractere", "a retour"],
	["apostrophe et tiret internes", "est-ce qu'il retour"],
	["groupe et trou au milieu", "merci * (retour|reponse) rapide"],
];
for (const [label, pattern] of LIMITES) {
	test(`compile, a la limite : ${label} (${pattern.length} car.)`, () => {
		assert.ok(compileLearnedRule(pattern) instanceof RegExp, pattern);
	});
}
test("la limite de 80 caracteres porte bien sur 80", () => assert.equal(LIMITES[0][1].length, 80));

const REFUS: [label: string, pattern: string][] = [
	["chaine vide", ""],
	["espaces seuls", "   "],
	["un seul token", "retour"],
	["trou en tete", "* retour"],
	["trou en fin", "retour *"],
	["a * * b", "a * * b"],
	["deux trous de suite", "retour * * demain"],
	["trois trous", "aaaa * bbbb * cccc * dddd"],
	["9 tokens", "aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii"],
	["81 caracteres", `${Array(7).fill(W9).join(" ")} abcdefghijk`],
	["aucun mot de 4 lettres", "de la"],
	["aucun mot de 4 lettres, avec groupe", "tu (me|te) dis"],
	["groupe dont un mot a moins de 4 lettres, seul long candidat", "(keep|let) me"],
	["chiffres", "appelle 0612"],
	["regex libre", "a.*b"],
	["groupe non ferme", "(a|b"],
	["quantificateur", "retour+"],
	["groupe non capturant", "(?:x) retour"],
	["classe", "devis [a-z]"],
	["groupe de 6 mots", "(aaaa|bbbb|cccc|dddd|eeee|ffff) retour"],
	["groupe d'un mot", "(retour) demain"],
	["mot de 26 lettres", `${"a".repeat(26)} retour`],
	["alternative hors groupe", "(aaaa|bbbb)|cccc retour"],
	["alternative vide", "(aaaa||bbbb) retour"],
	["groupe vide", "() retour"],
	["trou dans un groupe", "(retour|*) demain"],
	["groupe avec espaces", "(aaaa | bbbb) retour"],
	["mot commencant par une apostrophe", "'retour demain"],
	["mot finissant par un tiret", "retour- demain"],
	["antislash", "retour \\w"],
	["ancre debut", "^retour demain"],
	["ancre fin", "retour demain$"],
	["point", "retour. demain"],
	["accolades", "retour{2} demain"],
	["barre seule", "retour | demain"],
];
for (const [label, pattern] of REFUS) {
	test(`refuse : ${label} ${JSON.stringify(pattern)}`, () => {
		assert.equal(compileLearnedRule(pattern), null);
	});
}

test("accents, majuscules, apostrophe typographique et espaces du motif sont plies", () => {
	assert.equal(normalizeLearnedRule("  J’attends   *  Réponse "), "j'attends * reponse");
	const a = compileLearnedRule("J'attends * Réponse");
	const b = compileLearnedRule("j'attends * reponse");
	assert.ok(a && b);
	assert.equal(a.source, b.source);
	assert.equal(compileLearnedRule("J’ATTENDS * RÉPONSE")?.source, b.source);
});

test("cache : le meme motif normalise rend la meme regex", () => {
	assert.equal(compileLearnedRule("Tu  me DIS * démain"), compileLearnedRule("tu me dis * demain"));
});

test("cache borne : 1200 motifs differents se compilent sans erreur", () => {
	const letters = "abcdefghijklmnopqrstuvwxyz";
	for (let i = 0; i < 1200; i++) {
		const w = letters[i % 26] + letters[Math.floor(i / 26) % 26] + "zzz";
		assert.ok(compileLearnedRule(`${w} retour`), w);
	}
	assert.ok(compileLearnedRule("tu me dis * demain"));
});

// --- trou de 0 a 3 mots ---------------------------------------------------------------------

test("le trou couvre 0 a 3 mots, jamais 4", () => {
	const re = compileLearnedRule("tu me dis * (demain|lundi)")!;
	assert.ok(re.test("tu me dis demain"), "0 mot");
	assert.ok(re.test("tu me dis ca demain"), "1 mot");
	assert.ok(re.test("tu me dis quand tu peux lundi"), "3 mots");
	assert.ok(!re.test("tu me dis quand tu peux passer lundi"), "4 mots");
	assert.ok(!re.test("tu me dis quand tu peux passer la semaine du lundi"), "7 mots");
});

test("Tu me dis ça demain touche tu me dis * demain", () => {
	const r = rule("tu me dis * demain");
	assert.equal(learnedRuleHit(followUpFold("Tu me dis ça demain"), [r]), r);
	assert.equal(learnedFollowUpMatch("Tu me dis ça demain", [r]), r);
	assert.equal(learnedFollowUpMatch("tu me dis quand tu peux passer la semaine du lundi", [r]), null);
});

test("mots entiers : ni prefixe ni suffixe", () => {
	const re = compileLearnedRule("tu me dis * demain")!;
	assert.ok(!re.test("vertu me dis ca demain"));
	assert.ok(!re.test("tu me dis ca demaine"));
});

// --- learnedRuleHit -------------------------------------------------------------------------

test("learnedRuleHit : premiere regle qui touche, regle invalide ignoree", () => {
	const bad = rule("a.*b", "bad");
	const a = rule("tu me dis * demain", "a");
	const b = rule("dis * demain", "b");
	assert.equal(learnedRuleHit("tu me dis ca demain", [bad, a, b]), a);
	assert.equal(learnedRuleHit("tu me dis ca demain", [bad, b, a]), b);
	assert.equal(learnedRuleHit("rien a voir", [bad, a, b]), null);
	assert.equal(learnedRuleHit("tu me dis ca demain", []), null);
});

// --- detectFollowUp avec regles apprises ----------------------------------------------------

const LEARNED = [rule("tu me dis * demain"), rule("j'attends * (retour|reponse)"), rule("(keep|let) me posted")];
const POSITIFS = [
	"Peux-tu m'envoyer le devis ?",
	"Merci de me confirmer d'ici mercredi.",
	"Dans l'attente de votre retour, bien cordialement.",
	"J'attends vos disponibilités pour caler le rendez-vous.",
	"Keep me posted.",
	"Please let me know before next Monday.",
	"Hi Anna, attaching the proposal for your review.",
];

test("sans opts ou avec learned vide : meme verdict qu'avant (corpus negatif et positifs)", () => {
	for (const t of [...FOLLOW_UP_NEGATIVE_CORPUS, ...POSITIFS]) {
		const v = detectFollowUp(t, SENT);
		assert.deepEqual(detectFollowUp(t, SENT, {}), v, t);
		assert.deepEqual(detectFollowUp(t, SENT, { learned: [] }), v, t);
	}
});

test("une regle integree qui touche garde sa reason, meme si une regle apprise touche aussi", () => {
	for (const t of POSITIFS) assert.deepEqual(detectFollowUp(t, SENT, { learned: LEARNED }), detectFollowUp(t, SENT), t);
	const t = "Tu me dis ça demain. Peux-tu me confirmer ?";
	assert.equal(detectFollowUp(t, SENT, { learned: LEARNED }).reason, "question");
});

test("le corpus negatif reste negatif avec les regles apprises valides", () => {
	for (const t of FOLLOW_UP_NEGATIVE_CORPUS) assert.equal(detectFollowUp(t, SENT, { learned: LEARNED }).expectsReply, false, t);
});

test("sans regle integree, une regle apprise qui touche : attendue, reason prefixee, echeance calculee", () => {
	const t = "Voici le devis, tu me dis ça pour demain.";
	assert.deepEqual(detectFollowUp(t, SENT), { expectsReply: false, dueDate: null, reason: "" });
	assert.deepEqual(detectFollowUp(t, SENT, { learned: LEARNED }), {
		expectsReply: true,
		dueDate: "2026-12-01",
		reason: `${FOLLOW_UP_LEARNED_PREFIX}tu me dis * demain`,
	});
	assert.deepEqual(detectFollowUp("Voici le devis, tu me dis ça demain.", SENT, { learned: LEARNED }), {
		expectsReply: true,
		dueDate: null,
		reason: `${FOLLOW_UP_LEARNED_PREFIX}tu me dis * demain`,
	});
});

test("une phrase de courtoisie n'est pas touchee par une regle apprise", () => {
	const r = rule("(hesitez|hesite) * contacter");
	const t = "N'hésitez pas à me contacter.";
	assert.equal(learnedRuleHit(followUpFold(t), [r]), r, "la regle toucherait la phrase");
	assert.equal(learnedFollowUpMatch(t, [r]), null);
	assert.equal(detectFollowUp(t, SENT, { learned: [r] }).expectsReply, false);
});

test("le texte cite et la signature ne sont pas lus par les regles apprises", () => {
	const r = rule("tu me dis * demain");
	const t = "Ok.\n\nLe lun. 30 nov. 2026 à 08:12, Jean <j@x.fr> a écrit :\n> tu me dis ça demain";
	assert.equal(learnedFollowUpMatch(t, [r]), null);
	assert.equal(detectFollowUp(t, SENT, { learned: [r] }).expectsReply, false);
	assert.equal(learnedFollowUpMatch("Merci.\n-- \nSam\ntu me dis ça demain", [r]), null);
});

test("learnedFollowUpMatch rend la regle nommee par la reason de detectFollowUp (ordre des phrases)", () => {
	const a = rule("tu me dis * demain", "a");
	const b = rule("jette un oeil", "b");
	const t = "Jette un oeil au planning.\nTu me dis ça demain.";
	assert.equal(detectFollowUp(t, SENT).expectsReply, false, "aucune regle integree");
	const v = detectFollowUp(t, SENT, { learned: [a, b] });
	assert.equal(v.reason, FOLLOW_UP_LEARNED_PREFIX + b.pattern);
	assert.equal(learnedFollowUpMatch(t, [a, b]), b);
});

test("learnedFollowUpMatch : regles apprises seules, jamais les integrees", () => {
	assert.equal(learnedFollowUpMatch("Peux-tu me confirmer ?", LEARNED), null);
	assert.equal(learnedFollowUpMatch("Peux-tu me confirmer ?", []), null);
});

test("followUpCitedDueDate : echeance du texte redige, citation ignoree", () => {
	assert.equal(followUpCitedDueDate("Voici le devis, à valider avant vendredi.", SENT), "2026-12-04");
	assert.equal(followUpCitedDueDate("Rien de prévu.", SENT), null);
	assert.equal(followUpCitedDueDate("Ok.\n\nLe 30 nov. 2026, Jean <j@x.fr> a écrit :\n> avant vendredi", SENT), null);
});

// --- judgeProposedRule ------------------------------------------------------------------------

const NEG = { negatives: FOLLOW_UP_NEGATIVE_CORPUS };

test("judge : motif null ou vide -> none, sans note", () => {
	for (const p of [null, "", "   "]) {
		assert.deepEqual(judgeProposedRule(p, { missedText: "Tu me dis ça demain.", ...NEG }), { state: "none", pattern: null, note: null });
	}
});

test("judge : motif qui ne compile pas -> none, note syntax", () => {
	for (const p of ["a.*b", "retour", "de la", "(a|b"]) {
		assert.deepEqual(judgeProposedRule(p, { missedText: "Tu me dis ça demain.", ...NEG }), { state: "none", pattern: null, note: "syntax" });
	}
});

test("judge : motif qui ne touche pas le cas manque -> review, no-match", () => {
	assert.deepEqual(judgeProposedRule("tu me dis * demain", { missedText: "Voici le devis.", ...NEG }), {
		state: "review",
		pattern: "tu me dis * demain",
		note: "no-match",
	});
	// Touche seulement une formule de courtoisie : les phrases ecartees le sont aussi pour le juge.
	assert.equal(judgeProposedRule("(hesitez|hesite) * contacter", { missedText: "N'hésitez pas à me contacter.", ...NEG }).note, "no-match");
});

test("judge : motif qui touche un negatif du corpus -> review, note du negatif", () => {
	assert.deepEqual(judgeProposedRule("voici * devis", { missedText: "Voici le devis, tu me dis.", ...NEG }), {
		state: "review",
		pattern: "voici * devis",
		note: "negative:Voici le devis en pièce jointe.",
	});
	const long = `Tu me dis ça demain, ${"blabla ".repeat(20)}`;
	assert.deepEqual(judgeProposedRule("tu me dis * demain", { missedText: "Tu me dis ça demain.", negatives: [long] }), {
		state: "review",
		pattern: "tu me dis * demain",
		note: `negative:${long.slice(0, 60)}`,
	});
});

test("judge : motif sain -> active, motif normalise", () => {
	assert.deepEqual(judgeProposedRule("  Tu me DIS *  Démain ", { missedText: "Voici le devis, tu me dis ça demain.", ...NEG }), {
		state: "active",
		pattern: "tu me dis * demain",
		note: null,
	});
	assert.equal(judgeProposedRule("j'attends * (retour|reponse)", { missedText: "J'attends ton retour.", ...NEG }).state, "active");
	assert.equal(judgeProposedRule("(keep|let) me posted", { missedText: "Keep me posted.", ...NEG }).state, "active");
});

// --- garde de temps (ReDoS) -----------------------------------------------------------------

const HOSTILES: [label: string, text: string][] = [
	["tu me dis + 10000 fois a", "tu me dis " + "a ".repeat(10000)],
	["20000 fois x", "x".repeat(20000)],
	["prefixe puis 20000 espaces", "tu me dis" + " ".repeat(20000) + "x"],
	["prefixe puis un mot de 20000 lettres", "tu me dis " + "x".repeat(20000)],
	["prefixe repete", "tu me dis ".repeat(2000)],
	["j'attends repete", "j'attends ".repeat(2000)],
	["keep repete", "keep let ".repeat(2500)],
	["mots longs apres le prefixe", ("j'attends " + "x".repeat(500) + " ").repeat(40)],
];
const RAPIDES = [...VALIDES.map(([p]) => p), "tu * dis * demain", "merci * (retour|reponse) * rapide"];

for (const p of RAPIDES) {
	for (const [label, text] of HOSTILES) {
		test(`garde de temps : ${JSON.stringify(p)} sur ${label} < 200 ms`, () => {
			const t0 = performance.now();
			learnedFollowUpMatch(text, [rule(p)]);
			const ms = performance.now() - t0;
			assert.ok(ms < 200, `${ms.toFixed(1)} ms`);
		});
	}
}

test("exports de @common", () => {
	const index = readFileSync(new URL("../../../packages/common/src/index.ts", import.meta.url), "utf8");
	assert.match(index, /export \* from "\.\/follow-up-judge";/);
});

if (failures) {
	console.log(`\n${failures} echec(s)`);
	process.exit(1);
}
console.log("\ntout passe");

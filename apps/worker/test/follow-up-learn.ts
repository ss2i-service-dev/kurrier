// ss2i : relance sans reponse, contrats geles de l'apprentissage et corpus negatif (cf. docs/plans/archive-apres-envoi.md
// sections 18 et 19, MT29). Pure et synchrone : aucun reseau, aucune cle, aucune base.
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/follow-up-learn.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FOLLOW_UP_NEGATIVE_CORPUS } from "../../../packages/common/src/follow-up-corpus";
import { detectFollowUp, FOLLOW_UP_RULE_LABELS } from "../../../packages/common/src/follow-up-detect";
import {
	FOLLOW_UP_EXCERPT_MAX,
	FOLLOW_UP_FORCED_REASON,
	FOLLOW_UP_LEARNED_PREFIX,
	FOLLOW_UP_TEXT_MAX,
	followUpFold,
	LEARNED_RULE_GAP_WORDS,
	LEARNED_RULE_MAX_GAPS,
	LEARNED_RULE_MAX_LEN,
	LEARNED_RULE_MAX_TOKENS,
	parseFollowUpForce,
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

const SENT = new Date("2026-11-30T09:00:00Z");

test("parseFollowUpForce : on et off exacts, tout le reste null", () => {
	assert.equal(parseFollowUpForce("on"), "on");
	assert.equal(parseFollowUpForce("off"), "off");
	for (const v of ["true", "", "ON", " on", null, undefined, 1, true, {}, ["on"]]) assert.equal(parseFollowUpForce(v), null, JSON.stringify(v));
});

test("constantes gelees de la section 19", () => {
	assert.equal(FOLLOW_UP_FORCED_REASON, "demandee par l'utilisateur");
	assert.equal(FOLLOW_UP_LEARNED_PREFIX, "regle apprise : ");
	assert.equal(LEARNED_RULE_MAX_LEN, 80);
	assert.equal(LEARNED_RULE_MAX_TOKENS, 8);
	assert.equal(LEARNED_RULE_MAX_GAPS, 2);
	assert.equal(LEARNED_RULE_GAP_WORDS, 3);
	assert.equal(FOLLOW_UP_EXCERPT_MAX, 2000);
	assert.equal(FOLLOW_UP_TEXT_MAX, 4000);
});

test("followUpFold : minuscules, sans accent, apostrophes et espaces ASCII", () => {
	assert.equal(followUpFold("J’ATTENDS Réponse vite"), "j'attends reponse vite");
	assert.equal(followUpFold("a\r\nb"), "a\nb");
});

test("le corpus negatif compte au moins 40 entrees, sans doublon", () => {
	assert.ok(FOLLOW_UP_NEGATIVE_CORPUS.length >= 40, String(FOLLOW_UP_NEGATIVE_CORPUS.length));
	assert.equal(new Set(FOLLOW_UP_NEGATIVE_CORPUS).size, FOLLOW_UP_NEGATIVE_CORPUS.length);
});

test("le corpus negatif couvre le francais et l'anglais", () => {
	assert.ok(FOLLOW_UP_NEGATIVE_CORPUS.some((t) => /Voici le devis demand/.test(t)));
	assert.ok(FOLLOW_UP_NEGATIVE_CORPUS.some((t) => /Please find the invoice attached/.test(t)));
});

for (const text of FOLLOW_UP_NEGATIVE_CORPUS) {
	test(`corpus negatif : n'attend pas ${JSON.stringify(text.slice(0, 60))}`, () => {
		const v = detectFollowUp(text, SENT);
		assert.equal(v.expectsReply, false, `reason=${JSON.stringify(v.reason)}`);
	});
}

test("FOLLOW_UP_RULE_LABELS : non vide, contient question, sans doublon", () => {
	assert.ok(FOLLOW_UP_RULE_LABELS.length > 0);
	assert.ok(FOLLOW_UP_RULE_LABELS.includes("question"));
	assert.equal(new Set(FOLLOW_UP_RULE_LABELS).size, FOLLOW_UP_RULE_LABELS.length);
});

test("follow-up-learn.ts n'importe pas follow-up-detect", () => {
	const src = readFileSync(new URL("../../../packages/common/src/follow-up-learn.ts", import.meta.url), "utf8");
	assert.doesNotMatch(src, /from\s+["']\.\/follow-up-detect["']/);
});

test("exports de @common", () => {
	const index = readFileSync(new URL("../../../packages/common/src/index.ts", import.meta.url), "utf8");
	assert.match(index, /export \* from "\.\/follow-up-learn";/);
	assert.match(index, /export \* from "\.\/follow-up-corpus";/);
});

if (failures) {
	console.log(`\n${failures} echec(s)`);
	process.exit(1);
}
console.log("\ntout passe");

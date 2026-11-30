// Bouton « Reponse attendue ? » (docs/plans/archive-apres-envoi.md, MT40) : la partie pure (etat suivant, vue du
// bouton, infobulles) et la lecture des sources du composant et de son branchement. Aucune base, aucun reseau.
// Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-toggle.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { followUpToggleView, nextFollowUpForce } from "../lib/follow-up-toggle";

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

const YES = { expectsReply: true, dueDate: null, reason: "question" };
const NO = { expectsReply: false, dueDate: null, reason: "" };
const base = { compose: false, llm: false, enabled: true };

test("nextFollowUpForce : les quatre cas", () => {
	assert.equal(nextFollowUpForce({ expected: true, force: null }), "off");
	assert.equal(nextFollowUpForce({ expected: false, force: null }), "on");
	assert.equal(nextFollowUpForce({ expected: false, force: "on" }), "off");
	assert.equal(nextFollowUpForce({ expected: true, force: "off" }), "on");
});

test("vert, non force : la reason dans l'infobulle", () => {
	const v = followUpToggleView({ ...base, verdict: YES, force: null });
	assert.equal(v.expected, true);
	assert.equal(v.forced, false);
	assert.equal(v.tone, "green");
	assert.ok(v.tip.en.includes("Request detected: question."), v.tip.en);
	assert.ok(v.tip.fr.includes("Demande détectée : question."), v.tip.fr);
	assert.ok(v.tip.fr.endsWith("Cliquer pour changer."), v.tip.fr);
	assert.ok(v.tip.en.endsWith("Click to change."), v.tip.en);
});

test("rouge, non force : aucune demande detectee", () => {
	const v = followUpToggleView({ ...base, verdict: NO, force: null });
	assert.equal(v.expected, false);
	assert.equal(v.tone, "red");
	assert.ok(v.tip.fr.includes("Aucune demande détectée."));
	assert.ok(v.tip.en.includes("No request detected."));
});

test("force on sur verdict negatif : vert, mention du service d'IA seulement avec llm", () => {
	const avec = followUpToggleView({ ...base, verdict: NO, force: "on", llm: true });
	assert.equal(avec.expected, true);
	assert.equal(avec.forced, true);
	assert.equal(avec.tone, "green");
	assert.ok(avec.tip.fr.includes("Réponse attendue, à votre demande."));
	assert.ok(avec.tip.fr.includes("analysé par un service d'IA"));
	assert.ok(avec.tip.en.includes("analysed by an AI service"));
	const sans = followUpToggleView({ ...base, verdict: NO, force: "on", llm: false });
	assert.ok(!sans.tip.fr.includes("service d'IA"));
	assert.ok(!sans.tip.en.includes("AI service"));
	const positif = followUpToggleView({ ...base, verdict: YES, force: "on", llm: true });
	assert.ok(!positif.tip.fr.includes("service d'IA"), "verdict deja positif : rien a apprendre");
});

test("force off sur verdict positif : rouge", () => {
	const v = followUpToggleView({ ...base, verdict: YES, force: "off" });
	assert.equal(v.expected, false);
	assert.equal(v.forced, true);
	assert.equal(v.tone, "red");
	assert.ok(v.tip.fr.includes("Pas de relance pour ce message, à votre demande."));
	assert.ok(v.tip.en.includes("No follow-up for this message, as you asked."));
});

test("compose : la phrase du nouveau message seulement quand une reponse est attendue", () => {
	const oui = followUpToggleView({ ...base, verdict: YES, force: null, compose: true });
	assert.ok(oui.tip.fr.includes("Nouveau message : la relance automatique ne concerne pour l'instant que les réponses dont le fil est archivé."));
	assert.ok(oui.tip.en.includes("New message: automatic follow-up only applies to replies whose conversation is archived, for now."));
	const forceOn = followUpToggleView({ ...base, verdict: NO, force: "on", compose: true });
	assert.ok(forceOn.tip.fr.includes("Nouveau message"));
	const non = followUpToggleView({ ...base, verdict: NO, force: null, compose: true });
	assert.ok(!non.tip.fr.includes("Nouveau message"));
	const reponse = followUpToggleView({ ...base, verdict: YES, force: null, compose: false });
	assert.ok(!reponse.tip.fr.includes("Nouveau message"));
});

test("relance coupee pour ce compte : le bouton reste, l'infobulle le dit", () => {
	const v = followUpToggleView({ ...base, verdict: YES, force: null, enabled: false });
	assert.equal(v.tone, "green");
	assert.ok(v.tip.fr.includes("La relance est coupée pour ce compte."));
	assert.ok(v.tip.en.includes("Follow-up is turned off for this account."));
	const ok = followUpToggleView({ ...base, verdict: YES, force: null });
	assert.ok(!ok.tip.fr.includes("coupée"));
});

test("composant : champ cache, type button, libelles, detection avec les regles apprises", () => {
	const s = code("components/mailbox/default/editor/follow-up-toggle.tsx");
	assert.ok(s.includes('name="followUpForce"'));
	assert.ok(s.includes('type="button"'));
	assert.ok(!s.includes('type="submit"'));
	assert.ok(s.includes("Reply expected?"));
	assert.ok(s.includes("Réponse attendue ?"));
	assert.match(s, /detectFollowUp\([\s\S]*?\{ learned:/);
	assert.match(s, /DEBOUNCE_MS = 400;/, "debounce de 400 ms");
	assert.match(s, /setTimeout\(run, DEBOUNCE_MS\)/);
	assert.ok(s.includes("followUpComposeConfig("));
	assert.ok(s.includes("aria-pressed"));
	assert.ok(s.includes("initialForce"));
});

test("composant : un changement de force declenche le meme evenement input qu'une frappe", () => {
	const s = code("components/mailbox/default/editor/follow-up-toggle.tsx");
	assert.match(s, /<input[^>]*ref=\{field\}[^>]*name="followUpForce"|<input[^>]*name="followUpForce"[^>]*ref=\{field\}/, "champ cache referencee");
	assert.match(s, /dispatchEvent\(new Event\("input", \{ bubbles: true \}\)\)/, "input bubbling sur le champ cache");
	assert.match(s, /\}, \[force\]\);/, "declenche par le changement de force");
	assert.match(s, /mounted\.current/, "pas d'evenement au premier rendu");
	// L'editeur ecoute onInput sur le conteneur : l'evenement du champ cache y remonte.
	const e = code("components/mailbox/default/editor/email-editor.tsx");
	assert.match(e, /onInput=\{\(\) => backupNow\(\)\}/);
});

test("editor-footer rend FollowUpToggle, rich-text-editor passe bodyText", () => {
	const f = code("components/mailbox/default/editor/editor-footer.tsx");
	assert.match(f, /<FollowUpToggle[\s\S]*?\/>/);
	assert.ok(f.includes("parseFollowUpForce(draftMeta?.followUpForce)"));
	assert.ok(f.includes('compose={state.showEditorMode === "compose"}'));
	assert.ok(f.indexOf("<FollowUpToggle") > f.indexOf("<ScheduleSend"));
	const r = code("components/mailbox/default/editor/rich-text-editor.tsx");
	assert.ok(r.includes("bodyText={textValue}"));
});

if (failed) {
	console.error(`${failed} test(s) en echec`);
	process.exit(1);
}
console.log("tout passe");

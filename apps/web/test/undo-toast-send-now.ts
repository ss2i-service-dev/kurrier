// Bandeau « Envoi… » apres le clic sur Envoyer : « Annuler » seul, en bouton principal (Samuel le
// 01/12/2026 : « quand j'ai fait undo, ça a envoyé le mail »). « Send now » etait le bouton plein,
// colle a « Undo » en texte gris : sur 10 jours, 22 envois partis 3 a 5 s apres le clic sur Envoyer
// contre 5 annulations. « Envoyer maintenant » reste dans la Boite d'envoi (outbox-list.tsx).
// Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/undo-toast-send-now.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
const code = (p: string) =>
	readFileSync(join(WEB, p), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const editor = code("components/mailbox/default/editor/email-editor.tsx");
const start = editor.indexOf("const startUndoWindow =");
const undoToast = editor.slice(editor.indexOf('t("Sending…", "Envoi…"), {\n\t\t\t\tposition', start), editor.indexOf("useEffect(", start));

test("bandeau d'envoi : pas de « Send now », aucun appel a sendPendingNow", () => {
	assert.ok(undoToast.length > 0, "bandeau introuvable");
	assert.doesNotMatch(undoToast, /Send now/);
	assert.doesNotMatch(undoToast, /sendPendingNow/);
	assert.doesNotMatch(editor, /sendPendingNow/);
});

test("bandeau d'envoi : « Undo » est le bouton principal (action), pas le bouton secondaire (cancel)", () => {
	assert.match(undoToast, /action: \{\s*label: t\("Undo", "Annuler"\)/);
	assert.doesNotMatch(undoToast, /\bcancel: \{/);
	assert.match(undoToast, /cancelPendingSend\(pendingSendId\)/);
});

test("Boite d'envoi : « Envoyer maintenant » reste propose", () => {
	assert.match(code("components/mailbox/default/outbox-list.tsx"), /sendPendingNow\(item\.id\)/);
});

if (failed) {
	console.error(`\n${failed} test(s) en echec`);
	process.exit(1);
}
console.log("\ntous les tests passent");

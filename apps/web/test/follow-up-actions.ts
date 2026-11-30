// Relance sans reponse (docs/plans/archive-apres-envoi.md, MT23), cote web : actions serveur du reglage
// ss2iFollowUpOnSend, de la lecture de la relance d'un fil, du changement de date et de l'annulation. Test par
// lecture du source, aucune base, aucun reseau. Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-actions.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FOLLOW_UP_META_KEY } from "../../../packages/common/src/follow-up";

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
const code = (p: string) => src(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const FILE = "lib/actions/follow-up.ts";

// Corps d'une fonction exportee, jusqu'au prochain export.
function body(s: string, name: string) {
	const at = s.indexOf(`export async function ${name}`);
	assert.ok(at > 0, `${name} introuvable`);
	const next = s.indexOf("\nexport ", at + 10);
	return s.slice(at, next < 0 ? undefined : next);
}

test("action serveur : \"use server\" en tete", () => {
	assert.match(src(FILE), /^"use server";/);
});

test("la cle litterale du fichier est FOLLOW_UP_META_KEY", () => {
	const s = code(FILE);
	assert.equal(FOLLOW_UP_META_KEY, "ss2iFollowUpOnSend");
	assert.ok(s.includes(`'${FOLLOW_UP_META_KEY}'`), "cle dans le SQL de l'ecriture");
	assert.ok(s.includes(`->'${FOLLOW_UP_META_KEY}'`), "cle dans le SQL de la lecture");
	const cles = new Set(Array.from(s.matchAll(/ss2i[A-Za-z]+/g), (m) => m[0]));
	assert.deepEqual([...cles], [FOLLOW_UP_META_KEY], "aucune autre cle ss2i*");
});

test("les six exports existent", () => {
	const s = code(FILE);
	for (const n of [
		"followUpOnSendEnabled",
		"setFollowUpOnSendEnabled",
		"fetchThreadFollowUp",
		"rescheduleFollowUp",
		"cancelFollowUp",
	]) {
		assert.match(s, new RegExp(`export async function ${n}\\(`), n);
	}
	assert.equal((s.match(/^export /gm) ?? []).length, 5, "cinq fonctions exportees (un fichier use server n'exporte que des fonctions asynchrones)");
});

test("lecture du reglage : coalesce(..., true), sans contexte ou en erreur aussi", () => {
	const s = code(FILE);
	assert.match(s, /coalesce\([^;]*,\s*true\)/, "coalesce(..., true)");
	const b = body(s, "followUpOnSendEnabled");
	assert.match(b, /if \(!ctx\) return true;/, "sans contexte : true");
	assert.match(b, /catch \{\s*return true;/, "en erreur : true");
});

test("ecriture du reglage : (enabled: boolean), jsonb_build_object, aucun revalidatePath", () => {
	const s = code(FILE);
	const b = body(s, "setFollowUpOnSendEnabled");
	assert.match(b.slice(0, 80), /\(enabled:\s*boolean\)/);
	assert.match(b, /update workspaces/);
	assert.match(b, /jsonb_build_object\(/);
	assert.match(b, /Boolean\(enabled\)/);
	assert.ok(!/revalidatePath/.test(s), "aucun layout ne lit l'option");
});

test("ecriture du reglage : une erreur base rend { success: false, error }, jamais d'exception", () => {
	const b = body(code(FILE), "setFollowUpOnSendEnabled");
	assert.match(b, /try \{[\s\S]*catch[\s\S]*success: false, error/);
	assert.ok(b.indexOf("try {") < b.indexOf("await context()"), "context() dans le try");
	const s = src("components/mailbox/settings/settings-compose-style.tsx");
	const at = s.indexOf("const onFollowUpChange");
	const c = s.slice(at, s.indexOf("const onUndoChange", at));
	assert.match(c, /r\?\.success === false/);
	assert.match(c, /setFollowUpOnSend\(!next\)/, "interrupteur remis");
	assert.match(c, /toast\.error\(k\(/, "toast d'echec traduit, sans code brut");
	// Exception reseau ou masquee par Next : l'await de l'action est lui aussi sous try/catch.
	assert.match(c, /try \{\s*r = await setFollowUpOnSendEnabled\(next\);[\s\S]*catch[\s\S]*setFollowUpOnSend\(!next\)[\s\S]*toast\.error\(k\(/);
});

test("note de version : le reglage est grise tant que l'archivage apres l'envoi est coupe", () => {
	const s = src("changelogs/2026-11-30-3.md");
	assert.ok(s.includes("son réglage est grisé tant que l'archivage après l'envoi est coupé pour ce compte"));
	assert.ok(!s.includes("actif par défaut."), "plus de « actif par defaut » seul");
});

test("rescheduleFollowUp et cancelFollowUp : une erreur base ou un non connecte ne sont jamais « gone »", () => {
	const s = code(FILE);
	const r = body(s, "rescheduleFollowUp");
	assert.match(r, /catch \{\s*return \{ ok: false, error: "failed" \};/, "erreur base : failed");
	const c = body(s, "cancelFollowUp");
	for (const e of ["auth", "gone", "failed"]) assert.ok(c.includes(`error: "${e}"`), `cancelFollowUp : ${e}`);
	assert.match(c, /catch \{\s*return \{ ok: false, error: "failed" \};/);
	const n = code("components/k/follow-up-notice.tsx");
	assert.ok(n.includes('"gone"') && n.includes('"auth"'), "bandeau : gone et auth traduits, le reste en « mise a jour echouee »");
});

test("couper le reglage annule les relances en attente de l'utilisateur (disabled)", () => {
	const b = body(code(FILE), "setFollowUpOnSendEnabled");
	assert.match(b, /if \(!enabled\)/);
	assert.match(b, /update thread_followups/);
	assert.match(b, /state = 'cancelled'/);
	assert.match(b, /closed_reason = 'disabled'/);
	assert.match(b, /closed_at = now\(\)/);
	assert.match(b, /updated_at = now\(\)/);
	assert.match(b, /owner_id = /);
	assert.match(b, /state = 'pending'/);
	assert.match(b, /rlsClient\(\)/, "par le client RLS");
});

test("controle d'appartenance : workspaceMembers, utilisateur connecte", () => {
	const s = code(FILE);
	assert.match(s, /isSignedIn\(\)/);
	assert.match(s, /from\(workspaceMembers\)/);
	assert.match(s, /eq\(workspaceMembers\.userId,\s*user\.id\)/);
});

test("chaque update de thread_followups filtre state = 'pending' et le proprietaire", () => {
	const s = code(FILE);
	const updates = s.split(/update\s+thread_followups|\.update\(threadFollowups\)/).slice(1);
	assert.equal(updates.length, 3, "trois ecritures : disabled, date, annulation");
	for (const u of updates) {
		const w = u.slice(0, 700);
		assert.match(w, /state\s*=\s*'pending'|eq\(threadFollowups\.state,\s*"pending"\)/, "filtre pending");
		assert.match(w, /owner_id\s*=|eq\(threadFollowups\.ownerId/, "filtre proprietaire");
	}
});

test("rescheduleFollowUp : followUpSlot, messages d'erreur, due_source user", () => {
	const s = code(FILE);
	const b = body(s, "rescheduleFollowUp");
	assert.match(s, /import \{[^}]*\bfollowUpSlot\b[^}]*\} from "@common\/follow-up";/);
	assert.match(b, /followUpSlot\(day\)/);
	// Des codes, traduits cote client par k(en, fr) : jamais de texte francais rendu par le serveur.
	for (const c of ["weekday", "range", "gone", "auth"]) assert.ok(b.includes(`error: "${c}"`), c);
	assert.ok(!/[àâéèêîôûç]|Choisissez|Cette relance/.test(b), "aucun texte francais dans les erreurs");
	assert.match(b, /365/);
	assert.match(b, /due_source\s*=\s*'user'|dueSource:\s*"user"/);
	assert.match(b, /returning/);
});

test("cancelFollowUp : closed_reason user, closed_at now()", () => {
	const b = body(code(FILE), "cancelFollowUp");
	assert.match(b, /closed_reason\s*=\s*'user'|closedReason:\s*"user"/);
	assert.match(b, /closed_at\s*=\s*now\(\)|closedAt:/);
	assert.match(b, /returning/);
});

test("fetchThreadFollowUp : relance pending seulement sans ligne Inbox, noReplySince de la ligne Inbox, deux null en erreur", () => {
	const b = body(code(FILE), "fetchThreadFollowUp");
	assert.match(b.slice(0, 120), /threadId:\s*string,\s*identityId:\s*string/);
	assert.match(b, /mailboxes\.kind,\s*"inbox"/, "dossier inbox");
	assert.match(b, /noReplySince/);
	assert.match(b, /threadFollowups\.state,\s*"pending"/);
	assert.match(b, /pending:\s*null,\s*noReplySince:\s*null/, "deux null");
	assert.match(b, /catch/);
});

test("tout passe par rlsClient(), aucun insert ni delete sur thread_followups", () => {
	const s = code(FILE);
	assert.match(s, /rlsClient\(\)/);
	assert.ok(!/insert\s+into\s+thread_followups|\.insert\(threadFollowups\)/i.test(s), "aucun insert");
	assert.ok(!/delete\s+from\s+thread_followups|\.delete\(threadFollowups\)/i.test(s), "aucun delete");
});

// MT24 : interrupteur de la page reglages de l'identite (lecture du source).
const COMPONENT = "components/mailbox/settings/settings-compose-style.tsx";
const PAGE = "app/[locale]/w/[wPublicId]/dashboard/(unified)/(mail)/mail/[identityPublicId]/settings/page.tsx";

test("reglages : le composant porte le Switch de relance, ses libelles et ses toasts", () => {
	const s = src(COMPONENT);
	assert.match(s, /import \{ setFollowUpOnSendEnabled \} from "@\/lib\/actions\/follow-up";/);
	assert.match(s, /followUpOnSend\??: boolean/, "prop followUpOnSend");
	assert.equal((s.match(/<Switch\b/g) ?? []).length, 3, "trois Switch");
	assert.ok(s.includes("Relancer si pas de réponse"), "libelle francais");
	assert.ok(s.includes("Bring the conversation back if nobody replies"), "libelle anglais");
	assert.ok(s.includes("Relance activée."), "toast active");
	assert.ok(s.includes("Relance désactivée, relances en attente annulées."), "toast desactive");
	assert.ok(s.includes("Follow-up enabled."));
	assert.ok(s.includes("Follow-up disabled, pending follow-ups cancelled."));
	assert.match(s, /await setFollowUpOnSendEnabled\(next\)/);
});

test("reglages : relance grisee quand l'archivage est coupe, avec une ligne qui le dit, aucune mention d'IA", () => {
	const s = src(COMPONENT);
	assert.match(s, /disabled=\{followUpPending \|\| !archiveOnSend\}/, "grise sans archivage");
	assert.ok(s.includes("Activez d'abord l'archivage après l'envoi"), "ligne francaise");
	assert.ok(s.includes("Turn on archiving after sending first"), "ligne anglaise");
	assert.ok(s.includes("le matin du troisième jour ouvré"), "texte d'usage francais");
	assert.ok(s.includes("archivés après un envoi"), "perimetre francais");
	assert.ok(!/\bIA\b|\bAI\b|ANTHROPIC/.test(s), "detection par regles : aucun service externe annonce");
});

test("reglages : la page lit followUpOnSendEnabled() et le passe au composant", () => {
	const s = src(PAGE);
	assert.match(s, /import \{ followUpOnSendEnabled \} from "@\/lib\/actions\/follow-up";/);
	assert.match(s, /await followUpOnSendEnabled\(\)/);
	assert.match(s, /followUpOnSend=\{followUpOnSend\}/);
	assert.ok(!/followUpAvailable|ANTHROPIC_API_KEY/.test(s), "pas de service externe a configurer");
});

if (failed) {
	console.error(`${failed} echec(s)`);
	process.exit(1);
}

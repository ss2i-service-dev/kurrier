// Etat force du bouton « Reponse attendue ? » (docs/plans/archive-apres-envoi.md, MT33) : followUpForce
// suit le chemin de quoteScope, du formulaire au brouillon puis a l'envoi, et le serveur le nettoie. Test par
// lecture des sources, aucune base, aucun reseau. Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/follow-up-force.ts
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFollowUpForce } from "../../../packages/common/src/follow-up-learn";
import { backupToDraftRow } from "../lib/draft-resume";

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
const COMMON = join(WEB, "..", "..", "packages", "common", "src");
const read = (p: string) => readFileSync(p, "utf8");
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const web = (p: string) => code(join(WEB, p));

test("les quatre sources web portent followUpForce", () => {
	for (const f of [
		"components/mailbox/default/editor/email-editor.tsx",
		"lib/actions/drafts.ts",
		"lib/actions/mailbox.ts",
		"lib/draft-resume.ts",
	]) {
		assert.ok(web(f).includes("followUpForce"), f);
	}
});

test("email-editor : le champ est lu du formulaire et compte dans la cle de comparaison", () => {
	const s = web("components/mailbox/default/editor/email-editor.tsx");
	assert.match(s, /followUpForce: str\("followUpForce"\) \|\| null/);
	assert.match(s, /payload\.followUpForce,/, "dans la liste de la cle");
});

test("saveDraft : la valeur passe par parseFollowUpForce avant la meta du brouillon", () => {
	const s = web("lib/actions/drafts.ts");
	assert.match(s, /followUpForce\?: string \| null;/, "type du payload");
	assert.match(s, /followUpForce: parseFollowUpForce\(payload\.followUpForce\)/);
});

test("mailbox.ts : envoi nettoye cote serveur, champ supprime quand il est invalide", () => {
	const s = web("lib/actions/mailbox.ts");
	assert.match(s, /const f = parseFollowUpForce\(decodedForm\.followUpForce\);/);
	assert.match(s, /if \(f\) decodedForm\.followUpForce = f;\s*else delete decodedForm\.followUpForce;/);
	assert.match(s, /followUpForce: p\.followUpForce,/, "transfert d'un envoi programme annule vers le brouillon");
});

test("packages/common drafts.ts : meta, entree et relecture du formulaire", () => {
	const s = code(join(COMMON, "drafts.ts"));
	assert.match(s, /followUpForce\?: FollowUpForce;/, "DraftMeta");
	assert.match(s, /followUpForce\?: string \| null;/, "entree de upsertDraftRow");
	assert.match(s, /parseFollowUpForce\(input\.followUpForce\) \?\? prevMeta\?\.followUpForce/);
	assert.match(s, /\.\.\.\(followUpForce \? \{ followUpForce \} : \{\}\)/);
	assert.match(s, /followUpForce: meta\?\.followUpForce,/, "formulaire d'envoi d'un brouillon");
});

test("le worker n'expose pas followUpForce au MCP (draft-service.ts inchange)", () => {
	// Le worker, quand il est la : l'image web (Dockerfile.web) ne copie que packages et apps/web.
	const f = join(WEB, "..", "worker", "lib", "drafts", "draft-service.ts");
	if (!existsSync(f)) return;
	assert.ok(!code(f).includes("followUpForce"));
});

test("reprise d'une copie locale : l'etat force revient dans le brouillon, absent il reste celui du serveur", () => {
	const b = (followUpForce: string | null) =>
		({
			v: 1,
			id: "b1",
			identityPublicId: "i1",
			draftMessageId: "d1",
			payload: { mode: "reply", subject: "s", html: "<p>x</p>", to: "a@x.fr", followUpForce },
			key: "k",
			savedKey: null,
			sentAt: null,
			updatedAt: 1,
		}) as any;
	const base = { id: "d1", metaData: { draft: { revision: 1, followUpForce: "off" } } } as any;
	assert.equal((backupToDraftRow(b("on"), base) as any).metaData.draft.followUpForce, "on");
	assert.equal((backupToDraftRow(b(null), base) as any).metaData.draft.followUpForce, "off");
	assert.equal((backupToDraftRow(b(null), null) as any).metaData.draft.followUpForce, undefined);
});

test("parseFollowUpForce : on et off exacts, le reste null", () => {
	assert.equal(parseFollowUpForce("on"), "on");
	assert.equal(parseFollowUpForce("off"), "off");
	for (const v of ["ON", "", " on", null, undefined, 1, {}]) assert.equal(parseFollowUpForce(v), null);
});

if (failed) {
	console.error(`${failed} echec(s)`);
	process.exit(1);
}

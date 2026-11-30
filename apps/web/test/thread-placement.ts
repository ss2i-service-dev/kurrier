// Fil ouvert sous un dossier qu'il a quitte (archivage apres envoi, MT11 de
// docs/plans/archive-apres-envoi.md) : une URL ne bloque jamais, le fil s'affiche la ou il est
// range, l'encart le dit et les actions (echeance, etoile, archiver, corbeille) visent ce dossier.
// pickMovedPlacement est pure ; la page classique passe `here` aux trois endroits et rend
// KMovedNotice. Aucune base, aucun reseau. Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/thread-placement.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pickMovedPlacement } from "../lib/thread-placement-pick";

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

const row = (mailboxId: string, kind: string, slug: string | null = kind, name: string | null = kind) => ({ mailboxId, kind, slug, name });

test("ligne dans le dossier de l'URL -> null", () => {
	assert.equal(pickMovedPlacement("m-inbox", [row("m-inbox", "inbox"), row("m-arch", "archive")]), null);
});

test("liste vide -> null", () => {
	assert.equal(pickMovedPlacement("m-inbox", []), null);
});

test("Envoyes seul -> null (jamais retenu)", () => {
	assert.equal(pickMovedPlacement("m-inbox", [row("m-sent", "sent")]), null);
	assert.equal(pickMovedPlacement("m-inbox", [row("m-sent", "sent"), row("m-d", "drafts"), row("m-o", "outbox")]), null);
});

test("Archive et Envoyes -> Archive", () => {
	assert.equal(pickMovedPlacement("m-inbox", [row("m-sent", "sent"), row("m-arch", "archive")])?.mailboxId, "m-arch");
});

test("Corbeille seule -> Corbeille", () => {
	assert.equal(pickMovedPlacement("m-inbox", [row("m-trash", "trash")])?.kind, "trash");
});

test("ordre archive, custom, inbox, spam, trash", () => {
	const all = [row("t", "trash"), row("s", "spam"), row("i", "inbox"), row("c", "custom"), row("a", "archive")];
	assert.equal(pickMovedPlacement("autre", all)?.kind, "archive");
	assert.equal(pickMovedPlacement("autre", all.filter((r) => r.kind !== "archive"))?.kind, "custom");
	assert.equal(pickMovedPlacement("autre", all.filter((r) => !["archive", "custom"].includes(r.kind)))?.kind, "inbox");
	assert.equal(pickMovedPlacement("autre", all.filter((r) => ["spam", "trash"].includes(r.kind)))?.kind, "spam");
});

// La page classique existe deux fois : la route pleine page et la route interceptee (.)threads
// que la liste ouvre en volet. Meme ClassicPage, meme garde.
const CLASSIC_PAGES = "app/[locale]/w/[wPublicId]/dashboard/(unified)/(mail)/mail/[identityPublicId]/[mailboxSlug]";
for (const route of ["threads/[threadId]/page.tsx", "@thread/(.)threads/[threadId]/page.tsx"]) {
	test(`page classique ${route} : \`here\` passe a fetchThreadExpiry, KExpiryNotice et ThreadItem, KMovedNotice en tete`, () => {
		const s = code(`${CLASSIC_PAGES}/${route}`);
		assert.match(s, /pickMovedPlacement\(\s*activeMailbox\.id,\s*await fetchThreadPlacements\(\s*threadId,\s*activeMailbox\.identityId\s*\)\s*\)/);
		assert.match(s, /const here = moved\?\.mailboxId \?\? activeMailbox\.id/);
		assert.match(s, /fetchThreadExpiry\(threadId, here\)/);
		assert.match(s, /<KExpiryNotice[^>]*mailboxId=\{here\}/);
		assert.match(s, /activeMailboxId=\{here\}/);
		assert.doesNotMatch(s, /activeMailboxId=\{activeMailbox\.id\}/);
		assert.match(s, /moved && <KMovedNotice/);
	});
}

test("nouvelle interface (components/k/thread-page.tsx, rendu par les deux routes @thread) : `here` partout, KMovedNotice en tete", () => {
	const s = code("components/k/thread-page.tsx");
	assert.match(s, /pickMovedPlacement\(\s*activeMailbox\.id,\s*await fetchThreadPlacements\(\s*threadId,\s*activeMailbox\.identityId\s*\)\s*\)/);
	assert.match(s, /const here = moved\?\.mailboxId \?\? activeMailbox\.id/);
	assert.match(s, /const hereKind = moved\?\.kind \?\? String\(activeMailbox\.kind\)/);
	assert.match(s, /fetchThreadExpiry\(threadId, here\)/);
	assert.match(s, /<KExpiryNotice[^>]*mailboxId=\{here\}/);
	assert.equal((s.match(/activeMailboxId=\{here\}/g) ?? []).length, 3, "ThreadProvider, ThreadToolbar et KThreadItem");
	assert.equal((s.match(/activeMailboxKind=\{hereKind\}/g) ?? []).length, 2, "ThreadProvider et ThreadToolbar");
	assert.match(s, /inboxIdForSpam\(identityMailboxes, here\)/);
	assert.doesNotMatch(s, /activeMailboxId=\{activeMailbox\.id\}/);
	assert.doesNotMatch(s, /activeMailboxKind=\{String\(activeMailbox\.kind\)\}/);
	assert.match(s, /moved && <KMovedNotice/);
});

test("fetchThreadPlacements : client RLS, dossiers de l'identite, erreur -> liste vide", () => {
	const s = code("lib/actions/thread-placement.ts");
	assert.match(s, /rlsClient\(\)/);
	assert.match(s, /innerJoin\(mailboxes/);
	assert.match(s, /eq\(mailboxes\.identityId,\s*identityId\)/);
	assert.match(s, /catch/);
});

test("KMovedNotice : libelles bilingues et lien vers le dossier d'arrivee", () => {
	const s = src("components/k/moved-notice.tsx");
	assert.match(s, /This conversation is now in/);
	assert.match(s, /Ce fil est maintenant rang/);
	assert.match(s, /Open it there/);
	assert.match(s, /L'ouvrir dans ce dossier/);
});

if (failed) process.exit(1);

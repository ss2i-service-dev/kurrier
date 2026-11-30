// Archivage apres envoi (docs/plans/archive-apres-envoi.md, MT7), cote web : l'action serveur lit et
// ecrit workspaces.meta.ss2iArchiveOnSend[<userId>] pour l'utilisateur connecte, sur la meme cle que
// le worker (ARCHIVE_ON_SEND_META_KEY). Test par lecture du source, aucune base, aucun reseau. Depuis la racine :
//   node_modules/.bin/tsx apps/web/test/archive-on-send.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ARCHIVE_ON_SEND_META_KEY } from "../../../packages/common/src/sent-archive";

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

const FILE = "lib/actions/archive-on-send.ts";

test("action serveur : \"use server\" en tete", () => {
	assert.match(src(FILE), /^"use server";/);
});

test("la cle litterale du fichier est ARCHIVE_ON_SEND_META_KEY", () => {
	const s = code(FILE);
	assert.equal(ARCHIVE_ON_SEND_META_KEY, "ss2iArchiveOnSend");
	assert.ok(s.includes(`'${ARCHIVE_ON_SEND_META_KEY}'`), "cle dans le SQL de l'ecriture");
	assert.ok(s.includes(`->'${ARCHIVE_ON_SEND_META_KEY}'`), "cle dans le SQL de la lecture");
	const cles = new Set(Array.from(s.matchAll(/ss2i[A-Za-z]+/g), (m) => m[0]));
	assert.deepEqual([...cles], [ARCHIVE_ON_SEND_META_KEY], "aucune autre cle ss2i*");
});

test("lecture : coalesce(..., true), actif par defaut, sans contexte ou en erreur aussi", () => {
	const s = code(FILE);
	assert.match(s, /coalesce\([^;]*,\s*true\)/, "coalesce(..., true)");
	const at = s.indexOf("export async function archiveOnSendEnabled");
	assert.ok(at > 0, "archiveOnSendEnabled introuvable");
	const body = s.slice(at, s.indexOf("\nexport ", at + 10));
	assert.match(body, /if \(!ctx\) return true;/, "sans contexte : true");
	assert.match(body, /catch \{\s*return true;/, "en erreur : true");
});

test("ecriture : setArchiveOnSendEnabled(enabled), update jsonb_build_object, aucun revalidatePath", () => {
	const s = code(FILE);
	const at = s.indexOf("export async function setArchiveOnSendEnabled");
	assert.ok(at > 0, "setArchiveOnSendEnabled introuvable");
	const body = s.slice(at);
	assert.match(body.slice(0, 80), /\(enabled:\s*boolean\)/);
	assert.match(body, /update workspaces/);
	assert.match(body, /jsonb_build_object\(/);
	assert.match(body, /Boolean\(enabled\)/);
	assert.ok(!/revalidatePath/.test(s), "aucun layout ne lit l'option");
});

test("controle d'appartenance : workspaceMembers, utilisateur connecte", () => {
	const s = code(FILE);
	assert.match(s, /isSignedIn\(\)/);
	assert.match(s, /from\(workspaceMembers\)/);
	assert.match(s, /eq\(workspaceMembers\.userId,\s*user\.id\)/);
});

// MT8 : interrupteur des reglages (composant + page).
const COMPONENT = "components/mailbox/settings/settings-compose-style.tsx";
const PAGE = "app/[locale]/w/[wPublicId]/dashboard/(unified)/(mail)/mail/[identityPublicId]/settings/page.tsx";

test("reglages : le composant importe setArchiveOnSendEnabled, porte le libelle francais et un second Switch", () => {
	const s = src(COMPONENT);
	assert.match(s, /import \{ setArchiveOnSendEnabled \} from "@\/lib\/actions\/archive-on-send";/);
	assert.match(s, /archiveOnSend\??: boolean/, "prop archiveOnSend");
	assert.ok(s.includes("Archiver le fil après l'envoi d'une réponse"), "libelle francais");
	assert.ok(s.includes("Archive the conversation after sending a reply"), "libelle anglais");
	assert.ok(s.includes("Archivage après envoi activé."), "toast active");
	assert.ok(s.includes("Archivage après envoi désactivé."), "toast desactive");
	assert.equal((s.match(/<Switch\b/g) ?? []).length, 2, "deux Switch");
	assert.match(s, /className="mt-5"[\s\S]{0,40}label=\{k\(\s*"Archive the conversation/, "second Switch en mt-5");
	assert.match(s, /await setArchiveOnSendEnabled\(next\)/);
});

test("reglages : la page lit archiveOnSendEnabled() et le passe au composant", () => {
	const s = src(PAGE);
	assert.match(s, /import \{ archiveOnSendEnabled \} from "@\/lib\/actions\/archive-on-send";/);
	assert.match(s, /await archiveOnSendEnabled\(\)/);
	assert.match(s, /archiveOnSend=\{archiveOnSend\}/);
});

if (failed) {
	console.error(`${failed} echec(s)`);
	process.exit(1);
}

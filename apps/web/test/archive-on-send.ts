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

test("la cle litterale du fichier est ARCHIVE_ON_SEND_META_KEY (lue par archiveOnSendFor)", () => {
	const s = code(FILE);
	assert.equal(ARCHIVE_ON_SEND_META_KEY, "ss2iArchiveOnSend");
	assert.ok(s.includes(`'${ARCHIVE_ON_SEND_META_KEY}'`), "cle dans le SQL de l'ecriture");
	assert.match(s, /from "@common\/sent-archive";/, "helper de lecture partage avec le worker");
	const cles = new Set(Array.from(s.matchAll(/ss2i[A-Za-z]+/g), (m) => m[0]));
	assert.deepEqual([...cles], [ARCHIVE_ON_SEND_META_KEY], "aucune autre cle ss2i*");
});

test("lecture : par identite, helper partage archiveOnSendFor, actif par defaut sur toute identite", () => {
	const s = code(FILE);
	const at = s.indexOf("export async function archiveOnSendEnabled");
	assert.ok(at > 0, "archiveOnSendEnabled introuvable");
	const body = s.slice(at, s.indexOf("\nexport ", at + 10));
	assert.match(body.slice(0, 80), /\(identityId:\s*string\)/, "identityId en parametre");
	assert.match(body, /archiveOnSendFor\(/, "helper partage du worker");
	assert.ok(!/isGmailMailboxMetas/.test(body), "plus de defaut reserve a Gmail (Samuel 01/12)");
	assert.match(body, /archiveOnSendFor\(ws\.meta,\s*ctx\.userId,\s*identityId\)/);
	assert.match(body, /if \(!ctx\) return false;/, "sans contexte : false");
	assert.match(body, /catch \{\s*return false;/, "en erreur : false");
	assert.ok(!/coalesce\(/.test(s), "plus de coalesce(..., true) : le defaut depend de l'identite");
});

test("ecriture : setArchiveOnSendEnabled(identityId, enabled), cle imbriquee [utilisateur][identite], aucun revalidatePath", () => {
	const s = code(FILE);
	const at = s.indexOf("export async function setArchiveOnSendEnabled");
	assert.ok(at > 0, "setArchiveOnSendEnabled introuvable");
	const body = s.slice(at);
	assert.match(body.slice(0, 100), /\(identityId:\s*string,\s*enabled:\s*boolean\)/);
	assert.match(body, /update workspaces/);
	assert.match(body, /jsonb_build_object\(/);
	assert.match(body, /\$\{identityId\}::text/, "cle de l'identite");
	assert.match(body, /\$\{ctx\.userId\}::text/, "cle de l'utilisateur");
	assert.match(body, /Boolean\(enabled\)/);
	assert.match(body, /from\(identities\)/, "l'identite doit appartenir au workspace");
	assert.match(body, /eq\(identities\.workspaceId,\s*ctx\.workspaceId\)/);
	assert.ok(!/revalidatePath/.test(s), "aucun layout ne lit l'option");
});

test("ecriture : une erreur base rend { success: false, error }, interrupteur remis avec un toast traduit", () => {
	const s = code(FILE);
	const body = s.slice(s.indexOf("export async function setArchiveOnSendEnabled"));
	assert.match(body, /try \{[\s\S]*catch[\s\S]*success: false, error/);
	assert.ok(body.indexOf("try {") < body.indexOf("await context()"), "context() dans le try");
	const c = src("components/mailbox/settings/settings-compose-style.tsx");
	const at = c.indexOf("const onArchiveChange");
	const b = c.slice(at, c.indexOf("const onFollowUpChange", at));
	assert.match(b, /r\?\.success === false/);
	assert.match(b, /setArchiveOnSend\(!next\)/, "interrupteur remis");
	assert.match(b, /toast\.error\(k\(/, "toast d'echec traduit, sans code brut");
	// Exception reseau ou masquee par Next : l'await de l'action est lui aussi sous try/catch.
	assert.match(b, /try \{\s*r = await setArchiveOnSendEnabled\(identityId, next\);[\s\S]*catch[\s\S]*setArchiveOnSend\(!next\)[\s\S]*toast\.error\(k\(/);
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
	assert.equal((s.match(/<Switch\b/g) ?? []).length, 3, "trois Switch (MT24 ajoute celui de la relance)");
	assert.match(s, /className="mt-5"[\s\S]{0,40}label=\{k\(\s*"Archive the conversation/, "second Switch en mt-5");
	assert.match(s, /identityId: string/, "prop identityId");
	assert.match(s, /await setArchiveOnSendEnabled\(identityId, next\)/);
	assert.ok(s.includes("Activé par défaut ; le message auquel vous répondez ne retient pas le fil"), "libelle francais du defaut");
	assert.ok(s.includes("On by default; a conversation you replied to"), "libelle anglais du defaut");
	assert.ok(!s.includes("Gmail accounts") && !s.includes("comptes Gmail"), "plus de defaut reserve a Gmail");
});

test("reglages : la page lit archiveOnSendEnabled(identite) et le passe au composant avec l'identite", () => {
	const s = src(PAGE);
	assert.match(s, /import \{ archiveOnSendEnabled \} from "@\/lib\/actions\/archive-on-send";/);
	assert.match(s, /await archiveOnSendEnabled\(identity\.id\)/);
	assert.match(s, /archiveOnSend=\{archiveOnSend\}/);
	assert.match(s, /identityId=\{identity\.id\}/);
	assert.ok(
		s.indexOf("await archiveOnSendEnabled(") > s.indexOf("const [identity] = await rls("),
		"lu apres la recherche de l'identite",
	);
});

if (failed) {
	console.error(`${failed} echec(s)`);
	process.exit(1);
}

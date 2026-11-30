// ss2i : archivage apres envoi, contrats purs (garde A, ciblage de la copie, jobId ; cf.
// docs/plans/archive-apres-envoi.md, MT0). Aucune base : fonctions pures de @common.
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/sent-archive-guard.ts
import assert from "node:assert/strict";
import {
	ARCHIVE_ON_SEND_META_KEY,
	SENT_ARCHIVE_COPY_MAX_AGE_MS,
	addressedTo,
	archiveOnSendFor,
	isGmailMailboxMetas,
	isThirdParty,
	sentArchiveBlockedThreads,
	sentArchiveJobId,
	type SentArchiveMsg,
} from "../../../packages/common/src/sent-archive";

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

const own = ["samuel@ss2i-digital.fr", "Dev@SS2I-digital.fr"];
const acceptedAt = new Date("2026-11-30T08:00:00Z");
const msg = (o: Partial<SentArchiveMsg> & { id: string }): SentArchiveMsg => ({
	threadId: "t1",
	from: { value: [{ name: "Delphine", address: "delphine@client.fr" }], text: "x" },
	seen: true,
	date: new Date("2026-11-30T07:00:00Z"),
	createdAt: new Date("2026-11-30T07:00:01Z"),
	...o,
});
const mine = { value: [{ name: "Samuel", address: "SAMUEL@ss2i-digital.fr" }], text: "x" };

test("constantes", () => {
	assert.equal(ARCHIVE_ON_SEND_META_KEY, "ss2iArchiveOnSend");
	assert.equal(SENT_ARCHIVE_COPY_MAX_AGE_MS, 86_400_000);
});

test("fil aux seuls messages du proprietaire -> non bloque", () => {
	const blocked = sentArchiveBlockedThreads([msg({ id: "a", from: mine, seen: false })], own, acceptedAt);
	assert.equal(blocked.size, 0);
});

test("tiers lu, date avant acceptedAt -> non bloque", () => {
	assert.equal(sentArchiveBlockedThreads([msg({ id: "a" })], own, acceptedAt).size, 0);
});

test("tiers non lu -> bloque", () => {
	const blocked = sentArchiveBlockedThreads([msg({ id: "a", seen: false })], own, acceptedAt);
	assert.deepEqual([...blocked], ["t1"]);
	assert.deepEqual([...sentArchiveBlockedThreads([msg({ id: "a", seen: null })], own, acceptedAt)], ["t1"]);
});

test("tiers lu, date apres acceptedAt -> bloque", () => {
	const blocked = sentArchiveBlockedThreads(
		[msg({ id: "a", date: new Date("2026-11-30T08:00:01Z") })],
		own,
		acceptedAt,
	);
	assert.deepEqual([...blocked], ["t1"]);
});

test("acceptedAt nul et tiers lu -> non bloque", () => {
	const late = msg({ id: "a", date: new Date("2030-01-01T00:00:00Z") });
	assert.equal(sentArchiveBlockedThreads([late], own, null).size, 0);
});

test("date nulle -> createdAt ; dates en chaine ISO", () => {
	const afterByCreated = msg({ id: "a", date: null, createdAt: new Date("2026-11-30T09:00:00Z") });
	assert.deepEqual([...sentArchiveBlockedThreads([afterByCreated], own, acceptedAt)], ["t1"]);
	const beforeByCreated = msg({ id: "b", date: null, createdAt: "2026-11-30T07:00:00Z" });
	assert.equal(sentArchiveBlockedThreads([beforeByCreated], own, acceptedAt).size, 0);
	const isoAfter = msg({ id: "c", date: "2026-11-30T08:30:00Z" });
	assert.deepEqual([...sentArchiveBlockedThreads([isoAfter], own, acceptedAt)], ["t1"]);
});

test("from objet mailparser et from simple chaine", () => {
	assert.equal(isThirdParty(mine, own), false);
	assert.equal(isThirdParty("samuel@ss2i-digital.fr", own), false);
	assert.equal(isThirdParty('"Dev" <DEV@ss2i-digital.fr>', own), false);
	assert.equal(isThirdParty(" delphine@client.fr ", own), true);
	assert.equal(isThirdParty({ value: [{ address: "delphine@client.fr" }] }, own), true);
});

test("from vide -> tiers", () => {
	for (const v of [null, undefined, "", {}, { value: [] }, "undisclosed-recipients:;"]) {
		assert.equal(isThirdParty(v, own), true);
	}
	assert.deepEqual([...sentArchiveBlockedThreads([msg({ id: "a", from: null, seen: false })], own, acceptedAt)], ["t1"]);
});

test("adresse d'identite sans @ ignoree", () => {
	assert.equal(isThirdParty("delphine@client.fr", ["delphine", "client.fr"]), true);
	assert.equal(isThirdParty("delphine@client.fr", ["delphine", "delphine@client.fr"]), false);
});

test("seule la premiere adresse du from compte", () => {
	assert.equal(isThirdParty("samuel@ss2i-digital.fr, delphine@client.fr", own), false);
	assert.equal(isThirdParty("delphine@client.fr, samuel@ss2i-digital.fr", own), true);
});

test("un fil par threadId, un seul message bloquant suffit", () => {
	const blocked = sentArchiveBlockedThreads(
		[
			msg({ id: "a", threadId: "t1", from: mine }),
			msg({ id: "b", threadId: "t2" }),
			msg({ id: "c", threadId: "t2", seen: false }),
			msg({ id: "d", threadId: "t3", from: mine, seen: false }),
		],
		own,
		acceptedAt,
	);
	assert.deepEqual([...blocked], ["t2"]);
});

test("addressedTo : To et Cc, insensible a la casse", () => {
	const m = {
		to: { value: [{ address: "Autre@ss2i-digital.fr" }] },
		cc: "Moi <SAMUEL@ss2i-digital.fr>",
	};
	assert.equal(addressedTo(m, " samuel@SS2I-digital.fr "), true);
	assert.equal(addressedTo(m, "autre@ss2i-digital.fr"), true);
	assert.equal(addressedTo(m, "dev@ss2i-digital.fr"), false);
	assert.equal(addressedTo({ to: null, cc: undefined }, "samuel@ss2i-digital.fr"), false);
	assert.equal(addressedTo(m, "samuel"), false);
	assert.equal(addressedTo(m, ""), false);
});

test("sentArchiveJobId : format et aucun deux-points", () => {
	const id = sentArchiveJobId({ cause: "send", ref: "r-1", mailboxId: "mb", threadId: "th" });
	assert.equal(id, "sent-archive-send-r-1-mb-th");
	assert.ok(!id.includes(":"));
	assert.equal(sentArchiveJobId({ cause: "copy", ref: "m1", mailboxId: "mb", threadId: "th" }), "sent-archive-copy-m1-mb-th");
});

// MT8b : reglage par utilisateur et par identite, defaut Gmail.
test("isGmailMailboxMetas : chemin [Gmail] ou special-use \\All", () => {
	assert.equal(isGmailMailboxMetas([]), false);
	assert.equal(isGmailMailboxMetas([null, {}, { imap: {} }]), false);
	assert.equal(isGmailMailboxMetas([{ imap: { path: "INBOX", specialUse: null } }, { imap: { path: "Sent" } }]), false);
	assert.equal(isGmailMailboxMetas([{ imap: { path: "INBOX" } }, { imap: { path: "[Gmail]/Sent Mail" } }]), true);
	assert.equal(isGmailMailboxMetas([{ imap: { path: "[gmail]/Corbeille" } }]), true, "insensible a la casse");
	assert.equal(isGmailMailboxMetas([{ imap: { path: "Tous", specialUse: "\\All" } }]), true);
	assert.equal(isGmailMailboxMetas([{ imap: { path: "Tous", specialUse: "\\all" } }]), true);
	assert.equal(isGmailMailboxMetas([{ imap: { path: "Archive", specialUse: "\\Archive" } }]), false);
	assert.equal(isGmailMailboxMetas([{ imap: { path: "Mes [Gmail]" } }]), false, "prefixe seulement");
});

test("archiveOnSendFor : valeur par identite, sinon defaut Gmail", () => {
	const K = ARCHIVE_ON_SEND_META_KEY;
	assert.equal(archiveOnSendFor(null, "u", "i", true), true, "meta nul, Gmail");
	assert.equal(archiveOnSendFor(null, "u", "i", false), false, "meta nul, autre");
	assert.equal(archiveOnSendFor({}, "u", "i", true), true);
	assert.equal(archiveOnSendFor({}, "u", "i", false), false);
	assert.equal(archiveOnSendFor({ [K]: { u: { i: false } } }, "u", "i", true), false, "false enregistre bat le defaut Gmail");
	assert.equal(archiveOnSendFor({ [K]: { u: { i: true } } }, "u", "i", false), true, "true enregistre bat le defaut");
	assert.equal(archiveOnSendFor({ [K]: { u: { j: false } } }, "u", "i", true), true, "autre identite sans effet");
	assert.equal(archiveOnSendFor({ [K]: { u: { j: true } } }, "u", "i", false), false, "autre identite sans effet");
	assert.equal(archiveOnSendFor({ [K]: { v: { i: false } } }, "u", "i", true), true, "autre utilisateur sans effet");
	assert.equal(archiveOnSendFor({ [K]: { u: false } }, "u", "i", true), false, "booleen a plat : toutes les identites");
	assert.equal(archiveOnSendFor({ [K]: { u: true } }, "u", "j", false), true, "booleen a plat : toutes les identites");
	assert.equal(archiveOnSendFor({ [K]: { u: { i: "oui" } } }, "u", "i", false), false, "valeur non booleenne ignoree");
	assert.equal(archiveOnSendFor({ [K]: "x" }, "u", "i", true), true, "cle mal formee : defaut");
	assert.equal(archiveOnSendFor({ [K]: { u: null } }, "u", "i", true), true);
});

if (failures) {
	console.log(`\n${failures} echec(s)`);
	process.exit(1);
}
console.log("\ntous les tests passent");

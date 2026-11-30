// ss2i : relance sans reponse, contrats purs (echeance, verdict LLM, cloture, jobId ; cf.
// docs/plans/archive-apres-envoi.md, MT14). Aucune base : fonctions pures de @common.
// Lancement (depuis la racine) :
//   node_modules/.bin/tsx --tsconfig apps/worker/tsconfig.json apps/worker/test/follow-up-contract.ts
import assert from "node:assert/strict";
import {
	FOLLOW_UP_HOUR,
	FOLLOW_UP_LLM_TIMEOUT_MS,
	FOLLOW_UP_MAX_DAYS,
	FOLLOW_UP_META_KEY,
	FOLLOW_UP_TZ,
	FOLLOW_UP_WORKING_DAYS,
	addWorkingDays,
	followUpCloseReason,
	followUpDayLabel,
	followUpDetectJobId,
	followUpDueAt,
	followUpMoveJobId,
	followUpSlot,
	parisDay,
	parseFollowUpVerdict,
	type FollowUpMsg,
} from "../../../packages/common/src/follow-up";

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

// now = sentAt, comme l'envoi qui pose la relance.
const due = (sent: string, dueDate: string | null = null) => {
	const sentAt = new Date(sent);
	const r = followUpDueAt(sentAt, dueDate, sentAt);
	return { at: r.dueAt.toISOString(), source: r.source };
};

test("constantes", () => {
	assert.equal(FOLLOW_UP_META_KEY, "ss2iFollowUpOnSend");
	assert.equal(FOLLOW_UP_TZ, "Europe/Paris");
	assert.equal(FOLLOW_UP_HOUR, 7);
	assert.equal(FOLLOW_UP_WORKING_DAYS, 3);
	assert.equal(FOLLOW_UP_MAX_DAYS, 90);
	assert.equal(FOLLOW_UP_LLM_TIMEOUT_MS, 20_000);
});

test("parisDay : jour civil a Paris", () => {
	assert.equal(parisDay(new Date("2026-12-01T23:30:00Z")), "2026-12-02");
	assert.equal(parisDay(new Date("2026-11-30T05:55:00Z")), "2026-11-30");
});

test("addWorkingDays : lundi a vendredi seulement", () => {
	assert.equal(addWorkingDays("2026-11-30", 3), "2026-12-03");
	assert.equal(addWorkingDays("2026-12-04", 3), "2026-12-09");
	assert.equal(addWorkingDays("2026-12-05", 3), "2026-12-09");
	assert.equal(addWorkingDays("2026-12-04", 1), "2026-12-07");
});

test("followUpSlot : 07:00 a Paris, null le week-end ou date invalide", () => {
	assert.equal(followUpSlot("2026-12-03")?.toISOString(), "2026-12-03T06:00:00.000Z");
	assert.equal(followUpSlot("2027-06-04")?.toISOString(), "2027-06-04T05:00:00.000Z");
	assert.equal(followUpSlot("2026-12-05"), null);
	assert.equal(followUpSlot("2026-12-06"), null);
	assert.equal(followUpSlot("2026-13-45"), null);
});

test("followUpDueAt : echeance par defaut, 3e jour ouvre a 07:00", () => {
	assert.deepEqual(due("2026-11-30T05:55:00Z"), { at: "2026-12-03T06:00:00.000Z", source: "default" });
	assert.equal(due("2026-12-04T10:00:00Z").at, "2026-12-09T06:00:00.000Z");
	assert.equal(due("2026-12-05T10:00:00Z").at, "2026-12-09T06:00:00.000Z");
	assert.equal(due("2026-12-01T23:30:00Z").at, "2026-12-07T06:00:00.000Z");
});

test("followUpDueAt : heure d'ete et changement d'heure franchi", () => {
	assert.equal(due("2027-06-01T08:00:00Z").at, "2027-06-04T05:00:00.000Z");
	assert.equal(due("2027-03-25T09:00:00Z").at, "2027-03-30T05:00:00.000Z");
});

test("followUpDueAt : date limite du mail, jour ouvre qui suit", () => {
	assert.deepEqual(due("2026-11-30T05:55:00Z", "2026-12-04"), { at: "2026-12-07T06:00:00.000Z", source: "mail" });
});

test("followUpDueAt : date limite passee, trop lointaine ou invalide -> defaut", () => {
	for (const d of ["2026-11-20", "2027-06-30", "2026-13-45"]) {
		assert.deepEqual(due("2026-11-30T05:55:00Z", d), { at: "2026-12-03T06:00:00.000Z", source: "default" }, d);
	}
});

test("followUpDueAt : creneau deja passe -> 07:00 du jour ouvre suivant now", () => {
	const r = followUpDueAt(new Date("2026-11-30T05:55:00Z"), null, new Date("2026-12-03T10:00:00Z"));
	assert.deepEqual({ at: r.dueAt.toISOString(), source: r.source }, { at: "2026-12-04T06:00:00.000Z", source: "default" });
	const m = followUpDueAt(new Date("2026-11-30T05:55:00Z"), "2026-12-01", new Date("2026-12-03T10:00:00Z"));
	assert.equal(m.source, "mail");
	assert.equal(m.dueAt.toISOString(), "2026-12-04T06:00:00.000Z");
});

const own = ["samuel@ss2i-digital.fr"];
const sentAt = new Date("2026-11-30T08:00:00Z");
const o = { sentMessageId: "<sent@x>", sentAt };
const m = (x: Partial<FollowUpMsg>): FollowUpMsg => ({
	messageId: "<m@x>",
	from: { text: "Client <client@acme.fr>", value: [{ name: "Client", address: "client@acme.fr" }] },
	date: "2026-11-30T09:00:00Z",
	createdAt: "2026-11-30T09:00:00Z",
	...x,
});
const mine = { text: "samuel@ss2i-digital.fr", value: [{ name: "", address: "samuel@ss2i-digital.fr" }] };

test("followUpCloseReason : tiers apres l'envoi -> replied", () => {
	assert.equal(followUpCloseReason([m({})], own, o), "replied");
});

test("followUpCloseReason : un message de moi, autre messageId -> resent", () => {
	assert.equal(followUpCloseReason([m({ from: mine })], own, o), "resent");
});

test("followUpCloseReason : ma copie au meme messageId -> null", () => {
	assert.equal(followUpCloseReason([m({ from: mine, messageId: "<sent@x>" })], own, o), null);
});

test("followUpCloseReason : tiers date avant -> null", () => {
	assert.equal(followUpCloseReason([m({ date: "2026-11-30T07:00:00Z" })], own, o), null);
});

test("followUpCloseReason : date nulle -> createdAt", () => {
	assert.equal(followUpCloseReason([m({ date: null, createdAt: "2026-11-30T10:00:00Z" })], own, o), "replied");
	assert.equal(followUpCloseReason([m({ date: null, createdAt: "2026-11-30T07:00:00Z" })], own, o), null);
});

test("parseFollowUpVerdict", () => {
	assert.deepEqual(parseFollowUpVerdict({ expectsReply: true, dueDate: "2026-12-04", reason: " Devis a valider " }), {
		expectsReply: true,
		dueDate: "2026-12-04",
		reason: "Devis a valider",
	});
	assert.equal(parseFollowUpVerdict({ expectsReply: true, dueDate: "04/12/2026", reason: "x" })?.dueDate, null);
	assert.equal(parseFollowUpVerdict({ expectsReply: true, dueDate: "2026-13-45", reason: "x" })?.dueDate, null);
	assert.equal(parseFollowUpVerdict({ expectsReply: false })?.reason, "");
	assert.equal(parseFollowUpVerdict({ expectsReply: true, reason: "a".repeat(300) })?.reason.length, 200);
	assert.equal(parseFollowUpVerdict({ expectsReply: "oui", reason: "x" }), null);
	assert.equal(parseFollowUpVerdict(null), null);
	assert.equal(parseFollowUpVerdict("x"), null);
});

test("jobId sans deux-points", () => {
	assert.equal(followUpDetectJobId("led1"), "follow-up-detect-led1");
	assert.equal(followUpMoveJobId({ mailboxId: "mb1", bucket: "20261203" }), "follow-up-mb1-20261203");
	assert.ok(!followUpDetectJobId("led1").includes(":"));
	assert.ok(!followUpMoveJobId({ mailboxId: "mb1", bucket: "b" }).includes(":"));
});

test("followUpDayLabel : JJ/MM a Paris", () => {
	assert.equal(followUpDayLabel("2026-12-03T06:00:00Z"), "03/12");
	assert.equal(followUpDayLabel(new Date("2026-12-01T23:30:00Z")), "02/12");
});

if (failures) {
	console.log(`\n${failures} echec(s)`);
	process.exit(1);
}
console.log("\ntout passe");

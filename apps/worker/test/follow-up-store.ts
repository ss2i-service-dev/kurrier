// Stockage et reglage de la relance cote worker (lib/follow-up.ts, MT17 de
// docs/plans/archive-apres-envoi.md) : reglage ss2iFollowUpOnSend actif par defaut pour tous
// (aucune detection LLM), adresses propres du proprietaire, pose d'une relance `pending`
// (une seule par identite et fil, la plus recente gagne) et cloture par filtres.
// Base de test : voir mcp-test-env.ts pour le lancement.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, workspaces } from "@db";
import { eq, sql } from "drizzle-orm";
import { FOLLOW_UP_META_KEY } from "@common";
import { armFollowUp, closeFollowUps, followUpEnabled, followUpOwnAddresses } from "../lib/follow-up";

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));

async function main() {
	const a = await createUserFixture("fu-store-a");
	const b = await createUserFixture("fu-store-b");
	const ws = a.workspace.id;
	const setMeta = (meta: Record<string, unknown>) =>
		db.update(workspaces).set({ metaData: meta }).where(eq(workspaces.id, ws));

	console.log("# reglage");
	await setMeta({});
	assert((await followUpEnabled(ws, a.user.id)) === true, "cle absente -> true");
	await setMeta({ [FOLLOW_UP_META_KEY]: { [a.user.id]: false } });
	assert((await followUpEnabled(ws, a.user.id)) === false, "false enregistre -> false");
	await setMeta({ [FOLLOW_UP_META_KEY]: { [a.user.id]: true } });
	assert((await followUpEnabled(ws, a.user.id)) === true, "true enregistre -> true");
	await setMeta({ [FOLLOW_UP_META_KEY]: { [b.user.id]: false } });
	assert((await followUpEnabled(ws, a.user.id)) === true, "false d'un autre utilisateur sans effet");
	assert((await followUpEnabled(ws, b.user.id)) === false, "false de l'autre utilisateur, pour lui");

	const errors: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => errors.push(args.join(" "));
	try {
		assert((await followUpEnabled("00000000-0000-0000-0000-000000000000", a.user.id)) === false, "workspace inconnu -> false");
		assert((await followUpEnabled("pas-un-uuid", a.user.id)) === false, "erreur de lecture -> false");
	} finally {
		console.error = origError;
	}
	assert(errors.some((e) => e.startsWith("[follow-up]")), "erreur de lecture tracee par [follow-up]");

	console.log("# adresses propres");
	const own = await followUpOwnAddresses(db, a.user.id);
	assert(own.length === 1 && own[0] === a.identity.value, "les adresses du proprietaire, pas celles d'un autre");

	console.log("# armFollowUp");
	const t0 = new Date("2026-11-30T10:00:00Z");
	const base = {
		ownerId: a.user.id,
		identityId: a.identity.id,
		threadId: a.thread.id,
		sentMessageId: "<m1@test.invalid>",
		sentAt: t0,
		dueAt: new Date("2026-12-03T06:00:00Z"),
		dueSource: "default" as const,
		reason: "devis attendu",
	};
	const id1 = await armFollowUp(db, base);
	assert(!!id1, "premier appel : une relance pending creee");
	const read = async (id: string) => rows(await db.execute(sql`select * from thread_followups where id = ${id}`))[0];
	let row = await read(id1!);
	assert(row.state === "pending" && row.sent_message_id === "<m1@test.invalid>" && row.reason === "devis attendu", "ligne pending avec ses champs");

	const later = new Date("2026-11-30T11:00:00Z");
	const id2 = await armFollowUp(db, { ...base, sentMessageId: "<m2@test.invalid>", sentAt: later, dueAt: new Date("2026-12-04T06:00:00Z"), dueSource: "mail", reason: "reponse attendue" });
	assert(id2 === id1, "sentAt posterieur : meme id");
	row = await read(id1!);
	assert(
		row.sent_message_id === "<m2@test.invalid>" && new Date(row.sent_at).getTime() === later.getTime() && new Date(row.due_at).getTime() === new Date("2026-12-04T06:00:00Z").getTime() && row.due_source === "mail" && row.reason === "reponse attendue",
		"champs remplaces par le plus recent",
	);

	const id3 = await armFollowUp(db, { ...base, sentMessageId: "<m0@test.invalid>", sentAt: new Date("2026-11-30T09:00:00Z") });
	assert(id3 === null, "sentAt anterieur : null");
	row = await read(id1!);
	assert(row.sent_message_id === "<m2@test.invalid>", "ligne intacte");

	console.log("# closeFollowUps");
	assert((await closeFollowUps(db, { reason: "user" })) === 0, "sans filtre : 0");
	row = await read(id1!);
	assert(row.state === "pending", "sans filtre : la ligne reste pending");
	const same = await closeFollowUps(db, { reason: "resent", identityId: a.identity.id, threadIds: [a.thread.id], exceptSentMessageId: "<m2@test.invalid>" });
	assert(same === 0, "exceptSentMessageId egal a celui de la ligne : 0");
	const diff = await closeFollowUps(db, { reason: "resent", identityId: a.identity.id, threadIds: [a.thread.id], exceptSentMessageId: "<autre@test.invalid>" });
	assert(diff === 1, "exceptSentMessageId different : 1");
	row = await read(id1!);
	assert(row.state === "cancelled" && row.closed_reason === "resent" && row.closed_at != null, "closed_reason et closed_at poses");
	assert((await closeFollowUps(db, { reason: "user", ids: [id1!] })) === 0, "une ligne deja close n'est pas reclose");

	const id4 = await armFollowUp(db, base);
	assert(!!id4 && id4 !== id1, "apres cloture, un nouvel appel cree une seconde ligne");
	assert((await closeFollowUps(db, { reason: "disabled", ownerId: a.user.id })) === 1, "cloture par proprietaire");
	assert((await closeFollowUps(db, { reason: "user", ids: [] })) === 0, "ids vide : 0");

	if (process.exitCode) process.exit(process.exitCode);
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((err) => {
	console.error(err);
	process.exit(1);
});

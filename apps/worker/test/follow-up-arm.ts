// Relance sans reponse, armement apres un envoi (lib/follow-up-arm.ts, MT18 de
// docs/plans/archive-apres-envoi.md sections 17 et 20) : followUpAfterSend, appelee dans le step d'envoi
// avec le resultat de archiveAfterSend, clot la relance precedente du fil (« resent »), juge le texte
// redige par detectFollowUp (pure, sans reseau ni cle) en tenant compte de l'etat force du bouton
// (rendered.followUpForce : on arme, off n'arme pas), puis arme la relance. Base de test : voir
// mcp-test-env.ts pour le lancement.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, messages, threads, workspaces } from "@db";
import { detectFollowUp, followUpDueAt, FOLLOW_UP_META_KEY } from "@common";
import { eq, sql } from "drizzle-orm";
import { followUpAfterSend } from "../lib/follow-up-arm";
import { armFollowUp } from "../lib/follow-up";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));
const addr = (a: string) => ({ value: [{ address: a, name: "" }], html: "", text: "" });

const NOW = new Date("2026-12-07T12:00:00Z");
const SENT = new Date("2026-12-07T10:00:00Z");
const TIERS = "tiers@client.invalid";
const FORCED = "demandee par l'utilisateur";

async function msgIn(f: Fixture, mailboxId: string, o: { threadId: string; from: string; messageId: string; date: Date }) {
	const [m] = await db
		.insert(messages)
		.values({
			ownerId: f.user.id,
			workspaceId: f.workspace.id,
			mailboxId,
			threadId: o.threadId,
			messageId: o.messageId,
			subject: "fil",
			text: "corps",
			from: addr(o.from) as any,
			date: o.date,
			seen: true,
			metaData: {},
		} as any)
		.returning();
	return m;
}

let seq = 0;

// Un envoi accepte : mon message dans Envoyes (fil `threadId` ou fil neuf) et la ligne du ledger factice.
async function sendIn(f: Fixture, rendered: Record<string, any>, o: { threadId?: string; acceptedAt?: Date | null } = {}) {
	const threadId =
		o.threadId ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: SENT }).returning())[0].id;
	const messageId = `<arm-${++seq}@x>`;
	const m = await msgIn(f, f.sent.id, { threadId, from: f.email, messageId, date: SENT });
	const row = {
		id: `ledger-${seq}`,
		acceptedAt: o.acceptedAt === undefined ? SENT : o.acceptedAt,
		rendered: {
			identityId: f.identity.id,
			workspaceId: f.workspace.id,
			ownerId: f.user.id,
			senderUserId: f.user.id,
			threadId,
			text: "",
			...rendered,
		},
	};
	return { row, messageRowId: m.id, threadId, messageId };
}

const run = (s: Awaited<ReturnType<typeof sendIn>>, archived = true) =>
	followUpAfterSend({ row: s.row, messageRowId: s.messageRowId, archived }, { now: NOW, archiveEnabled: async () => true });

const linesOf = async (threadId: string) =>
	rows(await db.execute(sql`select id, state, closed_reason, sent_message_id, due_at, due_source, reason from thread_followups where thread_id = ${threadId} order by created_at`));

async function main() {
	const f = await createUserFixture("fu-arm");
	const setMeta = (meta: Record<string, unknown>) => db.update(workspaces).set({ metaData: meta }).where(eq(workspaces.id, f.workspace.id));
	await setMeta({});

	console.log("# detection sur le texte redige");
	const ask = "Peux-tu me confirmer le rendez-vous ?";
	const s1 = await sendIn(f, { followUpText: ask });
	assert((await run(s1)) === "armed", "texte avec demande et fil archive -> armed");
	const [l1] = await linesOf(s1.threadId);
	assert(l1.state === "pending" && l1.sent_message_id === s1.messageId, "relance pending au message envoye");
	assert(l1.reason === detectFollowUp(ask, SENT).reason && l1.reason !== "", `reason = la regle declenchee (${l1.reason})`);
	const exp1 = followUpDueAt(SENT, null, NOW);
	assert(new Date(l1.due_at).getTime() === exp1.dueAt.getTime() && l1.due_source === "default", "echeance par defaut (3 jours ouvres)");

	const s2 = await sendIn(f, { followUpText: "Peux-tu me confirmer ca avant vendredi ?" });
	assert((await run(s2)) === "armed", "demande avec echeance -> armed");
	const [l2] = await linesOf(s2.threadId);
	assert(l2.due_source === "mail" && new Date(l2.due_at).getTime() === followUpDueAt(SENT, "2026-12-11", NOW).dueAt.getTime(), "echeance citee -> due_source mail");

	const s3 = await sendIn(f, { followUpText: "Voici le devis demande." });
	assert((await run(s3)) === "no-reply-expected", "texte sans demande -> no-reply-expected");
	assert((await linesOf(s3.threadId)).length === 0, "aucune relance sans demande");

	console.log("# repli du texte juge");
	const s4 = await sendIn(f, { text: ask });
	assert((await run(s4)) === "armed", "sans followUpText, rendered.text est juge");
	const s5 = await sendIn(f, { text: "", html: "<p>Peux-tu me confirmer ca ?</p>" });
	assert((await run(s5)) === "armed", "sans texte, le html passe par htmlToText");
	const s6 = await sendIn(f, { followUpText: "", text: ask });
	assert((await run(s6)) === "no-reply-expected", "followUpText vide : c'est lui qui fait foi, pas rendered.text");

	console.log("# etat force du bouton");
	const f1 = await sendIn(f, { followUpText: "Voici le devis.", followUpForce: "on" });
	assert((await run(f1)) === "armed", "force on sans demande detectee -> armed");
	const [fl1] = await linesOf(f1.threadId);
	assert(fl1.reason === FORCED && fl1.due_source === "default", `reason de l'etat force, echeance par defaut (${fl1.reason})`);
	const f2 = await sendIn(f, { followUpText: ask, followUpForce: "off" });
	assert((await run(f2)) === "no-reply-expected", "force off avec demande detectee -> no-reply-expected");
	assert((await linesOf(f2.threadId)).length === 0, "force off : aucune relance");
	const f3 = await sendIn(f, { followUpText: ask, followUpForce: "on" });
	assert((await run(f3)) === "armed", "force on avec demande detectee -> armed");
	assert((await linesOf(f3.threadId))[0].reason === detectFollowUp(ask, SENT).reason, "force on + detection : la reason de la detection");
	const f4 = await sendIn(f, { followUpText: ask, followUpForce: "peut-etre" });
	assert((await run(f4)) === "armed", "valeur de force inconnue : heuristique");
	const f5 = await sendIn(f, { followUpText: "Voici le devis.", followUpForce: "on" });
	assert((await run(f5, false)) === "skipped", "force on mais fil non archive -> skipped");
	assert((await linesOf(f5.threadId)).length === 0, "fil non archive : aucune relance, meme forcee");

	console.log("# pas de relance");
	const n1 = await sendIn(f, { followUpText: ask });
	assert((await run(n1, false)) === "skipped", "archived false -> skipped");
	assert((await linesOf(n1.threadId)).length === 0, "archived false : aucune ligne");
	const n2 = await sendIn(f, { followUpText: ask, autoMail: "unsubscribe" });
	assert((await run(n2)) === "skipped", "autoMail -> skipped");
	assert((await linesOf(n2.threadId)).length === 0, "autoMail : aucune ligne");
	const n3 = await sendIn(f, { followUpText: ask });
	await setMeta({ [FOLLOW_UP_META_KEY]: { [f.user.id]: false } });
	assert((await run(n3)) === "skipped", "reglage coupe -> skipped");
	assert((await linesOf(n3.threadId)).length === 0, "reglage coupe : aucune ligne");
	await setMeta({});
	const n4 = await sendIn(f, { followUpText: ask, identityId: undefined });
	assert((await run(n4)) === "skipped", "rendered.identityId absent -> skipped");
	const n5 = await sendIn(f, { followUpText: ask });
	assert(
		(await followUpAfterSend({ row: n5.row, messageRowId: "00000000-0000-0000-0000-000000000000", archived: true }, { now: NOW })) === "skipped",
		"ligne messages introuvable -> skipped",
	);

	console.log("# reponse deja arrivee");
	const r1 = await sendIn(f, { followUpText: ask });
	await msgIn(f, f.inbox.id, { threadId: r1.threadId, from: TIERS, messageId: "<tiers-r1@x>", date: new Date("2026-12-07T11:00:00Z") });
	assert((await run(r1)) === "replied", "reponse d'un tiers datee apres l'envoi -> replied");
	assert((await linesOf(r1.threadId)).length === 0, "reponse deja arrivee : aucune ligne");
	const r2 = await sendIn(f, { followUpText: ask });
	await msgIn(f, f.inbox.id, { threadId: r2.threadId, from: TIERS, messageId: "<tiers-r2@x>", date: new Date("2026-12-07T09:00:00Z") });
	assert((await run(r2)) === "armed", "message d'un tiers date avant l'envoi : armed");

	console.log("# nouvel envoi et rejeu");
	const t = await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: SENT }).returning();
	const first = await sendIn(f, { followUpText: ask }, { threadId: t[0].id });
	assert((await run(first)) === "armed", "premier envoi du fil -> armed");
	const [firstLine] = await linesOf(t[0].id);
	assert((await run(first)) === "armed", "rejeu du meme envoi -> armed (meme resultat)");
	const afterReplay = await linesOf(t[0].id);
	assert(afterReplay.length === 1 && afterReplay[0].id === firstLine.id && afterReplay[0].state === "pending", "rejeu : relance intacte, pas de doublon");

	const again = await sendIn(f, { followUpText: "Voici le devis demande." }, { threadId: t[0].id });
	assert((await run(again)) === "no-reply-expected", "second envoi sans demande -> no-reply-expected");
	const [closed] = await linesOf(t[0].id);
	assert(closed.state === "cancelled" && closed.closed_reason === "resent", "un nouvel envoi clot la relance precedente : resent");

	for (const [label, rendered, archived] of [
		["archived false", { followUpText: ask }, false],
		["autoMail", { followUpText: ask, autoMail: "unsubscribe" }, true],
	] as const) {
		const th = (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: SENT }).returning())[0].id;
		const old = await sendIn(f, { followUpText: ask }, { threadId: th });
		await run(old);
		const next = await sendIn(f, { ...rendered }, { threadId: th });
		await run(next, archived);
		const [prev] = await linesOf(th);
		assert(prev.state === "cancelled" && prev.closed_reason === "resent", `nouvel envoi (${label}) : relance precedente close resent`);
	}

	const th2 = (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: SENT }).returning())[0].id;
	const old2 = await sendIn(f, { followUpText: ask }, { threadId: th2 });
	await run(old2);
	const next2 = await sendIn(f, { followUpText: ask }, { threadId: th2, acceptedAt: new Date("2026-12-07T11:30:00Z") });
	assert((await followUpAfterSend({ row: next2.row, messageRowId: next2.messageRowId, archived: true }, { now: NOW, archiveEnabled: async () => true })) === "armed", "nouvel envoi avec demande -> armed");
	const l = await linesOf(th2);
	assert(l.length === 2 && l[0].closed_reason === "resent" && l[1].state === "pending" && l[1].sent_message_id === next2.messageId, "ancienne close resent, nouvelle pending au nouveau message");

	// Une relance d'une autre identite du fil n'est pas touchee.
	const other = await createUserFixture("fu-arm-other");
	const th3 = (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: SENT }).returning())[0].id;
	const old3 = await sendIn(f, { followUpText: ask }, { threadId: th3 });
	const foreign = await armFollowUp(db, {
		ownerId: other.user.id,
		identityId: other.identity.id,
		threadId: th3,
		sentMessageId: old3.messageId,
		sentAt: SENT,
		dueAt: new Date("2026-12-14T06:00:00Z"),
		dueSource: "default",
		reason: "x",
	});
	const next3 = await sendIn(f, { followUpText: "Merci." }, { threadId: th3 });
	await run(next3);
	const [fs] = rows(await db.execute(sql`select state from thread_followups where id = ${foreign}`));
	assert(fs.state === "pending", "relance d'une autre identite intacte");

	if (process.exitCode) process.exit(process.exitCode);
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((err) => {
	console.error(err);
	process.exit(1);
});

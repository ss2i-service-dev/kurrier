// Relance sans reponse, preuve de bout en bout (docs/plans/archive-apres-envoi.md, MT22) : aucun code de
// production, les pieces reelles (archiveAfterSend, moveMail, followUpAfterSend, runFollowUpTick) bout a
// bout sur la base de test, files factices. Depart commun : un fil avec un message lu d'un tiers en Inbox et
// la copie Envoyes ; l'envoi archive le fil (job sentArchive rejoue par moveMail), puis la relance est
// armee (la detection est une heuristique pure, sans LLM : section 17). Six scenarios : retour du fil,
// reponse avant l'echeance, nouvel envoi, fil sorti de l'Archive, pas de relance, reglage coupe.
// Isolation : le tick agit sur toute la base ; chaque scenario a son utilisateur et son dossier Archive, et
// ne regarde que les jobs de son dossier. L'envoi est date de 10 jours : l'echeance est passee pour
// moveMail, qui lit l'heure reelle. Base de test : voir mcp-test-env.ts, ou dans le service node de
// compose.tools.yml :
//   scripts/test.sh worker apps/worker/test/follow-up-flow.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, mailboxes, mailboxThreads, messages, threads, workspaces } from "@db";
import { expiryBucket, followUpDueAt, followUpMoveJobId, FOLLOW_UP_META_KEY, upsertMailboxThreadItem } from "@common";
import { and, eq, sql } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { followUpAfterSend } from "../lib/follow-up-arm";
import { runFollowUpTick } from "../lib/mail-follow-up";
import { moveMail } from "../lib/imap/imap-move";
import { storeMessageInThread } from "../lib/message-payload-parser";
import { archiveAfterSend } from "../lib/sent-archive";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;
type World = Awaited<ReturnType<typeof world>>;
type Sent = Awaited<ReturnType<typeof send>>;

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));
const addr = (address: string) => ({ value: [{ address, name: "" }], html: "", text: "" });

const SENT = new Date(Date.now() - 10 * 86_400_000);
const BEFORE = new Date(SENT.getTime() - 86_400_000);
const CLIENT = "client@example.org";
const ASK = "Peux-tu me confirmer le rendez-vous ?";
const NO_ASK = "Voici le devis demande.";

let seq = 0;

// Un utilisateur avec ses dossiers : Inbox, Envoyes (fixture), Archive, un dossier perso et la Corbeille.
async function world(tag: string) {
	const f = await createUserFixture(tag);
	const folder = async (kind: "archive" | "custom" | "trash", name: string) =>
		(
			await db
				.insert(mailboxes)
				.values({
					ownerId: f.user.id,
					workspaceId: f.workspace.id,
					identityId: f.identity.id,
					kind,
					name,
					slug: kind === "custom" ? name.toLowerCase() : kind,
					isDefault: kind !== "custom",
					metaData: { imap: { path: name } },
				})
				.returning()
		)[0];
	return { f, archive: await folder("archive", "Archive"), custom: await folder("custom", "Projets"), trash: await folder("trash", "Deleted Items") };
}

// Un message dans `mailboxId` (fil `thread`, ou fil neuf) ; ligne de fil du dossier recalculee.
async function msgIn(
	f: Fixture,
	mailboxId: string,
	o: { from: string; seen: boolean; date: Date; thread?: string },
): Promise<{ threadId: string; id: string; mid: string }> {
	const threadId =
		o.thread ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: o.date }).returning())[0].id;
	const mid = `<follow-up-flow-${++seq}-${Math.random().toString(36).slice(2)}@x>`;
	const [m] = await db
		.insert(messages)
		.values({
			ownerId: f.user.id,
			workspaceId: f.workspace.id,
			mailboxId,
			threadId,
			messageId: mid,
			subject: "fil",
			text: "corps",
			from: addr(o.from),
			to: addr(o.from === CLIENT ? f.email : CLIENT),
			date: o.date,
			createdAt: o.date,
			seen: o.seen,
			metaData: {},
		} as any)
		.returning();
	await upsertMailboxThreadItem(m.id);
	return { threadId, id: m.id, mid };
}

// Fil de depart : un message d'un tiers en Inbox (lu ou non).
const thread = (w: World, tiersSeen = true) => msgIn(w.f, w.f.inbox.id, { from: CLIENT, seen: tiersSeen, date: BEFORE });

// Un envoi accepte a `date` : ma copie dans Envoyes et la ligne du ledger factice.
async function send(w: World, threadId: string, o: { date: Date; text: string; rendered?: Record<string, any> }) {
	const m = await msgIn(w.f, w.f.sent.id, { from: w.f.email, seen: true, date: o.date, thread: threadId });
	const row = {
		id: `ledger-flow-${++seq}`,
		acceptedAt: o.date,
		rendered: {
			threadId,
			identityId: w.f.identity.id,
			ownerId: w.f.user.id,
			senderUserId: w.f.user.id,
			workspaceId: w.f.workspace.id,
			followUpText: o.text,
			...o.rendered,
		},
	};
	return { row, messageRowId: m.id, messageId: m.mid, date: o.date, threadId };
}

// Step « archive » de l'envoi : archiveAfterSend sur file factice, puis le job rejoue par moveMail.
async function archive(w: World, s: Sent) {
	const calls: Array<{ name: string; data: any; opts: any }> = [];
	const queues = {
		smtpQueue: {
			add: async (name: string, data: any, opts?: any) => {
				calls.push({ name, data, opts });
				return { waitUntilFinished: async () => undefined };
			},
		},
		smtpEvents: {},
		searchIngestQueue: { add: async () => undefined },
	};
	const result = await archiveAfterSend(
		{ row: s.row, messageRowId: s.messageRowId },
		{ queues, ownAddresses: async () => [w.f.email], enabled: async () => true },
	);
	for (const c of calls.filter((x) => x.name === "mail:move")) await moveMail(c.data, new Map());
	return { result, calls };
}

// Step « follow-up » de l'envoi.
const follow = (s: Sent, archived: boolean) => followUpAfterSend({ row: s.row, messageRowId: s.messageRowId, archived }, { now: s.date, archiveEnabled: async () => true });

// Le flux complet d'un envoi : archivage, puis armement avec son resultat.
async function flow(w: World, s: Sent) {
	const a = await archive(w, s);
	return { ...a, follow: await follow(s, a.result === "queued") };
}

// Tick sur file factice : les jobs de ce dossier Archive seulement (le tick agit sur toute la base).
async function tick(w: World, now: Date) {
	const calls: Array<{ name: string; data: any; opts: any }> = [];
	await runFollowUpTick({ now, enqueue: async (name: string, data: any, opts: any) => void calls.push({ name, data, opts }) });
	return calls.filter((c) => c.data.mailboxId === w.archive.id);
}

const linesOf = async (threadId: string) =>
	rows(
		await db.execute(
			sql`select id, state, closed_reason, closed_at, sent_message_id, sent_at, due_at, due_source, reason from thread_followups where thread_id = ${threadId}::uuid order by created_at, id`,
		),
	);

const rowOf = async (threadId: string, mailboxId: string) =>
	(await db.select().from(mailboxThreads).where(and(eq(mailboxThreads.threadId, threadId), eq(mailboxThreads.mailboxId, mailboxId))))[0];

const rowsOfThread = (threadId: string) => db.select().from(mailboxThreads).where(eq(mailboxThreads.threadId, threadId));

const seenOf = async (id: string) => (await db.select({ seen: messages.seen }).from(messages).where(eq(messages.id, id)))[0]?.seen;

const mailboxesOf = async (threadId: string) =>
	(await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.threadId, threadId))).map((r) => r.mailboxId);

// Fil range en Archive : son message de tiers y est, aucune ligne Inbox, aucune mention.
async function inArchive(w: World, tiers: { threadId: string; id: string }) {
	const box = (await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, tiers.id)))[0]?.mailboxId;
	const r = await rowOf(tiers.threadId, w.archive.id);
	return box === w.archive.id && !!r && !r.noReplySince && !(await rowOf(tiers.threadId, w.f.inbox.id));
}

// Ingestion reelle (storeMessageInThread) d'une reponse du tiers, dans l'Inbox.
async function ingestReply(f: Fixture, parent: string) {
	const id = `<follow-up-flow-in-${++seq}-${Math.random().toString(36).slice(2)}@x>`;
	const raw = [
		`From: Client <${CLIENT}>`,
		`To: ${f.email}`,
		`Subject: Re: fil`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: ${id}`,
		`In-Reply-To: ${parent}`,
		`References: ${parent}`,
		``,
		`reponse`,
	].join("\r\n");
	const parsed = await simpleParser(raw);
	const decorated = {
		...parsed,
		createdAt: parsed.date,
		mailboxId: f.inbox.id,
		workspaceId: f.workspace.id,
		ownerId: f.user.id,
		headersJson: {},
		references: Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : null,
		seen: false,
		html: "",
		snippet: parsed.text?.slice(0, 100) ?? null,
	};
	return storeMessageInThread(parsed, decorated, { ownerId: f.user.id, workspaceId: f.workspace.id });
}

// Fil de depart + envoi + archivage + armement ; la relance doit etre posee.
async function armed(w: World, o: { text?: string; date?: Date } = {}) {
	const t = await thread(w);
	const s = await send(w, t.threadId, { date: o.date ?? SENT, text: o.text ?? ASK });
	const r = await flow(w, s);
	assert(r.result === "queued" && r.follow === "armed", `depart commun : archive (${r.result}) puis relance armee (${r.follow})`);
	return { t, s };
}

async function main() {
	console.log("# scenario 1 : retour du fil a l'echeance, non lu, avec la mention ; un second tick ne poste rien");
	{
		const w = await world("fu-flow-1");
		const { t, s } = await armed(w);
		assert(await inArchive(w, t), "le fil est en Archive apres l'envoi");
		const [l] = await linesOf(t.threadId);
		const due = followUpDueAt(SENT, null, SENT);
		assert(
			l.state === "pending" && l.sent_message_id === s.messageId && new Date(l.due_at).getTime() === due.dueAt.getTime() && l.due_source === "default",
			`relance pending au message envoye, echeance a 3 jours ouvres (${JSON.stringify(l)})`,
		);
		assert(due.dueAt.getTime() < Date.now(), "echeance passee (moveMail lit l'heure reelle)");

		const early = await tick(w, new Date(due.dueAt.getTime() - 60_000));
		assert(early.length === 0 && (await linesOf(t.threadId))[0].state === "pending", "tick avant l'echeance : aucun job, relance pending");

		const now = new Date(due.dueAt.getTime() + 60_000);
		const jobs = await tick(w, now);
		assert(jobs.length === 1 && jobs[0].name === "mail:move", `tick a l'echeance : un job mail:move (${jobs.map((j) => j.name)})`);
		const d = jobs[0].data;
		assert(
			d.op === "move" && d.followUp === true && d.toMailboxId === w.f.inbox.id && d.moveImap === false && d.threadIds.length === 1 && d.threadIds[0] === t.threadId,
			`job : move Archive -> Inbox, followUp, fil (${JSON.stringify(d)})`,
		);
		assert(jobs[0].opts.jobId === followUpMoveJobId({ mailboxId: w.archive.id, bucket: expiryBucket(now) }), `jobId (${jobs[0].opts.jobId})`);
		assert((await linesOf(t.threadId))[0].state === "pending", "le tick n'ecrit jamais fired");

		await moveMail(d, new Map());
		const inbox = await rowOf(t.threadId, w.f.inbox.id);
		assert(
			!(await rowOf(t.threadId, w.archive.id)) && (await mailboxesOf(t.threadId)).includes(w.f.inbox.id) && !(await mailboxesOf(t.threadId)).includes(w.archive.id),
			"messages et ligne en Inbox, plus de ligne Archive",
		);
		assert(inbox?.noReplySince?.getTime() === SENT.getTime(), `no_reply_since = date de l'envoi (${inbox?.noReplySince?.toISOString()})`);
		assert(!!inbox?.unsnoozedAt && inbox.unreadCount >= 1, `ligne en tete de liste (unsnoozed_at), non lue (${inbox?.unreadCount})`);
		assert((await seenOf(t.id)) === false, "message du fil non lu");
		const fired = (await linesOf(t.threadId))[0];
		assert(fired.state === "fired" && !!fired.closed_at && fired.closed_reason === null, `relance fired (${JSON.stringify(fired)})`);
		assert((await seenOf(s.messageRowId)) === true, "ma copie Envoyes reste lue");

		const again = await tick(w, now);
		assert(again.length === 0, `second tick : aucun job (${again.length})`);
		assert((await linesOf(t.threadId))[0].state === "fired" && (await rowOf(t.threadId, w.f.inbox.id))?.noReplySince?.getTime() === SENT.getTime(), "second tick : relance et mention inchangees");
	}

	console.log("# scenario 2 : reponse d'un tiers avant l'echeance -> replied, aucun job, aucune mention");
	{
		const w = await world("fu-flow-2");
		const { t, s } = await armed(w);
		const placed = await ingestReply(w.f, s.messageId);
		assert(placed?.threadId === t.threadId, `reponse ingeree dans le fil (${placed?.threadId})`);
		const due = (await linesOf(t.threadId))[0].due_at;
		assert((await linesOf(t.threadId))[0].state === "pending", "la relance attend encore le tick");
		const jobs = await tick(w, new Date(new Date(due).getTime() + 60_000));
		assert(jobs.length === 0, `aucun job (${jobs.length})`);
		const l = (await linesOf(t.threadId))[0];
		assert(l.state === "cancelled" && l.closed_reason === "replied" && !!l.closed_at, `relance replied (${JSON.stringify(l)})`);
		assert((await rowsOfThread(t.threadId)).every((r) => r.noReplySince === null), "aucune ligne avec no_reply_since");
		assert((await seenOf(t.id)) === true, "le message d'origine n'est pas remis non lu");
	}

	console.log("# scenario 3 : nouvel envoi de ma part dans le fil -> ancienne relance resent, nouvelle relance ou aucune");
	{
		const w = await world("fu-flow-3");
		const { t, s } = await armed(w);
		const date2 = new Date(SENT.getTime() + 3 * 86_400_000);
		const s2 = await send(w, t.threadId, { date: date2, text: "Je relance : peux-tu me confirmer le rendez-vous ?" });
		// Flux reel : le fil est deja en Archive, archiveAfterSend n'a rien a ranger ("skipped") et le fil compte comme archive.
		const r2 = await flow(w, s2);
		assert(r2.result === "skipped" && r2.follow === "armed", `nouvel envoi dans un fil deja archive : archive skipped, relance armed (${r2.result}, ${r2.follow})`);
		const [old, next] = await linesOf(t.threadId);
		assert(old.state === "cancelled" && old.closed_reason === "resent" && old.sent_message_id === s.messageId, `ancienne relance resent (${JSON.stringify(old)})`);
		assert(next.state === "pending" && next.sent_message_id === s2.messageId, `nouvelle relance au nouveau message (${JSON.stringify(next)})`);
		const due2 = followUpDueAt(date2, null, date2).dueAt;
		assert(new Date(next.due_at).getTime() === due2.getTime() && due2.getTime() > new Date(old.due_at).getTime(), "nouvelle echeance, postee a 3 jours ouvres du nouvel envoi");
		assert((await flow(w, s2)).follow === "armed" && (await linesOf(t.threadId)).length === 2, "rejeu du nouvel envoi : rien de plus");

		const w2 = await world("fu-flow-3b");
		const first = await armed(w2);
		const s3 = await send(w2, first.t.threadId, { date: date2, text: NO_ASK });
		const r = await flow(w2, s3);
		assert(r.follow === "no-reply-expected", `nouvel envoi sans demande -> no-reply-expected (${r.follow})`);
		const lines = await linesOf(first.t.threadId);
		assert(lines.length === 1 && lines[0].state === "cancelled" && lines[0].closed_reason === "resent", `ancienne relance resent, aucune en attente (${JSON.stringify(lines)})`);
	}

	console.log("# scenario 4 : fil sorti de l'Archive a la main -> moved ; supprime depuis un autre client -> left-archive");
	{
		const w = await world("fu-flow-4");
		const a = await armed(w);
		await moveMail({ threadId: a.t.threadId, threadIds: [a.t.threadId], mailboxId: w.archive.id, op: "move", toMailboxId: w.custom.id, moveImap: false }, new Map());
		let l = (await linesOf(a.t.threadId))[0];
		assert(l.state === "cancelled" && l.closed_reason === "moved", `(a) move vers un dossier perso : moved (${JSON.stringify(l)})`);
		assert((await mailboxesOf(a.t.threadId)).includes(w.custom.id), "(a) le fil est dans le dossier perso");

		const b = await armed(w);
		await moveMail({ threadId: b.t.threadId, threadIds: [b.t.threadId], mailboxId: w.archive.id, op: "trash", moveImap: false }, new Map());
		l = (await linesOf(b.t.threadId))[0];
		assert(l.state === "cancelled" && l.closed_reason === "moved", `(b) trash depuis l'Archive : moved (${JSON.stringify(l)})`);
		assert((await mailboxesOf(b.t.threadId)).includes(w.trash.id), "(b) le fil est a la Corbeille");

		const c = await armed(w);
		await db.delete(mailboxThreads).where(and(eq(mailboxThreads.threadId, c.t.threadId), eq(mailboxThreads.mailboxId, w.archive.id)));
		await db.delete(messages).where(and(eq(messages.threadId, c.t.threadId), eq(messages.mailboxId, w.archive.id)));
		assert((await linesOf(c.t.threadId))[0].state === "pending", "(c) suppression en base : relance encore pending");
		const jobs = await tick(w, new Date(new Date((await linesOf(c.t.threadId))[0].due_at).getTime() + 60_000));
		l = (await linesOf(c.t.threadId))[0];
		assert(jobs.length === 0, `(c) aucun job (${jobs.length})`);
		assert(l.state === "cancelled" && l.closed_reason === "left-archive", `(c) tick : left-archive (${JSON.stringify(l)})`);
	}

	console.log("# scenario 5 : pas de relance (tiers non lu, mail automatique, rien d'attendu)");
	{
		const w = await world("fu-flow-5");
		const t1 = await thread(w, false);
		const s1 = await send(w, t1.threadId, { date: SENT, text: ASK });
		const r1 = await flow(w, s1);
		assert(r1.result === "kept" && r1.calls.length === 0 && r1.follow === "skipped", `(a) tiers non lu : garde A, aucun job, relance skipped (${r1.result}, ${r1.follow})`);
		assert((await linesOf(t1.threadId)).length === 0 && !!(await rowOf(t1.threadId, w.f.inbox.id)) && !(await rowOf(t1.threadId, w.archive.id)), "(a) aucune relance, le fil reste en Inbox");

		const t2 = await thread(w);
		const s2 = await send(w, t2.threadId, { date: SENT, text: ASK, rendered: { autoMail: "unsubscribe" } });
		const r2 = await flow(w, s2);
		assert(r2.result === "skipped" && r2.calls.length === 0 && r2.follow === "skipped", `(b) autoMail : aucun job, relance skipped (${r2.result}, ${r2.follow})`);
		assert((await linesOf(t2.threadId)).length === 0 && !!(await rowOf(t2.threadId, w.f.inbox.id)), "(b) aucune relance, le fil reste en Inbox");

		const t3 = await thread(w);
		const s3 = await send(w, t3.threadId, { date: SENT, text: NO_ASK });
		const r3 = await flow(w, s3);
		assert(r3.result === "queued" && r3.follow === "no-reply-expected", `(c) rien d'attendu : fil archive, no-reply-expected (${r3.result}, ${r3.follow})`);
		assert((await linesOf(t3.threadId)).length === 0 && (await inArchive(w, t3)), "(c) aucune ligne, le fil est bien en Archive");
		assert((await tick(w, new Date())).length === 0, "aucun job de retour pour ce dossier");
	}

	console.log("# scenario 6 : reglage coupe (ss2iFollowUpOnSend a false) : fil archive, aucune relance");
	{
		const w = await world("fu-flow-6");
		const setMeta = (meta: Record<string, unknown>) => db.update(workspaces).set({ metaData: meta }).where(eq(workspaces.id, w.f.workspace.id));
		await setMeta({ [FOLLOW_UP_META_KEY]: { [w.f.user.id]: false } });
		const t = await thread(w);
		const r = await flow(w, await send(w, t.threadId, { date: SENT, text: ASK }));
		assert(r.result === "queued" && r.follow === "skipped", `reglage coupe : fil archive, relance skipped (${r.result}, ${r.follow})`);
		assert((await linesOf(t.threadId)).length === 0 && (await inArchive(w, t)), "aucune relance, le fil est en Archive");

		await setMeta({});
		const t2 = await thread(w);
		const r2 = await flow(w, await send(w, t2.threadId, { date: SENT, text: ASK }));
		assert(r2.follow === "armed" && (await linesOf(t2.threadId)).length === 1, `reglage retabli (absent = actif) : armed (${r2.follow})`);
	}
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => process.exit());

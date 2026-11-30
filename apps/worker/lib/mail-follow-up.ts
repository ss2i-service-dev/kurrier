import { db } from "@db";
import { expiryBucket, followUpCloseReason, followUpMoveJobId, type FollowUpClosedReason } from "@common";
import { sql } from "drizzle-orm";
import { closeFollowUps, followUpOwnAddresses } from "./follow-up";
import type { Enqueue } from "./mail-expiry";

// ss2i : relance sans reponse (docs/plans/archive-apres-envoi.md, section 9). La relance vit dans
// thread_followups (migration ss2i_013). Le tick mail:followup-tick (common-worker, toutes les 15 min)
// clot d'abord les relances caduques, evaluees sur l'etat (reponse recue, nouvel envoi de moi, ligne
// Inbox, fil sorti de l'Archive), puis poste un job mail:move op move Archive -> Inbox `followUp: true`
// par dossier ; moveMail revérifie l'echeance au debut du job puis sous verrou (dueFollowUps), le tick
// n'a donc rien a garantir sur la fenetre entre les deux. Le tick n'ecrit jamais `fired` : c'est le
// move qui le fait.

type Dbh = { execute: (q: any) => Promise<any> };

const rowsOf = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));

export type DueFollowUp = {
	id: string;
	threadId: string;
	identityId: string;
	ownerId: string;
	mailboxId: string;
	sentAt: Date;
	sentMessageId: string;
};

// Une ligne du meme fil et de la meme identite dans un dossier de ce `kind`.
const lineIn = (kind: "inbox" | "archive") => sql`exists (
	select 1 from mailbox_threads s join mailboxes sb on sb.id = s.mailbox_id
	where s.thread_id = f.thread_id and s.identity_id = f.identity_id and sb.kind = ${kind}
)`;

const pendingDue = (now: Date) => sql`f.state = 'pending' and f.due_at <= ${now.toISOString()}::timestamptz`;

// Relances dues dont le fil est dans un dossier archive de l'identite, sans ligne Inbox soeur.
// forUpdate (dans la transaction du move) : relances verrouillees, et relues apres l'attente d'un
// verrou (READ COMMITTED) : une relance close ou repoussee entre-temps les exclut.
export async function dueFollowUps(
	dbh: Dbh,
	o: { now: Date; mailboxId?: string; threadIds?: string[]; limit?: number; forUpdate?: boolean },
): Promise<DueFollowUp[]> {
	if (o.threadIds && !o.threadIds.length) return [];
	const res = await dbh.execute(sql`
		select f.id, f.thread_id, f.identity_id, f.owner_id, mt.mailbox_id, f.sent_at, f.sent_message_id
		from thread_followups f
		join mailbox_threads mt on mt.thread_id = f.thread_id and mt.identity_id = f.identity_id
		join mailboxes mb on mb.id = mt.mailbox_id and mb.kind = 'archive'
		where ${pendingDue(o.now)}
		and not ${lineIn("inbox")}
		${o.mailboxId ? sql`and mt.mailbox_id = ${o.mailboxId}::uuid` : sql``}
		${o.threadIds ? sql`and f.thread_id = any(${`{${o.threadIds.join(",")}}`}::uuid[])` : sql``}
		order by f.due_at, f.id
		${o.limit ? sql`limit ${o.limit}` : sql``}
		${o.forUpdate ? sql`for update of f` : sql``}
	`);
	return rowsOf(res).map((r) => ({
		id: String(r.id),
		threadId: String(r.thread_id),
		identityId: String(r.identity_id),
		ownerId: String(r.owner_id),
		mailboxId: String(r.mailbox_id),
		sentAt: new Date(r.sent_at),
		sentMessageId: String(r.sent_message_id),
	}));
}

// Relances pending (toutes, ou `ids`) dont le fil a recu un message depuis l'envoi : un tiers ->
// `replied`, un message de moi d'un autre message_id -> `resent` (followUpCloseReason). Les messages
// sont ceux du fil dans tous les dossiers du meme proprietaire ; la date est celle de la garde A
// (date interne IMAP, sinon created_at). `state: "fired"` : meme lecture pour des relances deja
// declenchees (move de fin d'un fil coupe en deux, imap-move.ts).
export async function answeredFollowUps(
	dbh: Dbh,
	o: { ids?: string[]; state?: "pending" | "fired" } = {},
): Promise<{ id: string; reason: "replied" | "resent" }[]> {
	if (o.ids && !o.ids.length) return [];
	const res = await dbh.execute(sql`
		select f.id, f.owner_id, f.sent_message_id, f.sent_at, m.message_id, m."from", m.date, m.created_at
		from thread_followups f
		join messages m on m.thread_id = f.thread_id and m.owner_id = f.owner_id
		where f.state = ${o.state ?? "pending"}
		${o.ids ? sql`and f.id = any(${`{${o.ids.join(",")}}`}::uuid[])` : sql``}
		and coalesce(m.date, m.created_at) > f.sent_at
	`);
	const byFollowUp = new Map<string, { ownerId: string; sentMessageId: string; sentAt: Date; msgs: { messageId: string | null; from: unknown; date: Date | string | null; createdAt: Date | string | null }[] }>();
	for (const r of rowsOf(res)) {
		const id = String(r.id);
		let entry = byFollowUp.get(id);
		if (!entry) {
			entry = { ownerId: String(r.owner_id), sentMessageId: String(r.sent_message_id), sentAt: new Date(r.sent_at), msgs: [] };
			byFollowUp.set(id, entry);
		}
		entry.msgs.push({ messageId: r.message_id ?? null, from: r.from, date: r.date ?? null, createdAt: r.created_at ?? null });
	}
	const own = new Map<string, string[]>();
	const out: { id: string; reason: "replied" | "resent" }[] = [];
	for (const [id, e] of byFollowUp) {
		if (!own.has(e.ownerId)) own.set(e.ownerId, await followUpOwnAddresses(dbh, e.ownerId));
		const reason = followUpCloseReason(e.msgs, own.get(e.ownerId)!, { sentMessageId: e.sentMessageId, sentAt: e.sentAt });
		if (reason) out.push({ id, reason });
	}
	return out;
}

// Fils de `entries` qui ont une relance pending armee apres leur `sentAt` (nouvel envoi, fil re-archive) :
// le move de fin d'un fil relance coupe en deux (imap-move.ts) ne les touche plus, la nouvelle relance est
// celle de l'utilisateur.
export async function rearmedThreads(dbh: Dbh, entries: { threadId: string; sentAt: string }[]): Promise<Set<string>> {
	if (!entries.length) return new Set();
	const res = await dbh.execute(sql`
		select distinct f.thread_id
		from thread_followups f
		join unnest(${`{${entries.map((e) => e.threadId).join(",")}}`}::uuid[], ${`{${entries.map((e) => new Date(e.sentAt).toISOString()).join(",")}}`}::timestamptz[]) as e(thread_id, sent_at)
			on e.thread_id = f.thread_id
		where f.state = 'pending' and f.sent_at > e.sent_at
	`);
	return new Set(rowsOf(res).map((r) => String(r.thread_id)));
}

// Fils par job : un dossier qui en a plus attend le tick suivant (15 min).
const PER_MAILBOX = 50;

export async function runFollowUpTick({ now, enqueue }: { now: Date; enqueue: Enqueue }) {
	let closed = 0;
	const close = async (reason: FollowUpClosedReason, ids: string[]) => {
		if (ids.length) closed += await closeFollowUps(db, { reason, ids });
	};

	// 1. Reponse d'un tiers (replied) ou nouvel envoi de moi (resent) : due ou non, la relance est caduque.
	const answered = await answeredFollowUps(db);
	for (const reason of ["replied", "resent"] as const) {
		await close(reason, answered.filter((a) => a.reason === reason).map((a) => a.id));
	}

	// 2. et 3. Menage idempotent des relances dues que le move ne pourrait jamais traiter : le fil est
	//    revenu dans l'Inbox (inbox), ou n'a plus de ligne Archive (left-archive).
	const inInbox = rowsOf(await db.execute(sql`select f.id from thread_followups f where ${pendingDue(now)} and ${lineIn("inbox")}`));
	await close("inbox", inInbox.map((r) => String(r.id)));
	const gone = rowsOf(await db.execute(sql`select f.id from thread_followups f where ${pendingDue(now)} and not ${lineIn("archive")}`));
	await close("left-archive", gone.map((r) => String(r.id)));

	// 4. Un job par dossier archive qui a des fils dus. jobId stable dans l'heure : BullMQ n'ajoute pas
	//    un second job tant que le premier attend (smtp-worker, un job a la fois).
	const boxes = rowsOf(
		await db.execute(sql`
			select distinct mt.mailbox_id
			from thread_followups f
			join mailbox_threads mt on mt.thread_id = f.thread_id and mt.identity_id = f.identity_id
			join mailboxes mb on mb.id = mt.mailbox_id and mb.kind = 'archive'
			where ${pendingDue(now)} and not ${lineIn("inbox")}
		`),
	);
	let jobs = 0;
	for (const b of boxes) {
		const mailboxId = String(b.mailbox_id);
		const dueRows = await dueFollowUps(db, { now, mailboxId, limit: PER_MAILBOX });
		if (!dueRows.length) continue;
		const ids = [...new Set(dueRows.map((d) => d.threadId))];
		const [inbox] = rowsOf(await db.execute(sql`select id from mailboxes where identity_id = ${dueRows[0].identityId}::uuid and kind = 'inbox' limit 1`));
		if (!inbox) {
			console.error(`[follow-up] no inbox for identity ${dueRows[0].identityId}, mailbox ${mailboxId} skipped`);
			continue;
		}
		const [sync] = rowsOf(await db.execute(sql`select 1 from mailbox_sync where mailbox_id = ${mailboxId}::uuid limit 1`));
		await enqueue(
			"mail:move",
			{ threadId: ids[0], threadIds: ids, mailboxId, op: "move", toMailboxId: String(inbox.id), moveImap: !!sync, followUp: true },
			{
				jobId: followUpMoveJobId({ mailboxId, bucket: expiryBucket(now) }),
				attempts: 8,
				backoff: { type: "exponential", delay: 5000 },
				removeOnComplete: true,
				removeOnFail: { age: 604800 },
			},
		);
		jobs++;
	}
	return { closed, jobs };
}

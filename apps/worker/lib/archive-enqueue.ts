import { db, mailboxSync, mailboxes } from "@db";
import { and, eq } from "drizzle-orm";
import type { SentArchiveMark } from "@common";

// ss2i : mise en file d'un archivage, commune au MCP (moveThreads) et a l'archivage apres envoi
// (docs/plans/archive-apres-envoi.md). Un seul chemin : job mail:move op archive ; Gmail, dossier
// Archive absent et MOVE IMAP restent dans moveMail.

type SmtpQueues = {
	smtpQueue: {
		add: (name: string, data: any, opts?: any) => Promise<{ waitUntilFinished: (events: any, ttl?: number) => Promise<unknown> }>;
	};
	smtpEvents: unknown;
};

type ArchiveSource = { identityId: string; ownerId: string; workspaceId: string };

// Le dossier Inbox est-il synchronise en IMAP (une ligne mailbox_sync) ?
export async function inboxImapSynced(mailboxId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: mailboxSync.id })
		.from(mailboxSync)
		.where(eq(mailboxSync.mailboxId, mailboxId))
		.limit(1);
	return Boolean(row);
}

const hasArchive = async (identityId: string) => {
	const [row] = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(and(eq(mailboxes.identityId, identityId), eq(mailboxes.kind, "archive")))
		.limit(1);
	return Boolean(row);
};

// Comme archiveThread (web) : le dossier Archive n'existe pas toujours, on le cree d'abord, cote
// IMAP quand la boite est synchronisee. Rend true si le dossier existe a la fin ; "pending" quand
// wait est false et que la creation IMAP vient d'etre postee sans attendre (l'etape d'envoi ne bloque
// pas la file d'envoi jusqu'a 15 s : le job mail:move est retarde et rejoue par l'appelant).
export async function ensureArchiveMailbox(
	src: ArchiveSource,
	o: { imapSynced: boolean; queues: SmtpQueues; create: boolean; waitMs?: number; wait?: boolean },
): Promise<boolean | "pending"> {
	if (await hasArchive(src.identityId)) return true;
	if (!o.create) return false;
	if (o.imapSynced) {
		const job = await o.queues.smtpQueue.add(
			"mailbox:add-new",
			{ name: "Archive", parentId: null, identityId: src.identityId, ownerId: src.ownerId, kind: "archive", slug: "archive" },
			{ attempts: 1, removeOnComplete: true, removeOnFail: true },
		);
		if (o.wait === false) return "pending";
		await job.waitUntilFinished(o.queues.smtpEvents, o.waitMs);
	} else {
		await db.insert(mailboxes).values({
			ownerId: src.ownerId,
			workspaceId: src.workspaceId,
			identityId: src.identityId,
			parentId: null,
			kind: "archive",
			name: "Archive",
			slug: "archive",
			isDefault: false,
			metaData: {},
		});
	}
	return hasArchive(src.identityId);
}

export async function enqueueArchiveMove(o: {
	src: ArchiveSource & { id: string };
	threadIds: string[];
	imapSynced: boolean;
	queues: SmtpQueues;
	create: boolean;
	waitMs?: number;
	wait?: boolean;
	expiresAt?: string | null;
	sentArchive?: SentArchiveMark;
	jobOpts: Record<string, unknown>;
}): Promise<"queued" | "no-archive"> {
	const { src, threadIds, imapSynced, queues, expiresAt, sentArchive } = o;
	const ensured = await ensureArchiveMailbox(src, { imapSynced, queues, create: o.create, waitMs: o.waitMs, wait: o.wait });
	if (!ensured) return "no-archive";
	// Creation postee sans attente : le job part apres 3 s et dispose d'au moins 5 essais ; moveMail
	// echoue tant que le dossier manque, le fil reste en Inbox.
	const jobOpts =
		ensured === "pending"
			? { ...o.jobOpts, delay: 3000, attempts: Math.max(Number(o.jobOpts.attempts) || 1, 5), backoff: o.jobOpts.backoff ?? { type: "exponential", delay: 1500 } }
			: o.jobOpts;
	await queues.smtpQueue.add(
		"mail:move",
		{
			threadId: threadIds[0],
			threadIds,
			mailboxId: src.id,
			op: "archive",
			moveImap: imapSynced,
			...(expiresAt ? { expiresAt } : {}),
			...(sentArchive ? { sentArchive } : {}),
		},
		jobOpts,
	);
	return "queued";
}

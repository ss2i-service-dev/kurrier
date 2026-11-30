// Archivage apres envoi : lecture du reglage de l'utilisateur qui envoie pour l'identite d'envoi,
// lu dans le meta du workspace (workspaces.meta.ss2iArchiveOnSend[<userId>][<identityId>], meme
// rangement par utilisateur que ss2iRfcStyle). Valeur absente -> actif sur un compte Gmail (deduit
// des boites de l'identite deja en base, sans appel IMAP), inactif ailleurs (archiveOnSendFor de
// @common). Workspace introuvable ou lecture en erreur -> false, on ne range pas sans certitude.
// archiveAfterSend : step « archive » d'un envoi accepte (send-mail.ts).
// Ce fichier n'importe jamais message-payload-parser.ts (import circulaire, il sert aussi a la
// garde B de l'ingestion).
import { db, mailboxes, mailboxThreads, messages, workspaces } from "@db";
import { archiveOnSendFor, isGmailMailboxMetas, sentArchiveBlockedThreads, sentArchiveJobId } from "@common";
import { and, eq } from "drizzle-orm";
import { enqueueArchiveMove, inboxImapSynced } from "./archive-enqueue";

export async function archiveOnSendEnabled(
	workspaceId: string,
	userId: string,
	identityId: string,
): Promise<boolean> {
	try {
		const [ws] = await db
			.select({ meta: workspaces.metaData })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.limit(1);
		if (!ws) return false;
		const boxes = await db
			.select({ meta: mailboxes.metaData })
			.from(mailboxes)
			.where(eq(mailboxes.identityId, identityId));
		return archiveOnSendFor(ws.meta, userId, identityId, isGmailMailboxMetas(boxes.map((b) => b.meta)));
	} catch (err: any) {
		console.error("[sent-archive] archive-on-send lookup failed:", err?.message ?? err);
		return false;
	}
}

type SendQueues = {
	smtpQueue: { add: (name: string, data: any, opts?: any) => Promise<{ waitUntilFinished: (events: any, ttl?: number) => Promise<unknown> }> };
	smtpEvents: unknown;
	searchIngestQueue: { add: (name: string, data: any, opts?: any) => Promise<unknown> };
};

// Un reply ou un forward vient d'etre accepte par le SMTP : met en file l'archivage du placement Inbox
// de son fil (job mail:move op archive marque sentArchive, que moveMail regarde a nouveau avant de
// deplacer), puis le rafraichissement de l'index du fil. "queued" : le fil part ; "kept" : la garde A
// l'a retenu (message d'un tiers non lu ou recu apres l'envoi) ; "no-archive" : dossier Archive
// introuvable ; "skipped" : rien a ranger (pas de fil, mail automatique, reglage inactif, fil deja
// hors de l'Inbox). Le resultat dit si le fil a quitte l'Inbox : point d'accroche de la relance sans
// reponse (le step d'envoi de send-mail.ts). Idempotent : le fil parti n'a plus de ligne Inbox.
export async function archiveAfterSend(
	f: {
		row: { id: string; acceptedAt: Date | null; rendered: Record<string, any> | null };
		messageRowId: string;
	},
	deps: {
		queues: SendQueues;
		ownAddresses: (ownerId: string) => Promise<string[]>;
		enabled?: typeof archiveOnSendEnabled;
	},
): Promise<"queued" | "skipped" | "kept" | "no-archive"> {
	const { row, messageRowId } = f;
	const r = row.rendered;
	if (!r?.threadId || r.autoMail || !r.identityId) return "skipped";
	const enabled = deps.enabled ?? archiveOnSendEnabled;
	if (!(await enabled(String(r.workspaceId), String(r.senderUserId ?? r.ownerId), String(r.identityId)))) return "skipped";

	const [inbox] = await db
		.select({ id: mailboxes.id, identityId: mailboxes.identityId, ownerId: mailboxes.ownerId, workspaceId: mailboxes.workspaceId })
		.from(mailboxes)
		.where(and(eq(mailboxes.identityId, String(r.identityId)), eq(mailboxes.kind, "inbox")))
		.limit(1);
	if (!inbox) return "skipped";

	// Le fil reel est celui du message envoye : un fil a pu etre fusionne depuis le rendu.
	const [sent] = await db.select({ threadId: messages.threadId }).from(messages).where(eq(messages.id, messageRowId)).limit(1);
	const threadId = sent?.threadId;
	if (!threadId) return "skipped";
	const [placed] = await db
		.select({ threadId: mailboxThreads.threadId })
		.from(mailboxThreads)
		.where(and(eq(mailboxThreads.threadId, threadId), eq(mailboxThreads.mailboxId, inbox.id)))
		.limit(1);
	if (!placed) return "skipped";

	const inboxMsgs = await db
		.select({ id: messages.id, threadId: messages.threadId, from: messages.from, seen: messages.seen, date: messages.date, createdAt: messages.createdAt })
		.from(messages)
		.where(and(eq(messages.threadId, threadId), eq(messages.mailboxId, inbox.id)));
	const blocked = sentArchiveBlockedThreads(inboxMsgs, await deps.ownAddresses(inbox.ownerId), row.acceptedAt);
	if (blocked.has(threadId)) {
		console.info(`[sent-archive] ${row.id} : fil ${threadId} garde en Inbox (message d'un tiers non lu ou recu apres l'envoi)`);
		return "kept";
	}

	const outcome = await enqueueArchiveMove({
		src: inbox,
		threadIds: [threadId],
		imapSynced: await inboxImapSynced(inbox.id),
		queues: deps.queues,
		create: true,
		waitMs: 15_000,
		sentArchive: { acceptedAt: row.acceptedAt?.toISOString() ?? null },
		jobOpts: {
			attempts: 3,
			backoff: { type: "exponential", delay: 1500 },
			removeOnComplete: true,
			removeOnFail: false,
			jobId: sentArchiveJobId({ cause: "send", ref: row.id, mailboxId: inbox.id, threadId }),
		},
	});
	if (outcome === "no-archive") {
		console.warn(`[sent-archive] ${row.id} : pas de dossier Archive pour l'identite ${r.identityId}, fil ${threadId} laisse en Inbox`);
		return "no-archive";
	}
	await deps.queues.searchIngestQueue.add(
		"refresh-thread",
		{ threadId },
		{ jobId: `ss2i-refresh-thread-${threadId}`, delay: 5_000, removeOnComplete: true, removeOnFail: true },
	);
	return "queued";
}

// Archivage apres envoi : lecture du reglage de l'utilisateur qui envoie pour l'identite d'envoi,
// lu dans le meta du workspace (workspaces.meta.ss2iArchiveOnSend[<userId>][<identityId>], meme
// rangement par utilisateur que ss2iRfcStyle). Valeur absente -> actif, sur toute
// identite (archiveOnSendFor de @common). Workspace introuvable ou lecture en erreur -> false, on ne range pas sans certitude.
// archiveAfterSend : step « archive » d'un envoi accepte (send-mail.ts).
// rearchiveOwnCopy : garde B, sa propre copie revenue en Inbox (message-payload-parser.ts).
// Ce fichier n'importe jamais message-payload-parser.ts (import circulaire, il sert aussi a la
// garde B de l'ingestion).
import { db, draftMessages, identities, mailboxes, mailboxThreads, messages, workspaces } from "@db";
import {
	addressedTo,
	archiveOnSendFor,
	SENT_ARCHIVE_COPY_MAX_AGE_MS,
	sentArchiveBlockedThreads,
	sentArchiveJobId,
} from "@common";
import { and, eq, inArray } from "drizzle-orm";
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
		return archiveOnSendFor(ws.meta, userId, identityId);
	} catch (err: any) {
		console.error("[sent-archive] archive-on-send lookup failed:", err?.message ?? err);
		return false;
	}
}

// Date du message auquel l'envoi repond (In-Reply-To retrouve dans le fil) : ce message, et ce qui le
// precede, est traite par la reponse meme s'il est reste non lu. Absent (transfert, nouveau mail,
// message repondu introuvable) : null, la garde A garde son bras « non lu » entier.
async function answeredAtOf(threadId: string, inReplyTo: string | null | undefined): Promise<Date | null> {
	const id = (inReplyTo ?? "").trim();
	if (!id) return null;
	const rows = await db
		.select({ date: messages.date, createdAt: messages.createdAt })
		.from(messages)
		.where(and(eq(messages.threadId, threadId), eq(messages.messageId, id)));
	let best: number | null = null;
	for (const r of rows) {
		const t = new Date((r.date ?? r.createdAt) as Date | string).getTime();
		if (!isNaN(t) && (best === null || t > best)) best = t;
	}
	return best === null ? null : new Date(best);
}

type SendQueues = {
	smtpQueue: {
		add: (name: string, data: any, opts?: any) => Promise<{ waitUntilFinished: (events: any, ttl?: number) => Promise<unknown> }>;
		// Optionnel : un job termine reste lisible (removeOnComplete avec age) pour la garde B.
		getJob?: (id: string) => Promise<{ isCompleted: () => Promise<boolean> } | undefined | null>;
	};
	smtpEvents: unknown;
};

// Un reply ou un forward vient d'etre accepte par le SMTP : met en file l'archivage du placement Inbox
// de son fil (job mail:move op archive marque sentArchive, que moveMail regarde a nouveau avant de
// deplacer ; l'index du fil est rafraichi par le worker smtp apres le job). "queued" : le fil part ; "kept" : la garde A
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
	const [sent] = await db
		.select({ threadId: messages.threadId, inReplyTo: messages.inReplyTo })
		.from(messages)
		.where(eq(messages.id, messageRowId))
		.limit(1);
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
	const answeredAt = await answeredAtOf(threadId, sent.inReplyTo);
	const blocked = sentArchiveBlockedThreads(inboxMsgs, await deps.ownAddresses(inbox.ownerId), row.acceptedAt, answeredAt);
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
		// Ne bloque pas la file d'envoi sur la creation du dossier Archive : job retarde et rejoue.
		wait: false,
		sentArchive: { acceptedAt: row.acceptedAt?.toISOString() ?? null, answeredAt: answeredAt?.toISOString() ?? null },
		jobOpts: {
			attempts: 3,
			backoff: { type: "exponential", delay: 1500 },
			// Garde (24 h, comme la fenetre de la garde B) : rearchiveOwnCopy lit ce job pour savoir que le
			// move de l'envoi est deja passe (fil remis a la main en Inbox, copie tardive d'une liste).
			removeOnComplete: { age: SENT_ARCHIVE_COPY_MAX_AGE_MS / 1000 },
			removeOnFail: false,
			jobId: sentArchiveJobId({ cause: "send", ref: row.id, mailboxId: inbox.id, threadId }),
		},
	});
	if (outcome === "no-archive") {
		console.warn(`[sent-archive] ${row.id} : pas de dossier Archive pour l'identite ${r.identityId}, fil ${threadId} laisse en Inbox`);
		return "no-archive";
	}
	// Pas de refresh-thread ici : le worker smtp rafraichit l'index du fil apres chaque job mail:move.
	return "queued";
}

// Garde B : la copie d'un envoi parti de courrier revient dans une Inbox (liste, alias) et y est
// ingeree normalement (la base ne ment pas a l'IMAP) ; un job archive retarde de 3 s la range, apres
// le move eventuel du step d'envoi. Conditions : dossier Inbox, identite du dossier absente de To et
// Cc (un envoi a soi-meme reste), Message-ID dans le ledger d'une identite du proprietaire accepte
// depuis moins de 24 h (un backfill d'historique ne range rien), reglage actif, garde A. Meme
// retour que archiveAfterSend. Jamais de creation du dossier Archive ici (ingestion).
export async function rearchiveOwnCopy(
	m: { id: string; threadId: string; mailboxId: string; messageId: string | null; to: unknown; cc: unknown },
	deps: {
		queues: SendQueues;
		ownAddresses: string[];
		now?: Date;
		enabled?: typeof archiveOnSendEnabled;
	},
): Promise<"queued" | "skipped" | "kept" | "no-archive"> {
	if (!m.messageId) return "skipped";
	const [box] = await db
		.select({
			id: mailboxes.id,
			kind: mailboxes.kind,
			identityId: mailboxes.identityId,
			ownerId: mailboxes.ownerId,
			workspaceId: mailboxes.workspaceId,
			identity: identities.value,
		})
		.from(mailboxes)
		.leftJoin(identities, eq(identities.id, mailboxes.identityId))
		.where(eq(mailboxes.id, m.mailboxId))
		.limit(1);
	if (!box || box.kind !== "inbox" || !box.identityId) return "skipped";
	if (box.identity && addressedTo(m, box.identity)) return "skipped";

	const own = await db.select({ id: identities.id }).from(identities).where(eq(identities.ownerId, box.ownerId));
	if (!own.length) return "skipped";
	const [sent] = await db
		.select({ id: draftMessages.id, acceptedAt: draftMessages.acceptedAt, rendered: draftMessages.rendered })
		.from(draftMessages)
		.where(and(eq(draftMessages.messageId, m.messageId), inArray(draftMessages.identityId, own.map((i) => i.id))))
		.limit(1);
	if (!sent || sent.rendered?.autoMail) return "skipped";
	const acceptedAt = sent.acceptedAt;
	const now = deps.now ?? new Date();
	if (!acceptedAt || now.getTime() - acceptedAt.getTime() > SENT_ARCHIVE_COPY_MAX_AGE_MS) return "skipped";
	const enabled = deps.enabled ?? archiveOnSendEnabled;
	if (!(await enabled(box.workspaceId, String(sent.rendered?.senderUserId ?? box.ownerId), box.identityId))) return "skipped";

	const inboxMsgs = await db
		.select({ id: messages.id, threadId: messages.threadId, from: messages.from, seen: messages.seen, date: messages.date, createdAt: messages.createdAt })
		.from(messages)
		.where(and(eq(messages.threadId, m.threadId), eq(messages.mailboxId, box.id)));
	const [copy] = await db.select({ inReplyTo: messages.inReplyTo }).from(messages).where(eq(messages.id, m.id)).limit(1);
	const answeredAt = await answeredAtOf(m.threadId, copy?.inReplyTo);
	if (sentArchiveBlockedThreads(inboxMsgs, deps.ownAddresses, acceptedAt, answeredAt).has(m.threadId)) {
		console.info(`[sent-archive] copie ${m.id} : fil ${m.threadId} garde en Inbox (message d'un tiers non lu ou recu apres l'envoi)`);
		return "kept";
	}

	// Le move de l'envoi (job `send` du meme ledger, meme fil, meme Inbox) est deja passe et l'Inbox porte
	// d'autres messages que cette copie : le fil a ete remis a la main en Inbox, la copie tardive ne le
	// range pas une seconde fois. Une copie seule en Inbox (le fil est en Archive) est rangee avec lui.
	const sendJob = await deps.queues.smtpQueue.getJob?.(sentArchiveJobId({ cause: "send", ref: sent.id, mailboxId: box.id, threadId: m.threadId }));
	if (sendJob && (await sendJob.isCompleted()) && inboxMsgs.some((x) => x.id !== m.id)) {
		console.info(`[sent-archive] copie ${m.id} : fil ${m.threadId} deja archive par l'envoi puis remis en Inbox, laisse en Inbox`);
		return "skipped";
	}

	const outcome = await enqueueArchiveMove({
		src: { id: box.id, identityId: box.identityId, ownerId: box.ownerId, workspaceId: box.workspaceId },
		threadIds: [m.threadId],
		imapSynced: await inboxImapSynced(box.id),
		queues: deps.queues,
		create: false,
		sentArchive: { acceptedAt: acceptedAt.toISOString(), answeredAt: answeredAt?.toISOString() ?? null },
		jobOpts: {
			attempts: 3,
			backoff: { type: "exponential", delay: 1500 },
			removeOnComplete: true,
			removeOnFail: false,
			delay: 3000,
			jobId: sentArchiveJobId({ cause: "copy", ref: m.id, mailboxId: box.id, threadId: m.threadId }),
		},
	});
	if (outcome === "no-archive") {
		console.warn(`[sent-archive] copie ${m.id} : pas de dossier Archive pour l'identite ${box.identityId}, fil ${m.threadId} laisse en Inbox`);
		return "no-archive";
	}
	return "queued";
}

import { simpleParser, ParsedMail, Attachment } from "mailparser";
import {
	db,
	messages,
	messageAttachments,
	threads,
	MessageInsertSchema,
	MessageCreate,
	MessageAttachmentCreate,
	MessageAttachmentInsertSchema,
	workspaces,
	identities,
} from "@db";
import { generateSnippet, hasRealAttachments, upsertMailboxThreadItem } from "@common";
import { randomUUID } from "crypto";
import { and, desc, eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";
import { lockOwnerThreads, mergeLinkedThreads } from "./thread-links";
import { getRedis } from "../lib/get-redis";
import {s3} from "../lib/create-s3-client";
import {PutObjectCommand} from "@aws-sdk/client-s3";
import { upsertMailSubscription } from "./mail-subscriptions";
import {upsertWorkspaceSharedContactFromMessage} from "../lib/message-parser-contacts";
import { enqueueCrmLinks, type CrmLinkRequest } from "../lib/crm/enqueue";
import { isOwnMessage } from "./own-message";
import { rearchiveOwnCopy } from "./sent-archive";

const SEARCH_BATCH_SIZE = 100;
const WEBHOOK_BATCH_SIZE = 100;
const RULES_BATCH_SIZE = 100;
const CALENDAR_BATCH_SIZE = 100;
const FLUSH_INTERVAL_MS = 1000;

type SearchJob = {
	messageId: string;
	contactId: string | null;
	ownerId?: string;
};
type WebhookJob = { message: any; rawEmail: string };
type ICSJob = {
	messageId: string;
	messageAttachmentId: string;
	mailboxId: string;
};
type RulesJob = {
	messageId: string;
};
let searchBuffer: SearchJob[] = [];
let webhookBuffer: WebhookJob[] = [];
let icsBuffer: ICSJob[] = [];
let rulesBuffer: RulesJob[] = [];
// ss2i clients : fils a rattacher aux clients de la CRM (lib/crm/enqueue.ts).
let crmLinkBuffer: CrmLinkRequest[] = [];
let flushTimer: any = null;

async function flushBatches() {
	if (!searchBuffer.length && !webhookBuffer.length && !icsBuffer.length && !rulesBuffer.length && !crmLinkBuffer.length)
		return;

	try {
		const { searchIngestQueue, commonWorkerQueue, davWorkerQueue } =
			await getRedis();

		// ss2i clients : un job par (fil, identite), retarde et dedoublonne.
		if (crmLinkBuffer.length) {
			const pending = crmLinkBuffer;
			crmLinkBuffer = [];
			await enqueueCrmLinks(pending);
		}

		if (searchBuffer.length) {
			const messageIds = searchBuffer.map((job) => job.messageId);
			// ss2i : seuls les messages rattaches a un contact existant le poussent vers CardDAV.
			const contactIds = searchBuffer
				.map((job) => job.contactId)
				.filter((id) => id && id !== "null");
			const ownerId = searchBuffer[0].ownerId;

			await searchIngestQueue.add(
				"addBatch",
				{ messageIds },
				{ removeOnComplete: true },
			);
			if (contactIds.length) {
				await davWorkerQueue.add(
					"dav:create-contacts-batch",
					{ contactIds: contactIds, ownerId },
					{ removeOnComplete: true, removeOnFail: true },
				);
			}

			searchBuffer = [];
		}

		if (icsBuffer.length) {
			await davWorkerQueue.add(
				"dav:calendar:itip-ingest-batch",
				{
					items: icsBuffer.map((job) => ({
						messageId: job.messageId,
						messageAttachmentId: job.messageAttachmentId,
						mailboxId: job.mailboxId,
					})),
				},
				{
					removeOnComplete: true,
					removeOnFail: true,
				},
			);

			icsBuffer = [];
		}

		if (webhookBuffer.length) {
			const jobs = webhookBuffer.map((job) => ({
				name: "webhook:message.received",
				data: {
					message: job.message,
					rawEmail: job.rawEmail,
				},
			}));

			await commonWorkerQueue.addBulk(jobs);
			webhookBuffer = [];
		}

		if (rulesBuffer.length) {
			const jobs = rulesBuffer.map((job) => ({
				name: "rules:processor",
				data: {
					messageId: job.messageId
				},
			}));
			await commonWorkerQueue.addBulk(jobs);
			rulesBuffer = [];
		}
	} catch (err: any) {
		console.error(
			"[parseAndStoreEmail] Error flushing batches:",
			err?.message ?? err,
		);
	}
}

function scheduleFlush() {
	if (flushTimer) return;
	flushTimer = setTimeout(async () => {
		flushTimer = null;
		await flushBatches();
	}, FLUSH_INTERVAL_MS);
}

function generateFileName(att: Attachment) {
	const ext =
		att.filename?.split(".").pop()?.toLowerCase() ||
		att.contentType?.split("/")[1]?.split("+")[0] ||
		"bin";
	return `${randomUUID()}.${ext}`;
}

export function parentCandidates(parsed: ParsedMail) {
	const inReplyTo = parsed.inReplyTo?.trim() || null;
	const refs = Array.isArray(parsed.references)
		? parsed.references
		: parsed.references
			? [parsed.references]
			: [];
	const candidates = Array.from(
		new Set([inReplyTo, ...refs].filter(Boolean).map((s) => String(s))),
	);
	return { inReplyTo, candidates };
}

// ss2i fils : `outerTx` permet a parseAndStoreEmail de choisir le fil, d'inserer le message et
// de regrouper les fils lies dans une meme transaction, sous le verrou du proprietaire.
export async function createOrInitializeThread(
	parsed: ParsedMail & { ownerId: string, workspaceId: string },
	outerTx?: any,
) {
	const { ownerId, workspaceId } = parsed;
	const { inReplyTo, candidates } = parentCandidates(parsed);

	const run = async (tx: any) => {
		let existingThread = null;

		if (candidates.length > 0) {
			const parentMsgs = await tx
				.select({
					id: messages.id,
					threadId: messages.threadId,
					messageId: messages.messageId,
					date: messages.date,
				})
				.from(messages)
				.where(
					and(
						eq(messages.ownerId, ownerId),
						inArray(messages.messageId, candidates),
					),
				)
				.orderBy(desc(messages.date ?? sql`now()`));

			if (parentMsgs.length) {
				const chosen = inReplyTo
					? parentMsgs.find((m: any) => m.messageId === inReplyTo)
					: parentMsgs[0];

				if (chosen?.threadId) {
					const [t] = await tx
						.select()
						.from(threads)
						.where(eq(threads.id, chosen.threadId));
					if (t) existingThread = t;
				}
			}
		}

		if (existingThread) return { ...existingThread, ss2iFoundParent: true };

		const [newThread] = await tx
			.insert(threads)
			.values({
				ownerId,
				workspaceId,
				lastMessageDate: parsed.date ?? new Date(),
			})
			.returning();

		return { ...newThread, ss2iFoundParent: false };
	};

	return outerTx ? run(outerTx) : db.transaction(run);
}

function getFromAddress(parsed: ParsedMail) {
	const from = parsed.from?.value?.[0];
	if (!from?.address) return null;
	return {
		email: from.address.trim().toLowerCase(),
		name: (from.name || "").trim() || null,
	};
}


function isIcsAttachment(att: Attachment) {
	const ct = (att.contentType || "").toLowerCase();
	const name = (att.filename || "").toLowerCase();

	return (
		ct.startsWith("text/calendar") ||
		ct === "application/ics" ||
		name.endsWith(".ics")
	);
}

/**
 * Parse raw email, create thread, insert message + attachments.
 */
// ss2i : PostgreSQL refuse l'octet nul dans un texte comme dans un jsonb (erreur 22021,
// « invalid byte sequence for encoding UTF8: 0x00 »). Un seul message qui en contient, du
// spam le plus souvent, faisait echouer son insertion, et avec elle toute la synchronisation
// du compte ou la fenetre de rattrapage en cours. On retire ces octets avant d'inserer.
function stripNul<T>(value: T): T {
	if (typeof value === "string") return value.replace(/\u0000/g, "") as T;
	if (Array.isArray(value)) return value.map(stripNul) as T;
	if (
		value &&
		typeof value === "object" &&
		!(value instanceof Date) &&
		!Buffer.isBuffer(value)
	) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) out[k] = stripNul(v);
		return out as T;
	}
	return value;
}

/**
 * ss2i fils : choix du fil, insertion du message, regroupement des fils lies
 * (lib/thread-links.ts) et ligne mailbox_threads dans une transaction, sous le verrou du proprietaire. Un message deja
 * present (meme dossier, meme Message-ID) annule tout et renvoie null : plus de fil vide cree
 * pour rien.
 */
export async function storeMessageInThread(
	parsed: ParsedMail,
	decoratedParsed: Record<string, any>,
	opts: { ownerId: string; workspaceId: string },
): Promise<{ message: typeof messages.$inferSelect; threadId: string; merged: boolean } | null> {
	const { ownerId, workspaceId } = opts;
	try {
		return await db.transaction(async (tx) => {
			await lockOwnerThreads(tx, ownerId);
			const thread = await createOrInitializeThread({ ...parsed, ownerId, workspaceId }, tx);
			const messagePayload = stripNul(
				MessageInsertSchema.parse({ ...decoratedParsed, threadId: thread.id }),
			);
			const [inserted] = await tx
				.insert(messages)
				.values(messagePayload as MessageCreate)
				.onConflictDoNothing({
					target: [messages.mailboxId, messages.messageId],
				})
				.returning();
			if (!inserted) tx.rollback();
			const linked = await mergeLinkedThreads(tx, {
				ownerId,
				messageId: inserted.messageId,
				candidates: parentCandidates(parsed).candidates,
				threadId: thread.id,
				foundParent: thread.ss2iFoundParent,
			});
			// Ligne de liste ecrite sous le meme verrou : hors transaction, elle croisait une fusion
			// concurrente du meme fil (verrou mortel vu en test parallele).
			await upsertMailboxThreadItem(inserted.id, tx);
			return {
				message: { ...inserted, threadId: linked.threadId },
				threadId: linked.threadId,
				merged: linked.merged,
			};
		});
	} catch (err) {
		if (err instanceof TransactionRollbackError) return null;
		throw err;
	}
}

/**
 * ss2i : adresses des identites mail du proprietaire (kind email), en minuscules. Les identites de
 * domaine n'y figurent pas (voir own-message.ts).
 */
export async function ownerEmailAddresses(ownerId: string): Promise<string[]> {
	const rows = await db
		.select({ value: identities.value })
		.from(identities)
		.where(and(eq(identities.ownerId, ownerId), eq(identities.kind, "email")));
	return rows.map((r) => r.value.trim().toLowerCase());
}

export async function parseAndStoreEmail(
	rawEmail: string,
	opts: {
		ownerId: string;
		workspaceId: string;
		mailboxId: string;
		rawStorageKey: string;
		emlKey: string;
		metaData?: Record<string, any>;
		seen?: boolean;
		answered?: boolean;
		flagged?: boolean;
		mode?: "live" | "backfill";
	},
) {
	const { ownerId, workspaceId, mailboxId, rawStorageKey } = opts;
	const [workspace] = await db
		.select()
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
	if (workspace?.isStorageOverLimit) {
		return
	}

	const mode = opts.mode ?? "live";

	const parsed = await simpleParser(rawEmail);
	const headers = parsed.headers as Map<string, any>;

	const encoder = new TextEncoder();
	const emailBuffer = encoder.encode(rawEmail);
	const sizeBytes = emailBuffer.byteLength;

	await s3.send(new PutObjectCommand({
		Bucket: process.env.S3_BUCKET!,
		Key: opts.rawStorageKey,
		Body: emailBuffer,
		ContentType: "message/rfc822",
	}));

	const messageId =
		parsed.messageId || String(headers.get("message-id") || "").trim();

	if (!messageId) {
		console.warn(
			`[parseAndStoreEmail] Skipping message with no Message-ID (mailboxId=${mailboxId}, storageKey=${rawStorageKey})`,
		);
		return null;
	}

	// ss2i : la ligne `messages` recevait `created_at = now()` (defaut de la colonne), c'est-a-dire
	// l'heure d'ingestion, alors que l'affichage du lecteur, la date du fil (`threads.last_message_date`)
	// et le tri de la recherche se fondent sur `createdAt`. Un rattrapage de plusieurs annees de
	// courrier datait donc tout du jour meme. On pose la date interne IMAP (celle a laquelle le
	// serveur a recu le message, fiable), a defaut la date de l'en-tete, a defaut maintenant.
	// L'en-tete passe apres parce que mailparser remplace un en-tete Date absent ou malforme par
	// l'heure courante sans le signaler (vu sur des envois d'un rectorat, Received de mai 2025 et
	// Date « d'aujourd'hui ») ; une date d'en-tete a plus d'un jour dans le futur est ignoree.
	const internalDate = (opts.metaData as any)?.imap?.internalDate;
	const headerDate =
		parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) &&
		parsed.date.getTime() <= Date.now() + 86_400_000
			? parsed.date
			: null;
	const internal =
		internalDate && !Number.isNaN(new Date(internalDate).getTime())
			? new Date(internalDate)
			: null;
	const messageDate = internal ?? headerDate ?? new Date();

	const decoratedParsed = {
		...parsed,
		date: messageDate,
		createdAt: messageDate,
		mailboxId,
		workspaceId,
		ownerId,
		headersJson: Object.fromEntries(parsed.headers as Map<string, any>),
		hasAttachments: hasRealAttachments(parsed.attachments),
		rawStorageKey,
		references: Array.isArray(parsed.references)
			? parsed.references
			: parsed.references
				? [parsed.references]
				: null,
		seen: false,
		answered: false,
		flagged: false,
		draft: false,
		html: parsed.html || "",
		sizeBytes: sizeBytes,
		snippet: generateSnippet(parsed.text || parsed.html || ""),
	} as MessageCreate | ParsedMail;

	if (opts.metaData) {
		(decoratedParsed as any).metaData = opts.metaData;
	}

	if (typeof opts.seen === "boolean") {
		(decoratedParsed as any).seen = opts.seen;
	}
	if (typeof opts.answered === "boolean") {
		(decoratedParsed as any).answered = opts.answered;
	}
	if (typeof opts.flagged === "boolean") {
		(decoratedParsed as any).flagged = opts.flagged;
	}

	// ss2i : un message ecrit par le proprietaire (il s'est mis en copie, un alias dev@ le lui
	// renvoie) entre lu, ligne de liste comprise : seen est pose avant l'insertion, donc compte
	// dans mailbox_threads.unread_count par upsertMailboxThreadItem.
	const ownAddresses = await ownerEmailAddresses(ownerId);
	const own = isOwnMessage(getFromAddress(parsed)?.email, ownAddresses);
	const serverSeen = (decoratedParsed as any).seen === true;
	if (own) (decoratedParsed as any).seen = true;

	const placed = await storeMessageInThread(parsed, decoratedParsed, { ownerId, workspaceId });
	if (!placed) return null;
	const message = placed.message;
	// Le serveur IMAP a livre la copie sans \Seen : sans le drapeau, la synchro suivante (evenement
	// flags sur ce message, par exemple une reponse) la remettrait non lue. Meme file que
	// « marquer lu » de l'interface, limitee a ce message (les autres du fil ne sont pas touches).
	if (own && !serverSeen && opts.metaData?.imap?.uid) {
		try {
			const { smtpQueue } = await getRedis();
			await smtpQueue.add(
				"mail:set-flags",
				{ threadId: placed.threadId, mailboxId, op: "read", messageIds: [message.id] },
				{
					attempts: 3,
					backoff: { type: "exponential", delay: 1500 },
					removeOnComplete: true,
					removeOnFail: false,
				},
			);
		} catch (err: any) {
			console.error("[parseAndStoreEmail] own-message seen flag enqueue failed:", err?.message ?? err);
		}
	}
	// Archivage apres envoi (garde B) : la copie d'un envoi courrier revenue en Inbox est rangee.
	// Une erreur ici ne fait jamais echouer l'ingestion.
	if (own) {
		try {
			await rearchiveOwnCopy(
				{
					id: message.id,
					threadId: placed.threadId,
					mailboxId,
					messageId: message.messageId,
					to: message.to,
					cc: message.cc,
				},
				{ queues: await getRedis(), ownAddresses },
			);
		} catch (err: any) {
			console.error("[parseAndStoreEmail] sent-archive copy failed:", err?.message ?? err);
		}
	}
	const thread = { id: placed.threadId };
	if (placed.merged) {
		try {
			const { searchIngestQueue } = await getRedis();
			await searchIngestQueue.add(
				"refresh-thread",
				{ threadId: thread.id },
				{ jobId: `ss2i-refresh-thread-${thread.id}`, delay: 5_000, removeOnComplete: true, removeOnFail: true },
			);
		} catch (err: any) {
			console.error("[parseAndStoreEmail] refresh-thread enqueue failed:", err?.message ?? err);
		}
	}
	await db
		.update(workspaces)
		.set({
			storageBytesUsed: sql`${workspaces.storageBytesUsed} + ${sizeBytes}`,
		}).where(eq(workspaces.id, workspaceId));
	await ingestMailSubscriptionFromMessage({
		ownerId,
		workspaceId,
		parsed,
		headersJson: (decoratedParsed as any).headersJson,
	});

	const contactRes = await upsertWorkspaceSharedContactFromMessage({
		parsed,
		mailboxId,
		fallbackOwnerId: ownerId,
	});
	const contactId = contactRes?.contactIdForMessage ?? null;

	const msgDate = message.createdAt ?? new Date();
	const [t] = await db
		.select({ last: threads.lastMessageDate })
		.from(threads)
		.where(eq(threads.id, thread.id));

	if (!t?.last || new Date(t.last) < msgDate) {
		await db
			.update(threads)
			.set({ lastMessageDate: msgDate })
			.where(eq(threads.id, thread.id));
	}

	const seenIcsChecksums = new Set<string>();

	for (const attachment of parsed.attachments ?? []) {
		const bucket = process.env.S3_BUCKET!;
		const fileName = generateFileName(attachment);
		const objectPath = `private/${ownerId}/${message.id}/${fileName}`;

		await s3.send(
			new PutObjectCommand({
				Bucket: process.env.S3_BUCKET!,
				Key: objectPath,
				Body: attachment.content,
				ContentType:
					attachment.contentType || "application/octet-stream",
				CacheControl: "public, max-age=31536000",
			}),
		);

		const data = { path: objectPath };
		const error = data ? null : new Error("Failed to store attachment");
		if (error) throw error;

		const candidate: MessageAttachmentCreate = {
			ownerId,
			workspaceId,
			messageId: message.id,
			bucketId: bucket,
			path: data?.path,
			filenameOriginal: attachment.filename || null,
			contentType: attachment.contentType || "application/octet-stream",
			sizeBytes: Number(attachment.size ?? attachment.content?.length ?? 0),
			checksum: attachment.checksum || null,
			cid: attachment.cid || null,
			isInline:
				attachment.contentDisposition === "inline" || !!attachment.cid || false,
			disposition: attachment.contentDisposition || "attachment",
		} as MessageAttachmentCreate;

		const parsedRow = MessageAttachmentInsertSchema.parse(candidate);
		const [newAttachment] = await db
			.insert(messageAttachments)
			.values(parsedRow)
			.returning();

		if (mode === "live" && isIcsAttachment(attachment)) {
			const key =
				attachment.checksum || `${attachment.size}:${attachment.contentType}`;
			if (!seenIcsChecksums.has(key)) {
				seenIcsChecksums.add(key);
				icsBuffer.push({
					messageId: message.id,
					messageAttachmentId: newAttachment.id,
					mailboxId,
				});
				if (icsBuffer.length >= CALENDAR_BATCH_SIZE) {
					await flushBatches();
				} else {
					scheduleFlush();
				}
			}
		}
	}

	searchBuffer.push({
		messageId: message.id,
		contactId: String(contactId),
		ownerId,
	});
	if (searchBuffer.length >= SEARCH_BATCH_SIZE) {
		await flushBatches();
	} else {
		scheduleFlush();
	}

	if (mode === "live") {
		// ss2i clients : en mode backfill, la passe de rattrapage crm-link couvre l'identite.
		crmLinkBuffer.push({ threadId: thread.id, mailboxId });
		webhookBuffer.push({ message, rawEmail });
		rulesBuffer.push({ messageId: message.id });
		if ((webhookBuffer.length >= WEBHOOK_BATCH_SIZE) || (rulesBuffer.length >= RULES_BATCH_SIZE)) {
			await flushBatches();
		} else {
			scheduleFlush();
		}
	}

	return message;
}



async function ingestMailSubscriptionFromMessage(opts: {
	ownerId: string;
	workspaceId: string;
	parsed: ParsedMail;
	headersJson: Record<string, any>;
}) {
	// ss2i : extraction et cle dans @common (list-unsubscribe), partagees avec le rattrapage.
	// Une erreur ici ne doit jamais faire perdre le message deja insere.
	try {
		await upsertMailSubscription({
			ownerId: opts.ownerId,
			workspaceId: opts.workspaceId,
			headers: opts.headersJson,
			fromEmail: getFromAddress(opts.parsed)?.email ?? null,
		});
	} catch (err: any) {
		console.error("[parseAndStoreEmail] mail subscription upsert failed:", err?.message ?? err);
	}
}

// Archivage apres envoi (docs/plans/archive-apres-envoi.md, MT6) : preuve de bout en bout en base des deux
// moities de la promesse « un mail envoye est archive ; si quelqu'un repond, le fil sort de l'archive ».
// Aucun code de production : archiveAfterSend, rearchiveOwnCopy et moveMail reels, ingestion reelle
// (storeMessageInThread), file factice. 1 : une reponse d'un tiers recree la ligne Inbox du fil archive.
// 2 : sa propre copie revenue en Inbox est rangee avec le fil. 3 : la copie arrive avant le job d'envoi,
// un seul move range tout. 4 : une reponse arrivee entre la mise en file et l'execution retient le fil.
// Base de test : voir mcp-test-env.ts, ou dans le service node de compose.tools.yml :
//   scripts/test.sh worker apps/worker/test/sent-archive-flow.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, draftMessages, mailboxes, mailboxThreads, messages, threads } from "@db";
import { sentArchiveJobId, upsertMailboxThreadItem } from "@common";
import { and, eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { simpleParser } from "mailparser";
import { moveMail } from "../lib/imap/imap-move";
import { storeMessageInThread } from "../lib/message-payload-parser";
import { archiveAfterSend, rearchiveOwnCopy } from "../lib/sent-archive";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;

const ACCEPTED = new Date(Date.now() - 60_000);
const BEFORE = new Date(ACCEPTED.getTime() - 3_600_000);
const CLIENT = "client@example.org";
const LIST = "liste@example.org";

const addr = (address: string) => ({ value: [{ address, name: "" }], html: "", text: "" });

const rowOf = async (threadId: string, mailboxId: string) =>
	(await db.select().from(mailboxThreads).where(and(eq(mailboxThreads.threadId, threadId), eq(mailboxThreads.mailboxId, mailboxId))))[0];

const boxesOf = async (threadId: string) =>
	(await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.threadId, threadId))).map((r) => r.mailboxId);

type Call = { name: string; data: any; opts: any };

// File factice : enregistre chaque add ; smtpQueue rend un job dont waitUntilFinished est un no-op.
// `completed` : jobIds des jobs deja termines (getJob rend alors un job termine, comme BullMQ le garde).
function fakeQueues(completed: string[] = []) {
	const smtp: Call[] = [];
	const search: Call[] = [];
	return {
		smtp,
		search,
		queues: {
			smtpQueue: {
				add: async (name: string, data: any, opts?: any) => {
					smtp.push({ name, data, opts });
					return { waitUntilFinished: async () => undefined };
				},
				getJob: async (id: string) => (completed.includes(id) ? { isCompleted: async () => true } : undefined),
			},
			smtpEvents: {},
			searchIngestQueue: {
				add: async (name: string, data: any, opts?: any) => {
					search.push({ name, data, opts });
				},
			},
		},
	};
}

// Ingestion reelle (storeMessageInThread) d'un message dans l'Inbox : memes decorations que
// parseAndStoreEmail pour ce qui compte ici (lu pour un message du proprietaire, comme `own` du parser).
async function ingest(f: Fixture, o: { from: string; to: string; cc?: string; parent: string; messageId: string; seen: boolean }) {
	const raw = [
		`From: ${o.from}`,
		`To: ${o.to}`,
		...(o.cc ? [`Cc: ${o.cc}`] : []),
		`Subject: Re: fil`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: ${o.messageId}`,
		`In-Reply-To: ${o.parent}`,
		`References: ${o.parent}`,
		``,
		`corps`,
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
		seen: o.seen,
		html: "",
		snippet: parsed.text?.slice(0, 100) ?? null,
	};
	const placed = await storeMessageInThread(parsed, decorated, { ownerId: f.user.id, workspaceId: f.workspace.id });
	assert(!!placed, `ingestion de ${o.messageId}`);
	return placed!;
}

async function main() {
	const f = await createUserFixture("sent-archive-flow");
	const [archive] = await db
		.insert(mailboxes)
		.values({ ownerId: f.user.id, workspaceId: f.workspace.id, identityId: f.identity.id, kind: "archive", name: "Archive", slug: "archive", isDefault: true, metaData: {} })
		.returning();
	const own = [f.email];
	const on = async () => true;
	let seq = 0;
	const mid = (tag: string) => `<sent-archive-flow-${tag}-${++seq}-${Math.random().toString(36).slice(2)}@x>`;

	// Un envoi accepte : message du client (lu, anterieur) en Inbox, reponse du proprietaire dans Envoyes,
	// ligne du ledger ; puis archiveAfterSend (file factice) : le job mail:move est en file, pas execute.
	const sendReply = async () => {
		const threadId = (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: BEFORE }).returning())[0].id;
		const insertMsg = async (mailboxId: string, from: string, messageId: string, date: Date, seen: boolean) => {
			const [m] = await db
				.insert(messages)
				.values({
					ownerId: f.user.id, workspaceId: f.workspace.id, mailboxId, threadId, messageId, subject: "fil", text: "corps",
					from: addr(from), to: addr(from === CLIENT ? f.email : CLIENT), date, createdAt: date, seen, metaData: {},
				} as any)
				.returning();
			await upsertMailboxThreadItem(m.id);
			return m;
		};
		const clientMid = mid("client");
		const sentMid = mid("sent");
		const client = await insertMsg(f.inbox.id, CLIENT, clientMid, BEFORE, true);
		const sent = await insertMsg(f.sent.id, f.email, sentMid, ACCEPTED, true);
		const rendered = { threadId, identityId: f.identity.id, ownerId: f.user.id, workspaceId: f.workspace.id };
		const [led] = await db
			.insert(draftMessages)
			.values({
				ownerId: f.user.id, workspaceId: f.workspace.id, mailboxId: f.sent.id, identityId: f.identity.id, status: "sent", origin: "direct",
				messageId: sentMid, acceptedAt: ACCEPTED, payload: {}, rendered,
			} as any)
			.returning();
		const q = fakeQueues();
		const r = await archiveAfterSend(
			{ row: { id: led.id, acceptedAt: ACCEPTED, rendered }, messageRowId: sent.id },
			{ queues: q.queues, ownAddresses: async () => own, enabled: on },
		);
		assert(r === "queued" && q.smtp.length === 1 && q.smtp[0].name === "mail:move", `envoi : job d'archivage en file (${r})`);
		return { threadId, clientId: client.id, clientMid, sentMid, sentId: sent.id, ledgerId: led.id, job: q.smtp[0] };
	};

	// Sa propre copie revenue en Inbox puis rearchiveOwnCopy, appelee comme parseAndStoreEmail (champs du
	// message place, adresses du proprietaire) ; Cc d'une liste, donc pas adressee a l'identite de l'Inbox.
	// `sendDone` : le job d'archivage de l'envoi a deja ete execute par le worker.
	const returnCopy = async (s: Awaited<ReturnType<typeof sendReply>>, sendDone = false) => {
		const placed = await ingest(f, { from: `Moi <${f.email}>`, to: CLIENT, cc: LIST, parent: s.clientMid, messageId: s.sentMid, seen: true });
		const q = fakeQueues(sendDone ? [s.job.opts.jobId] : []);
		const message = placed.message;
		const r = await rearchiveOwnCopy(
			{ id: message.id, threadId: placed.threadId, mailboxId: f.inbox.id, messageId: message.messageId, to: message.to, cc: message.cc },
			{ queues: q.queues, ownAddresses: own, enabled: on },
		);
		return { placed, r, q };
	};

	console.log("# 1. reply archive apres envoi, puis reponse d'un tiers : le fil ressort en Inbox, non lu, meme fil");
	{
		const s = await sendReply();
		await moveMail(s.job.data, new Map());
		assert(!(await rowOf(s.threadId, f.inbox.id)) && !!(await rowOf(s.threadId, archive.id)), "apres le move : fil en Archive, plus de ligne Inbox");
		const placed = await ingest(f, { from: `Client <${CLIENT}>`, to: f.email, parent: s.sentMid, messageId: mid("reply"), seen: false });
		assert(placed.threadId === s.threadId, `la reponse rejoint le meme fil (${placed.threadId} / ${s.threadId})`);
		const inbox = await rowOf(s.threadId, f.inbox.id);
		assert(inbox?.messageCount === 1 && inbox.unreadCount === 1, `ligne Inbox recreee, 1 message, 1 non lu (${inbox?.messageCount}/${inbox?.unreadCount})`);
		const arch = await rowOf(s.threadId, archive.id);
		const [c] = await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, s.clientId));
		assert(!!arch && arch.messageCount === 1 && c.mailboxId === archive.id, `ligne Archive toujours la, avec l'ancien message (${arch?.messageCount})`);
		const [sentRow] = await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, s.sentId));
		assert(sentRow.mailboxId === f.sent.id, "la copie Envoyes reste dans Envoyes");
	}

	console.log("# 2. sa propre copie revenue en Inbox apres le move : rangee avec le fil");
	{
		const s = await sendReply();
		await moveMail(s.job.data, new Map());
		assert(!(await rowOf(s.threadId, f.inbox.id)), "apres le move : plus de ligne Inbox");
		const { placed, r, q } = await returnCopy(s, true);
		assert(placed.threadId === s.threadId, "la copie rejoint le meme fil");
		const back = await rowOf(s.threadId, f.inbox.id);
		assert(back?.messageCount === 1 && back.unreadCount === 0, `la copie est d'abord en Inbox, lue (${back?.messageCount}/${back?.unreadCount})`);
		assert(r === "queued" && q.smtp.length === 1, `garde B : job en file (${r})`);
		const j = q.smtp[0];
		assert(j.data.op === "archive" && j.data.sentArchive?.acceptedAt === ACCEPTED.toISOString() && j.opts.delay === 3000, `job archive de cause copy, delay 3000 (${JSON.stringify(j.opts)})`);
		assert(j.opts.jobId === sentArchiveJobId({ cause: "copy", ref: placed.message.id, mailboxId: f.inbox.id, threadId: s.threadId }), `jobId copy (${j.opts.jobId})`);
		assert(j.opts.jobId !== s.job.opts.jobId, "jobId distinct de celui de l'envoi");
		await moveMail(j.data, new Map());
		const boxes = await boxesOf(s.threadId);
		assert(!(await rowOf(s.threadId, f.inbox.id)) && !boxes.includes(f.inbox.id), "plus de ligne ni de message en Inbox");
		const arch = await rowOf(s.threadId, archive.id);
		const [cp] = await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, placed.message.id));
		assert(cp.mailboxId === archive.id && arch?.messageCount === 2, `copie dans Archive, ligne de 2 messages (${arch?.messageCount})`);
	}

	console.log("# 3. la copie arrive avant le job d'envoi : un seul move range tout, le second job ne fait rien");
	{
		const s = await sendReply();
		const { r, q } = await returnCopy(s);
		assert(r === "queued" && q.smtp.length === 1, `copie avant le move : job copy en file (${r})`);
		assert((await rowOf(s.threadId, f.inbox.id))?.messageCount === 2, "avant les moves : client et copie en Inbox");
		await moveMail(s.job.data, new Map());
		const boxes = await boxesOf(s.threadId);
		const inbox = boxes.filter((b) => b === f.inbox.id).length;
		const arch = await rowOf(s.threadId, archive.id);
		assert(inbox === 0 && !(await rowOf(s.threadId, f.inbox.id)) && arch?.messageCount === 2, `un seul move : tout en Archive, copie comprise (${inbox} en Inbox, ${arch?.messageCount} en Archive)`);
		let err: unknown = null;
		try {
			await moveMail(q.smtp[0].data, new Map());
		} catch (e) {
			err = e;
		}
		// Hors Envoyes (la copie d'envoi y reste) : client et copie en Archive, une ligne Archive, aucune Inbox.
		const after = (await boxesOf(s.threadId)).filter((b) => b !== f.sent.id);
		const arch2 = await rowOf(s.threadId, archive.id);
		const lines = (await db.select().from(mailboxThreads).where(eq(mailboxThreads.threadId, s.threadId))).map((r) => r.mailboxId).filter((b) => b !== f.sent.id);
		assert(!err, `second job (copy) sans exception (${err})`);
		assert(after.length === 2 && after.every((b) => b === archive.id) && arch2?.messageCount === 2 && lines.length === 1 && lines[0] === archive.id, `second job : rien deplace, une seule ligne Archive (${after.length} messages, ${lines.length} ligne(s))`);
	}

	console.log("# 4. reponse d'un tiers ingeree entre la mise en file et l'execution : rien ne part");
	{
		const s = await sendReply();
		const placed = await ingest(f, { from: `Client <${CLIENT}>`, to: f.email, parent: s.sentMid, messageId: mid("late"), seen: false });
		assert(placed.threadId === s.threadId, "la reponse rejoint le fil");
		await moveMail(s.job.data, new Map());
		const inbox = await rowOf(s.threadId, f.inbox.id);
		const boxes = await boxesOf(s.threadId);
		assert(
			inbox?.messageCount === 2 && inbox.unreadCount === 1 && !(await rowOf(s.threadId, archive.id)) && !boxes.includes(archive.id),
			`rien ne part : reponse non lue en Inbox, aucune ligne Archive (${inbox?.messageCount}/${inbox?.unreadCount})`,
		);

		// Meme chose si la reponse est deja ouverte (lue sur un autre client) : elle est datee apres l'envoi.
		const t = await sendReply();
		await ingest(f, { from: `Client <${CLIENT}>`, to: f.email, parent: t.sentMid, messageId: mid("late-read"), seen: true });
		await moveMail(t.job.data, new Map());
		const inbox2 = await rowOf(t.threadId, f.inbox.id);
		assert(inbox2?.messageCount === 2 && inbox2.unreadCount === 0 && !(await rowOf(t.threadId, archive.id)), `reponse lue mais arrivee apres l'envoi : le fil reste (${inbox2?.messageCount})`);
	}

	// F1, defaut 3 : le fil a ete range par le move de l'envoi, puis remis a la main en Inbox ; la copie
	// tardive d'une liste ne le range pas une seconde fois. Le meme envoi sans retour a la main (la copie
	// arrive seule en Inbox, test 2) ou avant le move (test 3) est rangee comme avant.
	console.log("# 5. fil remis a la main en Inbox apres le move de l'envoi, puis copie tardive : le fil reste");
	{
		const s = await sendReply();
		await moveMail(s.job.data, new Map());
		assert(!(await rowOf(s.threadId, f.inbox.id)), "apres le move de l'envoi : plus de ligne Inbox");
		await moveMail({ threadId: s.threadId, threadIds: [s.threadId], mailboxId: archive.id, op: "move", toMailboxId: f.inbox.id, moveImap: false }, new Map());
		assert((await rowOf(s.threadId, f.inbox.id))?.messageCount === 1, "remis a la main en Inbox");
		const { r, q } = await returnCopy(s, true);
		assert(r === "skipped" && q.smtp.length === 0, `copie tardive : rien en file (${r}, ${q.smtp.length})`);
		assert((await rowOf(s.threadId, f.inbox.id))?.messageCount === 2 && !(await rowOf(s.threadId, archive.id)), "le fil reste en Inbox avec la copie");

		// Meme restauration, mais le job d'envoi n'a pas encore tourne (rien de passe) : comme avant.
		const t = await sendReply();
		const late = await returnCopy(t);
		assert(late.r === "queued" && late.q.smtp.length === 1, `job d'envoi pas passe : copie rangee comme avant (${late.r})`);
	}

	console.log("# message-payload-parser.ts : la garde B est appelee pour un message du proprietaire, sans faire echouer l'ingestion");
	{
		const src = readFileSync(new URL("../lib/message-payload-parser.ts", import.meta.url), "utf8");
		const flags = src.indexOf('"mail:set-flags"');
		const guard = src.indexOf("await rearchiveOwnCopy(");
		const refresh = src.indexOf('"refresh-thread"', guard);
		assert(flags > 0 && guard > flags && refresh > guard, `ordre : set-flags, rearchiveOwnCopy, refresh-thread (${flags}, ${guard}, ${refresh})`);
		const block = src.slice(src.lastIndexOf("if (own) {", guard), refresh);
		assert(/try \{\s*await rearchiveOwnCopy\(/.test(block) && /catch \(err: any\)/.test(block), "appel sous if (own) dans un try/catch");
		assert(/id: message\.id,\s*threadId: placed\.threadId,\s*mailboxId,\s*messageId: message\.messageId,\s*to: message\.to,\s*cc: message\.cc,/.test(block), "memes champs du message place que ceux du test");
		assert(/\{ queues: await getRedis\(\), ownAddresses \}/.test(block), "adresses du proprietaire deja lues, file de getRedis");
		assert(src.includes("const ownAddresses = await ownerEmailAddresses(ownerId);"), "ownAddresses lues une fois");
	}
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => process.exit());

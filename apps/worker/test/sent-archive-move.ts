// Archivage apres envoi (docs/plans/archive-apres-envoi.md, MT2) : moveMail lit sentArchive. Au debut :
// op archive depuis l'Inbox seulement, messageIds et expiresAt ignores, garde A (sentArchiveBlockedThreads)
// sur les messages lus du fil, adresses de toutes les identites mail du proprietaire. Dans la
// transaction : ce qui bouge doit etre exactement ce qui a ete controle, et plus aucun message du fil
// dans l'Inbox a la fin ; sinon rollback et rejeu depuis le debut (garde A reevaluee). Un second job
// sur un fil deja parti ne supprime rien. Base de test : voir mcp-test-env.ts, ou dans le service
// node de compose.tools.yml :
//   scripts/test.sh worker apps/worker/test/sent-archive-move.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, identities, mailboxes, mailboxThreads, messages, threads } from "@db";
import { upsertMailboxThreadItem } from "@common";
import { and, eq } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { moveMail, moveMailTestHooks } from "../lib/imap/imap-move";
import { storeMessageInThread } from "../lib/message-payload-parser";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;

const ACCEPTED = new Date(Date.now() - 60_000);
const BEFORE = new Date(ACCEPTED.getTime() - 3_600_000);
const AFTER = new Date(ACCEPTED.getTime() + 10_000);
const CLIENT = "client@example.org";

async function folderOf(f: Fixture, kind: "archive" | "custom" | "trash", name: string) {
	const [row] = await db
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
		.returning();
	return row;
}

const addr = (address: string) => ({ value: [{ address, name: "" }], html: "", text: "" });

// Un message dans `mailboxId` (nouveau fil, ou fil `thread`), expediteur, lu et date explicites ;
// ligne de fil du dossier recalculee.
async function msgIn(
	f: Fixture,
	mailboxId: string,
	o: { from: string; seen: boolean; date: Date; thread?: string },
): Promise<{ threadId: string; id: string; mid: string }> {
	const threadId =
		o.thread ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: o.date }).returning())[0].id;
	const mid = `<sent-archive-move-${Math.random().toString(36).slice(2)}@x>`;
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

// Ingestion reelle (storeMessageInThread) d'une reponse au message `parent`, dans l'Inbox.
async function ingestReply(f: Fixture, o: { from: string; to: string; parent: string; seen: boolean }) {
	const id = `<sent-archive-move-in-${Math.random().toString(36).slice(2)}@x>`;
	const r = [
		`From: ${o.from}`,
		`To: ${o.to}`,
		`Subject: Re: fil`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: ${id}`,
		`In-Reply-To: ${o.parent}`,
		`References: ${o.parent}`,
		``,
		`reponse`,
	].join("\r\n");
	const parsed = await simpleParser(r);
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
	return storeMessageInThread(parsed, decorated, { ownerId: f.user.id, workspaceId: f.workspace.id });
}

const rowOf = async (threadId: string, mailboxId: string) =>
	(await db.select().from(mailboxThreads).where(and(eq(mailboxThreads.threadId, threadId), eq(mailboxThreads.mailboxId, mailboxId))))[0];

const boxesOf = async (threadId: string) =>
	(await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.threadId, threadId))).map((r) => r.mailboxId);

const job = (threadIds: string[], mailboxId: string, acceptedAt: string | null = ACCEPTED.toISOString()) => ({
	threadId: threadIds[0],
	threadIds,
	mailboxId,
	op: "archive" as const,
	moveImap: false,
	sentArchive: { acceptedAt },
});

// Hook a un seul coup (le rejeu rappelle beforeTx).
const once = (fn: () => Promise<void>) => {
	moveMailTestHooks.beforeTx = async () => {
		moveMailTestHooks.beforeTx = null;
		await fn();
	};
};

const run = async (p: Promise<unknown>) => {
	try {
		await p;
		return null;
	} catch (err) {
		return err;
	} finally {
		moveMailTestHooks.beforeTx = null;
	}
};

async function main() {
	const f = await createUserFixture("sent-archive-move");
	const archive = await folderOf(f, "archive", "Archive");
	const trash = await folderOf(f, "trash", "Deleted Items");
	const custom = await folderOf(f, "custom", "Projets");

	// Fil range : n messages en Archive, ligne Archive de n messages, plus de ligne Inbox, sans echeance.
	const archived = async (t: string, n: number) => {
		const b = await boxesOf(t);
		const r = await rowOf(t, archive.id);
		return b.length === n && b.every((x) => x === archive.id) && r?.messageCount === n && r.expiresAt === null && !(await rowOf(t, f.inbox.id));
	};
	// Fil reste : n messages dans `box`, ligne de n messages dans `box`, aucune ligne Archive.
	const stays = async (t: string, n: number, box = f.inbox.id) => {
		const b = await boxesOf(t);
		const r = await rowOf(t, box);
		return b.length === n && b.every((x) => x === box) && r?.messageCount === n && !(await rowOf(t, archive.id));
	};
	const describe = async (t: string) =>
		JSON.stringify({ boxes: (await boxesOf(t)).map((b) => (b === archive.id ? "archive" : b === f.inbox.id ? "inbox" : b)), rows: (await db.select().from(mailboxThreads).where(eq(mailboxThreads.threadId, t))).map((r) => `${r.mailboxSlug}:${r.messageCount}`) });

	console.log("# source non Inbox ou op autre qu'archive : rien ne bouge");
	{
		const t = await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: BEFORE });
		await moveMail({ ...job([t.threadId], f.inbox.id), op: "trash" }, new Map());
		assert((await stays(t.threadId, 1)) && !(await rowOf(t.threadId, trash.id)), `op trash marque : rien ne bouge ${await describe(t.threadId)}`);
		const c = await msgIn(f, custom.id, { from: f.email, seen: true, date: BEFORE });
		await moveMail(job([c.threadId], custom.id), new Map());
		assert(await stays(c.threadId, 1, custom.id), `source Projets : rien ne bouge ${await describe(c.threadId)}`);
		const s = await msgIn(f, f.sent.id, { from: f.email, seen: true, date: BEFORE });
		await moveMail(job([s.threadId], f.sent.id), new Map());
		assert(await stays(s.threadId, 1, f.sent.id), `source Envoyes : rien ne bouge ${await describe(s.threadId)}`);
	}

	console.log("# garde A : tiers non lu, tiers lu apres l'envoi -> le fil reste");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: false, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		await moveMail(job([t.threadId], f.inbox.id), new Map());
		const r = await rowOf(t.threadId, f.inbox.id);
		assert((await stays(t.threadId, 2)) && r?.unreadCount === 1, `tiers non lu : messages et ligne Inbox intacts ${await describe(t.threadId)}`);

		const a = await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: AFTER, thread: a.threadId });
		await moveMail(job([a.threadId], f.inbox.id), new Map());
		assert(await stays(a.threadId, 2), `tiers lu, date apres acceptedAt : le fil reste ${await describe(a.threadId)}`);
	}

	console.log("# fil autorise : en Archive en entier, sans echeance (messageIds et expiresAt ignores)");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
		await moveMail({ ...job([t.threadId], f.inbox.id), messageIds: [t.id], expiresAt }, new Map());
		assert(await archived(t.threadId, 2), `tiers lu avant l'envoi : fil entier en Archive, expires_at nul ${await describe(t.threadId)}`);

		const n = await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: AFTER, thread: n.threadId });
		await moveMail(job([n.threadId], f.inbox.id, null), new Map());
		assert(await archived(n.threadId, 2), `acceptedAt nul, tiers lu : en Archive (bras « non lu » seul) ${await describe(n.threadId)}`);

		// Adresses de toutes les identites mail du proprietaire, pas seulement celle de l'Inbox.
		const alias = `alias-${Date.now()}@test.invalid`;
		await db.insert(identities).values({ ownerId: f.user.id, workspaceId: f.workspace.id, kind: "email", value: alias, status: "verified" });
		const o = await msgIn(f, f.inbox.id, { from: alias, seen: false, date: AFTER });
		await moveMail(job([o.threadId], f.inbox.id), new Map());
		assert(await archived(o.threadId, 1), `message non lu d'une autre identite du proprietaire : pas un tiers, en Archive ${await describe(o.threadId)}`);
	}

	console.log("# deux fils dont un bloque : seul l'autre part");
	{
		const b = await msgIn(f, f.inbox.id, { from: CLIENT, seen: false, date: BEFORE });
		const g = await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED });
		await moveMail(job([b.threadId, g.threadId], f.inbox.id), new Map());
		assert(await stays(b.threadId, 1), `fil bloque : reste ${await describe(b.threadId)}`);
		assert(await archived(g.threadId, 1), `autre fil : en Archive ${await describe(g.threadId)}`);
	}

	console.log("# reponse d'un tiers ingeree entre la lecture et la transaction : rien ne bouge, sans exception");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		let placed: string | null = null;
		once(async () => {
			placed = (await ingestReply(f, { from: `Client <${CLIENT}>`, to: f.email, parent: t.mid, seen: false }))?.threadId ?? null;
		});
		const err = await run(moveMail(job([t.threadId], f.inbox.id), new Map()));
		assert(placed === t.threadId, `reponse ingeree dans le fil teste (${placed})`);
		const r = await rowOf(t.threadId, f.inbox.id);
		assert(!err, `aucune exception (${err})`);
		assert((await stays(t.threadId, 3)) && r?.unreadCount === 1, `reponse du tiers : fil en Inbox, reponse comptee ${await describe(t.threadId)}`);
	}

	console.log("# reponse d'un tiers validee entre l'update des messages et celui des lignes de fil : rejeu, fil en Inbox");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		let placed: string | null = null;
		moveMailTestHooks.afterMessages = async () => {
			moveMailTestHooks.afterMessages = null;
			placed = (await ingestReply(f, { from: `Client <${CLIENT}>`, to: f.email, parent: t.mid, seen: false }))?.threadId ?? null;
		};
		const err = await run(moveMail(job([t.threadId], f.inbox.id), new Map()));
		moveMailTestHooks.afterMessages = null;
		const r = await rowOf(t.threadId, f.inbox.id);
		assert(placed === t.threadId && !err, `reponse validee pendant la transaction, aucune exception (${placed}, ${err})`);
		assert((await stays(t.threadId, 3)) && r?.unreadCount === 1, `fil en Inbox avec la reponse, jamais une reponse sans ligne de liste ${await describe(t.threadId)}`);
	}

	console.log("# copie du proprietaire ingeree entre la lecture et la transaction : rejeu, fil entier en Archive");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		let placed: string | null = null;
		once(async () => {
			placed = (await ingestReply(f, { from: `Moi <${f.email}>`, to: `Liste <liste@example.org>`, parent: t.mid, seen: false }))?.threadId ?? null;
		});
		const err = await run(moveMail(job([t.threadId], f.inbox.id), new Map()));
		assert(placed === t.threadId && !err, `copie ingeree dans le fil, aucune exception (${placed}, ${err})`);
		assert(await archived(t.threadId, 3), `copie du proprietaire : fil entier en Archive, copie comprise ${await describe(t.threadId)}`);
	}

	console.log("# meme job deja passe entre la lecture et la transaction : rien supprime, sans exception");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		const first: { err: unknown } = { err: null };
		once(async () => {
			first.err = await run(moveMail(job([t.threadId], f.inbox.id), new Map()));
		});
		const err = await run(moveMail(job([t.threadId], f.inbox.id), new Map()));
		assert(!first.err && !err, `aucune exception (${first.err}, ${err})`);
		assert(await archived(t.threadId, 2), `fil en Archive une fois, ses 2 messages presents ${await describe(t.threadId)}`);
	}

	console.log("# deux moveMail du meme job en parallele : etat coherent, sans exception");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: true, date: BEFORE });
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: ACCEPTED, thread: t.threadId });
		const errs = await Promise.all([run(moveMail(job([t.threadId], f.inbox.id), new Map())), run(moveMail(job([t.threadId], f.inbox.id), new Map()))]);
		assert(errs.every((e) => !e), `aucune exception (${errs})`);
		const rows = await db.select().from(mailboxThreads).where(eq(mailboxThreads.threadId, t.threadId));
		assert((await archived(t.threadId, 2)) && rows.length === 1, `une ligne Archive, aucune ligne ni message en Inbox ${await describe(t.threadId)}`);
	}

	console.log("# job sans sentArchive : comportement inchange (pas de garde A)");
	{
		const t = await msgIn(f, f.inbox.id, { from: CLIENT, seen: false, date: AFTER });
		const { sentArchive: _, ...plain } = job([t.threadId], f.inbox.id);
		await moveMail(plain, new Map());
		const b = await boxesOf(t.threadId);
		assert(b.length === 1 && b[0] === archive.id && !!(await rowOf(t.threadId, archive.id)) && !(await rowOf(t.threadId, f.inbox.id)), `archivage ordinaire d'un fil non lu : en Archive ${await describe(t.threadId)}`);
	}
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => process.exit());

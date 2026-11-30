// Relance sans reponse (docs/plans/archive-apres-envoi.md, MT20) : moveMail lit `followUp`. Job marque :
// op move d'un dossier archive vers l'Inbox de la meme identite seulement ; au debut, seuls les fils dont
// la relance est encore due (dueFollowUps) et sans reponse (answeredFollowUps) partent ; relance relue
// sous verrou en premiere instruction de la transaction (changee -> rollback et rejeu) ; apres le move,
// reponses relues : relance close avec le motif, sinon `fired`, dernier message non lu, ligne Inbox en
// tete (unsnoozed_at) avec la mention (no_reply_since). MOVE IMAP refuse : relance remise pending.
// Tout move manuel de fils entiers depuis l'Archive clot la relance (`moved`). Base de test : voir
// mcp-test-env.ts, ou dans le service node de compose.tools.yml :
//   scripts/test.sh worker apps/worker/test/follow-up-move.ts
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, identities, mailboxes, mailboxSync, mailboxThreads, messages, threads } from "@db";
import { upsertMailboxThreadItem } from "@common";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { armFollowUp } from "../lib/follow-up";
import { moveMail, moveMailTestHooks } from "../lib/imap/imap-move";
import { storeMessageInThread } from "../lib/message-payload-parser";

type Fixture = Awaited<ReturnType<typeof createUserFixture>>;

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));
const addr = (address: string) => ({ value: [{ address, name: "" }], html: "", text: "" });

const SENT = new Date(Date.now() - 4 * 86_400_000);
const BEFORE = new Date(SENT.getTime() - 86_400_000);
const PAST = new Date(Date.now() - 3_600_000);
// Bien apres le NOW de follow-up-tick.ts (2026-12-10), dont le tick tourne sur toute la base.
const FUTURE = new Date("2030-01-07T06:00:00Z");
const CLIENT = "client@example.org";

// Faux serveur IMAP minimal (sous-ensemble du FakeStalwart de move-imap.ts) : SEARCH vide, MOVE qui
// renumerote a l'arrivee, ou refuse (false sans erreur).
type Folder = { uidNext: number; msgs: Map<number, string | null> };
class FakeImap {
	authenticated = true;
	usable = true;
	refuseMove = false;
	// Si pose : seuls ces UID sont deplaces, les autres restent dans la source (MOVE partiel, sans erreur).
	moveOnly: Set<number> | null = null;
	selected = "";
	folders = new Map<string, Folder>();
	capabilities = new Map<string, boolean>();
	constructor(init: Record<string, { uidNext: number; msgs: Array<[number, string | null]> }>) {
		for (const [p, f] of Object.entries(init)) this.folders.set(p, { uidNext: f.uidNext, msgs: new Map(f.msgs) });
	}
	get mailbox() {
		const f = this.folders.get(this.selected);
		return f ? { path: this.selected, exists: f.msgs.size, uidNext: f.uidNext } : false;
	}
	async getMailboxLock(path: string) {
		if (!this.folders.has(path)) throw new Error(`no folder ${path}`);
		this.selected = path;
		return { path, release() {} };
	}
	async mailboxOpen(path: string) {
		this.selected = path;
		return this.mailbox;
	}
	async status(path: string) {
		return { path, uidNext: this.folders.get(path)!.uidNext };
	}
	async search() {
		return [];
	}
	async *fetch(range: string | { uid: string }) {
		const f = this.folders.get(this.selected)!;
		const all = [...f.msgs.keys()].sort((a, b) => a - b);
		const r = typeof range === "string" ? range : range.uid;
		let pick: number[];
		if (r.endsWith(":*")) {
			const a = Number(r.split(":")[0]);
			pick = all.filter((u) => u >= a);
			if (!pick.length && all.length) pick = [all[all.length - 1]];
		} else {
			pick = r.split(",").map(Number).filter((u) => f.msgs.has(u));
		}
		for (const uid of pick) {
			const mid = f.msgs.get(uid);
			yield { uid, envelope: { messageId: mid ?? undefined }, flags: new Set<string>(["\\Seen"]) };
		}
	}
	async messageMove(uids: number[], dest: string) {
		if (this.refuseMove) return false;
		const s = this.folders.get(this.selected)!;
		const d = this.folders.get(dest)!;
		const uidMap = new Map<number, number>();
		for (const u of [...uids].sort((a, b) => a - b)) {
			if (!s.msgs.has(u) || (this.moveOnly && !this.moveOnly.has(u))) continue;
			const nu = d.uidNext++;
			d.msgs.set(nu, s.msgs.get(u)!);
			s.msgs.delete(u);
			uidMap.set(u, nu);
		}
		return { path: this.selected, destination: dest, uidMap };
	}
}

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

// Un message dans `mailboxId` (nouveau fil, ou fil `thread`) ; uid : message present sur le serveur
// IMAP dans le dossier `path`.
async function msgIn(
	f: Fixture,
	mailboxId: string,
	o: { from: string; seen: boolean; date: Date; thread?: string; uid?: number; path?: string; mid?: string },
): Promise<{ threadId: string; id: string; mid: string }> {
	const threadId =
		o.thread ?? (await db.insert(threads).values({ ownerId: f.user.id, workspaceId: f.workspace.id, lastMessageDate: o.date }).returning())[0].id;
	const mid = o.mid ?? `<follow-up-move-${Math.random().toString(36).slice(2)}@x>`;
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
			metaData: o.uid ? { imap: { uid: o.uid, mailboxPath: o.path ?? "Archive" } } : {},
		} as any)
		.returning();
	await upsertMailboxThreadItem(m.id);
	return { threadId, id: m.id, mid };
}

// Un fil range dans `archiveId` : message lu d'un tiers, puis mon envoi (lu) ; et sa relance pending.
async function armed(f: Fixture, archiveId: string, dueAt: Date, o: { uids?: [number, number]; path?: string } = {}) {
	const first = await msgIn(f, archiveId, { from: CLIENT, seen: true, date: BEFORE, uid: o.uids?.[0], path: o.path });
	const sent = await msgIn(f, archiveId, { from: f.email, seen: true, date: SENT, thread: first.threadId, uid: o.uids?.[1], path: o.path });
	const id = await armFollowUp(db, {
		ownerId: f.user.id,
		identityId: f.identity.id,
		threadId: first.threadId,
		sentMessageId: sent.mid,
		sentAt: SENT,
		dueAt,
		dueSource: "default",
		reason: "reponse attendue",
	});
	assert(!!id, "relance posee");
	return { threadId: first.threadId, firstId: first.id, sentId: sent.id, firstMid: first.mid, sentMid: sent.mid, id: id! };
}

// Ingestion reelle (storeMessageInThread) d'une reponse au message `parent`, dans l'Inbox.
async function ingestReply(f: Fixture, o: { from: string; to: string; parent: string; seen: boolean }) {
	const id = `<follow-up-move-in-${Math.random().toString(36).slice(2)}@x>`;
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

const rowsOfThread = (threadId: string) => db.select().from(mailboxThreads).where(eq(mailboxThreads.threadId, threadId));

const boxesOf = async (threadId: string) =>
	(await db.select({ mailboxId: messages.mailboxId }).from(messages).where(eq(messages.threadId, threadId))).map((r) => r.mailboxId);

const fuOf = async (id: string) =>
	rows(await db.execute(sql`select state, closed_reason, closed_at from thread_followups where id = ${id}::uuid`))[0] as {
		state: string;
		closed_reason: string | null;
		closed_at: Date | null;
	};

const seenOf = async (id: string) => (await db.select({ seen: messages.seen }).from(messages).where(eq(messages.id, id)))[0]?.seen;

const job = (threadIds: string[], mailboxId: string, toMailboxId: string, extra: Record<string, unknown> = {}) => ({
	threadId: threadIds[0],
	threadIds,
	mailboxId,
	op: "move" as "move" | "trash" | "archive",
	toMailboxId,
	moveImap: false,
	followUp: true,
	...extra,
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
		moveMailTestHooks.afterMessages = null;
	}
};

async function main() {
	const f = await createUserFixture("fu-move");
	const archive = await folderOf(f, "archive", "Archive");
	const custom = await folderOf(f, "custom", "Projets");
	await folderOf(f, "trash", "Deleted Items");

	const describe = async (t: string) =>
		JSON.stringify({
			boxes: (await boxesOf(t)).map((b) => (b === archive.id ? "archive" : b === f.inbox.id ? "inbox" : b === custom.id ? "projets" : b)),
			rows: (await rowsOfThread(t)).map((r) => `${r.mailboxSlug}:${r.messageCount}:${r.unreadCount}:${r.noReplySince ? "mention" : "-"}`),
		});
	// Fil reste en Archive : ses 2 messages, sa ligne, aucune ligne Inbox, aucune mention.
	const inArchive = async (t: string, n = 2) => {
		const b = await boxesOf(t);
		const r = await rowOf(t, archive.id);
		return b.length === n && b.every((x) => x === archive.id) && r?.messageCount === n && !(await rowOf(t, f.inbox.id)) && !r.noReplySince;
	};
	// Fil revenu : tous ses messages en Inbox, plus de ligne Archive, mention = sent_at, en tete, non lu.
	const back = async (t: string, n = 2) => {
		const b = await boxesOf(t);
		const r = await rowOf(t, f.inbox.id);
		return (
			b.length === n &&
			b.every((x) => x === f.inbox.id) &&
			!(await rowOf(t, archive.id)) &&
			r?.messageCount === n &&
			r.noReplySince?.getTime() === SENT.getTime() &&
			!!r.unsnoozedAt &&
			r.unreadCount >= 1
		);
	};

	console.log("# job marque hors perimetre : rien ne bouge");
	const t = await armed(f, archive.id, PAST);
	{
		await moveMail(job([t.threadId], archive.id, f.inbox.id, { op: "trash" }), new Map());
		assert(await inArchive(t.threadId), `op trash marque : rien ne bouge ${await describe(t.threadId)}`);
		await moveMail(job([t.threadId], archive.id, custom.id), new Map());
		assert(await inArchive(t.threadId), `destination Projets : rien ne bouge ${await describe(t.threadId)}`);
		const [id2] = await db
			.insert(identities)
			.values({ ownerId: f.user.id, workspaceId: f.workspace.id, kind: "email", value: `fu-move-autre-${Date.now()}@test.invalid`, status: "verified" })
			.returning();
		const [inbox2] = await db
			.insert(mailboxes)
			.values({ ownerId: f.user.id, workspaceId: f.workspace.id, identityId: id2.id, kind: "inbox", name: "Inbox2", slug: "inbox", isDefault: true, metaData: {} })
			.returning();
		await moveMail(job([t.threadId], archive.id, inbox2.id), new Map());
		assert(await inArchive(t.threadId), `Inbox d'une autre identite : rien ne bouge ${await describe(t.threadId)}`);
		const c = await msgIn(f, custom.id, { from: f.email, seen: true, date: SENT });
		await moveMail(job([c.threadId], custom.id, f.inbox.id), new Map());
		const cb = await boxesOf(c.threadId);
		assert(cb.length === 1 && cb[0] === custom.id && !(await rowOf(c.threadId, f.inbox.id)), "source Projets : rien ne bouge");
		assert((await fuOf(t.id)).state === "pending", "relance intacte");
	}

	console.log("# relance due : le fil revient en tete de l'Inbox, non lu, avec la mention");
	{
		await moveMail(job([t.threadId], archive.id, f.inbox.id), new Map());
		assert(await back(t.threadId), `messages et ligne en Inbox, plus de ligne Archive, mention, unsnoozed_at, non lu ${await describe(t.threadId)}`);
		const s = await fuOf(t.id);
		assert(s.state === "fired" && !!s.closed_at && s.closed_reason === null, `relance fired, closed_at pose (${JSON.stringify(s)})`);
		assert((await seenOf(t.sentId)) === false && (await seenOf(t.firstId)) === true, "dernier message du fil non lu, les autres intacts");
		assert((await rowOf(t.threadId, f.inbox.id))?.unreadCount === 1, "unread_count = 1");
	}

	console.log("# apres le retour : reponse d'un tiers ingeree dans l'Inbox -> mention effacee");
	{
		const placed = await ingestReply(f, { from: `Client <${CLIENT}>`, to: f.email, parent: t.sentMid, seen: false });
		const r = await rowOf(t.threadId, f.inbox.id);
		assert(placed?.threadId === t.threadId && r?.messageCount === 3 && r.noReplySince === null, `reponse : no_reply_since nul ${await describe(t.threadId)}`);
	}

	console.log("# echeance future, ou ligne Inbox deja la : rien ne bouge");
	{
		const n = await armed(f, archive.id, FUTURE);
		await moveMail(job([n.threadId], archive.id, f.inbox.id), new Map());
		assert((await inArchive(n.threadId)) && (await fuOf(n.id)).state === "pending", `echeance future : rien ne bouge ${await describe(n.threadId)}`);

		const i = await armed(f, archive.id, PAST);
		await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: SENT, thread: i.threadId });
		await moveMail(job([i.threadId], archive.id, f.inbox.id), new Map());
		const b = await boxesOf(i.threadId);
		assert(
			b.filter((x) => x === archive.id).length === 2 && (await rowOf(i.threadId, archive.id))?.messageCount === 2 && (await rowOf(i.threadId, f.inbox.id))?.noReplySince === null,
			`ligne Inbox deja la : rien ne bouge ${await describe(i.threadId)}`,
		);
		assert((await fuOf(i.id)).state !== "fired", "ligne Inbox deja la : relance non fired");
	}

	console.log("# deux fils dont un non du : seul l'autre revient");
	{
		const a = await armed(f, archive.id, PAST);
		const b = await armed(f, archive.id, FUTURE);
		await moveMail(job([a.threadId, b.threadId], archive.id, f.inbox.id), new Map());
		assert((await back(a.threadId)) && (await fuOf(a.id)).state === "fired", `fil du : revenu ${await describe(a.threadId)}`);
		assert((await inArchive(b.threadId)) && (await fuOf(b.id)).state === "pending", `fil non du : reste ${await describe(b.threadId)}`);
	}

	console.log("# reponse d'un tiers ingeree entre la lecture et la transaction : aucune mention, relance non fired, sans exception");
	{
		const r = await armed(f, archive.id, PAST);
		let placed: string | null = null;
		once(async () => {
			placed = (await ingestReply(f, { from: `Client <${CLIENT}>`, to: f.email, parent: r.sentMid, seen: false }))?.threadId ?? null;
		});
		const err = await run(moveMail(job([r.threadId], archive.id, f.inbox.id), new Map()));
		assert(placed === r.threadId && !err, `reponse ingeree dans le fil, aucune exception (${placed}, ${err})`);
		const all = await rowsOfThread(r.threadId);
		assert(all.every((x) => x.noReplySince === null), `aucune ligne avec no_reply_since ${await describe(r.threadId)}`);
		assert((await fuOf(r.id)).state !== "fired", "relance non fired");
		assert((await rowOf(r.threadId, f.inbox.id))?.unreadCount === 1, `reponse comptee non lue ${await describe(r.threadId)}`);
	}

	console.log("# reponse d'un tiers validee pendant la transaction (apres les messages) : replied, aucune mention, sans exception");
	{
		const r = await armed(f, archive.id, PAST);
		let placed: string | null = null;
		moveMailTestHooks.afterMessages = async () => {
			moveMailTestHooks.afterMessages = null;
			placed = (await ingestReply(f, { from: `Client <${CLIENT}>`, to: f.email, parent: r.sentMid, seen: false }))?.threadId ?? null;
		};
		const err = await run(moveMail(job([r.threadId], archive.id, f.inbox.id), new Map()));
		assert(placed === r.threadId && !err, `reponse validee pendant la transaction, aucune exception (${placed}, ${err})`);
		const s = await fuOf(r.id);
		assert(s.state === "cancelled" && s.closed_reason === "replied", `relance close replied (${JSON.stringify(s)})`);
		const row = await rowOf(r.threadId, f.inbox.id);
		assert(row?.messageCount === 3 && row.unreadCount === 1 && row.noReplySince === null, `fil en Inbox avec la reponse non lue, sans mention ${await describe(r.threadId)}`);
		assert((await seenOf(r.sentId)) === true, "mon envoi reste lu");
	}

	console.log("# beforeTx repousse l'echeance, ou clot la relance : rien ne bouge");
	{
		const p = await armed(f, archive.id, PAST);
		once(async () => {
			await db.execute(sql`update thread_followups set due_at = ${FUTURE.toISOString()}::timestamptz where id = ${p.id}::uuid`);
		});
		let err = await run(moveMail(job([p.threadId], archive.id, f.inbox.id), new Map()));
		assert(!err && (await inArchive(p.threadId)) && (await fuOf(p.id)).state === "pending", `echeance repoussee : rien ne bouge (${err}) ${await describe(p.threadId)}`);

		const c = await armed(f, archive.id, PAST);
		once(async () => {
			await db.execute(sql`update thread_followups set state = 'cancelled', closed_reason = 'user', closed_at = now() where id = ${c.id}::uuid`);
		});
		err = await run(moveMail(job([c.threadId], archive.id, f.inbox.id), new Map()));
		const s = await fuOf(c.id);
		assert(!err && (await inArchive(c.threadId)) && s.state === "cancelled" && s.closed_reason === "user", `relance close : rien ne bouge (${err}) ${await describe(c.threadId)}`);
	}

	console.log("# deux moveMail du meme job en parallele : une ligne Inbox, relance fired une fois, sans exception");
	{
		const d = await armed(f, archive.id, PAST);
		const errs = await Promise.all([run(moveMail(job([d.threadId], archive.id, f.inbox.id), new Map())), run(moveMail(job([d.threadId], archive.id, f.inbox.id), new Map()))]);
		assert(errs.every((e) => !e), `aucune exception (${errs})`);
		const all = await rowsOfThread(d.threadId);
		assert((await back(d.threadId)) && all.length === 1, `une seule ligne, en Inbox ${await describe(d.threadId)}`);
		const fus = rows(await db.execute(sql`select state from thread_followups where thread_id = ${d.threadId}::uuid`));
		assert(fus.length === 1 && fus[0].state === "fired", `relance fired une fois (${JSON.stringify(fus)})`);
	}

	console.log("# apres le retour, fil re-archive par un job sentArchive : ligne Archive sans mention");
	{
		const r = await armed(f, archive.id, PAST);
		await moveMail(job([r.threadId], archive.id, f.inbox.id), new Map());
		assert(await back(r.threadId), `revenu ${await describe(r.threadId)}`);
		await moveMail(
			{ threadId: r.threadId, threadIds: [r.threadId], mailboxId: f.inbox.id, op: "archive", moveImap: false, sentArchive: { acceptedAt: new Date().toISOString() } },
			new Map(),
		);
		const row = await rowOf(r.threadId, archive.id);
		assert(!!row && row.noReplySince === null && !(await rowOf(r.threadId, f.inbox.id)), `re-archive : ligne Archive sans no_reply_since ${await describe(r.threadId)}`);
	}

	console.log("# move manuel de fils entiers depuis l'Archive : relance close moved ; grain du message : intacte");
	{
		const m1 = await armed(f, archive.id, FUTURE);
		await moveMail({ threadId: m1.threadId, threadIds: [m1.threadId], mailboxId: archive.id, op: "move", toMailboxId: custom.id, moveImap: false }, new Map());
		let s = await fuOf(m1.id);
		assert(s.state === "cancelled" && s.closed_reason === "moved" && !!s.closed_at, `op move Archive -> Projets : moved (${JSON.stringify(s)}) ${await describe(m1.threadId)}`);
		const m2 = await armed(f, archive.id, FUTURE);
		await moveMail({ threadId: m2.threadId, threadIds: [m2.threadId], mailboxId: archive.id, op: "trash", moveImap: false }, new Map());
		s = await fuOf(m2.id);
		assert(s.state === "cancelled" && s.closed_reason === "moved", `op trash depuis l'Archive : moved (${JSON.stringify(s)})`);
		const m3 = await armed(f, archive.id, FUTURE);
		await moveMail({ threadId: m3.threadId, threadIds: [m3.threadId], mailboxId: archive.id, op: "move", toMailboxId: custom.id, moveImap: false, messageIds: [m3.firstId] }, new Map());
		assert((await fuOf(m3.id)).state === "pending", "move au grain du message (messageIds) : relance intacte");
	}

	console.log("# move depuis l'Inbox : relances intactes");
	{
		const x = await msgIn(f, f.inbox.id, { from: f.email, seen: true, date: SENT });
		const id = await armFollowUp(db, {
			ownerId: f.user.id,
			identityId: f.identity.id,
			threadId: x.threadId,
			sentMessageId: x.mid,
			sentAt: SENT,
			dueAt: FUTURE,
			dueSource: "default",
			reason: "reponse attendue",
		});
		await moveMail({ threadId: x.threadId, threadIds: [x.threadId], mailboxId: f.inbox.id, op: "move", toMailboxId: custom.id, moveImap: false }, new Map());
		assert((await boxesOf(x.threadId))[0] === custom.id && (await fuOf(id!)).state === "pending", "move Inbox -> Projets : relance pending");
	}

	console.log("# MOVE IMAP : refuse -> relance remise pending, rien a marquer ; accepte -> un mail:set-flags unread par fil revenu");
	{
		const g = await createUserFixture("fu-move-imap");
		const arch = await folderOf(g, "archive", "Archive");
		await db.insert(mailboxSync).values({ identityId: g.identity.id, mailboxId: arch.id, uidValidity: BigInt(1), lastSeenUid: 10 });
		const a = await armed(g, arch.id, PAST, { uids: [1, 2] });
		const b = await armed(g, arch.id, PAST, { uids: [3, 4] });
		const imap = new FakeImap({
			Archive: { uidNext: 11, msgs: [[1, a.firstMid], [2, a.sentMid], [3, b.firstMid], [4, b.sentMid]] },
			Inbox: { uidNext: 50, msgs: [] },
		});
		const on = new Map([[g.identity.id, imap as unknown as ImapFlow]]);
		const calls: Array<{ name: string; data: any; opts: any }> = [];
		moveMailTestHooks.enqueue = async (name: string, data: any, opts: any) => void calls.push({ name, data, opts });
		const ids = [a.threadId, b.threadId];

		imap.refuseMove = true;
		const err = await run(moveMail(job(ids, arch.id, g.inbox.id, { moveImap: true }), on));
		assert(!!err, `MOVE refuse : le job echoue pour etre rejoue (${err})`);
		for (const x of [a, b]) {
			const bx = await boxesOf(x.threadId);
			const row = await rowOf(x.threadId, arch.id);
			const s = await fuOf(x.id);
			assert(bx.every((y) => y === arch.id) && row?.messageCount === 2 && !row.noReplySince && !(await rowOf(x.threadId, g.inbox.id)), "MOVE refuse : fil remis en Archive en base, sans mention");
			assert(s.state === "pending" && s.closed_at === null, `MOVE refuse : relance remise pending (${JSON.stringify(s)})`);
		}
		assert(calls.length === 0, `MOVE refuse : aucun mail:set-flags (${calls.length})`);

		imap.refuseMove = false;
		const err2 = await run(moveMail(job(ids, arch.id, g.inbox.id, { moveImap: true }), on));
		assert(!err2, `MOVE accepte : aucune exception (${err2})`);
		for (const x of [a, b]) {
			const row = await rowOf(x.threadId, g.inbox.id);
			assert(row?.noReplySince?.getTime() === SENT.getTime() && (await fuOf(x.id)).state === "fired", "MOVE accepte : fil revenu, relance fired");
			const [m] = await db.select({ meta: messages.metaData }).from(messages).where(eq(messages.id, x.sentId));
			assert(Number((m.meta as any)?.imap?.uid) >= 50 && (m.meta as any)?.imap?.mailboxPath === "Inbox", "MOVE accepte : UID d'arrivee recopie");
		}
		const flags = calls.filter((c) => c.name === "mail:set-flags");
		assert(flags.length === 2 && calls.length === 2, `un mail:set-flags par fil revenu (${JSON.stringify(calls.map((c) => c.data))})`);
		for (const x of [a, b]) {
			const c = flags.find((y) => y.data.threadId === x.threadId);
			assert(
				!!c && c.data.mailboxId === g.inbox.id && c.data.op === "unread" && JSON.stringify(c.data.messageIds) === JSON.stringify([x.sentId]),
				`set-flags unread du dernier message, dans l'Inbox (${JSON.stringify(c?.data)})`,
			);
			assert(
				c?.opts.attempts === 3 && c.opts.backoff?.type === "exponential" && c.opts.backoff?.delay === 1500 && c.opts.removeOnComplete === true && c.opts.removeOnFail === false,
				`options du set-flags (${JSON.stringify(c?.opts)})`,
			);
		}
		const n = await db.select({ id: messages.id }).from(messages).where(and(inArray(messages.threadId, ids), eq(messages.seen, false)));
		assert(n.length === 2, `un message non lu par fil (${n.length})`);
		moveMailTestHooks.enqueue = null;
	}

	console.log("# MOVE IMAP partiel (un message deplace, l'autre reste dans l'Archive) : relance non remise pending, retour fini par un move sans followUp");
	{
		const g = await createUserFixture("fu-move-split");
		const arch = await folderOf(g, "archive", "Archive");
		await db.insert(mailboxSync).values({ identityId: g.identity.id, mailboxId: arch.id, uidValidity: BigInt(1), lastSeenUid: 10 });
		const a = await armed(g, arch.id, PAST, { uids: [1, 2] });
		const imap = new FakeImap({
			Archive: { uidNext: 11, msgs: [[1, a.firstMid], [2, a.sentMid]] },
			Inbox: { uidNext: 50, msgs: [] },
		});
		const on = new Map([[g.identity.id, imap as unknown as ImapFlow]]);
		const calls: Array<{ name: string; data: any; opts: any }> = [];
		moveMailTestHooks.enqueue = async (name: string, data: any, opts: any) => void calls.push({ name, data, opts });

		imap.moveOnly = new Set([1]);
		const err = await run(moveMail(job([a.threadId], arch.id, g.inbox.id, { moveImap: true }), on));
		assert(!!err, `MOVE partiel : le job echoue pour etre rejoue (${err})`);
		const split = await db.select({ id: messages.id, mailboxId: messages.mailboxId }).from(messages).where(eq(messages.threadId, a.threadId));
		assert(
			split.find((m) => m.id === a.firstId)?.mailboxId === g.inbox.id && split.find((m) => m.id === a.sentId)?.mailboxId === arch.id,
			`MOVE partiel : le fil est coupe en deux (${JSON.stringify(split)})`,
		);
		const s = await fuOf(a.id);
		assert(s.state === "fired" && !!s.closed_at, `MOVE partiel : relance non remise pending, le fil a une ligne Inbox (${JSON.stringify(s)})`);
		const finish = calls.filter((c) => c.name === "mail:move");
		assert(
			finish.length === 1 &&
				JSON.stringify(finish[0].data.threadIds) === JSON.stringify([a.threadId]) &&
				finish[0].data.mailboxId === arch.id &&
				finish[0].data.toMailboxId === g.inbox.id &&
				finish[0].data.op === "move" &&
				!finish[0].data.followUp,
			`MOVE partiel : move sans followUp mis en file pour les messages restes en Archive (${JSON.stringify(calls.map((c) => [c.name, c.data]))})`,
		);
		assert(!calls.some((c) => c.name === "mail:set-flags"), "MOVE partiel : dernier message reste en Archive, aucun mail:set-flags");

		const errReplay = await run(moveMail(job([a.threadId], arch.id, g.inbox.id, { moveImap: true }), on));
		assert(!errReplay && (await fuOf(a.id)).state === "fired", `rejeu du job marque : rien a faire, relance toujours fired (${errReplay})`);

		imap.moveOnly = null;
		const errFinish = await run(moveMail(finish[0].data, on));
		assert(!errFinish, `move de fin : aucune exception (${errFinish})`);
		const bx = await boxesOf(a.threadId);
		assert(bx.length === 2 && bx.every((x) => x === g.inbox.id) && !(await rowOf(a.threadId, arch.id)) && (await rowOf(a.threadId, g.inbox.id))?.messageCount === 2, `fil entier en Inbox (${JSON.stringify(bx)})`);
		const line = await rowOf(a.threadId, g.inbox.id);
		assert(line?.noReplySince?.getTime() === SENT.getTime(), `move de fin : la mention reste sur la ligne Inbox (${line?.noReplySince})`);
		const flags = calls.filter((c) => c.name === "mail:set-flags");
		assert(
			flags.length === 1 && flags[0].data.op === "unread" && flags[0].data.mailboxId === g.inbox.id && JSON.stringify(flags[0].data.messageIds) === JSON.stringify([a.sentId]),
			`move de fin : mail:set-flags unread du dernier message, arrive dans l'Inbox (${JSON.stringify(flags.map((c) => c.data))})`,
		);
		moveMailTestHooks.enqueue = null;
	}

	console.log("# MOVE IMAP partiel puis reponse d'un tiers ou nouvel envoi avant le move de fin : mention non reposee, non-lu inchange");
	for (const kind of ["replied", "resent"] as const) {
		const g = await createUserFixture(`fu-move-split-${kind}`);
		const arch = await folderOf(g, "archive", "Archive");
		await db.insert(mailboxSync).values({ identityId: g.identity.id, mailboxId: arch.id, uidValidity: BigInt(1), lastSeenUid: 10 });
		const a = await armed(g, arch.id, PAST, { uids: [1, 2] });
		const imap = new FakeImap({
			Archive: { uidNext: 11, msgs: [[1, a.firstMid], [2, a.sentMid]] },
			Inbox: { uidNext: 50, msgs: [] },
		});
		const on = new Map([[g.identity.id, imap as unknown as ImapFlow]]);
		const calls: Array<{ name: string; data: any; opts: any }> = [];
		moveMailTestHooks.enqueue = async (name: string, data: any, opts: any) => void calls.push({ name, data, opts });

		imap.moveOnly = new Set([1]);
		const err = await run(moveMail(job([a.threadId], arch.id, g.inbox.id, { moveImap: true }), on));
		const finish = calls.filter((c) => c.name === "mail:move");
		assert(!!err && finish.length === 1, `MOVE partiel : move de fin mis en file (${err}) (${JSON.stringify(calls.map((c) => c.name))})`);

		if (kind === "replied") {
			const placed = await ingestReply(g, { from: `Client <${CLIENT}>`, to: g.email, parent: a.sentMid, seen: false });
			assert(placed?.threadId === a.threadId, "reponse d'un tiers rangee dans le fil coupe");
		} else {
			// Nouvel envoi de moi dans le fil, sa copie rangee dans l'Inbox (copie a moi-meme) : la ligne grossit.
			await msgIn(g, g.inbox.id, { from: g.email, seen: true, date: new Date(), thread: a.threadId });
		}
		assert((await rowOf(a.threadId, g.inbox.id))?.noReplySince === null, `${kind} : la ligne Inbox a grossi, le trigger a efface la mention`);
		imap.moveOnly = null;
		const errFinish = await run(moveMail(finish[0].data, on));
		assert(!errFinish, `move de fin : aucune exception (${errFinish})`);
		const line = await rowOf(a.threadId, g.inbox.id);
		assert(
			line?.messageCount === 3 && !(await rowOf(a.threadId, arch.id)) && line.noReplySince === null,
			`move de fin apres ${kind} : fil entier en Inbox, mention non reposee (${line?.messageCount}, ${line?.noReplySince})`,
		);
		const flags = calls.filter((c) => c.name === "mail:set-flags");
		assert(
			flags.length === 1 && flags[0].data.op === "unread" && JSON.stringify(flags[0].data.messageIds) === JSON.stringify([a.sentId]),
			`move de fin apres ${kind} : mail:set-flags unread inchange (${JSON.stringify(flags.map((c) => c.data))})`,
		);
		moveMailTestHooks.enqueue = null;
	}

	console.log("# move de fin : jamais de cloture ; un fil rearme depuis l'envoi (nouvelle relance pending) reste en Archive");
	{
		const g = await createUserFixture("fu-move-split-rearmed");
		const arch = await folderOf(g, "archive", "Archive");
		await db.insert(mailboxSync).values({ identityId: g.identity.id, mailboxId: arch.id, uidValidity: BigInt(1), lastSeenUid: 10 });
		const a = await armed(g, arch.id, PAST, { uids: [1, 2] });
		const imap = new FakeImap({
			Archive: { uidNext: 11, msgs: [[1, a.firstMid], [2, a.sentMid]] },
			Inbox: { uidNext: 50, msgs: [] },
		});
		const on = new Map([[g.identity.id, imap as unknown as ImapFlow]]);
		const calls: Array<{ name: string; data: any; opts: any }> = [];
		moveMailTestHooks.enqueue = async (name: string, data: any, opts: any) => void calls.push({ name, data, opts });

		imap.moveOnly = new Set([1]);
		const err = await run(moveMail(job([a.threadId], arch.id, g.inbox.id, { moveImap: true }), on));
		const finish = calls.filter((c) => c.name === "mail:move");
		assert(!!err && finish.length === 1, `MOVE partiel : move de fin mis en file (${err}) (${JSON.stringify(calls.map((c) => c.name))})`);

		// Nouvel envoi de moi, ranges dans l'Archive avec une nouvelle relance pending (fil re-archive).
		const resent = await msgIn(g, arch.id, { from: g.email, seen: true, date: new Date(), thread: a.threadId, uid: 3 });
		imap.folders.get("Archive")!.msgs.set(3, resent.mid);
		const again = await armFollowUp(db, {
			ownerId: g.user.id,
			identityId: g.identity.id,
			threadId: a.threadId,
			sentMessageId: resent.mid,
			sentAt: new Date(),
			dueAt: FUTURE,
			dueSource: "default",
			reason: "reponse attendue",
		});
		assert(!!again && again !== a.id, "nouvelle relance posee apres la coupure");

		imap.moveOnly = null;
		const errFinish = await run(moveMail(finish[0].data, on));
		assert(!errFinish, `move de fin : aucune exception (${errFinish})`);
		const s = await fuOf(again!);
		assert(s.state === "pending" && s.closed_reason === null && s.closed_at === null, `move de fin : la nouvelle relance n'est pas close (${JSON.stringify(s)})`);
		const at = await db.select({ id: messages.id, mailboxId: messages.mailboxId }).from(messages).where(eq(messages.threadId, a.threadId));
		assert(
			at.find((m) => m.id === a.sentId)?.mailboxId === arch.id && at.find((m) => m.id === resent.id)?.mailboxId === arch.id,
			`move de fin : le fil rearme reste en Archive (${JSON.stringify(at)})`,
		);
		assert(!calls.some((c) => c.name === "mail:set-flags"), "move de fin : rien de marque non lu pour le fil rearme");
		moveMailTestHooks.enqueue = null;
	}

	console.log("# move de fin : entree sans followUpId, le fil est rapatrie et marque non lu, la mention n'est pas reposee");
	{
		const g = await createUserFixture("fu-move-split-nofuid");
		const arch = await folderOf(g, "archive", "Archive");
		await db.insert(mailboxSync).values({ identityId: g.identity.id, mailboxId: arch.id, uidValidity: BigInt(1), lastSeenUid: 10 });
		const a = await armed(g, arch.id, PAST, { uids: [1, 2] });
		const imap = new FakeImap({
			Archive: { uidNext: 11, msgs: [[1, a.firstMid], [2, a.sentMid]] },
			Inbox: { uidNext: 50, msgs: [] },
		});
		const on = new Map([[g.identity.id, imap as unknown as ImapFlow]]);
		const calls: Array<{ name: string; data: any; opts: any }> = [];
		moveMailTestHooks.enqueue = async (name: string, data: any, opts: any) => void calls.push({ name, data, opts });

		imap.moveOnly = new Set([1]);
		await run(moveMail(job([a.threadId], arch.id, g.inbox.id, { moveImap: true }), on));
		const finish = calls.filter((c) => c.name === "mail:move");
		assert(finish.length === 1, "MOVE partiel : move de fin mis en file");

		imap.moveOnly = null;
		const entry = { ...finish[0].data.finish[0] };
		delete entry.followUpId;
		const errFinish = await run(moveMail({ ...finish[0].data, finish: [entry] }, on));
		assert(!errFinish, `move de fin sans followUpId : aucune exception (${errFinish})`);
		const bx = await boxesOf(a.threadId);
		assert(bx.length === 2 && bx.every((x) => x === g.inbox.id), `fil entier en Inbox (${JSON.stringify(bx)})`);
		const line = await rowOf(a.threadId, g.inbox.id);
		assert(line?.noReplySince === null, `sans followUpId : mention non reposee (${line?.noReplySince})`);
		const flags = calls.filter((c) => c.name === "mail:set-flags");
		assert(
			flags.length === 1 && flags[0].data.op === "unread" && JSON.stringify(flags[0].data.messageIds) === JSON.stringify([a.sentId]),
			`sans followUpId : mail:set-flags unread du dernier message (${JSON.stringify(flags.map((c) => c.data))})`,
		);
		moveMailTestHooks.enqueue = null;
	}

	console.log("# move manuel depuis l'Archive, MOVE IMAP refuse : relance close moved rouverte avec le fil remis en Archive");
	{
		const h = await createUserFixture("fu-move-manual");
		const arch = await folderOf(h, "archive", "Archive");
		const proj = await folderOf(h, "custom", "Projets");
		await db.insert(mailboxSync).values({ identityId: h.identity.id, mailboxId: arch.id, uidValidity: BigInt(1), lastSeenUid: 10 });
		const a = await armed(h, arch.id, FUTURE, { uids: [1, 2] });
		const imap = new FakeImap({
			Archive: { uidNext: 11, msgs: [[1, a.firstMid], [2, a.sentMid]] },
			Projets: { uidNext: 50, msgs: [] },
		});
		const on = new Map([[h.identity.id, imap as unknown as ImapFlow]]);
		const manual = { threadId: a.threadId, threadIds: [a.threadId], mailboxId: arch.id, op: "move" as const, toMailboxId: proj.id, moveImap: true };

		imap.refuseMove = true;
		const err = await run(moveMail(manual, on));
		assert(!!err, `MOVE refuse : le job echoue pour etre rejoue (${err})`);
		const bx = await boxesOf(a.threadId);
		assert(bx.length === 2 && bx.every((x) => x === arch.id) && (await rowOf(a.threadId, arch.id))?.messageCount === 2, "MOVE refuse : fil remis en Archive en base");
		let s = await fuOf(a.id);
		assert(s.state === "pending" && s.closed_reason === null && s.closed_at === null, `MOVE refuse : relance rouverte (${JSON.stringify(s)})`);

		imap.refuseMove = false;
		const err2 = await run(moveMail(manual, on));
		s = await fuOf(a.id);
		assert(!err2 && s.state === "cancelled" && s.closed_reason === "moved", `rejeu accepte : relance close moved (${err2}) (${JSON.stringify(s)})`);
	}
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => process.exit());

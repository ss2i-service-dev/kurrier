// Schema de la relance sans reponse (docs/plans/archive-apres-envoi.md, MT15, migration ss2i_013) : table
// thread_followups (une seule relance `pending` par identite et fil, RLS proprietaire en lecture et
// modification, ni insert ni delete pour le web) et colonne mailbox_threads.no_reply_since que le trigger
// ss2i_mbth_no_reply_guard efface quand le fil recoit un message ou change de dossier.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, mailboxes, mailboxThreads } from "@db";
import { and, eq, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..", "..");

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));

(async () => {
	const a = await createUserFixture("fu-schema-a");
	const b = await createUserFixture("fu-schema-b");

	console.log("# migration rejouee : idempotente");
	const migration = readFileSync(join(root, "db/init/migrations/ss2i_013_migration.sql"), "utf8");
	await db.execute(sql.raw(migration));
	await db.execute(sql.raw(migration));

	console.log("# unicite : une seule relance pending par (identite, fil)");
	const followup = (over: Record<string, string> = {}) => sql`
		insert into thread_followups (owner_id, identity_id, thread_id, sent_message_id, sent_at, due_at, state)
		values (${a.user.id}, ${a.identity.id}, ${a.thread.id}, ${over.msg ?? "<m1@test.invalid>"}, now(), now() + interval '3 days', ${over.state ?? "pending"})
		returning id`;
	const first = rows(await db.execute(followup()))[0];
	assert(!!first?.id, "premiere relance pending creee");
	let dup = false;
	try {
		await db.execute(followup({ msg: "<m2@test.invalid>" }));
	} catch {
		dup = true;
	}
	assert(dup, "seconde pending pour le meme fil : violation d'unicite");
	await db.execute(followup({ msg: "<m3@test.invalid>", state: "cancelled" }));
	await db.execute(followup({ msg: "<m4@test.invalid>", state: "cancelled" }));
	const [{ n }] = rows(await db.execute(sql`select count(*)::int as n from thread_followups where identity_id = ${a.identity.id} and thread_id = ${a.thread.id}`));
	assert(n === 3, "une pending et des cancelled acceptees");

	let badState = false;
	try {
		await db.execute(followup({ msg: "<m5@test.invalid>", state: "bogus" }));
	} catch {
		badState = true;
	}
	assert(badState, "etat hors liste refuse par la contrainte");

	console.log("# RLS : proprietaire lit et modifie, un autre ne voit rien, aucun insert ni delete");
	const asUser = async (userId: string, run: (tx: any) => Promise<any>) =>
		db.transaction(async (tx) => {
			await tx.execute(sql`select set_config('request.jwt.claim.sub', ${userId}, true)`);
			await tx.execute(sql`select set_config('request.jwt.claim.workspace_id', ${a.workspace.id}, true)`);
			await tx.execute(sql`set local role kurrier`);
			return run(tx);
		});
	const seen = (userId: string) => asUser(userId, async (tx) => rows(await tx.execute(sql`select id from thread_followups`)));
	assert((await seen(a.user.id)).length === 3, "le proprietaire lit ses 3 lignes");
	assert((await seen(b.user.id)).length === 0, "un autre utilisateur ne voit aucune ligne");
	const upd = (userId: string) =>
		asUser(userId, async (tx) => rows(await tx.execute(sql`update thread_followups set due_at = now() + interval '5 days' where id = ${first.id} returning id`)));
	assert((await upd(b.user.id)).length === 0, "un autre utilisateur ne modifie rien");
	assert((await upd(a.user.id)).length === 1, "le proprietaire modifie sa ligne");
	const closes = await asUser(a.user.id, async (tx) =>
		rows(await tx.execute(sql`update thread_followups set state = 'cancelled', closed_reason = 'user', closed_at = now() where id = ${first.id} returning id`)),
	);
	assert(closes.length === 1, "le proprietaire annule sa relance");
	const attempt = async (run: (tx: any) => Promise<any>) => {
		try {
			return rows(await asUser(a.user.id, run)).length;
		} catch {
			return -1;
		}
	};
	const inserted = await attempt((tx) =>
		tx.execute(sql`insert into thread_followups (owner_id, identity_id, thread_id, sent_message_id, sent_at, due_at)
			values (${a.user.id}, ${a.identity.id}, ${a.thread.id}, '<m6@test.invalid>', now(), now()) returning id`),
	);
	assert(inserted === -1, "insert sous RLS refuse");
	const deleted = await attempt((tx) => tx.execute(sql`delete from thread_followups where id = ${first.id} returning id`));
	assert(deleted === 0, "delete sous RLS : aucune ligne supprimee");
	assert(rows(await db.execute(sql`select id from thread_followups where id = ${first.id}`)).length === 1, "la ligne existe toujours");

	console.log("# trigger no_reply_since");
	const mbth = and(eq(mailboxThreads.threadId, a.thread.id), eq(mailboxThreads.mailboxId, a.inbox.id));
	const read = async () => (await db.select().from(mailboxThreads).where(mbth))[0] as any;
	const since = new Date("2026-11-30T10:00:00Z");
	const touch = async (set: Record<string, unknown>) => {
		await db.update(mailboxThreads).set(set as any).where(mbth);
		return read();
	};

	let row = await touch({ noReplySince: since });
	assert(row.noReplySince?.getTime() === since.getTime(), "poser no_reply_since sur une ligne qui n'en avait pas : conserve");
	row = await touch({ unreadCount: 0 });
	assert(row.noReplySince?.getTime() === since.getTime(), "unread_count seul : conserve");
	row = await touch({ messageCount: 2 });
	assert(row.noReplySince === null, "message_count augmente : efface");

	row = await touch({ noReplySince: since });
	assert(row.noReplySince?.getTime() === since.getTime(), "re-pose apres effacement : conservee");
	const [archive] = await db
		.insert(mailboxes)
		.values({ ownerId: a.user.id, workspaceId: a.workspace.id, identityId: a.identity.id, kind: "archive", name: "Archive", slug: "archive", isDefault: false, metaData: {} })
		.returning();
	const moved = await db.update(mailboxThreads).set({ mailboxId: archive.id, mailboxSlug: "archive" } as any).where(mbth).returning();
	assert(moved[0].noReplySince === null, "mailbox_id change : efface");

	console.log("# pose et changement dans le meme UPDATE, sur une ligne qui n'avait pas de valeur");
	const inArchive = and(eq(mailboxThreads.threadId, a.thread.id), eq(mailboxThreads.mailboxId, archive.id));
	const both = await db.update(mailboxThreads).set({ noReplySince: since, messageCount: 3 } as any).where(inArchive).returning();
	assert(both[0].noReplySince?.getTime() === since.getTime(), "pose et message_count ensemble : conserve");

	console.log("OK follow-up-schema");
	process.exit(0);
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

// Schema de l'apprentissage de la relance (docs/plans/archive-apres-envoi.md, MT31, migration ss2i_014) :
// table follow_up_cases (un cas manque ou faux positif, l'explication du LLM, le motif propose et son
// etat). Unicite par ledger_id, contraintes d'etat, RLS proprietaire en lecture, modification et suppression
// (pas d'insert pour le web : seul le worker cree un cas, hors RLS), un collegue du meme workspace ne voit
// pas l'extrait.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db, followUpCases, workspaceMembers } from "@db";
import { sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..", "..");

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));

(async () => {
	const a = await createUserFixture("fu-cases-a");
	const b = await createUserFixture("fu-cases-b");
	await db.insert(workspaceMembers).values({ workspaceId: a.workspace.id, userId: b.user.id });

	console.log("# migration rejouee : idempotente");
	const migration = readFileSync(join(root, "db/init/migrations/ss2i_014_migration.sql"), "utf8");
	await db.execute(sql.raw(migration));
	await db.execute(sql.raw(migration));

	console.log("# unicite et contraintes");
	// ledger_id est unique dans toute la table : un suffixe par passage, la base de test survit aux rejeux.
	const run = Date.now().toString(36);
	const add = (over: Record<string, string | null> = {}) => sql`
		insert into follow_up_cases (workspace_id, owner_id, ledger_id, kind, excerpt, llm_state, rule_pattern, rule_state)
		values (${a.workspace.id}, ${a.user.id}, ${(over.ledger ?? "<l1@test.invalid>").replace("@", `-${run}@`)},${over.kind ?? "missed"}, 'tu me dis quand', ${over.llm ?? "todo"}, ${over.pattern ?? null}, ${over.rule ?? "none"})
		returning id`;
	const refused = async (q: ReturnType<typeof add>) => {
		try {
			await db.execute(q);
			return false;
		} catch {
			return true;
		}
	};
	const first = rows(await db.execute(add()))[0];
	assert(!!first?.id, "premier cas cree");
	assert(await refused(add()), "meme ledger_id : violation d'unicite");
	assert(await refused(add({ ledger: "<l2@test.invalid>", kind: "bogus" })), "kind hors liste refuse");
	assert(await refused(add({ ledger: "<l3@test.invalid>", llm: "bogus" })), "llm_state hors liste refuse");
	assert(await refused(add({ ledger: "<l4@test.invalid>", rule: "bogus", pattern: "tu me dis * demain" })), "rule_state hors liste refuse");
	assert(await refused(add({ ledger: "<l5@test.invalid>", rule: "active" })), "rule_state active sans rule_pattern refuse");
	assert(await refused(add({ ledger: "<l6@test.invalid>", rule: "review" })), "rule_state review sans rule_pattern refuse");
	await db.execute(add({ ledger: "<l7@test.invalid>", rule: "active", pattern: "tu me dis * demain" }));
	await db.execute(add({ ledger: "<l8@test.invalid>", kind: "false-positive", llm: "none" }));
	const [{ n }] = rows(await db.execute(sql`select count(*)::int as n from follow_up_cases where owner_id = ${a.user.id}`));
	assert(n === 3, "trois cas valides conserves");

	console.log("# miroir drizzle");
	const mirrored = await db.select().from(followUpCases);
	assert(mirrored.length >= 3 && mirrored.every((r: any) => r.createdAt instanceof Date && typeof r.ledgerId === "string"), "followUpCases lit la table");

	console.log("# RLS : proprietaire lit, modifie, supprime ; un collegue du workspace ne voit rien ; aucun insert");
	const asUser = async (userId: string, run: (tx: any) => Promise<any>) =>
		db.transaction(async (tx) => {
			await tx.execute(sql`select set_config('request.jwt.claim.sub', ${userId}, true)`);
			await tx.execute(sql`select set_config('request.jwt.claim.workspace_id', ${a.workspace.id}, true)`);
			await tx.execute(sql`set local role kurrier`);
			return run(tx);
		});
	const seen = (userId: string) => asUser(userId, async (tx) => rows(await tx.execute(sql`select id from follow_up_cases`)));
	assert((await seen(a.user.id)).length === 3, "le proprietaire lit ses 3 lignes");
	assert((await seen(b.user.id)).length === 0, "un collegue du meme workspace ne voit aucune ligne");
	const upd = (userId: string) =>
		asUser(userId, async (tx) => rows(await tx.execute(sql`update follow_up_cases set llm_state = 'done', updated_at = now() where id = ${first.id} returning id`)));
	assert((await upd(b.user.id)).length === 0, "un collegue ne modifie rien");
	assert((await upd(a.user.id)).length === 1, "le proprietaire modifie sa ligne");
	const del = (userId: string) => asUser(userId, async (tx) => rows(await tx.execute(sql`delete from follow_up_cases where id = ${first.id} returning id`)));
	assert((await del(b.user.id)).length === 0, "un collegue ne supprime rien");
	assert((await del(a.user.id)).length === 1, "le proprietaire supprime sa ligne");
	assert(rows(await db.execute(sql`select id from follow_up_cases where id = ${first.id}`)).length === 0, "la ligne est partie");
	let inserted = false;
	try {
		await asUser(a.user.id, (tx) =>
			tx.execute(sql`insert into follow_up_cases (workspace_id, owner_id, ledger_id, kind, excerpt)
				values (${a.workspace.id}, ${a.user.id}, '<l9@test.invalid>', 'missed', 'x') returning id`),
		);
		inserted = true;
	} catch {}
	assert(!inserted, "insert sous RLS refuse");

	console.log("OK follow-up-cases-schema");
	process.exit(0);
})().catch((e) => {
	console.error(e);
	process.exit(1);
});

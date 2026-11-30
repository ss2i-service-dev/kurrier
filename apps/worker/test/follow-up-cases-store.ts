// Stockage des cas et lecture des regles apprises cote worker (lib/follow-up-cases.ts, MT32 de
// docs/plans/archive-apres-envoi.md) : regles actives d'un workspace, cas enregistre une seule fois
// par ledger_id, plafond de 200 cas par proprietaire (les `active` ne sont jamais purges),
// desactivation d'une regle. Base de test : voir mcp-test-env.ts pour le lancement.
import { assert } from "./mcp-test-env";
import { createUserFixture } from "./mcp-fixtures";
import { db } from "@db";
import { sql } from "drizzle-orm";
import { FOLLOW_UP_EXCERPT_MAX } from "@common";
import { activeLearnedRules, deactivateLearnedRule, recordFollowUpCase } from "../lib/follow-up-cases";

const rows = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));

async function main() {
	// ledger_id est unique sur toute la table : on efface les cas d'un passage precedent (base persistante).
	await db.execute(sql`delete from follow_up_cases where ledger_id ~ '^<(r[0-9]|c[0-9]|p-.*|vide[0-9])@test.invalid>$'`);
	const a = await createUserFixture("fu-cases-a");
	const b = await createUserFixture("fu-cases-b");
	const ws = a.workspace.id;
	const insertRule = async (o: { workspaceId: string; ownerId: string; ledger: string; state: string; pattern: string; lang?: string; createdAt?: string }) => {
		const res = await db.execute(sql`
			insert into follow_up_cases (workspace_id, owner_id, ledger_id, kind, excerpt, rule_pattern, rule_lang, rule_state, created_at)
			values (${o.workspaceId}::uuid, ${o.ownerId}::uuid, ${o.ledger}, 'missed', 'x', ${o.pattern}, ${o.lang ?? "fr"}, ${o.state},
				coalesce(${o.createdAt ?? null}::timestamptz, now()))
			returning id`);
		return String(rows(res)[0].id);
	};
	const read = async (id: string) => rows(await db.execute(sql`select * from follow_up_cases where id = ${id}::uuid`))[0];

	console.log("# activeLearnedRules");
	assert((await activeLearnedRules(db, ws)).length === 0, "aucune ligne -> []");
	const active = await insertRule({ workspaceId: ws, ownerId: a.user.id, ledger: "<r1@test.invalid>", state: "active", pattern: "tu me dis * demain", lang: "fr" });
	await insertRule({ workspaceId: ws, ownerId: a.user.id, ledger: "<r2@test.invalid>", state: "review", pattern: "dis moi quand" });
	await insertRule({ workspaceId: b.workspace.id, ownerId: b.user.id, ledger: "<r3@test.invalid>", state: "active", pattern: "let me know when" });
	const rules = await activeLearnedRules(db, ws);
	assert(rules.length === 1, "active + review + active d'un autre workspace -> une seule rendue");
	assert(rules[0].id === active && rules[0].pattern === "tu me dis * demain" && rules[0].lang === "fr", "id, pattern et lang rendus");

	const errors: string[] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => errors.push(args.join(" "));
	try {
		assert((await activeLearnedRules(db, "pas-un-uuid")).length === 0, "erreur de lecture -> []");
	} finally {
		console.error = origError;
	}
	assert(errors.some((e) => e.startsWith("[follow-up]")), "erreur de lecture journalisee");

	console.log("# recordFollowUpCase");
	const base = { workspaceId: ws, ownerId: a.user.id };
	const missed = await recordFollowUpCase(db, { ...base, ledgerId: "<c1@test.invalid>", kind: "missed", text: "Voici le devis." });
	assert(!!missed, "cas missed cree");
	let row = await read(missed!);
	assert(row.kind === "missed" && row.llm_state === "todo" && row.rule_state === "none" && row.builtin_reason == null, "missed -> llm_state todo, pas de regle");
	assert(row.workspace_id === ws && row.owner_id === a.user.id && row.excerpt === "Voici le devis.", "workspace, proprietaire, extrait");

	const fp = await recordFollowUpCase(db, { ...base, ledgerId: "<c2@test.invalid>", kind: "false-positive", text: "Peux-tu me confirmer ?", builtinReason: "demande de confirmation" });
	row = await read(fp!);
	assert(row.kind === "false-positive" && row.llm_state === "none" && row.builtin_reason === "demande de confirmation", "false-positive -> llm_state none, builtin_reason");

	const again = await recordFollowUpCase(db, { ...base, ledgerId: "<c1@test.invalid>", kind: "missed", text: "Autre texte" });
	assert(again === null, "second appel au meme ledgerId -> null");
	const [{ n }] = rows(await db.execute(sql`select count(*)::int as n from follow_up_cases where ledger_id = '<c1@test.invalid>'`));
	assert(n === 1, "une seule ligne pour ce ledgerId");
	assert((await read(missed!)).excerpt === "Voici le devis.", "la ligne existante n'est pas modifiee");

	const long = await recordFollowUpCase(db, { ...base, ledgerId: "<c3@test.invalid>", kind: "missed", text: "a".repeat(5000) });
	assert((await read(long!)).excerpt.length === FOLLOW_UP_EXCERPT_MAX, "texte de 5000 caracteres -> extrait de 2000");

	for (const [i, t] of ["", "   \n\t "].entries()) {
		assert((await recordFollowUpCase(db, { ...base, ledgerId: `<vide${i}@test.invalid>`, kind: "missed", text: t })) === null, `texte vide (${i}) -> null`);
	}
	const [{ nv }] = rows(await db.execute(sql`select count(*)::int as nv from follow_up_cases where ledger_id like '<vide%'`));
	assert(nv === 0, "texte vide : aucun insert");

	console.log("# plafond par proprietaire");
	const c = await createUserFixture("fu-cases-c");
	const cb = { workspaceId: c.workspace.id, ownerId: c.user.id };
	// Le plus ancien non actif doit partir ; un `active` plus ancien encore doit rester.
	const oldActive = await insertRule({ ...cb, ledger: "<p-old-active@test.invalid>", state: "active", pattern: "tu me dis * demain", createdAt: "2020-01-01T00:00:00Z" });
	const oldPlain = await insertRule({ ...cb, ledger: "<p-old-plain@test.invalid>", state: "none", pattern: "x", createdAt: "2020-01-02T00:00:00Z" });
	await db.execute(sql`
		insert into follow_up_cases (workspace_id, owner_id, ledger_id, kind, excerpt, created_at)
		select ${cb.workspaceId}::uuid, ${cb.ownerId}::uuid, '<p-' || g || '@test.invalid>', 'missed', 'x', '2021-01-01T00:00:00Z'::timestamptz + (g || ' minutes')::interval
		from generate_series(1, 198) g`);
	const [{ n0 }] = rows(await db.execute(sql`select count(*)::int as n0 from follow_up_cases where owner_id = ${cb.ownerId}`));
	assert(n0 === 200, "depart : 200 cas");
	const added = await recordFollowUpCase(db, { ...cb, ledgerId: "<p-201@test.invalid>", kind: "missed", text: "Le 201e" });
	assert(!!added, "201e cas enregistre");
	const [{ n1 }] = rows(await db.execute(sql`select count(*)::int as n1 from follow_up_cases where owner_id = ${cb.ownerId}`));
	assert(n1 === 200, "201 cas -> 200 restent");
	assert(!(await read(oldPlain)), "le plus ancien non actif est parti");
	assert(!!(await read(oldActive)), "un cas active plus ancien est conserve");
	assert(!!(await read(added!)), "le cas qui vient d'etre ajoute est conserve");
	const [{ nb }] = rows(await db.execute(sql`select count(*)::int as nb from follow_up_cases where owner_id = ${a.user.id}`));
	assert(nb === 5, "les cas d'un autre proprietaire ne sont pas touches");

	console.log("# deactivateLearnedRule");
	assert((await deactivateLearnedRule(db, active, "false-positive")) === true, "regle active -> true");
	row = await read(active);
	assert(row.rule_state === "review" && row.rule_note === "false-positive", "rule_state review, rule_note posee");
	assert((await deactivateLearnedRule(db, active, "false-positive")) === false, "deja review -> false");
	assert((await activeLearnedRules(db, ws)).length === 0, "la regle desactivee n'est plus rendue");

	if (process.exitCode) process.exit(process.exitCode);
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((err) => {
	console.error(err);
	process.exit(1);
});

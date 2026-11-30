// Cas de correction de la relance et regles apprises, cote worker (docs/plans/archive-apres-envoi.md,
// partie 18, table follow_up_cases de la migration ss2i_014). Le worker ecrit hors RLS (la table n'a
// pas de policy INSERT) ; l'appel LLM et l'activation des regles vivent cote web. Une regle apprise
// est une ligne `rule_state = 'active'`, partagee par tout le workspace. Ce fichier n'importe ni
// message-payload-parser.ts ni imap-move.ts (import circulaire, ils s'en servent).
import { sql } from "drizzle-orm";
import { FOLLOW_UP_EXCERPT_MAX, type FollowUpCaseKind, type LearnedFollowUpRule } from "@common";

type Dbh = { execute: (q: any) => Promise<any> };

const rowsOf = (res: any): any[] => (Array.isArray(res) ? res : (res?.rows ?? []));

// Plafond de cas conserves par utilisateur : au-dela, les plus anciens non actifs sont purges.
const CASES_PER_OWNER_MAX = 200;

// Plafond des regles apprises lues pour juger un texte ; meme valeur que le limit(200) de apps/web/lib/actions/follow-up-cases.ts.
const LEARNED_RULES_MAX = 200;

// Regles actives du workspace, les plus recentes d'abord, 200 au plus : meme tri et meme plafond que la lecture
// du bouton (followUpComposeConfig cote web), pour que le bouton et le worker jugent avec les memes regles ;
// toute erreur -> [] : une regle apprise manquante ne doit jamais bloquer ni retarder un envoi.
export async function activeLearnedRules(dbh: Dbh, workspaceId: string): Promise<LearnedFollowUpRule[]> {
	try {
		const res = await dbh.execute(sql`
			select id, rule_pattern, rule_lang from follow_up_cases
			where workspace_id = ${workspaceId}::uuid and rule_state = 'active'
			order by created_at desc limit ${LEARNED_RULES_MAX}
		`);
		return rowsOf(res).map((r) => ({
			id: String(r.id),
			pattern: String(r.rule_pattern),
			lang: r.rule_lang === "en" ? "en" : "fr",
		}));
	} catch (err: any) {
		console.error("[follow-up] learned rules lookup failed:", err?.message ?? err);
		return [];
	}
}

export type RecordFollowUpCase = {
	workspaceId: string;
	ownerId: string;
	ledgerId: string;
	kind: FollowUpCaseKind;
	text: string;
	builtinReason?: string | null;
};

// Un cas par envoi (ledger_id unique) : un rejeu rend null. Seul un cas `missed` attend l'appel LLM
// (`llm_state = 'todo'`). Rend l'id du cas cree, ou null (texte vide, deja enregistre).
export async function recordFollowUpCase(dbh: Dbh, o: RecordFollowUpCase): Promise<string | null> {
	const text = o.text.trim();
	if (!text) return null;
	const res = await dbh.execute(sql`
		insert into follow_up_cases (workspace_id, owner_id, ledger_id, kind, excerpt, builtin_reason, llm_state)
		values (${o.workspaceId}::uuid, ${o.ownerId}::uuid, ${o.ledgerId}, ${o.kind}, ${text.slice(0, FOLLOW_UP_EXCERPT_MAX)},
			${o.builtinReason ?? null}, ${o.kind === "missed" ? "todo" : "none"})
		on conflict (ledger_id) do nothing
		returning id
	`);
	const [row] = rowsOf(res);
	if (!row) return null;
	// Purge des plus anciens cas non actifs au-dela du plafond : une regle `active` n'est jamais
	// effacee et garde sa place dans les 200 conserves (tri : actives d'abord, puis les plus recents).
	await dbh.execute(sql`
		delete from follow_up_cases where owner_id = ${o.ownerId}::uuid and rule_state <> 'active'
		and id not in (
			select id from follow_up_cases where owner_id = ${o.ownerId}::uuid
			order by (rule_state = 'active') desc, created_at desc limit ${CASES_PER_OWNER_MAX}
		)
	`);
	return String(row.id);
}

// Passe une regle active a `review` (faux positif constate) ; false si elle ne l'etait plus.
export async function deactivateLearnedRule(dbh: Dbh, id: string, note: string): Promise<boolean> {
	const res = await dbh.execute(sql`
		update follow_up_cases set rule_state = 'review', rule_note = ${note}, updated_at = now()
		where id = ${id}::uuid and rule_state = 'active'
		returning id
	`);
	return rowsOf(res).length > 0;
}

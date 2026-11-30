"use server";

import { and, desc, eq, sql } from "drizzle-orm";
import { db, followUpCases, workspaceMembers } from "@db";
import { getServerEnv } from "@schema";
import { compileLearnedRule, type LearnedFollowUpRule } from "@common/follow-up-learn";
import { getWorkspaceId, rlsClient } from "@/lib/actions/clients";
import { isSignedIn } from "@/lib/actions/auth";
import { archiveOnSendEnabled } from "@/lib/actions/archive-on-send";
import { followUpOnSendEnabled } from "@/lib/actions/follow-up";

// Bouton « Reponse attendue ? » et regles apprises (docs/plans/archive-apres-envoi.md, partie 18). Le worker
// cree les cas hors RLS : le web ne fait jamais d'insert sur follow_up_cases. L'extrait et l'explication d'un
// cas ne sont lisibles que par son auteur (RLS proprietaire, rlsClient). Les regles actives, elles, sont
// partagees par le workspace : la RLS proprietaire les cacherait aux collegues, donc leurs deux lectures et la
// desactivation passent par `db` apres context() (utilisateur membre du workspace courant) et ne
// selectionnent que le motif, la langue, la date et le proprietaire, jamais excerpt ni explanation.

async function context() {
	const user = await isSignedIn();
	if (!user) return null;
	const workspaceId = await getWorkspaceId();
	if (!workspaceId || workspaceId === "undefined") return null;
	const [member] = await db
		.select({ id: workspaceMembers.id })
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(workspaceMembers.userId, user.id),
			),
		)
		.limit(1);
	if (!member) return null;
	return { userId: String(user.id), workspaceId };
}

const lang = (v: unknown): "fr" | "en" => (v === "en" ? "en" : "fr");

// Ce que le bouton de l'editeur lit une fois : le reglage de relance (et l'archivage de l'identite quand elle
// est connue : la relance ne s'arme que pour un fil archive), la presence de la cle du service d'analyse, les
// regles apprises du workspace.
export async function followUpComposeConfig(
	identityId?: string,
): Promise<{ enabled: boolean; llm: boolean; rules: LearnedFollowUpRule[] }> {
	try {
		const ctx = await context();
		if (!ctx) return { enabled: false, llm: false, rules: [] };
		const enabled =
			(identityId ? await archiveOnSendEnabled(identityId) : true) && (await followUpOnSendEnabled());
		const rows = await db
			.select({
				id: followUpCases.id,
				pattern: followUpCases.rulePattern,
				lang: followUpCases.ruleLang,
			})
			.from(followUpCases)
			.where(and(eq(followUpCases.workspaceId, ctx.workspaceId), eq(followUpCases.ruleState, "active")))
			.orderBy(desc(followUpCases.createdAt))
			.limit(200);
		return {
			enabled,
			llm: !!getServerEnv().ANTHROPIC_API_KEY?.trim(),
			rules: rows
				.filter((r) => r.pattern)
				.map((r) => ({ id: String(r.id), pattern: String(r.pattern), lang: lang(r.lang) })),
		};
	} catch {
		return { enabled: false, llm: false, rules: [] };
	}
}

type FollowUpCaseRow = {
	id: string;
	kind: string;
	excerpt: string;
	builtinReason: string | null;
	llmState: string;
	explanation: string | null;
	rulePattern: string | null;
	ruleLang: string | null;
	ruleState: string;
	ruleNote: string | null;
	createdAt: string;
};

// Les 100 cas les plus recents de l'utilisateur (RLS proprietaire), extrait coupe a 200 caracteres.
export async function listFollowUpCases(): Promise<FollowUpCaseRow[]> {
	try {
		const ctx = await context();
		if (!ctx) return [];
		const rls = await rlsClient();
		const rows = await rls((tx) =>
			tx
				.select({
					id: followUpCases.id,
					kind: followUpCases.kind,
					excerpt: sql<string>`left(${followUpCases.excerpt}, 200)`,
					builtinReason: followUpCases.builtinReason,
					llmState: followUpCases.llmState,
					explanation: followUpCases.explanation,
					rulePattern: followUpCases.rulePattern,
					ruleLang: followUpCases.ruleLang,
					ruleState: followUpCases.ruleState,
					ruleNote: followUpCases.ruleNote,
					createdAt: followUpCases.createdAt,
				})
				.from(followUpCases)
				.orderBy(desc(followUpCases.createdAt))
				.limit(100),
		);
		return rows.map((r) => ({
			id: String(r.id),
			kind: r.kind,
			excerpt: r.excerpt,
			builtinReason: r.builtinReason ?? null,
			llmState: r.llmState,
			explanation: r.explanation ?? null,
			rulePattern: r.rulePattern ?? null,
			ruleLang: r.ruleLang ?? null,
			ruleState: r.ruleState,
			ruleNote: r.ruleNote ?? null,
			createdAt: new Date(r.createdAt).toISOString(),
		}));
	} catch {
		return [];
	}
}

// Regles actives du workspace, pour la liste des reglages : le motif et sa date, `mine` pour les rendre
// modifiables par leur auteur seul dans l'interface (la desactivation reste ouverte a tout membre).
export async function listLearnedFollowUpRules(): Promise<
	{ id: string; pattern: string; lang: "fr" | "en"; createdAt: string; mine: boolean }[]
> {
	try {
		const ctx = await context();
		if (!ctx) return [];
		const rows = await db
			.select({
				id: followUpCases.id,
				pattern: followUpCases.rulePattern,
				lang: followUpCases.ruleLang,
				createdAt: followUpCases.createdAt,
				ownerId: followUpCases.ownerId,
			})
			.from(followUpCases)
			.where(and(eq(followUpCases.workspaceId, ctx.workspaceId), eq(followUpCases.ruleState, "active")))
			.orderBy(desc(followUpCases.createdAt))
			.limit(200);
		return rows
			.filter((r) => r.pattern)
			.map((r) => ({
				id: String(r.id),
				pattern: String(r.pattern),
				lang: lang(r.lang),
				createdAt: new Date(r.createdAt).toISOString(),
				mine: String(r.ownerId) === ctx.userId,
			}));
	} catch {
		return [];
	}
}

// Les erreurs des trois ecritures sont des codes (auth, invalid, not-review, not-active, not-found, failed) :
// la liste des reglages les traduit par k(en, fr).

// Une regle « a revoir » repart en service si son motif compile encore, sur un cas de l'utilisateur (RLS).
export async function activateFollowUpRule(id: string): Promise<{ ok: boolean; error?: string }> {
	try {
		const ctx = await context();
		if (!ctx) return { ok: false, error: "auth" };
		const rls = await rlsClient();
		const [row] = await rls((tx) =>
			tx
				.select({ pattern: followUpCases.rulePattern })
				.from(followUpCases)
				.where(eq(followUpCases.id, String(id)))
				.limit(1),
		);
		if (!row?.pattern || !compileLearnedRule(row.pattern)) return { ok: false, error: "invalid" };
		const res: any = await rls((tx) =>
			tx.execute(sql`
				update follow_up_cases
				set rule_state = 'active', rule_note = null, updated_at = now()
				where id = ${String(id)}::uuid and rule_state = 'review'
				returning id
			`),
		);
		if (!(res?.rows ?? res ?? []).length) return { ok: false, error: "not-review" };
		return { ok: true };
	} catch {
		return { ok: false, error: "failed" };
	}
}

// Toute regle active du workspace peut etre coupee par n'importe quel membre : elle declenche des relances
// pour tous. Le filtre workspace_id empeche de toucher la regle d'un autre workspace.
export async function deactivateFollowUpRule(id: string): Promise<{ ok: boolean; error?: string }> {
	try {
		const ctx = await context();
		if (!ctx) return { ok: false, error: "auth" };
		const res: any = await db.execute(sql`
			update follow_up_cases
			set rule_state = 'review', rule_note = 'disabled', updated_at = now()
			where id = ${String(id)}::uuid and workspace_id = ${ctx.workspaceId}::uuid and rule_state = 'active'
			returning id
		`);
		if (!(res?.rows ?? res ?? []).length) return { ok: false, error: "not-active" };
		return { ok: true };
	} catch {
		return { ok: false, error: "failed" };
	}
}

export async function deleteFollowUpCase(id: string): Promise<{ ok: boolean; error?: string }> {
	try {
		const ctx = await context();
		if (!ctx) return { ok: false, error: "auth" };
		const rls = await rlsClient();
		const res: any = await rls((tx) =>
			tx.execute(sql`
				delete from follow_up_cases
				where id = ${String(id)}::uuid
				returning id
			`),
		);
		if (!(res?.rows ?? res ?? []).length) return { ok: false, error: "not-found" };
		return { ok: true };
	} catch {
		return { ok: false, error: "failed" };
	}
}

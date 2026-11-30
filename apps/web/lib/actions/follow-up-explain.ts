"use server";

import { and, desc, eq, sql } from "drizzle-orm";
import { db, followUpCases, workspaceMembers } from "@db";
import { getServerEnv } from "@schema";
import { FOLLOW_UP_LLM_TIMEOUT_MS } from "@common/follow-up";
import { explainFollowUpMiss } from "@common/follow-up-explain";
import { getWorkspaceId, rlsClient } from "@/lib/actions/clients";
import { isSignedIn } from "@/lib/actions/auth";
import { runFollowUpExplain } from "@/lib/follow-up-explain-run";

// Bouton « Reponse attendue ? » (docs/plans/archive-apres-envoi.md, partie 18) : traite UN cas `todo` de
// l'utilisateur, une seule fois. La cle du service d'analyse n'existe que dans le service web, d'ou l'appel ici.
// La prise est une seule instruction (for update skip locked) : deux onglets ne prennent jamais le meme cas. Un
// cas `running` ou `failed` ne repart jamais vers `todo` et rien ne reessaie : un echec reste visible dans la liste.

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

export async function explainNextFollowUpCase(): Promise<{ outcome: string; pattern?: string }> {
	try {
		const ctx = await context();
		const apiKey = getServerEnv().ANTHROPIC_API_KEY?.trim();
		if (!ctx || !apiKey) return { outcome: "none" };
		const rls = await rlsClient();
		return await runFollowUpExplain({
			claim: async () => {
				const res: any = await rls((tx) =>
					tx.execute(sql`
						update follow_up_cases
						set llm_state = 'running', llm_claimed_at = now(), updated_at = now()
						where id = (
							select id from follow_up_cases
							where owner_id = ${ctx.userId}::uuid and kind = 'missed' and llm_state = 'todo'
							order by created_at
							limit 1
							for update skip locked
						)
						returning id, excerpt
					`),
				);
				const row = (res?.rows ?? res ?? [])[0];
				return row ? { id: String(row.id), excerpt: String(row.excerpt ?? "") } : null;
			},
			// Motifs actifs du workspace : la RLS proprietaire cacherait ceux des collegues, d'ou `db`.
			learned: async () => {
				const rows = await db
					.select({ pattern: followUpCases.rulePattern })
					.from(followUpCases)
					.where(and(eq(followUpCases.workspaceId, ctx.workspaceId), eq(followUpCases.ruleState, "active")))
					.orderBy(desc(followUpCases.createdAt))
					.limit(200);
				return rows.map((r) => r.pattern).filter((p): p is string => !!p);
			},
			falsePositives: async () => {
				const rows = await rls((tx) =>
					tx
						.select({ excerpt: followUpCases.excerpt })
						.from(followUpCases)
						.where(eq(followUpCases.kind, "false-positive"))
						.orderBy(desc(followUpCases.createdAt))
						.limit(50),
				);
				return rows.map((r) => String(r.excerpt ?? ""));
			},
			explain: (input) => explainFollowUpMiss({ apiKey, timeoutMs: FOLLOW_UP_LLM_TIMEOUT_MS }, input),
			finish: async (id, patch) => {
				if (patch.llmState === "failed") {
					await rls((tx) =>
						tx.execute(sql`
							update follow_up_cases
							set llm_state = 'failed', updated_at = now()
							where id = ${id}::uuid and llm_state = 'running'
						`),
					);
					return;
				}
				await rls((tx) =>
					tx.execute(sql`
						update follow_up_cases
						set llm_state = 'done', explanation = ${patch.explanation}, rule_pattern = ${patch.rulePattern},
							rule_lang = ${patch.ruleLang}, rule_state = ${patch.ruleState}, rule_note = ${patch.ruleNote},
							updated_at = now()
						where id = ${id}::uuid and llm_state = 'running'
					`),
				);
			},
		});
	} catch {
		return { outcome: "none" };
	}
}

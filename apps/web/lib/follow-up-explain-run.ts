// Reponse attendue (docs/plans/archive-apres-envoi.md, MT38) : orchestration de l'explication d'un cas manque,
// a dependances injectees (la prise unique, les lectures et l'appel du LLM vivent dans l'action serveur). Un seul
// appel du LLM par cas, aucune exception ne sort : tout echec marque le cas `failed`, sans nouvel essai.
import { FOLLOW_UP_NEGATIVE_CORPUS } from "../../../packages/common/src/follow-up-corpus";
import { FOLLOW_UP_RULE_LABELS } from "../../../packages/common/src/follow-up-detect";
import type { FollowUpExplanation } from "../../../packages/common/src/follow-up-explain";
import { judgeProposedRule } from "../../../packages/common/src/follow-up-judge";
import type { FollowUpRuleState } from "../../../packages/common/src/follow-up-learn";

export type FollowUpExplainPatch =
	| { llmState: "failed" }
	| {
			llmState: "done";
			explanation: string;
			rulePattern: string | null;
			ruleLang: "fr" | "en";
			ruleState: FollowUpRuleState;
			ruleNote: string | null;
	  };

export type FollowUpExplainOutcome = "none" | "failed" | "explained" | "review" | "active";

export type FollowUpExplainDeps = {
	claim: () => Promise<{ id: string; excerpt: string } | null>;
	learned: () => Promise<string[]>;
	falsePositives: () => Promise<string[]>;
	explain: (input: {
		text: string;
		ruleLabels: readonly string[];
		learned: readonly string[];
	}) => Promise<FollowUpExplanation | null>;
	finish: (id: string, patch: FollowUpExplainPatch) => Promise<void>;
};

export async function runFollowUpExplain(
	deps: FollowUpExplainDeps,
): Promise<{ outcome: FollowUpExplainOutcome; pattern?: string }> {
	const fail = async (id: string) => {
		await deps.finish(id, { llmState: "failed" }).catch(() => {});
		return { outcome: "failed" as const };
	};
	const claimed = await deps.claim();
	if (!claimed) return { outcome: "none" };
	const { id, excerpt } = claimed;
	try {
		const learned = await deps.learned();
		const explained = await deps.explain({ text: excerpt, ruleLabels: FOLLOW_UP_RULE_LABELS, learned });
		if (!explained) return await fail(id);
		const negatives = [...FOLLOW_UP_NEGATIVE_CORPUS, ...(await deps.falsePositives())];
		const judged = judgeProposedRule(explained.pattern, { missedText: excerpt, negatives });
		await deps.finish(id, {
			llmState: "done",
			explanation: explained.explanation,
			rulePattern: judged.pattern,
			ruleLang: explained.lang,
			ruleState: judged.state,
			ruleNote: judged.note,
		});
		if (judged.state === "none") return { outcome: "explained" };
		return { outcome: judged.state, pattern: judged.pattern ?? undefined };
	} catch {
		return await fail(id);
	}
}

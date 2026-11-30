// ss2i : relance sans reponse, jugement d'un motif propose par le LLM (cf. docs/plans/archive-apres-envoi.md section 19,
// MT30). Pur et synchrone. Un motif n'est active que s'il compile, touche le cas manque et ne touche aucun negatif ;
// sinon il est range « a revoir » avec la raison, ou ecarte s'il est vide ou invalide.
import { learnedFollowUpMatch } from "./follow-up-detect";
import { compileLearnedRule, normalizeLearnedRule, type FollowUpRuleState, type LearnedFollowUpRule } from "./follow-up-learn";

export function judgeProposedRule(
	pattern: string | null,
	o: { missedText: string; negatives: readonly string[] },
): { state: FollowUpRuleState; pattern: string | null; note: string | null } {
	const norm = typeof pattern === "string" ? normalizeLearnedRule(pattern) : "";
	if (!norm) return { state: "none", pattern: null, note: null };
	if (!compileLearnedRule(norm)) return { state: "none", pattern: null, note: "syntax" };
	// Regle candidate : seul le motif sert au rapprochement.
	const rule: LearnedFollowUpRule[] = [{ id: "", pattern: norm, lang: "fr" }];
	if (!learnedFollowUpMatch(o.missedText, rule)) return { state: "review", pattern: norm, note: "no-match" };
	const neg = o.negatives.find((t) => learnedFollowUpMatch(t, rule));
	if (neg !== undefined) return { state: "review", pattern: norm, note: `negative:${neg.slice(0, 60)}` };
	return { state: "active", pattern: norm, note: null };
}

// ss2i : relance sans reponse, apprentissage (types, constantes et pliage partages ; cf.
// docs/plans/archive-apres-envoi.md sections 18 et 19, MT29). Ne doit pas importer ./follow-up-detect : c'est lui qui
// importe ce fichier. Le compilateur de motif (compileLearnedRule, learnedRuleHit) vient avec MT30.

// Minuscules, sans accent, apostrophes et tirets typographiques ramenes aux ASCII : les regles ne s'ecrivent qu'une fois.
export const followUpFold = (s: string): string =>
	s
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[‘’ʼ`]/g, "'")
		.replace(/[‐‑]/g, "-")
		.replace(/[  ]/g, " ")
		.replace(/\r\n?/g, "\n");

// Etat force par l'utilisateur (bouton « Reponse attendue ? ») ; absent = heuristique.
export type FollowUpForce = "on" | "off";
export function parseFollowUpForce(v: unknown): FollowUpForce | null {
	return v === "on" || v === "off" ? v : null;
}

// `reason` d'un verdict : relance demandee a la main, ou declenchee par une regle apprise (suivie du motif).
export const FOLLOW_UP_FORCED_REASON = "demandee par l'utilisateur";
export const FOLLOW_UP_LEARNED_PREFIX = "regle apprise : ";

export type LearnedFollowUpRule = { id: string; pattern: string; lang: "fr" | "en" };

export type FollowUpCaseKind = "missed" | "false-positive";
export type FollowUpLlmState = "none" | "todo" | "running" | "done" | "failed";
export type FollowUpRuleState = "none" | "active" | "review";

// Bornes d'un motif appris (80 caracteres, 2 a 8 tokens, 2 trous de 0 a 3 mots) et des textes stockes.
export const LEARNED_RULE_MAX_LEN = 80;
export const LEARNED_RULE_MAX_TOKENS = 8;
export const LEARNED_RULE_MAX_GAPS = 2;
export const LEARNED_RULE_GAP_WORDS = 3;
export const FOLLOW_UP_EXCERPT_MAX = 2000;
export const FOLLOW_UP_TEXT_MAX = 4000;

// ss2i : relance sans reponse, apprentissage (types, constantes et pliage partages ; cf.
// docs/plans/archive-apres-envoi.md sections 18 et 19, MT29). Ne doit pas importer ./follow-up-detect : c'est lui qui
// importe ce fichier. Le compilateur de motif (compileLearnedRule, learnedRuleHit) vient de MT30.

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

// --- motif appris : mini-syntaxe compilee ici, jamais une regex venue du LLM ------------------
// Tokens separes par un espace : mot (lettres, apostrophe ou tiret internes), groupe `(mot|mot)` de 2 a 5 mots, trou `*`
// de 0 a 3 mots. Surete (section 22 du plan, a ne pas affaiblir) : alphabet des mots reduit aux lettres, trou borne dont
// les deux classes (`\S+`, `\s+`) sont disjointes, aucun autre quantificateur. Un motif s'execute dans le smtp-worker
// (un job a la fois) et dans le navigateur a chaque frappe : il doit rester lineaire sur un texte hostile.

const RULE_WORD = /^[a-z](?:[a-z'-]{0,23}[a-z])?$/;
const RULE_GROUP_MIN = 2;
const RULE_GROUP_MAX = 5;
const RULE_LONG_WORD = 4;
const RULE_GAP = String.raw`\s+(?:\S+\s+){0,${LEARNED_RULE_GAP_WORDS}}?`;
const RULE_CACHE_MAX = 500;

// Forme canonique d'un motif (pliee, espaces reduits a un) : celle qui se compile, se stocke et s'affiche.
export function normalizeLearnedRule(pattern: string): string {
	return followUpFold(pattern).trim().replace(/\s+/g, " ");
}

const escapeWord = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const letters = (w: string): number => w.replace(/[^a-z]/g, "").length;

// Motif normalise -> mots de chaque token (null = trou), ou null si la syntaxe ou une contrainte est violee.
function parseLearnedRule(norm: string): (string[] | null)[] | null {
	const raw = norm.split(" ");
	if (raw.length < 2 || raw.length > LEARNED_RULE_MAX_TOKENS) return null;
	const toks: (string[] | null)[] = [];
	for (const t of raw) {
		if (t === "*") toks.push(null);
		else if (t.startsWith("(") && t.endsWith(")")) {
			const words = t.slice(1, -1).split("|");
			if (words.length < RULE_GROUP_MIN || words.length > RULE_GROUP_MAX || !words.every((w) => RULE_WORD.test(w))) return null;
			toks.push(words);
		} else if (RULE_WORD.test(t)) toks.push([t]);
		else return null;
	}
	if (toks[0] === null || toks[toks.length - 1] === null) return null;
	if (toks.filter((t) => t === null).length > LEARNED_RULE_MAX_GAPS) return null;
	if (toks.some((t, i) => t === null && toks[i - 1] === null)) return null;
	const literals = toks.filter((t): t is string[] => t !== null);
	if (literals.length < 2) return null;
	if (!literals.some((ws) => ws.every((w) => letters(w) >= RULE_LONG_WORD))) return null;
	return toks;
}

const compiled = new Map<string, RegExp | null>();

// Regex sans flag d'un motif appris (a tester sur un texte deja plie), ou null si le motif est invalide.
export function compileLearnedRule(pattern: string): RegExp | null {
	if (typeof pattern !== "string") return null;
	const norm = normalizeLearnedRule(pattern);
	if (norm.length > LEARNED_RULE_MAX_LEN) return null;
	const hit = compiled.get(norm);
	if (hit !== undefined) return hit;
	const toks = parseLearnedRule(norm);
	let re: RegExp | null = null;
	if (toks) {
		let src = String.raw`\b`;
		toks.forEach((t, i) => {
			if (t === null) return;
			if (i > 0) src += toks[i - 1] === null ? RULE_GAP : String.raw`\s+`;
			src += t.length === 1 ? escapeWord(t[0]) : `(?:${t.map(escapeWord).join("|")})`;
		});
		re = new RegExp(src + String.raw`\b`);
	}
	if (compiled.size >= RULE_CACHE_MAX) compiled.delete(compiled.keys().next().value as string);
	compiled.set(norm, re);
	return re;
}

// Premiere regle apprise dont la regex touche la phrase (deja pliee) ; une regle qui ne compile pas est ignoree.
export function learnedRuleHit(sentence: string, rules: readonly LearnedFollowUpRule[]): LearnedFollowUpRule | null {
	for (const r of rules) {
		const re = compileLearnedRule(r.pattern);
		if (re && re.test(sentence)) return r;
	}
	return null;
}

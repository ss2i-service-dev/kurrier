// ss2i : relance sans reponse, detection par regles (pure et synchrone : aucun LLM, aucun reseau, aucune cle ; cf.
// docs/plans/archive-apres-envoi.md sections 11 et 17, MT16). Lit le seul texte redige par l'utilisateur (citation,
// signature, lignes « > » et URL retirees) et dit s'il attend une reponse, avec l'echeance qu'il cite. Rend le contrat
// de MT14 (FollowUpVerdict) ; `reason` est la regle declenchee, vide si rien n'est attendu. En cas de doute : faux.
import { parisDay, type FollowUpVerdict } from "./follow-up";
import { FOLLOW_UP_LEARNED_PREFIX, followUpFold as fold, learnedRuleHit, type LearnedFollowUpRule } from "./follow-up-learn";

// Debut de l'historique cite (apres pliage).
const QUOTE_START = /^(?:-{2,}\s*(?:original message|forwarded message|message d'origine|message transfere|message transmis)|_{5,}\s*$|begin forwarded message)/;
const QUOTE_ATTRIBUTION = /^(?:le|on)\s.{3,300}?(?:a ecrit|wrote)\s?:?\s*$/;
const QUOTE_HEADER = /^(?:de|from)\s?:/;
const QUOTE_HEADER_NEXT = /^(?:envoye|sent|date|objet|subject|a|to|cc)\s?:/;

// Debut de signature : delimiteur « -- », formule de politesse finale, signature de messagerie mobile.
const SIGNATURE_START = /^(?:--\s*$|sent from my |sent from outlook|get outlook for|obtenir outlook|envoye de mon |envoye depuis )/;
const CLOSING_TAIL = /^(?:(?:tres |bien |sincerement |tres sincerement )?cordialement|bien a (?:vous|toi)|a (?:bientot|tres bientot)|amicalement|cdlt|cdt|cordiales salutations|salutations|respectueusement|(?:best|kind|warm|many|with kind|with best) (?:regards|wishes)|regards|sincerely|yours (?:sincerely|faithfully|truly)|cheers)(?=[\s,.!;-]|$)[^\n]{0,40}$/;
const CLOSING_EXACT = /^(?:best|bonne (?:journee|soiree|continuation|fin de (?:journee|semaine))|bon week-?end)(?: a (?:vous|toi|tous))?[\s,.!]*$/;

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/g;

// Texte nouveau d'un mail brut, plie : l'historique cite, la signature et les URL sont retires. Contrairement a
// stripQuotedText (compose.ts), rien n'est rendu « tel quel » quand il ne reste rien : un message tout en citation est vide.
export function followUpBody(text: string): string {
	const lines = fold(text).split("\n").map((l) => l.trim());
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		if (l.startsWith(">")) continue;
		if (QUOTE_START.test(l)) break;
		if (QUOTE_HEADER.test(l) && lines.slice(i + 1, i + 6).some((n) => QUOTE_HEADER_NEXT.test(n))) break;
		if (/^(?:le|on)\s/.test(l) && [1, 2, 3].some((k) => QUOTE_ATTRIBUTION.test(lines.slice(i, i + k).join(" ")))) break;
		if (SIGNATURE_START.test(l) || CLOSING_TAIL.test(l) || CLOSING_EXACT.test(l)) break;
		kept.push(l);
	}
	return kept.join("\n").replace(URL_RE, " ").trim();
}

// Formule de courtoisie finale (offre d'aide, « n'hesitez pas ») : la phrase entiere est ecartee, elle n'attend rien.
const COURTESY =
	/\b(?:n'hesitez pas|n'hesite pas|feel free|do not hesitate|don'?t hesitate|reach out|si (?:vous|tu) (?:avez|as) (?:des|d'autres|la moindre|le moindre|une|un autre|besoin|un souci|un probleme|une difficulte)|if you (?:have|need|require) (?:any|anything|further|more|additional)|should you (?:have|need)|si besoin|au besoin|en cas de (?:question|besoin|souci|probleme|difficulte)|(?:je reste|restons?|je me tiens) a (?:votre|ta) disposition|(?:i|we) remain available)/;

type Rule = { label: string; re: RegExp };

const INVERSION = String.raw`(?:pouvez|pourriez|peux|pourrais|avez|auriez|as|aurais|etes|es|seriez|serais|voulez|veux|souhaitez|souhaites|pensez|penses|preferez|preferes|savez|sais)[- ](?:vous|tu)`;
const IMPERATIF = String.raw`(?:dites|dis|faites|fais|tenez|tiens|envoyez|envoie|renvoyez|renvoie|transmettez|transmets|confirmez|confirme|indiquez|indique|precisez|precise|repondez|reponds|retournez|retourne|donnez|donne|communiquez|communique|rappelez|rappelle|appelez|appelle|prevenez|previens|informez|informe|revenez|reviens|ecrivez|ecris|contactez)`;
const INFINITIF = String.raw`(?:confirmer|dire|faire savoir|faire parvenir|faire un retour|renvoyer|transmettre|communiquer|envoyer|indiquer|preciser|tenir au courant|tenir informe|retourner|donner|repondre|rappeler|appeler|revenir|ecrire|joindre|signaler|prevenir|informer)`;

// Regles de demande, sur une phrase pliee ; la premiere qui touche donne la `reason`.
const RULES: Rule[] = [
	{ label: "question", re: /\?(?=\s|$|["')\]»”])/ },
	{ label: "question sans point d'interrogation", re: new RegExp(String.raw`^(?:est-ce (?:que|qu')|(?:do|does|did|are|have|has|shall|should) (?:you|we)\b)|\b${INVERSION.replace("[- ]", "-")}\b`) },
	{ label: "demande : pouvez-vous", re: new RegExp(String.raw`\b(?:pouvez|pourriez|peux|pourrais)[- ](?:vous|tu) (?:me|m'|nous)\b|\b(?:serait|est)-(?:il|ce) (?:possible|envisageable)\b|\b(?:peut|pourrait|pourrions|pouvons)-(?:on|nous)\b`) },
	{ label: "demande : merci de me", re: /\bmerci de (?:me|m'|nous|bien vouloir|vouloir|confirmer|valider|renvoyer|retourner|revenir|repondre|signer|transmettre|envoyer|verifier|prevoir|passer|proceder)\b/ },
	{ label: "demande : je vous remercie de", re: /\bje (?:vous |te )?remercie de (?:me|m'|nous|bien vouloir|vouloir)\b/ },
	{ label: "demande : je vous prie de", re: /\b(?:je (?:vous|te) prie de|nous vous prions de|je vous saurais gre|je vous serais reconnaissant|veuillez (?!trouver|agreer|recevoir|accepter|croire|noter|excuser|m'excuser))/ },
	{ label: "demande : me confirmer", re: new RegExp(String.raw`(?:\bme |\bm'|\bnous )${INFINITIF}\b|\b${IMPERATIF}-(?:moi|nous)\b|\b(?:revenir|reviens|revenez) vers (?:moi|nous)\b`) },
	{ label: "demande : je voudrais savoir", re: /\b(?:je|nous) (?:souhaiterais|voudrais|aimerais|souhaite|voudrions|aimerions) (?:savoir|connaitre|obtenir|recevoir|que (?:vous|tu))\b/ },
	{ label: "demande : j'ai besoin de votre", re: /\bj'ai besoin (?:de|d')\s?(?:votre|ton|ta|vos|tes|une?) (?:confirmation|reponse|validation|retour|accord|avis)\b/ },
	{ label: "attente : votre retour", re: /\b(?:dans l'attente|j'attends|nous attendons|j'attendrai|en attente de (?:votre|ton|ta|vos|tes|une reponse|un retour|retour|reponse|confirmation|nouvelles)|j'espere (?:votre|ton|une|avoir|recevoir|vous lire|te lire)|de (?:vos|tes) nouvelles|au plaisir de (?:vous|te) (?:lire|entendre))\b/ },
	{ label: "pour validation", re: /\bpour (?:confirmation|validation|accord|approbation|signature|relecture|avis)\b|\bfor (?:your )?(?:approval|review|confirmation|validation|signature|sign-?off|feedback|input|comments|consideration)\b/ },
	{ label: "demande : could you", re: /\b(?:could|can|would|will) (?:you|u)\b/ },
	{ label: "demande : please", re: /\bplease (?:confirm|let (?:me|us) know|send|advise|review|reply|respond|share|provide|check|revert|get back|return|sign|approve|validate|forward|verify|update|tell|come back|call)\b/ },
	{ label: "demande : let me know", re: /\blet (?:me|us) know\b|\bkeep me (?:posted|updated|informed|in the loop)\b|\b(?:get|come|write) back to (?:me|us)\b|\bwrite back\b|\brevert (?:back )?(?:to (?:me|us)|asap|soon|with)\b/ },
	{ label: "attente : looking forward", re: /\b(?:look(?:ing)? forward to (?:hearing|your|receiving|getting|a (?:reply|response))|(?:awaiting|await) your|waiting (?:for|on) your|waiting to hear|(?:hope|hoping) to hear)\b/ },
	{ label: "demande : i need your", re: /\bi (?:need|require|would need|'d need) (?:your|a|an|the) (?:confirmation|answer|reply|response|input|feedback|approval|validation)\b/ },
];

// Libelles des regles integrees, donnes au LLM qui explique un cas manque (MT30 et suivantes).
export const FOLLOW_UP_RULE_LABELS: string[] = RULES.map((r) => r.label);

// Phrases redigees jugees par les regles, integrees et apprises : formules de courtoisie retirees.
function sentencesOf(body: string): string[] {
	return body
		.split(/(?<=[.!?])\s+|\n+/)
		.map((s) => s.trim())
		.filter((s) => s && !COURTESY.test(s));
}

// Premiere phrase qui touche une regle apprise, dans l'ordre des phrases (detectFollowUp et learnedFollowUpMatch
// doivent nommer la meme regle).
function learnedHit(sentences: string[], learned: readonly LearnedFollowUpRule[]): LearnedFollowUpRule | null {
	if (!learned.length) return null;
	for (const s of sentences) {
		const hit = learnedRuleHit(s, learned);
		if (hit) return hit;
	}
	return null;
}

// Sortie de la regle : premiere phrase redigee qui declenche une regle integree ; a defaut, une regle apprise.
function triggered(body: string, learned: readonly LearnedFollowUpRule[]): string | null {
	const sentences = sentencesOf(body);
	for (const s of sentences) {
		for (const r of RULES) if (r.re.test(s)) return r.label;
	}
	const hit = learnedHit(sentences, learned);
	return hit ? FOLLOW_UP_LEARNED_PREFIX + hit.pattern : null;
}

// --- echeance citee dans le texte ------------------------------------------------------

const WEEKDAYS: Record<string, number> = {
	dimanche: 0, lundi: 1, mardi: 2, mercredi: 3, jeudi: 4, vendredi: 5, samedi: 6,
	sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const MONTHS: Record<string, number> = {
	janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12,
	january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const WD = Object.keys(WEEKDAYS).join("|");
const MO = Object.keys(MONTHS).join("|");
const PREP = String.raw`(?:d'ici|avant|pour|jusqu'(?:a|au)|au plus tard|by|before|until|till|no later than|for|due)`;
// Marqueurs d'echeance stricts (date numerique) : « pour (le) » en est un en francais, « for » n'en est pas un en anglais.
const DEADLINE_FR = String.raw`(?:d'ici|avant|pour|jusqu'(?:a|au)|au plus tard)`;
const DEADLINE_EN = String.raw`(?:by|before|until|till|no later than|due)`;
const ART =String.raw`(?:\s+(?:le|ce|next|this|the|on))?`;
const DAY_MS = 24 * 60 * 60 * 1000;

const ymd = (t: number): string => new Date(t).toISOString().slice(0, 10);
// Jour reel (YYYY, M, D) -> instant UTC de minuit, ou null (31/02, 13/45).
const real = (y: number, m: number, d: number): number | null => {
	const t = Date.UTC(y, m - 1, d);
	const o = new Date(t);
	return o.getUTCFullYear() === y && o.getUTCMonth() === m - 1 && o.getUTCDate() === d ? t : null;
};

// Premiere echeance citee (la plus proche si plusieurs), en YYYY-MM-DD ; jour courant = jour a Paris de l'envoi.
function citedDueDate(body: string, sentAt: Date): string | null {
	const [sy, sm, sd] = parisDay(sentAt).split("-").map(Number);
	const today = Date.UTC(sy, sm - 1, sd);
	const wd = new Date(today).getUTCDay();
	const found: number[] = [];
	const scan = (re: RegExp, f: (m: RegExpExecArray) => number | null) => {
		for (const m of body.matchAll(new RegExp(re.source, "g"))) {
			const t = f(m as RegExpExecArray);
			if (t !== null && t >= today) found.push(t);
		}
	};
	// Date sans annee : cette annee, sinon l'annee suivante.
	const noYear = (m: number, d: number): number | null => {
		const t = real(sy, m, d);
		return t !== null && t >= today ? t : real(sy + 1, m, d);
	};
	const year = (y: string | undefined, fallback: number): number => (y ? (y.length === 2 ? 2000 + Number(y) : Number(y)) : fallback);

	scan(new RegExp(String.raw`\b${PREP}${ART}\s+(${WD})\b`), (m) => {
		// Le jour meme compte (+0), sauf « next Monday » dit un lundi : la semaine suivante.
		const gap = (WEEKDAYS[m[1]] - wd + 7) % 7;
		return today + (gap === 0 && /\bnext\s+\S+$/.test(m[0]) ? 7 : gap) * DAY_MS;
	});
	scan(new RegExp(String.raw`\b${PREP}\s+(?:demain|tomorrow)\b`), () => today + DAY_MS);
	scan(new RegExp(String.raw`\b${PREP}\s+(?:ce soir|aujourd'hui|today|tonight|eod|cob|(?:the )?end of (?:the )?(?:day|business)|la fin de (?:la )?journee)`), () => today);
	scan(new RegExp(String.raw`\b${PREP}(?:\s+la|\s+the)?\s+(?:fin de (?:la )?semaine|end of (?:the )?week|eow)\b`), () => today + ((5 - wd + 7) % 7) * DAY_MS);
	scan(new RegExp(String.raw`\b${PREP}${ART}\s+(\d{1,2})(?:er|st|nd|rd|th)?\s+(?:of\s+)?(${MO})\b(?:\s+(\d{4}))?`), (m) =>
		m[3] ? real(Number(m[3]), MONTHS[m[2]], Number(m[1])) : noYear(MONTHS[m[2]], Number(m[1])),
	);
	scan(new RegExp(String.raw`\b${PREP}${ART}\s+(${MO})\s+(\d{1,2})(?:st|nd|rd|th)?\b(?!\s*[:h])(?:,?\s+(\d{4}))?`), (m) =>
		m[3] ? real(Number(m[3]), MONTHS[m[1]], Number(m[2])) : noYear(MONTHS[m[1]], Number(m[2])),
	);
	// Date numerique : seulement derriere un marqueur d'echeance (pas « pour » ni « for »). JJ/MM derriere un marqueur
	// francais ; derriere un marqueur anglais, lue seulement quand un nombre depasse 12 (25/12, 12/25) ou que les deux sont egaux.
	const numeric = (m: RegExpExecArray, english: boolean): number | null => {
		const a = Number(m[1]);
		const b = Number(m[2]);
		const [d, mo] = english && a !== b ? (a > 12 && b <= 12 ? [a, b] : b > 12 && a <= 12 ? [b, a] : [0, 0]) : [a, b];
		if (!d) return null;
		return m[3] ? real(year(m[3], sy), mo, d) : noYear(mo, d);
	};
	const NUM = String.raw`${ART}\s+(\d{1,2})/(\d{1,2})(?:/(\d{4}|\d{2}))?\b`;
	scan(new RegExp(String.raw`\b${DEADLINE_FR}${NUM}`), (m) => numeric(m, false));
	scan(new RegExp(String.raw`\b${DEADLINE_EN}${NUM}`), (m) => numeric(m, true));
	// Jour seul (« d'ici le 12 ») : ce mois-ci, sinon le prochain mois ou ce jour existe ; ni heure ni quantite.
	scan(
		new RegExp(String.raw`\b${PREP}\s+(?:le|the)\s+(\d{1,2})(?:er|st|nd|rd|th)?\b(?!\s*[/:h\d])(?!\s+(?:of\s+)?(?:${MO}))(?!\s+(?:jours?|euros?|personnes?|ans|days?|people)\b)`),
		(m) => {
			for (let k = 0; k < 12; k++) {
				const t = real(sy + Math.floor((sm - 1 + k) / 12), ((sm - 1 + k) % 12) + 1, Number(m[1]));
				if (t !== null && t >= today) return t;
			}
			return null;
		},
	);
	return found.length ? ymd(Math.min(...found)) : null;
}

// `text` : texte brut du message envoye (un HTML passe d'abord par htmlToText) ; `sentAt` : date de l'envoi, pour les
// echeances relatives (« avant vendredi », « demain »). `dueDate` n'est cherchee que si une reponse est attendue.
// `opts.learned` : regles apprises du workspace, essayees seulement si aucune regle integree n'a touche (MT30).
export function detectFollowUp(
	text: string,
	sentAt: Date = new Date(),
	opts: { learned?: readonly LearnedFollowUpRule[] } = {},
): FollowUpVerdict {
	const body = followUpBody(text);
	const reason = triggered(body, opts.learned ?? []);
	if (reason === null) return { expectsReply: false, dueDate: null, reason: "" };
	return { expectsReply: true, dueDate: citedDueDate(body, sentAt), reason };
}

// Regle apprise qui touche le texte redige (memes phrases que detectFollowUp, regles integrees ignorees) ; texte coupe
// a 20 000 caracteres. Sert au jugement d'un motif propose et a la desactivation d'une regle sur un faux positif.
export function learnedFollowUpMatch(text: string, rules: readonly LearnedFollowUpRule[]): LearnedFollowUpRule | null {
	return learnedHit(sentencesOf(followUpBody(text).slice(0, 20000)), rules);
}

// Echeance citee dans le texte redige, sans condition de demande (relance forcee par l'utilisateur).
export function followUpCitedDueDate(text: string, sentAt: Date): string | null {
	return citedDueDate(followUpBody(text), sentAt);
}

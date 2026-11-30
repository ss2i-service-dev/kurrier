// Bouton « Reponse attendue ? » de l'editeur (docs/plans/archive-apres-envoi.md, MT40) : partie pure. Etat suivant
// d'un clic, couleur et infobulle selon le verdict de detectFollowUp, l'etat force et le contexte.
import type { FollowUpVerdict } from "../../../packages/common/src/follow-up";
import type { FollowUpForce } from "../../../packages/common/src/follow-up-learn";

// Un clic force le contraire de ce que le bouton affiche : non force, contraire du verdict ; force, l'autre etat.
export function nextFollowUpForce(o: { expected: boolean; force: FollowUpForce | null }): FollowUpForce {
	if (o.force === "on") return "off";
	if (o.force === "off") return "on";
	return o.expected ? "off" : "on";
}

export function followUpToggleView(o: {
	verdict: FollowUpVerdict;
	force: FollowUpForce | null;
	compose: boolean;
	llm: boolean;
	// Relance coupee pour ce compte : le bouton reste, l'apprentissage sert quand meme.
	enabled?: boolean;
}): { expected: boolean; forced: boolean; tone: "green" | "red"; tip: { en: string; fr: string } } {
	const expected = o.force ? o.force === "on" : o.verdict.expectsReply;
	const forced = o.force !== null;
	const parts: { en: string; fr: string }[] = [];
	if (o.force === "on") {
		parts.push({ en: "Reply expected, as you asked.", fr: "Réponse attendue, à votre demande." });
		if (!o.verdict.expectsReply && o.llm) {
			parts.push({
				en: "After sending, the text of this message is analysed by an AI service to learn to detect it.",
				fr: "Après l'envoi, le texte de ce message est analysé par un service d'IA pour apprendre à le détecter.",
			});
		}
	} else if (o.force === "off") {
		parts.push({ en: "No follow-up for this message, as you asked.", fr: "Pas de relance pour ce message, à votre demande." });
	} else if (o.verdict.expectsReply) {
		parts.push({
			en: `Request detected: ${o.verdict.reason}.`,
			fr: `Demande détectée : ${o.verdict.reason}.`,
		});
	} else {
		parts.push({ en: "No request detected.", fr: "Aucune demande détectée." });
	}
	if (o.compose && expected) {
		parts.push({
			en: "New message: automatic follow-up only applies to replies whose conversation is archived, for now.",
			fr: "Nouveau message : la relance automatique ne concerne pour l'instant que les réponses dont le fil est archivé.",
		});
	}
	if (o.enabled === false) {
		parts.push({ en: "Follow-up is turned off for this account.", fr: "La relance est coupée pour ce compte." });
	}
	parts.push({ en: "Click to change.", fr: "Cliquer pour changer." });
	return {
		expected,
		forced,
		tone: expected ? "green" : "red",
		tip: { en: parts.map((p) => p.en).join(" "), fr: parts.map((p) => p.fr).join(" ") },
	};
}

// ss2i : jours proposes par « Changer la date » du bandeau de relance (plan archive-apres-envoi.md, MT26). Pure :
// la relance revient toujours a 07:00 (followUpSlot), seul le jour se choisit, du lundi au vendredi.
// Import relatif : le test web tourne sous tsx sans les alias du tsconfig (comme follow-up-mention.ts).
import { addWorkingDays, parisDay } from "../../../packages/common/src/follow-up";

export type FollowUpPreset = { key: "tomorrow" | "three-days" | "week"; day: string; en: string; fr: string };

export function followUpPresets(now: Date = new Date()): FollowUpPreset[] {
	const today = parisDay(now);
	// Une semaine plus tard : meme jour de semaine, donc ouvre sauf si on part d'un week-end (alors lundi suivant).
	const plus7 = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000);
	const plus7Day = plus7.toISOString().slice(0, 10);
	const weekend = plus7.getUTCDay() === 0 || plus7.getUTCDay() === 6;
	return [
		{ key: "tomorrow", day: addWorkingDays(today, 1), en: "Tomorrow morning", fr: "Demain matin" },
		{ key: "three-days", day: addWorkingDays(today, 3), en: "In 3 working days", fr: "Dans 3 jours ouvrés" },
		{ key: "week", day: weekend ? addWorkingDays(plus7Day, 1) : plus7Day, en: "In a week", fr: "Dans une semaine" },
	];
}

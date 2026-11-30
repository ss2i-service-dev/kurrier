// ss2i : mention « Pas de reponse depuis le JJ/MM » de la ligne d'un fil revenu par la relance
// (plan archive-apres-envoi.md, MT25). Pure : la colonne mailbox_threads.no_reply_since arrive avec la
// ligne, les trois listes (nouvelle interface, classique bureau et mobile) la rendent par k(en, fr).
// Import relatif : le test web tourne sous tsx sans les alias du tsconfig (comme archive-for.ts).
import { followUpDayLabel } from "../../../packages/common/src/follow-up";

export function noReplyMention(noReplySince: Date | string | null | undefined): { en: string; fr: string } | null {
	if (!noReplySince) return null;
	const at = new Date(noReplySince);
	if (Number.isNaN(at.getTime())) return null;
	const day = followUpDayLabel(at);
	return { en: `No reply since ${day}`, fr: `Pas de réponse depuis le ${day}` };
}

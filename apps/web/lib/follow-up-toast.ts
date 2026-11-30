// SS2i : quand annoncer une relance posee d'apres le pouls (kInboxPulse.followUp), sans dependance serveur
// pour rester testable. La detection est asynchrone (docs/plans/archive-apres-envoi.md partie 9) : aucun toast
// possible a l'envoi, le pouls le porte au plus 20 s apres la pose.
//  - prevKey `undefined` : premier pouls de la page, on ne rejoue pas une relance posee avant l'ouverture ;
//  - prevKey `null` : le pouls precedent n'avait aucune relance recente ;
//  - cle inchangee : deja annoncee.
export function followUpToastDue(prevKey: string | null | undefined, next: { key: string } | null): boolean {
	if (!next) return false;
	if (prevKey === undefined) return false;
	return next.key !== prevKey;
}

// ss2i : relance sans reponse, corpus negatif partage (cf. docs/plans/archive-apres-envoi.md section 19, MT29).
// Textes qui n'attendent aucune reponse : la detection integree doit rendre faux pour chacun (test de MT16), et un motif
// appris est refuse s'il en touche un (judgeProposedRule, MT30). Une entree ajoutee ici durcit les deux.
export const FOLLOW_UP_NEGATIVE_CORPUS: readonly string[] = [
	// Remerciements et accuses de reception
	"Merci beaucoup.",
	"Parfait, merci !",
	"Bien reçu, merci.",
	"Ok pour moi.",
	"Thanks!",
	"Thank you, received.",
	"Je vous remercie de votre retour rapide.",
	"Merci pour votre retour.",
	// Envoi d'une piece, information
	"Voici le devis en pièce jointe.",
	"Je vous transmets le document pour information.",
	"Please find attached the invoice.",
	"Veuillez trouver ci-joint le compte rendu.",
	// Formules de courtoisie
	"N'hésitez pas si vous avez des questions.",
	"Merci. N'hésitez pas à me contacter si besoin.",
	"Let me know if you have any questions.",
	"Feel free to reach out if you need anything.",
	"Je reste à votre disposition.",
	// Statuts et engagements de l'expediteur
	"Le dossier est en attente de validation par la direction.",
	"On vous envoie ça demain.",
	"I will send it by Friday.",
	"Je vous appelle avant 18h.",
	// URL et vide
	"Voir https://exemple.fr/page?id=3&x=2 pour le détail.",
	"Le lien : www.exemple.fr/doc?v=1",
	"",
	// Historique cite et signature (anciennes entrees de CITES attendues a faux)
	"Merci, c'est noté.\n\nLe lun. 30 nov. 2026 à 08:12, Jean Dupont <jean@exemple.fr> a écrit :\n> Pouvez-vous me confirmer la date ?\n> Merci",
	"Parfait.\n\nLe lun. 30 nov. 2026 à 08:12, Jean Dupont\n<jean@exemple.fr> a écrit :\nPouvez-vous me confirmer la date ?",
	"> Peux-tu me confirmer ?\nOk, c'est fait.",
	"Done.\n\nOn Mon, Nov 30, 2026 at 8:12 AM John Doe <john@example.com> wrote:\n> Could you confirm the date?",
	"Merci.\n\n-----Original Message-----\nFrom: Jean\nSent: lundi\nSubject: RE: devis\n\nPouvez-vous me renvoyer le devis ?",
	"Bien reçu.\n\nDe : Jean Dupont\nEnvoyé : lundi 30 novembre 2026 08:12\nÀ : Sam\nObjet : devis\n\nPouvez-vous me confirmer ?",
	"Merci, c'est bon.\n-- \nSam LEGROS\nVous avez une question ? Appelez le 0800 000 000.",
	"Ok, merci.\n\nBien cordialement,\nSam\nUne question ? support@exemple.fr",
	"Ok.\nSent from my iPhone\nCould you call me back?",
	"> Pouvez-vous me confirmer ?\n> Merci",
	// Phrases informatives sans demande, francais
	"Voici le devis demandé.",
	"Je vous confirme le rendez-vous de mardi à 10 h.",
	"C'est noté, je m'en occupe demain.",
	"Le serveur a été redémarré ce matin, tout est rentré dans l'ordre.",
	"La facture a été réglée hier par virement.",
	"Le contrat est signé, je vous le joins.",
	"Je suis en congé du 14 au 21 décembre.",
	"L'intervention est terminée, le service fonctionne normalement.",
	"Je viens de mettre à jour la documentation.",
	"Le rendez-vous est déplacé à jeudi matin.",
	// Phrases informatives sans demande, anglais
	"Please find the invoice attached.",
	"I will be out of the office next week.",
	"The deployment finished successfully this morning.",
	"I have updated the document as discussed.",
	"The meeting is moved to Thursday at 10.",
	"Thanks for the update, that works for me.",
	"I am working on it and will send it tomorrow.",
];

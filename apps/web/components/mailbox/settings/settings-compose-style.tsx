"use client";
import { useState, useTransition } from "react";
import { Select, Switch } from "@mantine/core";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import SectionCard from "@/components/mailbox/settings/settings-section-card";
import { setRfcStyleEnabled } from "@/lib/actions/rfc-style";
import { setArchiveOnSendEnabled } from "@/lib/actions/archive-on-send";
import { setFollowUpOnSendEnabled } from "@/lib/actions/follow-up";
import { setUndoSendSeconds } from "@/lib/actions/undo-send";
import { useK } from "@/components/k/ui-context";

// ss2i : interrupteur du style RFC a l'envoi (option par utilisateur, memorisee cote
// serveur, lue par le worker a l'assemblage du message).
function SettingsComposeStyle({
	enabled: initial,
	undoSeconds: initialUndo = 30,
	archiveOnSend: initialArchive = false,
	followUpOnSend: initialFollowUp = true,
	identityId,
}: {
	enabled: boolean;
	undoSeconds?: number;
	archiveOnSend?: boolean;
	followUpOnSend?: boolean;
	identityId: string;
}) {
	const [undoSeconds, setUndo] = useState(initialUndo);
	const [enabled, setEnabled] = useState(initial);
	const [archiveOnSend, setArchiveOnSend] = useState(initialArchive);
	const [archivePending, startArchiveTransition] = useTransition();
	const [followUpOnSend, setFollowUpOnSend] = useState(initialFollowUp);
	const [followUpPending, startFollowUpTransition] = useTransition();
	const [pending, startTransition] = useTransition();
	const router = useRouter();
	const k = useK();

	const onChange = (next: boolean) => {
		setEnabled(next);
		startTransition(async () => {
			const r = await setRfcStyleEnabled(next);
			if (r?.success === false) {
				setEnabled(!next);
				toast.error(r.error ?? k("Could not save the preference", "Impossible d'enregistrer la préférence"));
				return;
			}
			toast.success(
				next
					? k("RFC composing style enabled.", "Style de rédaction RFC activé.")
					: k("RFC composing style disabled.", "Style de rédaction RFC désactivé."),
			);
			router.refresh();
		});
	};

	// ss2i : archivage du fil apres l'envoi d'une reponse (lu par le worker apres un envoi accepte),
	// reglage propre a cette identite.
	const onArchiveChange = (next: boolean) => {
		setArchiveOnSend(next);
		startArchiveTransition(async () => {
			let r: Awaited<ReturnType<typeof setArchiveOnSendEnabled>> | undefined;
			try {
				r = await setArchiveOnSendEnabled(identityId, next);
			} catch {
				// Exception reseau ou masquee par Next : meme issue qu'un echec rendu par l'action.
				r = { success: false, error: "Failed" };
			}
			if (r?.success === false) {
				setArchiveOnSend(!next);
				toast.error(k("Could not save the preference", "Impossible d'enregistrer la préférence"));
				return;
			}
			toast.success(
				next
					? k("Archiving after sending enabled.", "Archivage après envoi activé.")
					: k("Archiving after sending disabled.", "Archivage après envoi désactivé."),
			);
			router.refresh();
		});
	};

	// ss2i : relance sans reponse (option par utilisateur ; couper annule les relances en attente). Elle ne
	// s'applique qu'aux fils archives apres envoi : grisee quand l'archivage est coupe pour cette identite.
	const onFollowUpChange = (next: boolean) => {
		setFollowUpOnSend(next);
		startFollowUpTransition(async () => {
			let r: Awaited<ReturnType<typeof setFollowUpOnSendEnabled>> | undefined;
			try {
				r = await setFollowUpOnSendEnabled(next);
			} catch {
				// Exception reseau ou masquee par Next : meme issue qu'un echec rendu par l'action.
				r = { success: false, error: "Failed" };
			}
			if (r?.success === false) {
				setFollowUpOnSend(!next);
				toast.error(k("Could not save the preference", "Impossible d'enregistrer la préférence"));
				return;
			}
			toast.success(
				next
					? k("Follow-up enabled.", "Relance activée.")
					: k("Follow-up disabled, pending follow-ups cancelled.", "Relance désactivée, relances en attente annulées."),
			);
			router.refresh();
		});
	};

	// ss2i : delai pendant lequel un envoi peut etre annule (0 = envoi immediat).
	const onUndoChange = (value: string | null) => {
		if (value == null) return;
		const next = Number(value);
		const previous = undoSeconds;
		setUndo(next);
		void setUndoSendSeconds(next).then((r) => {
			if (r?.success === false) {
				setUndo(previous);
				toast.error(k("Could not save the preference", "Impossible d'enregistrer la préférence"));
				return;
			}
			toast.success(k("Undo send delay saved.", "Délai d'annulation enregistré."));
		});
	};
	const undoChoices = [
		{ value: "0", label: k("Off (send immediately)", "Désactivé (envoi immédiat)") },
		...[5, 10, 20, 30, 60].map((n) => ({ value: String(n), label: k(`${n} seconds`, `${n} secondes`) })),
	];

	return (
		<SectionCard
			title={k("Composing", "Rédaction")}
			description={k("How your replies and signature are laid out when sending, and how long you can undo a send.", "Placement de vos réponses et de la signature à l'envoi, délai d'annulation de l'envoi.")}
		>
			<Switch
				label={k(
					"Reply below quoted text and use '-- ' signature separator (RFC 3676 / netiquette)",
					"Répondre sous le texte cité et séparer la signature par « -- » (RFC 3676 / nétiquette)",
				)}
				description={k(
					"Your reply goes under the quoted message (quoted lines prefixed with '> ' in plain text) and the signature comes last, after a line made of two dashes and a space. Off: reply above, signature between your text and the quote, as in Outlook and Gmail.",
					"Votre réponse se place sous le message cité (lignes citées préfixées par « > » en texte brut) et la signature vient en dernier, après une ligne composée de deux tirets et d'une espace. Désactivé : réponse au-dessus, signature entre votre texte et la citation, comme dans Outlook et Gmail.",
				)}
				checked={enabled}
				disabled={pending}
				onChange={(e) => onChange(e.currentTarget.checked)}
			/>
			<Switch
				className="mt-5"
				label={k("Archive the conversation after sending a reply", "Archiver le fil après l'envoi d'une réponse")}
				description={k(
					"When you reply or forward, the conversation leaves the inbox as soon as you click Send (it comes back if you undo), then goes to the archive once the message is sent. A new reply brings it back. A conversation holding an unread message, or a reply received in the meantime, stays in the inbox. On by default; a conversation you replied to stays only if a newer message arrived after the one you answered.",
					"Quand vous répondez ou transférez, le fil quitte la boîte de réception dès le clic sur Envoyer (il revient si vous annulez), puis part à l'archive une fois le message parti. Une nouvelle réponse le fait revenir. Un fil qui contient un message non lu, ou une réponse arrivée entre-temps, reste dans la boîte de réception. Activé par défaut ; le message auquel vous répondez ne retient pas le fil, même resté non lu.",
				)}
				checked={archiveOnSend}
				disabled={archivePending}
				onChange={(e) => onArchiveChange(e.currentTarget.checked)}
			/>
			<Switch
				className="mt-5"
				label={k("Bring the conversation back if nobody replies", "Relancer si pas de réponse")}
				description={k(
					"When a message you send expects an answer, the archived conversation returns to the inbox, unread, on the morning of the third working day (or the day after the deadline you wrote) if nobody has replied. Only conversations archived after a send are concerned.",
					"Quand un message que vous envoyez attend une réponse, le fil archivé revient dans la boîte de réception, non lu, le matin du troisième jour ouvré (ou le lendemain de l'échéance que vous avez écrite) si personne n'a répondu. Seuls les fils archivés après un envoi sont concernés.",
				)}
				checked={followUpOnSend}
				disabled={followUpPending || !archiveOnSend}
				onChange={(e) => onFollowUpChange(e.currentTarget.checked)}
			/>
			{!archiveOnSend && (
				<p className="mt-1 text-xs text-gray-500">
					{k(
						"Turn on archiving after sending first: the follow-up only applies to conversations archived that way.",
						"Activez d'abord l'archivage après l'envoi : la relance ne s'applique qu'aux fils archivés ainsi.",
					)}
				</p>
			)}
			<Select
				className="mt-5"
				classNames={{ wrapper: "max-w-xs" }}
				label={k("Undo send", "Annulation de l'envoi")}
				description={k(
					"How long you can cancel a message after clicking Send.",
					"Temps pendant lequel vous pouvez annuler un message après avoir cliqué sur Envoyer.",
				)}
				data={undoChoices}
				value={String(undoSeconds)}
				onChange={onUndoChange}
				allowDeselect={false}
				comboboxProps={{ withinPortal: true }}
			/>
		</SectionCard>
	);
}

export default SettingsComposeStyle;

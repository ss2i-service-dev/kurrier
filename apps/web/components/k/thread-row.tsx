"use client";
import { stripSubjectPrefixes } from "@common/subject";
import { formatExpiry } from "@common/thread-expiry";
// SS2i (nouvelle interface) : ligne de la liste des fils. Deux lignes de texte
// (correspondants + date, objet + extrait), avatar qui devient case a cocher au
// survol, actions rapides au survol (montees seulement pour la ligne survolee).
//
// Reprend les comportements de l'interface classique (webmail-list-item.tsx) :
// mode selection (un clic coche quand une case l'est deja, Maj = plage),
// brouillons « A : ... » et badge d'envoi en attente, corbeille sans lu/non lu,
// option « objet seul », archivage et suppression avec Undo (pending-moves).
import React from "react";
import { Archive, Mail, MailOpen, Paperclip, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { MailboxEntity, MailboxSyncEntity } from "@db";
import { FetchMailboxThreadsResult } from "@/lib/actions/mailbox";
import { FetchLabelsResult, FetchMailboxThreadLabelsResult } from "@/lib/actions/labels";
import { IconPin, IconPinnedFilled, IconPinnedOff, IconStar, IconStarFilled } from "@tabler/icons-react";
import { useDynamicContext } from "@/hooks/use-dynamic-context";
import { preventShiftTextSelection, rowClickAction, toggleThreadSelection } from "@/lib/thread-selection";
import { ThreadDragHandle } from "@/components/mailbox/default/client-link-ui";
import LabelRowTag from "@/components/dashboard/labels/label-row-tag";
import ThreadLabelHoverButtons from "@/components/dashboard/labels/thread-label-hover-buttons";
import SnoozeMail from "@/components/k/snooze";
import { useShowSnippet } from "@/components/mailbox/default/list-preview-context";
import { DraftSendBadge, DraftTimesLabel, isSendingDraft } from "@/components/mailbox/default/draft-send-status";
import KAvatar from "@/components/k/avatar";
import KIconButton from "@/components/k/icon-button";
import KArchiveFor from "@/components/k/archive-for";
import { correspondents, listDate } from "@/components/k/format";
import { kHref } from "@/components/k/href";
import { arrivedSinceRead, closeCompose, mailActions, setActiveThread, useMailStore } from "@/components/k/mail-store";
import { refreshRowHover, useRowHot } from "@/components/k/row-hover";
import { resolveRowOpen } from "@/components/k/open-prefs";
import { lastSender, lastSenderLabel } from "@/lib/last-sender";
import { noReplyMention } from "@/lib/follow-up-mention";
import { useK } from "@/components/k/ui-context";
import { getOpenPrefs, openTab, rememberSubject, tabFor } from "@/components/k/reader-tabs";

type Props = {
	item: FetchMailboxThreadsResult[number];
	activeMailbox: MailboxEntity;
	identityPublicId: string;
	mailboxSync: MailboxSyncEntity | undefined;
	globalLabels: FetchLabelsResult;
	labelsByThreadId: FetchMailboxThreadLabelsResult;
	workspacePublicId?: string;
	orderedThreadIds: string[];
	ownAddresses: Set<string>;
	isOnSnoozedPage?: boolean;
	/** Fil epingle (liste d'un dossier) ; absent : pas d'epinglage ici (recherche...). */
	pinned?: boolean;
};

export default function KThreadRow({
	item,
	activeMailbox,
	identityPublicId,
	mailboxSync,
	globalLabels,
	labelsByThreadId,
	workspacePublicId,
	orderedThreadIds,
	ownAddresses,
	isOnSnoozedPage = false,
	pinned,
}: Props) {
	const router = useRouter();
	const k = useK();
	// Epingles : expediteur et objet seulement, pour un bloc compact en tete de liste.
	const showSnippet = useShowSnippet() && !pinned;
	const isActive = useMailStore((s) => s.active === item.threadId);
	const readOverride = useMailStore((s) => s.read.get(String(item.threadId)));
	const starOverride = useMailStore((s) => s.starred.get(String(item.threadId)));
	const isTrash = activeMailbox.kind === "trash";
	const isDrafts = activeMailbox.kind === "drafts";
	const sending = isDrafts && isSendingDraft(item.draftSend);
	// Un message est arrive depuis que le fil a ete lu ou ouvert a l'ecran : liseré
	// des non lus, meme si son affichage l'a deja marque lu.
	const incoming = activeMailbox.kind !== "sent" && !isDrafts;
	const arrived = incoming && arrivedSinceRead(
			item.threadId,
			{ count: item.messageCount, lastFrom: item.participants?.from?.[0]?.e },
			ownAddresses,
			isActive || readOverride === true,
		);
	const isUnread = !isTrash && (arrived || (readOverride === undefined ? item.unreadCount > 0 : !readOverride));
	const starred = starOverride ?? item.starred;
	const smtp = !!mailboxSync;
	// Actions de survol montees seulement pour la ligne survolee ou focalisee.
	const [armed, setArmed] = React.useState(false);
	// Ligne sous le pointeur, suivie par sa position (voir row-hover.ts) : reste juste
	// quand la ligne remonte sous un pointeur immobile apres une suppression.
	const hot = useRowHot(String(item.threadId));

	const { state, setState } = useDynamicContext<{
		selectedThreadIds: Set<string>;
		lastSelectedThreadId?: string;
		allMatching?: boolean;
	}>();
	const isSelected = !!state?.selectedThreadIds?.has(item.threadId);
	const selecting = (state?.selectedThreadIds?.size ?? 0) > 0 || !!state?.allMatching;

	// Correspondants : dans Envoyes et Brouillons, les destinataires ; ailleurs, les expediteurs.
	const outgoing = activeMailbox.kind === "sent" || isDrafts;
	const p = item.participants ?? {};
	const people = outgoing
		? [...(p.to ?? []), ...(p.cc ?? []), ...(p.bcc ?? [])]
		: [...(p.from ?? []), ...(p.to ?? [])].filter(
				(_x, i) =>
					i < (p.from?.length ?? 0) || (p.from ?? []).every((f) => ownAddresses.has(String(f.e).toLowerCase())),
			);
	// ss2i : hors Envoyes et Brouillons, l'auteur du dernier message seul (Samuel le 27/11/2026).
	const recipientsLabel = correspondents(people, ownAddresses);
	const last = lastSender(p);
	const whoRaw = outgoing ? recipientsLabel.label : lastSenderLabel(p, { own: ownAddresses, me: "moi" });
	const primary = outgoing
		? recipientsLabel.primary
		: last && !ownAddresses.has(String(last.e).trim().toLowerCase())
			? { n: last.n ?? undefined, e: String(last.e) }
			: null;
	const who = isDrafts ? `À : ${people.length ? whoRaw : "(aucun destinataire)"}` : whoRaw;
	// L'extrait d'un brouillon peut arriver en HTML brut (« <p></p> ») : texte seul.
	const preview = String(item.previewText ?? "")
		.replace(/<[^>]*>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	const snoozed = item.snoozedUntil && new Date(item.snoozedUntil).getTime() > Date.now();
	// ss2i : archive avec une duree de vie, le fil part a la Corbeille a cette date.
	const expiresAt = item.expiresAt ? new Date(item.expiresAt) : null;
	// ss2i : fil revenu par la relance sans reponse, « Pas de reponse depuis le JJ/MM ».
	const noReply = noReplyMention(item.noReplySince);

	const threadUrl = kHref(`/w/${workspacePublicId}/dashboard/mail/${identityPublicId}/${activeMailbox.slug}/threads/${item.threadId}`);

	const toggleSelection = (shiftKey: boolean) => {
		const id = item.threadId;
		setState((prev) => toggleThreadSelection(prev, id, shiftKey, orderedThreadIds));
	};


	// Objet retenu pour nommer l'onglet interne si le fil y est ouvert.
	rememberSubject(String(item.threadId), stripSubjectPrefixes(item.subject) || "(sans objet)");

	const openThread = (e: React.MouseEvent) => {
		// Mode selection (comme la classique) : un clic coche au lieu d'ouvrir.
		// Decision commune aux deux interfaces (lib/thread-selection.ts) : Maj = plage,
		// Ctrl/Cmd+clic reste natif (resolveRowOpen ci-dessous : onglet du navigateur).
		if (
			e.button === 0 &&
			rowClickAction({ selectionActive: selecting, shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey }) === "toggle"
		) {
			toggleSelection(e.shiftKey);
			return;
		}
		// Ouverture selon le reglage (Parametres > Ouverture des mails, open-prefs.ts) :
		// onglet du navigateur (clic molette ou Ctrl/Cmd+clic par defaut), onglet
		// interne (option), ou fil seul (clic, comportement d'origine).
		const how = resolveRowOpen(getOpenPrefs(), e);
		if (!how) return;
		if (how === "browser") {
			window.open(threadUrl, "_blank", "noopener");
			return;
		}
		if (how === "tab") {
			// Clic molette sur une ligne alors qu'un fil est deja affiche : l'onglet
			// s'ouvre en arriere-plan, comme dans le navigateur.
			const background = e.button === 1 && /\/threads\/[^/]+/.test(window.location.pathname);
			openTab(tabFor(String(item.threadId), new URL(threadUrl, window.location.origin).pathname));
			if (background) return;
		}
		if (isOnSnoozedPage) {
			window.location.href = threadUrl;
			return;
		}
		// Retour immediat : surbrillance tout de suite, le contenu suit.
		setActiveThread(item.threadId);
		closeCompose();
		// Lu tout de suite (ligne et compteurs), sans attendre le chargement du fil.
		if (isUnread && !isTrash) mailActions.read(item.threadId, activeMailbox.id, smtp, 1);
		router.push(threadUrl);
	};

	const prefetched = React.useRef(false);
	const arm = () => {
		setArmed(true);
		if (prefetched.current || isOnSnoozedPage) return;
		prefetched.current = true;
		router.prefetch(threadUrl);
	};

	React.useEffect(() => {
		if (hot) arm();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [hot]);
	// Ligne retiree (supprimee, archivee, deplacee) : la suivante remonte sous le pointeur.
	React.useEffect(() => () => refreshRowHover(), []);

	const stop = (e: React.SyntheticEvent) => e.stopPropagation();
	const starButton = (
			<button
				type="button"
				aria-label={starred ? "Retirer l'étoile" : "Ajouter une étoile"}
				onClick={(e) => {
					stop(e);
					mailActions.star(item.threadId, activeMailbox.id, starred, smtp);
				}}
				className={`ml-auto shrink-0 rounded p-0.5 transition-opacity ${
					starred ? "text-k-star" : "text-k-ink-3 opacity-0 hover:text-k-ink group-hover:opacity-100"
				}`}
			>
				{starred ? <IconStarFilled size={14} /> : <IconStar size={14} />}
			</button>
	);

	return (
		<li
			onMouseDown={preventShiftTextSelection}
			onAuxClick={(e) => {
				if (e.button !== 1) return;
				// Clic molette sur un bouton de la ligne (etoile, actions) : rien.
				if ((e.target as Element).closest?.("button, a, input, [role='menu']")) return;
				e.preventDefault();
				openThread(e);
			}}
			role="listitem"
			data-thread-id={item.threadId}
			aria-current={isActive ? "true" : undefined}
			data-selected={isSelected ? "true" : undefined}
			data-hot={hot ? "true" : undefined}
			onClick={openThread}
			onMouseEnter={arm}
			onFocus={arm}
			className={[
				"k-row group relative flex cursor-pointer gap-3 rounded-k pl-6 pr-3 py-2.5 transition-colors",
				isActive ? "bg-k-selected" : isSelected ? "bg-k-accent-soft" : "hover:bg-k-hover",
				sending ? "shadow-[inset_3px_0_0_0_var(--k-accent)]" : "",
			].join(" ")}
		>
			<span
				aria-hidden
				className={`absolute bottom-2 left-0 top-2 w-[3px] rounded-full bg-k-accent transition-opacity ${isUnread ? "opacity-100" : "opacity-0"}`}
			/>

			{/* ss2i (OI 10270) : poignee au survol, sous la pastille non lu : glisser le fil (ou la selection) sur un client */}
			<ThreadDragHandle
				identityPublicId={identityPublicId}
				threadId={item.threadId}
				subject={item.subject}
				className="absolute bottom-1 left-0 z-10 h-8 w-6 opacity-0 transition-opacity group-hover:opacity-100"
			/>

			{/* Avatar / case a cocher : toute la zone est cliquable */}
			<div
				className="relative mt-0.5 h-8 w-8 shrink-0"
				onClick={(e) => {
					stop(e);
					if (!isOnSnoozedPage) toggleSelection(e.shiftKey);
				}}
			>
				{!isOnSnoozedPage && (
					<span
						className={`absolute inset-0 z-10 flex cursor-pointer items-center justify-center rounded-full bg-k-surface ring-1 ring-k-line-strong transition-opacity ${
							isSelected || selecting ? "opacity-100" : "opacity-0 group-hover:opacity-100"
						}`}
					>
						<input
							type="checkbox"
							checked={isSelected}
							onChange={() => toggleSelection(false)}
							aria-label={`Sélectionner « ${item.subject ?? ""} »`}
							className="pointer-events-none h-4 w-4 accent-[var(--k-accent)]"
						/>
					</span>
				)}
				<KAvatar name={primary?.n} email={primary?.e ?? whoRaw} size={32} />
			</div>

			<div className="min-w-0 flex-1">
				<div className="flex items-baseline gap-2">
					<span className={`truncate text-[13.5px] ${isUnread ? "font-semibold text-k-ink" : "font-medium text-k-ink-2"}`}>
						{who}
					</span>
					{item.messageCount > 1 && (
						<span className="shrink-0 rounded-full bg-k-hover px-1.5 text-[11px] font-medium leading-[18px] text-k-ink-3">
							{item.messageCount}
						</span>
					)}
					<span className="ml-auto flex shrink-0 items-center gap-1.5">
						<span className="k-row-meta flex items-center gap-1.5 transition-opacity">
							{pinned && <IconPinnedFilled size={13} className="text-k-accent" aria-label="Épinglé" />}
							{item.hasAttachments && <Paperclip className="h-3.5 w-3.5 text-k-ink-3" />}
							{noReply && <span className="text-[11.5px] tabular-nums text-k-warn">{k(noReply.en, noReply.fr)}</span>}
							{expiresAt && (
								<span
									className="text-[11.5px] tabular-nums text-k-warn"
									title={`Ce fil ira à la Corbeille le ${formatExpiry(expiresAt)}`}
								>
									Disparaît le {formatExpiry(expiresAt)}
								</span>
							)}
							<time
								className={`text-[12px] tabular-nums ${snoozed ? "text-k-warn" : isUnread ? "font-semibold text-k-accent" : "text-k-ink-3"}`}
								title={
									snoozed
										? `Reporté jusqu'au ${new Date(item.snoozedUntil!).toLocaleString("fr-FR")}`
										: new Date(item.lastActivityAt).toLocaleString("fr-FR")
								}
							>
								{snoozed ? "Reporté" : listDate(item.lastActivityAt)}
							</time>
						</span>
					</span>
				</div>

				<div className="mt-0.5 flex items-center gap-1.5">
					{isDrafts && <DraftSendBadge state={item.draftSend} />}
					<span className={`truncate text-[13px] ${isUnread ? "font-medium text-k-ink" : "text-k-ink-2"}`}>
						{stripSubjectPrefixes(item.subject) || "(sans objet)"}
					</span>
					{isDrafts && <DraftTimesLabel times={item.draftTimes} className="ml-auto text-[11.5px] text-k-ink-3" />}
					{!showSnippet && starButton}
				</div>

				{showSnippet && (
					<div className="mt-0.5 flex items-center gap-1.5">
						<LabelRowTag threadId={item.threadId} labelsByThreadId={labelsByThreadId} isRead={!isUnread} />
						<span className="truncate text-[12.5px] text-k-ink-3">{preview || (isDrafts ? "(brouillon vide)" : "")}</span>
						{starButton}
					</div>
				)}
			</div>

			{(armed || hot) && (
				<div
					onClick={(e) => {
						stop(e);
						// Clic souris : le bouton ne garde pas le focus, sinon :focus-within
						// laisserait les actions affichees sur cette ligne une fois le pointeur parti.
						// (Sauf un bouton qui ouvre un menu : reporter, libelles.)
						const button = e.target instanceof HTMLElement ? e.target.closest("button") : null;
						if (e.detail > 0 && button && !button.hasAttribute("aria-haspopup")) button.blur();
						// Epingler, desepingler, reporter : la liste se reordonne sous le pointeur.
						refreshRowHover();
					}}
					data-k-small
					className={`k-row-actions absolute right-2 top-1.5 flex items-center gap-0.5 rounded-k-sm p-0.5 shadow-k-pop ${isActive ? "bg-k-selected" : "bg-k-surface"}`}
				>
					<ThreadLabelHoverButtons mailboxThreadItem={item} labelsByThreadId={labelsByThreadId} allLabels={globalLabels} />
					{!isTrash &&
						(isUnread ? (
							<KIconButton size="sm" label="Marquer comme lu" onClick={() => mailActions.read(item.threadId, activeMailbox.id, smtp, 1)}>
								<MailOpen />
							</KIconButton>
						) : (
							<KIconButton size="sm" label="Marquer comme non lu" onClick={() => mailActions.unread(item.threadId, activeMailbox.id, smtp, 1)}>
								<Mail />
							</KIconButton>
						))}
					{pinned !== undefined && (
						<KIconButton size="sm" label={pinned ? "Désépingler" : "Épingler en haut"} onClick={() => mailActions.pin(item.threadId, !pinned)}>
							{pinned ? <IconPinnedOff /> : <IconPin />}
						</KIconButton>
					)}
					<SnoozeMail mailboxThreadId={item.threadId} activeMailboxId={activeMailbox.id} />
					{/* Un brouillon dont l'envoi est en attente ne s'archive ni ne se supprime : annuler l'envoi d'abord. */}
					{!sending && activeMailbox.kind !== "archive" && (
						<KIconButton size="sm" label="Archiver" onClick={() => mailActions.archive(item.threadId, activeMailbox.id, smtp, isUnread ? 1 : 0)}>
							<Archive />
						</KIconButton>
					)}
					{!sending && (
						<KArchiveFor
							size="sm"
							mailboxId={activeMailbox.id}
							mailboxKind={activeMailbox.kind}
							smtp={smtp}
							threadIds={() => [item.threadId]}
							unread={() => (isUnread ? 1 : 0)}
							starred={() => !!item.starred}
						/>
					)}
					{!sending && (
						<KIconButton
							size="sm"
							tone="danger"
							label={isTrash ? "Supprimer définitivement" : "Supprimer"}
							onClick={() => mailActions.trash(item.threadId, activeMailbox.id, smtp, isTrash, isUnread ? 1 : 0)}
						>
							<Trash2 />
						</KIconButton>
					)}
				</div>
			)}
		</li>
	);

}

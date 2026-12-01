"use client";
import { stripSubjectPrefixes } from "@common/subject";
import React from "react";
import { Archive, Mail, MailOpen, Paperclip, Trash2 } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { MailboxEntity, MailboxSyncEntity } from "@db";
import {
	FetchMailboxThreadsResult,
	markAsRead,
	markAsUnread,
	archiveThread,
	moveToTrash,
	toggleStar,
} from "@/lib/actions/mailbox";
import {
	FetchLabelsResult,
	FetchMailboxThreadLabelsResult,
} from "@/lib/actions/labels";
import { IconStar, IconStarFilled } from "@tabler/icons-react";
import KArchiveFor from "@/components/k/archive-for";
import ExpiryMention from "@/components/mailbox/default/expiry-mention";

type Props = {
	mailboxThreadItem: FetchMailboxThreadsResult[number];
	activeMailbox: MailboxEntity;
	identityPublicId: string;
	mailboxSync: MailboxSyncEntity | undefined;
	globalLabels: FetchLabelsResult;
	labelsByThreadId: FetchMailboxThreadLabelsResult;
	workspacePublicId?: string;
	// ss2i : ordre affiche des fils, pour la selection par plage (Shift+clic).
	// Obligatoire : une liste qui l'oublie casse Maj+clic (regression du 05/11/2026).
	orderedThreadIds: string[];
	// ss2i : dernier fil consulte (repere au retour du fil, lib/list-return.ts).
	lastViewed?: boolean;
};
import { Temporal } from "@js-temporal/polyfill";
import { useDynamicContext } from "@/hooks/use-dynamic-context";
import { preventShiftTextSelection, rowClickAction, toggleThreadSelection } from "@/lib/thread-selection";
import { ThreadDragHandle } from "@/components/mailbox/default/client-link-ui";
import { toast } from "sonner";
import { moveWithUndo } from "@/lib/pending-moves";
import LabelRowTag from "@/components/dashboard/labels/label-row-tag";
import ThreadLabelHoverButtons from "@/components/dashboard/labels/thread-label-hover-buttons";
import SnoozeMail from "@/components/mailbox/default/snooze-mail";
import { useShowSnippet } from "@/components/mailbox/default/list-preview-context";
import { DraftSendBadge, DraftTimesLabel, isSendingDraft } from "@/components/mailbox/default/draft-send-status";

import { LAST_VIEWED_CLASS } from "@/lib/list-return";
import { lastSenderLabel } from "@/lib/last-sender";
import { noReplyMention } from "@/lib/follow-up-mention";
import { useK } from "@/components/k/ui-context";
import { ThreadClientRowChip, useThreadClients } from "@/components/mailbox/default/thread-clients-context";
export default function WebmailListItem({
	mailboxThreadItem,
	activeMailbox,
	identityPublicId,
	mailboxSync,
	globalLabels,
	labelsByThreadId,
	workspacePublicId,
	orderedThreadIds,
	lastViewed = false,
}: Props) {
	const showSnippet = useShowSnippet();
	const clientChip = useThreadClients(String(mailboxThreadItem.threadId));
	function formatDateLabel(input?: string | number | Date) {
		const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (!input) return "";

		let zdt: Temporal.ZonedDateTime;
		try {
			const instant = Temporal.Instant.from(new Date(input).toISOString());
			zdt = instant.toZonedDateTimeISO(tz);
		} catch {
			return "";
		}

		const today = Temporal.Now.zonedDateTimeISO(tz).toPlainDate();
		const date = zdt.toPlainDate();

		const diffDays = today.since(date, { largestUnit: "day" }).days;

		if (diffDays === 0) {
			return zdt.toLocaleString(undefined, {
				hour: "2-digit",
				hourCycle: "h23",
				minute: "2-digit",
			});
		}

		if (date.year === today.year) {
			return zdt.toLocaleString(undefined, {
				month: "short",
				day: "numeric",
			});
		}

		return zdt.toLocaleString(undefined, {
			month: "short",
			day: "numeric",
			year: "numeric",
		});
	}

	function formatRelative(input?: string | number | Date) {
		const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (!input) return "";

		let zdt: Temporal.ZonedDateTime;
		try {
			const instant = Temporal.Instant.from(new Date(input).toISOString());
			zdt = instant.toZonedDateTimeISO(tz);
		} catch {
			return "";
		}

		const now = Temporal.Now.zonedDateTimeISO(tz);
		const dur = now.since(zdt, { largestUnit: "day" });

		const days = Math.abs(dur.days);
		const hours = Math.abs(dur.hours);
		const minutes = Math.abs(dur.minutes);

		if (days >= 1) return `${days}d ago`;
		if (hours >= 1) return `${hours}h ago`;
		if (minutes >= 1) return `${minutes}m ago`;
		return "just now";
	}

	function getThreadTimeLabel(item: typeof mailboxThreadItem) {
		const now = Date.now();

		if (item.snoozedUntil && new Date(item.snoozedUntil).getTime() > now) {
			return {
				text: "Snoozed",
				className: "text-sm text-orange-400",
				title: `Snoozed until ${new Date(item.snoozedUntil).toLocaleString()}`,
			};
		}

		// ss2i : un fil revenu par la relance a aussi unsnoozed_at ; sa mention remplace le badge.
		if (item.unsnoozedAt && !item.noReplySince) {
			const ageMs = now - new Date(item.unsnoozedAt).getTime();
			const showWindowMs = 60 * 60 * 1000;

			if (ageMs >= 0 && ageMs <= showWindowMs) {
				return {
					text: `Snoozed back ${formatRelative(item.unsnoozedAt)}`,
					className: "text-sm text-orange-400",
					title: `Returned from snooze ${new Date(item.unsnoozedAt).toLocaleString()}`,
				};
			}
		}

		const date = new Date(item.lastActivityAt || now);
		return {
			text: formatDateLabel(date),
			className: "text-sm text-foreground",
			title: "",
		};
	}

	const router = useRouter();
	const k = useK();
	const noReply = noReplyMention(mailboxThreadItem.noReplySince);

	const date = new Date(mailboxThreadItem.lastActivityAt || Date.now());
	const dateLabel = formatDateLabel(date);
	const timeLabel = getThreadTimeLabel(mailboxThreadItem);

	const pathname = usePathname();
	const isOnSnoozedPage = pathname.split("/").includes("snoozed");

	// ss2i : des qu'au moins un fil est coche, on est en mode selection : un clic sur
	// la ligne coche ou decoche au lieu d'ouvrir le fil (Maj+clic = plage), partout sur
	// la ligne (clic du <li>) ; les elements internes arretent la propagation.
	const openThread = async (e: React.MouseEvent) => {
		const selectionActive = (state?.selectedThreadIds?.size ?? 0) > 0 || !!state?.allMatching;
		const action = rowClickAction({
			selectionActive,
			shiftKey: e.shiftKey,
			metaKey: e.metaKey,
			ctrlKey: e.ctrlKey,
		});
		if (action === "toggle") {
			toggleSelection(e.shiftKey);
			return;
		}
		// Ctrl/Cmd+clic en mode selection : ni coche ni navigation dans cet onglet.
		if (selectionActive) return;
		const url = pathname.match("/dashboard/mail")
			? `/w/${workspacePublicId}/dashboard/mail/${identityPublicId}/${activeMailbox.slug}/threads/${mailboxThreadItem.threadId}`
			: `/mail/${identityPublicId}/${activeMailbox.slug}/threads/${mailboxThreadItem.threadId}`;

		// TODO: Fix full page reload on snoozed page, hoist @thread layout to higher level
		if (isOnSnoozedPage) {
			window.location.href = url;
			return;
		}
		router.push(url);
	};

	const ACTIONS_W = "96px";

	function getAllNames(p: typeof mailboxThreadItem.participants) {
		const lists = [p?.from ?? [], p?.to ?? [], p?.cc ?? [], p?.bcc ?? []];

		const seen = new Set<string>();
		const merged: { n?: string | null; e: string }[] = [];

		for (const list of lists) {
			for (const x of list) {
				const e = x?.e?.trim();
				if (!e) continue;
				const key = e.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				merged.push({ n: x.n, e });
				if (merged.length >= 6) break;
			}
			if (merged.length >= 6) break;
		}

		const displayName = (x: { n?: string | null; e: string }) =>
			(x.n && x.n.trim()) || x.e;

		const names = merged.map(displayName);
		const shown = names.slice(0, 3);
		const suffix = names.length > 3 ? "…" : "";

		return shown.join(", ") + suffix;
	}

	// ss2i : dans Drafts et Sent, les destinataires (« To: ... ») ; ailleurs, l'auteur du dernier
	// message du fil seul (Samuel le 27/11/2026, lib/last-sender.ts), tous les participants au survol.
	const isDrafts = activeMailbox.kind === "drafts";
	const outgoing = isDrafts || activeMailbox.kind === "sent";
	const recipients = getAllNames({ to: mailboxThreadItem.participants?.to, cc: mailboxThreadItem.participants?.cc, bcc: mailboxThreadItem.participants?.bcc });
	const allNames = outgoing
		? `To: ${recipients || "(no recipient)"}`
		: lastSenderLabel(mailboxThreadItem.participants);
	const allNamesTitle = outgoing ? allNames : getAllNames(mailboxThreadItem.participants);

	const canMarkAsRead = mailboxThreadItem.unreadCount > 0;
	const canMarkAsUnread =
		mailboxThreadItem.messageCount > 0 && mailboxThreadItem.unreadCount === 0;

	// ss2i : dans la corbeille, aucune distinction lu / non lu (pas de gras, pas d'icone).
	const isTrash = activeMailbox.kind === "trash";
	// Brouillon dont l'envoi est en attente : ni archive ni suppression (annuler l'envoi d'abord).
	const sendPending = activeMailbox.kind === "drafts" && isSendingDraft(mailboxThreadItem.draftSend);
	const isUnread = !isTrash && mailboxThreadItem.unreadCount > 0;
	const isRead = !isUnread;

	const { state, setState } = useDynamicContext<{
		selectedThreadIds: Set<string>;
		lastSelectedThreadId?: string;
		allMatching?: boolean;
	}>();

	// ss2i : Shift+clic applique l'etat de la case cliquee a toute la plage
	// depuis la derniere case cliquee, comme Gmail (lib/thread-selection.ts, teste).
	const toggleSelection = (shiftKey: boolean) => {
		const id = mailboxThreadItem.threadId;
		setState((prev) => toggleThreadSelection(prev, id, shiftKey, orderedThreadIds));
	};

	return (
		<>
			<li
				onMouseDown={preventShiftTextSelection}
				onClick={openThread}
				className={[
					"relative group grid cursor-pointer",
					// "grid-cols-[auto_auto_minmax(16rem,1fr)_minmax(10rem,2fr)_auto]",
					"grid-cols-[auto_auto_20rem_minmax(10rem,2fr)_auto]",
					// "grid-cols-[auto_auto_minmax(8rem,12rem)_minmax(10rem,2fr)_auto]",
					"items-center gap-3 pl-6 pr-3 py-2 transition-colors hover:bg-muted/50",
					isRead ? "bg-muted/50" : "font-semibold",
					// ss2i : envoi en attente, ligne de l'Outbox (teinte et filet), pas un brouillon.
					isDrafts && isSendingDraft(mailboxThreadItem.draftSend)
						? "!bg-sky-50 dark:!bg-sky-950/40 shadow-[inset_3px_0_0_0_rgb(2,132,199)]"
						: "",
					`pr-[${ACTIONS_W}]`,
					lastViewed ? LAST_VIEWED_CLASS : "",
				].join(" ")}
			>
				{/* ss2i (OI 10270) : poignee, glisser le fil (ou la selection) sur un client */}
				<ThreadDragHandle
					identityPublicId={identityPublicId}
					threadId={mailboxThreadItem.threadId}
					subject={mailboxThreadItem.subject}
					className="absolute inset-y-0 left-0 z-10 w-6 opacity-0 transition-opacity group-hover:opacity-100"
				/>
				{/* ss2i : toute la cellule de la case est cliquable (hauteur de la ligne,
				    debord a gauche), pas seulement les 16 px de la case. La case ne capte
				    plus la souris ; au clavier (espace), onChange coche toujours. */}
				<div
					className={
						isOnSnoozedPage
							? "flex items-center"
							: "flex items-center self-stretch -my-2 -ml-6 pl-6 pr-2 cursor-pointer"
					}
					onClick={(e) => {
						if (isOnSnoozedPage) return;
						e.stopPropagation();
						toggleSelection(e.shiftKey);
					}}
				>
					{!isOnSnoozedPage && (
						<input
							type="checkbox"
							onChange={() => toggleSelection(false)}
							checked={!!state?.selectedThreadIds?.has(
								mailboxThreadItem.threadId,
							)}
							aria-label={`Select thread ${mailboxThreadItem.subject}`}
							className="h-4 w-4 rounded border-muted-foreground/40 pointer-events-none"
						/>
					)}
				</div>

				<button
					type="button"
					aria-label="Star"
					className="text-muted-foreground hover:text-foreground"
					onClick={(e) => {
						// ss2i : l'etoile garde son action, le clic ne remonte pas au <li> (ouvrir ou cocher).
						e.stopPropagation();
						toggleStar(
							mailboxThreadItem.threadId,
							activeMailbox.id,
							mailboxThreadItem.starred,
							!!mailboxSync,
						);
					}}
				>
					{mailboxThreadItem.starred ? (
						<IconStarFilled className={"text-yellow-400"} size={12} />
					) : (
						<IconStar className="h-3 w-3" />
					)}
				</button>

				<div className="truncate pr-2">
					<span className="truncate" title={allNamesTitle}>{allNames}</span>{" "}
					{mailboxThreadItem.messageCount > 1 && (
						<span className="text-xs text-muted-foreground font-normal">
							{mailboxThreadItem.messageCount}
						</span>
					)}
				</div>

				<div className="flex min-w-0 items-center gap-1 pr-2">
					<LabelRowTag
						threadId={mailboxThreadItem.threadId}
						labelsByThreadId={labelsByThreadId}
						isRead={isRead}
					/>
					{isDrafts && <DraftSendBadge state={mailboxThreadItem.draftSend} />}
					<span className="truncate">{stripSubjectPrefixes(mailboxThreadItem.subject)}</span>
					{showSnippet && (
						<>
							<span className="mx-1 text-muted-foreground">–</span>
							<span className="truncate text-muted-foreground font-normal">
								{mailboxThreadItem.previewText}
							</span>
						</>
					)}
					{mailboxThreadItem.hasAttachments && (
						<Paperclip className="ml-1 hidden h-4 w-4 text-muted-foreground md:inline" />
					)}
					{isDrafts && (
						<DraftTimesLabel
							times={mailboxThreadItem.draftTimes}
							className="ml-auto pl-2 text-xs font-normal text-muted-foreground"
						/>
					)}
				</div>

				<div className="ml-auto flex items-center gap-2 pl-2">
					{isUnread ? (
						<Mail className="h-4 w-4 text-primary md:hidden" />
					) : (
						<MailOpen className="h-4 w-4 text-muted-foreground md:hidden" />
					)}
					{/* ss2i : archive avec une duree de vie, le fil part a la Corbeille a cette date. */}
					<ExpiryMention expiresAt={mailboxThreadItem.expiresAt} />
					{/* ss2i : fil revenu par la relance sans reponse. */}
					{noReply && (
						<span className="whitespace-nowrap text-xs font-normal tabular-nums text-orange-600 dark:text-orange-400">
							{k(noReply.en, noReply.fr)}
						</span>
					)}
					{/* ss2i : client CRM du fil (puce a cote de l'heure), charge une fois par liste. */}
					{clientChip && (
						<ThreadClientRowChip
							chip={clientChip}
							identityPublicId={identityPublicId}
							workspacePublicId={workspacePublicId}
						/>
					)}
					{/*<time className="whitespace-nowrap text-sm text-foreground">*/}
					{/*	{dateLabel}*/}
					{/*</time>*/}
					<time
						className={["whitespace-nowrap", timeLabel.className].join(" ")}
						title={timeLabel.title}
					>
						{timeLabel.text}
					</time>
				</div>

				<div
					className={[
						"pointer-events-none absolute inset-y-0 right-3 flex items-center justify-end gap-1 bg-muted",
						`w-[${ACTIONS_W}]`,
						"opacity-0 transition-opacity duration-100",
						"group-hover:opacity-100 group-hover:pointer-events-auto px-3 rounded-l-4xl",
					].join(" ")}
					onClick={(e) => e.stopPropagation()}
				>
					<ThreadLabelHoverButtons
						mailboxThreadItem={mailboxThreadItem}
						labelsByThreadId={labelsByThreadId}
						allLabels={globalLabels}
					/>

					{canMarkAsUnread && (
						<button
							onClick={async () => {
								return await markAsUnread(
									mailboxThreadItem.threadId,
									activeMailbox.id,
									!!mailboxSync,
									true,
								);
							}}
							className="rounded p-1 hover:bg-muted"
							title="Mark as unread"
						>
							<Mail className="h-4 w-4" />
						</button>
					)}
					{canMarkAsRead && (
						<button
							onClick={() =>
								markAsRead(
									mailboxThreadItem.threadId,
									activeMailbox.id,
									!!mailboxSync,
								)
							}
							className="rounded p-1 hover:bg-muted"
							title="Mark as read"
						>
							<MailOpen className="h-4 w-4" />
						</button>
					)}

					<SnoozeMail
						mailboxThreadId={mailboxThreadItem.threadId}
						activeMailboxId={activeMailbox.id}
					/>

					{!sendPending && activeMailbox.kind !== "archive" && (
						<button
							onClick={() => {
								const id = String(mailboxThreadItem.threadId);
								moveWithUndo({
									mailboxId: activeMailbox.id,
									threadIds: [id],
									message: "Archived",
									run: () => archiveThread(id, activeMailbox.id, !!mailboxSync, true),
									failure: "Archive failed",
								});
							}}
							className="rounded p-1 hover:bg-muted"
							title="Archive"
						>
							<Archive className="h-4 w-4" />
						</button>
					)}
					{/* ss2i : « Archiver pour… » (ou « Durée de vie… » dans l'Archive), meme composant que la nouvelle interface. */}
					{!sendPending && (
						<KArchiveFor
							mailboxId={activeMailbox.id}
							mailboxKind={activeMailbox.kind}
							smtp={!!mailboxSync}
							threadIds={() => [String(mailboxThreadItem.threadId)]}
							unread={() => (isUnread ? 1 : 0)}
							starred={() => !!mailboxThreadItem.starred}
							bulkClassName="rounded p-1 hover:bg-muted"
						/>
					)}
					{!sendPending && (
						<button
							onClick={() => {
								// ss2i : la ligne part des le clic, le serveur suit (cf. lib/pending-moves).
								const id = String(mailboxThreadItem.threadId);
								moveWithUndo({
									mailboxId: activeMailbox.id,
									threadIds: [id],
									message: activeMailbox.kind === "trash" ? "Deleted forever" : "Moved to Trash",
									run: () => moveToTrash(id, activeMailbox.id, !!mailboxSync, true),
									failure: "Delete failed",
								});
							}}
							className="rounded p-1 hover:bg-muted"
							title="Delete"
						>
							<Trash2 className="h-4 w-4" />
						</button>
					)}
				</div>
			</li>
		</>
	);
}

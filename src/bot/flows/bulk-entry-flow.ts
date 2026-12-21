import { Context, Markup } from 'telegraf';
import { randomBytes } from 'crypto';
import { SalesCaseRepository } from '../../database/repository';
import { LeadEventDocument, DailySummaryDocument } from '../../database/models';
import { parseBulkReport, BulkReportParseResult, unflattenReport } from '../../parser/bulk-report-parser';
import {
  OwnerDecision, StaffDirectory, staffDirectory, resolveReportOwner, enteredBy,
  describeProblems, staffOwnershipEnforced,
} from '../../staff/staff-resolver';
import { Logger } from '../../utils/logger';
import { reportHash } from '../../utils/report-hash';
import { formatReasonDisplay } from '../../constants/reason-codes';
import { dupeBadge, nextOrdinal, phoneKeyRegexes, phoneKeys } from '../../reports/dupe-flags';

interface PendingBulk {
  parsed: BulkReportParseResult;
  chatId: number;
  userId: number;
  username: string | null;
  owner: OwnerDecision | null;  // null when there is no staff roster to check against
  hash: string;
  hasLeads: boolean;
  expiresAt: number;
}

const TTL_MS = 5 * 60 * 1000;
const PREVIEW_DRAFT_LIMIT = 10;

export class BulkEntryFlow {
  private repository: SalesCaseRepository;
  private pending: Map<string, PendingBulk>; // token → state
  private confirming = new Set<string>();    // report hashes being saved right now
  private staff: StaffDirectory;

  constructor(repository: SalesCaseRepository, staff: StaffDirectory = staffDirectory) {
    this.repository = repository;
    this.pending = new Map();
    this.staff = staff;
  }

  static detectsBulkReport(text: string): boolean {
    if (!text || text.length < 40) return false;
    // Header marker (Khmer "report" word or "date" word with a date) + at least one Tel slot line.
    const hasHeader = /របាយការណ៍|ថ្ងៃទី\s*\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{2,4}/.test(text);
    if (!hasHeader) return false;
    // Look for Tel lines after restoring line breaks: a report copied out of
    // Telegram can arrive with every field on one line.
    const hasTel = /(^|\n)\s*(?:👉\s*)?T\s*el?\s*\d{1,2}\s*=/i.test(unflattenReport(text));
    return hasTel;
  }

  /**
   * Parse the pasted report, stash pending state, reply with preview + inline buttons.
   * Returns true if handled (caller should not fall through to other handlers).
   */
  async tryBulkEntry(ctx: Context, text: string): Promise<boolean> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (!userId || chatId === undefined) return false;

    const parsed = parseBulkReport(text);
    const username = ctx.from?.username ?? null;

    if (parsed.drafts.length === 0 && Object.keys(parsed.summary.counters).length === 0) {
      await ctx.reply(
        '⚠️ ការបកស្រាយមិនបានរកឃើញ Tel ឬ counter ណាមួយឡើយ។ សូមពិនិត្យមើលទម្រង់របាយការណ៍។',
      );
      return true;
    }

    // The owner is the `(name)` on the Page line, checked against the sender.
    const owner = await resolveReportOwner(this.staff, this.repository, { id: userId, username }, parsed.header.owner_name);
    if (owner?.problems.length && staffOwnershipEnforced()) {
      await ctx.reply(`⚠️ មិនទាន់រក្សាទុកទេ៖\n• ${describeProblems(owner).join('\n• ')}`);
      return true;
    }

    const hash = bulkReportHash(parsed, owner);
    const hasLeads = this.buildEvents(parsed, owner).events.length > 0;
    if (isDuplicate(await this.repository.savedReport(hash), hasLeads)) {
      await ctx.reply(DUPLICATE_TEXT);
      return true;
    }

    const token = randomBytes(4).toString('hex');
    this.pending.set(token, {
      parsed,
      chatId,
      userId,
      username,
      owner,
      hash,
      hasLeads,
      expiresAt: Date.now() + TTL_MS,
    });
    this.gcExpired();
    Logger.info(`[bulk-confirm] preview created token=${token} user=${userId} chat=${chatId} drafts=${parsed.drafts.length} counters=${Object.keys(parsed.summary.counters).length} pendingSize=${this.pending.size}`);

    // Numbers already reported before: 🟡 2nd time, 🔴 3rd time and after.
    let stored: LeadEventDocument[] = [];
    try {
      const keys = Array.from(new Set(parsed.drafts.flatMap(d => phoneKeys(d.customer_phone))));
      stored = await this.repository.findEventsByPhoneRegexes(phoneKeyRegexes(keys));
    } catch (err) {
      Logger.warn(`[bulk-confirm] repeat-number lookup failed: ${(err as Error).message}`);
    }
    const badges = new Map(parsed.drafts.map(d => [d, d.slot.startsWith('dating-') ? '' : dupeBadge(nextOrdinal(d.customer_phone, stored))]));

    const previewText = this.buildPreview(parsed, owner, badges);
    const keyboard = Markup.inlineKeyboard([
      [
        Markup.button.callback('✅ បញ្ជាក់ / Confirm', `bulk_confirm:${token}`),
        Markup.button.callback('❌ លុប / Cancel', `bulk_cancel:${token}`),
      ],
    ]);

    await ctx.reply(previewText, {
      parse_mode: 'HTML',
      ...keyboard,
    });

    return true;
  }

  async handleConfirm(ctx: Context, token: string): Promise<void> {
    const userIdForLog = ctx.from?.id ?? 'unknown';
    Logger.info(`[bulk-confirm] tap received token=${token} user=${userIdForLog} pendingSize=${this.pending.size}`);
    const pending = this.pending.get(token);
    if (!pending) {
      Logger.warn(`[bulk-confirm] token=${token} NOT in pending map — replying expired`);
      await ctx.answerCbQuery('⌛ ផុតកំណត់ ឬ មិនមាន / expired');
      return;
    }
    if (Date.now() > pending.expiresAt) {
      Logger.warn(`[bulk-confirm] token=${token} expired (ageMs=${Date.now() - pending.expiresAt + TTL_MS})`);
      this.pending.delete(token);
      await ctx.answerCbQuery('⌛ ផុតកំណត់ / expired');
      return;
    }
    if (ctx.from?.id !== pending.userId) {
      Logger.warn(`[bulk-confirm] token=${token} wrong user tapper=${userIdForLog} poster=${pending.userId}`);
      await ctx.answerCbQuery('តែអ្នកបង្កើតប៉ុណ្ណោះ / only the poster can confirm');
      return;
    }

    this.pending.delete(token);
    Logger.info(`[bulk-confirm] token=${token} drafts=${pending.parsed.drafts.length} counters=${Object.keys(pending.parsed.summary.counters).length} header=${JSON.stringify(pending.parsed.header)}`);

    // Also caught here: the same report pasted twice and both confirmed
    // (even at the same moment, hence the in-process set).
    if (this.confirming.has(pending.hash)) {
      await ctx.answerCbQuery('ℹ️ មានរួចហើយ / already saved');
      await ctx.reply(DUPLICATE_TEXT);
      return;
    }
    this.confirming.add(pending.hash);
    try {
      const saved = await this.repository.savedReport(pending.hash);
      if (isDuplicate(saved, pending.hasLeads)) {
        await ctx.answerCbQuery('ℹ️ មានរួចហើយ / already saved');
        await ctx.reply(DUPLICATE_TEXT);
        return;
      }
      const owner = pending.owner;
      const ownerFields = {
        employee_id: owner?.owner?.employee_id ?? null,
        entered_by: enteredBy(owner?.sender, { id: pending.userId, username: pending.username }),
        report_hash: pending.hash,
      };
      const { events, skipped } = this.buildEvents(pending.parsed, owner);
      for (const ev of events) Object.assign(ev, ownerFields);
      Logger.info(`[bulk-confirm] buildEvents → events=${events.length} skipped=${skipped} firstPhone=${events[0]?.customer?.phone ?? 'n/a'}`);
      const eventIds = events.length ? await this.repository.saveLeadEvents(events) : [];
      Logger.info(`[bulk-confirm] saveLeadEvents returned ${eventIds.length} ids: ${eventIds.join(',')}`);

      let summaryId: string | null = null;
      // Re-entering a report whose leads were deleted: its summary is still there.
      if (!saved.summary && Object.keys(pending.parsed.summary.counters).length > 0) {
        const summaryDoc: DailySummaryDocument = {
          date: pending.parsed.header.date,
          follower: ownerFollower(pending.parsed, owner),
          page: pending.parsed.header.page,
          counters: pending.parsed.summary.counters,
          raw_text: pending.parsed.summary.raw_text.slice(0, 20_000),
          ...ownerFields,
          source: { model: 'bulk-telegram' },
          created_at: new Date(),
        };
        summaryId = await this.repository.saveDailySummary(summaryDoc);
        Logger.info(`[bulk-confirm] saveDailySummary id=${summaryId}`);
      }

      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const evId = eventIds[i];
        if (!evId) continue;
        await this.repository.saveChangeLog({
          timestamp: new Date(),
          action: 'create',
          event_id: evId,
          event_summary: {
            customer_name: ev.customer.name,
            customer_phone: ev.customer.phone,
            date: ev.date,
            follower: ev.follower,
          },
          actor: 'bot-bulk',
        });
      }

      await this.repository.logAudit({
        timestamp: new Date(),
        action: 'bulk-telegram',
        message_id: 0,
        user_id: pending.userId,
        username: ctx.from?.username,
        original_message: `Bulk from telegram: ${events.length} events, summary=${summaryId ? 'yes' : 'no'}`,
        parsed_result: {
          event_ids: eventIds,
          summary_id: summaryId,
          imported: events.length,
          skipped,
          header: pending.parsed.header,
          ...ownerFields,
          owner_problems: owner?.problems ?? null,
        },
      });

      if (owner?.learn_alias && owner.owner) {
        await this.repository.saveStaffAlias(owner.learn_alias, owner.owner.employee_id, 'self');
      }

      const summaryLine = summaryId ? ' + daily summary' : '';
      Logger.info(`[bulk-confirm] token=${token} SUCCESS events=${events.length} summary=${summaryId ?? 'none'} skipped=${skipped}`);
      await ctx.answerCbQuery(`✅ បញ្ជាក់បាន / confirmed`);
      await ctx.reply(
        `✅ បានរក្សាទុក ${events.length} លេខ${summaryLine}` +
          (skipped ? ` (រំលង ${skipped})` : ''),
      );
    } catch (err) {
      Logger.error(`[bulk-confirm] token=${token} FAILED`, err as Error);
      await ctx.answerCbQuery('❌ មានបញ្ហា / error');
      await ctx.reply('❌ មានបញ្ហាពេលរក្សាទុក។ សូមសាកម្តងទៀត។');
    } finally {
      this.confirming.delete(pending.hash);
    }
  }

  async handleCancel(ctx: Context, token: string): Promise<void> {
    const pending = this.pending.get(token);
    if (!pending) {
      await ctx.answerCbQuery('⌛ ផុតកំណត់ / expired');
      return;
    }
    if (ctx.from?.id !== pending.userId) {
      await ctx.answerCbQuery('តែអ្នកបង្កើតប៉ុណ្ណោះ / only the poster can cancel');
      return;
    }
    this.pending.delete(token);
    await ctx.answerCbQuery('🚫 បានលុប / cancelled');
    await ctx.reply('🚫 បានលុបរបាយការណ៍។');
  }

  private buildPreview(
    parsed: BulkReportParseResult,
    owner: OwnerDecision | null,
    badges: Map<unknown, string> = new Map(),
  ): string {
    const { header, drafts, summary, empty_slots, warnings } = parsed;
    const lines: string[] = [];
    lines.push('📋 <b>Bulk Daily Report</b>');
    lines.push('');
    lines.push(`📅 <b>Date:</b> ${escapeHtml(header.date)}`);
    lines.push(`👤 <b>Owner:</b> ${escapeHtml(ownerFollower(parsed, owner) || '—')}${enteredByNote(owner)}`);
    if (header.page) lines.push(`📣 <b>Page:</b> ${escapeHtml(header.page)}`);
    lines.push('');
    lines.push(`<b>Leads: ${drafts.length}</b> (empty slots: ${empty_slots})`);

    if (drafts.length > 0) {
      lines.push('');
      const shown = drafts.slice(0, PREVIEW_DRAFT_LIMIT);
      for (const d of shown) {
        // J (ផ្សេងៗ) carries its words in the note: show them, so staff see they were read.
        const otherText = d.reason_code === 'J' && d.note ? `: ${d.note.slice(0, 80)}` : '';
        const reason = d.reason_code ? `${formatReasonDisplay(d.reason_code)}${otherText}` : '—';
        const name = d.customer_name || '(no name)';
        const promise = d.promise_date ? ` · 📅 ${d.promise_date}` : '';
        const badge = badges.get(d) ? ` ${badges.get(d)}` : '';
        lines.push(
          `• <code>${escapeHtml(d.slot)}</code> ${escapeHtml(d.customer_phone || '?')}${badge} · ${escapeHtml(name)} · ${escapeHtml(reason)}${promise}`,
        );
      }
      if (drafts.length > PREVIEW_DRAFT_LIMIT) {
        lines.push(`… + ${drafts.length - PREVIEW_DRAFT_LIMIT} more`);
      }
    }

    const counterKeys = Object.keys(summary.counters);
    if (counterKeys.length > 0) {
      lines.push('');
      lines.push(`<b>Counters (${counterKeys.length}):</b>`);
      const pieces = counterKeys.slice(0, 20).map(k => `${escapeHtml(k)}=${summary.counters[k]}`);
      lines.push(pieces.join(' · '));
      if (counterKeys.length > 20) lines.push(`… +${counterKeys.length - 20} more`);
    }

    if (warnings.length > 0) {
      lines.push('');
      lines.push(`⚠️ ${escapeHtml(warnings.join('; '))}`);
    }

    if (owner?.problems.length) {
      lines.push('');
      for (const p of describeProblems(owner)) lines.push(`⚠️ ${escapeHtml(p)}`);
    }

    lines.push('');
    lines.push('<i>Confirm within 5 minutes.</i>');
    return lines.join('\n');
  }

  private buildEvents(parsed: BulkReportParseResult, owner: OwnerDecision | null): { events: LeadEventDocument[]; skipped: number } {
    const follower = ownerFollower(parsed, owner);
    const events: LeadEventDocument[] = [];
    const ts = Date.now();
    let skipped = 0;
    for (const d of parsed.drafts) {
      if (!d.customer_phone) { skipped++; continue; }
      const slot = String(d.slot || `slot-${events.length + 1}`).slice(0, 40);
      events.push({
        date: d.date || parsed.header.date,
        customer: {
          name: d.customer_name || null,
          phone: d.customer_phone,
        },
        page: d.page || parsed.header.page || null,
        destination: null,
        follower,
        status_text: null,
        reason_code: d.reason_code || null,
        note: d.note || null,
        promise_date: d.promise_date || null,
        promise_status: d.promise_date ? 'pending' : null,
        group_id: null,
        source: {
          telegram_msg_id: `bulk-tg-${ts}-${slot}`,
          model: 'bulk-telegram',
        },
        created_at: new Date(),
      });
    }
    return { events, skipped };
  }

  private gcExpired(): void {
    const now = Date.now();
    for (const [token, state] of this.pending.entries()) {
      if (state.expiresAt < now) this.pending.delete(token);
    }
  }
}

/**
 * The follower stored on the records: the owner's registered name, else the
 * `(name)` as typed, else the old free-text name line.
 */
const DUPLICATE_TEXT = 'ℹ️ របាយការណ៍នេះបានរក្សាទុករួចហើយ — ច្បាប់ចម្លងទីពីរមិនត្រូវបានរក្សាទុកទេ។';

/** Already saved = its leads are (or, for a counters-only report, its summary is). */
export function isDuplicate(saved: { leads: boolean; summary: boolean }, hasLeads: boolean): boolean {
  return hasLeads ? saved.leads : saved.summary;
}

function bulkReportHash(parsed: BulkReportParseResult, owner: OwnerDecision | null): string {
  return reportHash({
    date: parsed.header.date,
    page: parsed.header.page,
    owner: owner?.owner?.employee_id ?? ownerFollower(parsed, owner),
    counters: parsed.summary.counters,
    drafts: parsed.drafts,
  });
}

function ownerFollower(parsed: BulkReportParseResult, owner: OwnerDecision | null): string | null {
  return owner?.owner?.name ?? parsed.header.owner_name ?? parsed.header.follower ?? null;
}

function enteredByNote(owner: OwnerDecision | null): string {
  const sender = owner?.sender;
  if (!sender || !owner?.owner || sender.employee_id === owner.owner.employee_id) return '';
  return ` · <i>entered by ${escapeHtml(sender.name)}</i>`;
}

function escapeHtml(s: string | null | undefined): string {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

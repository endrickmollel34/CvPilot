import { randomUUID } from 'crypto';

import {
  Injectable,
  Logger,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { type Repository, type DataSource } from 'typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import * as Sentry from '@sentry/nestjs';

import { PLAN_LIMITS } from '@cvpilot/shared';
import type { CvContent, TailoringSuggestion, TailoringDecision } from '@cvpilot/shared';
import { TailoringEntity } from '../../entities/tailoring.entity';
import { isDevQuotaBypassActive } from '../../common/utils/dev-quota-bypass.util';
import { USAGE_ACTIONS } from '../../common/constants/usage-actions';
import { UserService } from '../user/user.service';
import { BillingService } from '../billing/billing.service';
import { CvService } from '../cv/cv.service';
import { AuditService } from '../audit/audit.service';
import { TailoringAiService } from './tailoring-ai.service';
import { isNewSkillGrounded, isSkillAlreadyCovered } from './skill-grounding.util';
import { classifySuggestionGrounding } from './tailoring-grounding.util';
import type { CreateTailoringDto } from './dto/create-tailoring.dto';
import type { ApplySuggestionsDto } from './dto/apply-suggestions.dto';

@Injectable()
export class TailoringService {
  private readonly logger = new Logger(TailoringService.name);

  constructor(
    @InjectRepository(TailoringEntity)
    private readonly tailoringRepo: Repository<TailoringEntity>,
    @InjectQueue('cv-tailoring')
    private readonly tailoringQueue: Queue,
    private readonly userService: UserService,
    private readonly billingService: BillingService,
    private readonly cvService: CvService,
    private readonly auditService: AuditService,
    private readonly tailoringAiService: TailoringAiService,
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  async submit(clerkId: string, dto: CreateTailoringDto): Promise<TailoringEntity> {
    const user = await this.userService.findByClerkId(clerkId);
    await this.checkTailoringLimit(user.id);

    const cv = await this.cvService.findById(dto.cvId);
    if (cv.userId !== user.id) {
      throw new ForbiddenException('CV not found');
    }
    if (!cv.content) {
      throw new UnprocessableEntityException(
        'Only CVs with structured content (built, prefilled, or tailored) can be used as a master CV.',
      );
    }

    const tailoring = this.tailoringRepo.create({
      userId: user.id,
      masterCvId: dto.cvId,
      jobTitle: dto.jobTitle,
      companyName: dto.companyName,
      jobDescription: dto.jobDescription,
      status: 'pending',
    });
    const saved = await this.tailoringRepo.save(tailoring);
    await this.tailoringQueue.add('run-tailoring', { tailoringId: saved.id });
    return saved;
  }

  // Called by TailoringProcessor — no auth check needed (internal).
  async runTailoring(tailoringId: string): Promise<void> {
    this.logger.log(`Running tailoring ${tailoringId}`);
    await this.tailoringRepo.update(tailoringId, { status: 'processing' });

    try {
      const tailoring = await this.tailoringRepo.findOneByOrFail({ id: tailoringId });
      const masterCv = await this.cvService.findById(tailoring.masterCvId);

      if (!masterCv.content) {
        throw new Error(`Master CV ${tailoring.masterCvId} has no structured content`);
      }

      const {
        suggestions: raw,
        modelUsed,
        tokensUsed,
      } = await this.tailoringAiService.runTailoring(masterCv.content, tailoring.jobDescription);

      // Grounding V2 — every suggestion is classified regardless of section
      // (see tailoring-grounding.util.ts for why the previous skills/
      // languages-only check let summary/workExperience/education
      // suggestions through completely unvalidated). A suggestion whose
      // `reason` alone named an unsupported claim is kept with a sanitized
      // reason rather than dropped — `reason` is never applied to the CV
      // (see applyDecisions below), so a fabricated justification doesn't
      // justify discarding an otherwise-safe, useful CV change.
      //
      // EXACT-level suggestions (suggestedContent identical to
      // originalContent) are also dropped as no-ops — applying one would
      // change nothing, so showing it is pure noise rather than a genuine
      // improvement. This is a UX/usefulness filter, not a grounding safety
      // one: EXACT is still a fully "allowed" evidence level.
      const grounded: TailoringSuggestion[] = [];
      let noOpCount = 0;
      for (const candidate of raw) {
        const s = applicableSuggestion(candidate, masterCv.content);
        if (!s) continue;
        const verdict = classifySuggestionGrounding(s, masterCv.content);
        if (!verdict.allowed) continue;
        if (verdict.level === 'EXACT') {
          noOpCount++;
          continue;
        }
        grounded.push(verdict.sanitizedReason ? { ...s, reason: verdict.sanitizedReason } : s);
      }
      const droppedCount = raw.length - grounded.length - noOpCount;
      if (droppedCount > 0) {
        this.logger.warn(
          `Tailoring ${tailoringId}: dropped ${droppedCount} suggestion(s) not grounded in the ` +
            'source CV (see tailoring-grounding.util.ts)',
        );
      }
      if (noOpCount > 0) {
        this.logger.log(
          `Tailoring ${tailoringId}: dropped ${noOpCount} no-op suggestion(s) (EXACT match)`,
        );
      }

      if (!grounded.length) {
        const fallback = evidenceSummary(masterCv.content, tailoring.jobDescription);
        if (fallback) grounded.push(fallback);
      }
      const suggestions = sortSuggestions(grounded);

      this.logger.log(
        `Tailoring ${tailoringId} complete: ${suggestions.length} suggestions, model=${modelUsed}, tokens=${tokensUsed}`,
      );

      // Reliability fix: the tailoring result/status and the durable quota
      // usage event are committed together in one short transaction — never
      // the external AI call above. If logTransactional() fails, the whole
      // transaction rolls back (the row is left at 'processing', then the
      // outer catch below marks it 'failed'), so a "successful" tailoring
      // can never exist without its usage event, and a failed write can
      // never silently leave free/untracked usage. See
      // AuditService.logTransactional.
      await this.dataSource.transaction(async (manager) => {
        await manager.update(TailoringEntity, tailoringId, {
          suggestions,
          modelUsed,
          tokensUsed,
          status: 'done',
          completedAt: new Date(),
        });

        await this.auditService.logTransactional(manager, {
          userId: tailoring.userId,
          action: USAGE_ACTIONS.TAILORING_GENERATED,
          entityType: 'tailoring',
          entityId: tailoringId,
        });
      });
    } catch (err) {
      this.logger.error(`Tailoring ${tailoringId} failed`, err);
      // Monitoring only — never changes retry/status behavior below.
      // scrubSentryEvent (instrument.ts) truncates/redacts before send.
      Sentry.captureException(err, { tags: { queue: 'cv-tailoring' }, extra: { tailoringId } });
      await this.tailoringRepo.update(tailoringId, { status: 'failed' });
    }
  }

  async findOneForUser(clerkId: string, tailoringId: string): Promise<TailoringEntity> {
    const user = await this.userService.findByClerkId(clerkId);
    const tailoring = await this.tailoringRepo.findOne({
      where: { id: tailoringId, userId: user.id },
      // LEFT JOINs — resolve to undefined rather than excluding the row if
      // either CV has since been (soft-)deleted.
      relations: { masterCv: true, tailoredCv: true },
    });
    if (!tailoring) throw new NotFoundException(`Tailoring ${tailoringId} not found`);
    return tailoring;
  }

  // Genuine hard delete — nothing in the schema references tailorings.id
  // (see migrations: no table has a FK to "tailorings"), so this row has no
  // children to worry about. master_cv_id/tailored_cv_id are this row's own
  // FKs *to* cvs — deleting the child (tailoring) row never cascades "up"
  // to the parent CV rows regardless of their ON DELETE clause, so both the
  // master CV and any already-applied tailored CV are left fully intact.
  async deleteTailoring(clerkId: string, tailoringId: string): Promise<void> {
    const tailoring = await this.findOneForUser(clerkId, tailoringId);
    await this.tailoringRepo.delete(tailoring.id);
  }

  async listForUser(clerkId: string): Promise<TailoringEntity[]> {
    const user = await this.userService.findByClerkId(clerkId);
    return this.tailoringRepo.find({
      where: { userId: user.id },
      // Single query with two LEFT JOINs — avoids N+1 lookups for the
      // history list, same pattern as AnalysisService/CoverLetterService.
      relations: { masterCv: true, tailoredCv: true },
      order: { createdAt: 'DESC' },
    });
  }

  async apply(
    clerkId: string,
    tailoringId: string,
    dto: ApplySuggestionsDto,
  ): Promise<{ tailoredCvId: string }> {
    const tailoring = await this.findOneForUser(clerkId, tailoringId);

    if (tailoring.status !== 'done') {
      throw new UnprocessableEntityException('Tailoring is not complete yet.');
    }
    if (!tailoring.suggestions?.length) {
      throw new UnprocessableEntityException('No suggestions available to apply.');
    }
    if (tailoring.tailoredCvId) {
      throw new ConflictException('This tailoring has already been applied.');
    }

    const masterCv = await this.cvService.findById(tailoring.masterCvId);
    if (!masterCv.content) {
      throw new UnprocessableEntityException('Master CV no longer has structured content.');
    }

    const tailoredContent = applyDecisions(masterCv.content, tailoring.suggestions, dto.decisions);

    const user = await this.userService.findByClerkId(clerkId);
    const tailoredCv = await this.cvService.createTailored(
      user.id,
      tailoredContent,
      tailoring.jobTitle,
    );

    await this.tailoringRepo.update(tailoringId, {
      tailoredCvId: tailoredCv.id,
      decisions: dto.decisions,
      status: 'applied',
    });

    return { tailoredCvId: tailoredCv.id };
  }

  private async checkTailoringLimit(userId: string): Promise<void> {
    // DEV-ONLY quota bypass — see dev-quota-bypass.util.ts for the full
    // rationale. Never active outside NODE_ENV=development.
    if (isDevQuotaBypassActive()) return;

    const plan = await this.billingService.getUserPlan(userId);
    const limit = PLAN_LIMITS[plan].tailoringsPerMonth;
    if (limit === Infinity) return;

    if (limit === 0) {
      throw new ForbiddenException(
        'Job tailoring is a Pro feature. Upgrade your plan to tailor your CV.',
      );
    }

    const startOfMonth = new Date();
    startOfMonth.setUTCDate(1);
    startOfMonth.setUTCHours(0, 0, 0, 0);

    // Quota-refund fix (see usage-actions.ts): counts durable
    // "tailoring succeeded" records, not live tailorings rows — a
    // genuinely hard-deleted tailoring can never reduce this count.
    const count = await this.auditService.countDistinctEntitiesSince({
      userId,
      action: USAGE_ACTIONS.TAILORING_GENERATED,
      since: startOfMonth,
    });

    if (count >= limit) {
      throw new ForbiddenException(
        'Monthly tailoring limit reached. Upgrade your plan to continue.',
      );
    }
  }
}

// ── Sort order ───────────────────────────────────────────────────────────────
// Priority: High Impact → Worth Improving → Optional Enhancement
// Section within each priority group: Summary → Experience → Skills →
//   Education → Languages → Certifications
// Sorted here in the service so the UI always receives a stable order
// regardless of which model produced the suggestions.

const SUGGESTION_PRIORITY_ORDER: Record<string, number> = {
  HIGH: 0,
  MEDIUM: 1,
  LOW: 2,
};

const SUGGESTION_SECTION_ORDER: Record<string, number> = {
  summary: 0,
  workExperience: 1,
  skills: 2,
  education: 3,
  languages: 4,
  certifications: 5,
};

function sortSuggestions(suggestions: TailoringSuggestion[]): TailoringSuggestion[] {
  return [...suggestions].sort((a, b) => {
    const pDiff =
      (SUGGESTION_PRIORITY_ORDER[a.priority] ?? 3) - (SUGGESTION_PRIORITY_ORDER[b.priority] ?? 3);
    if (pDiff !== 0) return pDiff;
    return (SUGGESTION_SECTION_ORDER[a.section] ?? 6) - (SUGGESTION_SECTION_ORDER[b.section] ?? 6);
  });
}

function stripBullet(value: string): string {
  return value.trim().replace(/^(?:[•▪◦]\s*|[-*]\s+)/, '');
}

function locateBullet(s: TailoringSuggestion, cv: CvContent) {
  const normalize = (v: string) => v.trim().replace(/\s+/g, ' ');
  const original = normalize(stripBullet(s.originalContent));
  if (!original) return undefined;
  const matches = cv.workExperience.flatMap((entry) => {
    if (
      s.field &&
      normalize(s.field).toLowerCase() !==
        normalize(entry.company + ' | ' + entry.title).toLowerCase()
    )
      return [];
    return entry.bullets.flatMap((bullet, index) =>
      normalize(stripBullet(bullet)) === original ? [{ entry, index, bullet }] : [],
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function applicableSuggestion(
  s: TailoringSuggestion,
  cv: CvContent,
): TailoringSuggestion | undefined {
  if (s.section === 'education' || s.section === 'certifications') return undefined;
  if (s.section !== 'workExperience') return s;
  const match = locateBullet(s, cv);
  const proposed = stripBullet(s.suggestedContent);
  if (!match || !proposed) return undefined;
  // Changing only the connector before a tool adds no evidence or emphasis.
  const comparable = (value: string) =>
    stripBullet(value)
      .toLowerCase()
      .replace(/\b(?:on|using|with) (an? |the )/g, 'using $1')
      .replace(/[.!]$/, '');
  if (comparable(match.bullet) === comparable(proposed)) return undefined;
  return { ...s, originalContent: match.bullet, suggestedContent: proposed };
}

// Applies accepted decisions to a deep clone of the master CvContent.
export function applyDecisions(
  masterContent: CvContent,
  suggestions: TailoringSuggestion[],
  decisions: TailoringDecision[],
): CvContent {
  const content: CvContent = JSON.parse(JSON.stringify(masterContent)) as CvContent;

  for (const decision of decisions) {
    if (decision.decision === 'rejected') continue;

    const suggestion = suggestions.find((s) => s.id === decision.suggestionId);
    if (!suggestion) continue;

    const text = decision.editedContent ?? suggestion.suggestedContent;

    switch (suggestion.section) {
      case 'summary':
        content.summary = text;
        break;

      case 'workExperience': {
        const match = locateBullet(suggestion, content);
        if (!match)
          throw new UnprocessableEntityException(
            'The original work entry is missing or ambiguous. Review your CV before applying this change.',
          );
        match.entry.bullets[match.index] = stripBullet(text);
        break;
      }

      case 'skills':
        // Second grounding check (defense in depth) — re-verify against the
        // pristine master CV even if this suggestion was somehow persisted
        // ungrounded (e.g. stored before this check existed), so it still
        // cannot be written into the tailored CV. Fix (RABBIT_NOTEBOOK.md
        // §52): also re-checks isSkillAlreadyCovered — the exact-name-only
        // duplicate check below never caught "HTML" already being spelled
        // out inside a compound existing entry like "Programming Languages:
        // HTML, CSS, ..." — same defense-in-depth pairing as the grounding
        // check itself, for a suggestion that was somehow persisted before
        // this specific guard existed.
        if (
          isNewSkillGrounded(text, suggestion.evidence, masterContent) &&
          !isSkillAlreadyCovered(text, masterContent) &&
          !content.skills.some((s) => s.name.toLowerCase() === text.toLowerCase())
        ) {
          content.skills.push({ id: randomUUID(), name: text });
        }
        break;

      case 'languages':
        if (
          isNewSkillGrounded(text, suggestion.evidence, masterContent) &&
          !isSkillAlreadyCovered(text, masterContent) &&
          !content.languages.some((l) => l.name.toLowerCase() === text.toLowerCase())
        ) {
          content.languages.push({ id: randomUUID(), name: text });
        }
        break;

      case 'education':
      case 'certifications':
        throw new UnprocessableEntityException(
          'Education and certification edits must be made in the CV editor.',
        );
    }
  }

  return content;
}

/** Offer an optional summary anchored to a real role and a named skill shared with the vacancy. */
export function evidenceSummary(cv: CvContent, job: string): TailoringSuggestion | undefined {
  const tokens = (s: string) =>
    ' ' +
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}+#.]+/gu, ' ')
      .replace(/\.(?= |$)/g, '')
      .trim() +
    ' ';
  const vacancy = tokens(job);
  const skills = cv.skills
    .map((s) => tokens(s.name))
    .filter((s) => s.trim() && vacancy.includes(s));
  const originalContent = cv.summary ?? '';
  let best = 0;
  let result: TailoringSuggestion | undefined;
  for (const role of cv.workExperience) {
    if (!role.title || !role.company) continue;
    for (const bullet of role.bullets) {
      const text = tokens(bullet);
      const score = skills.filter((skill) => text.includes(skill)).length;
      if (score <= best || tokens(originalContent).includes(text)) continue;
      const suggestedContent = role.title + ' at ' + role.company + ': ' + bullet;
      if (suggestedContent.length > 500) continue;
      const suggestion: TailoringSuggestion = {
        id: randomUUID(),
        section: 'summary',
        originalContent,
        suggestedContent,
        reason:
          'Highlight an example from your work history that uses a skill requested in this vacancy.',
        priority: 'MEDIUM',
      };
      const verdict = classifySuggestionGrounding(suggestion, cv);
      if (!verdict.allowed || verdict.level === 'EXACT') continue;
      best = score;
      result = suggestion;
    }
  }
  return result;
}

// weekly-report/weekly-report.service.ts
import { Injectable, Logger, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not, IsNull, In } from 'typeorm';
import { WeeklyReport } from 'entities/weekly-report.entity';
import { ReportConfig } from 'entities/report-config.entity';
import { User, UserRole, UserStatus, NotificationType, NotificationAudience } from 'entities/global.entity';
import { NotificationService } from '../notification/notification.service';
import { parsePagination } from 'common/pagination';
import { dueStep, normalizeSchedule, sameTiming } from './report-schedule.util';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_REPORT_STATUSES = ['submitted', 'pending', 'late'] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
/** A step missed for longer than this (server was down) is skipped, so nobody is messaged at an odd hour. */
const SCHEDULE_GRACE_MS = 3 * 3_600_000;
const SEND_BATCH = 20;
const CLIENT_REPORT_URL = '/dashboard/my/report';

const plainObject = (value: any): Record<string, any> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
const isArabic = (value: string) => /[\u0600-\u06FF]/.test(value);

type ClientReportStatus = (typeof CLIENT_REPORT_STATUSES)[number];

@Injectable()
export class WeeklyReportService {
  private readonly logger = new Logger(WeeklyReportService.name);
  private schedulesRunning = false;

  constructor(
    @InjectRepository(WeeklyReport)
    public readonly weeklyReportRepo: Repository<WeeklyReport>,
    @InjectRepository(User)
    public readonly userRepo: Repository<User>,
    @InjectRepository(ReportConfig)
    public readonly reportConfigRepo: Repository<ReportConfig>,
    public readonly notificationService: NotificationService,
  ) {}

  async createReport(userId: string, createDto: any, locale?: string) {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      relations: ['coach'],
      select: ['id', 'name', 'coachId', 'adminId', 'email', 'phone', 'status', 'role', 'created_at', 'updated_at'] as any,
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const weekOf = String(createDto?.weekOf ?? '').slice(0, 10);
    const weekMs = DATE_RE.test(weekOf) ? Date.parse(`${weekOf}T00:00:00Z`) : NaN;
    if (Number.isNaN(weekMs)) throw new BadRequestException('weekOf must be a date (YYYY-MM-DD)');

    // Only what the client fills in: feedback, review and read state belong to the server.
    const answers = {
      diet: plainObject(createDto.diet) ?? {},
      training: plainObject(createDto.training) ?? {},
      measurements: plainObject(createDto.measurements),
      photos: plainObject(createDto.photos) ?? {},
      customAnswers: plainObject(createDto.customAnswers),
    };

    let existing = await this.weeklyReportRepo.findOne({ where: { userId, weekOf } });

    if (!existing) {
      // Sent twice today for the same week with another date picked: one report, not two.
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const today = await this.weeklyReportRepo
        .createQueryBuilder('wr')
        .where('wr.userId = :userId', { userId })
        .andWhere('wr.created_at >= :start', { start })
        .orderBy('wr.created_at', 'DESC')
        .getOne();
      if (today && Math.abs(Date.parse(`${String(today.weekOf).slice(0, 10)}T00:00:00Z`) - weekMs) < 7 * DAY_MS) existing = today;
    }

    const updating = Boolean(existing);
    const report: any = existing ?? this.weeklyReportRepo.create({ userId, user } as any);
    const oldPhotos: any = existing?.photos ?? {};
    const newPhotos: any = answers.photos;
    Object.assign(report, {
      weekOf,
      adminId: user.adminId ?? null,
      coachId: user.coachId ?? null,
      diet: answers.diet,
      training: answers.training,
      measurements: answers.measurements ?? existing?.measurements ?? null,
      photos: {
        front: newPhotos.front ?? oldPhotos.front ?? null,
        back: newPhotos.back ?? oldPhotos.back ?? null,
        left: newPhotos.left ?? oldPhotos.left ?? null,
        right: newPhotos.right ?? oldPhotos.right ?? null,
        extras: Array.isArray(newPhotos.extras) && newPhotos.extras.length ? newPhotos.extras : (oldPhotos.extras ?? []),
      },
      customAnswers: answers.customAnswers ?? existing?.customAnswers ?? null,
    });
    // Changed answers need a new look from the coach.
    if (updating) Object.assign(report, { reviewedAt: null, reviewedById: null, reviewedBy: null });

    const saved: any = await this.weeklyReportRepo.save(report);

    const recipientId = user.coachId || user.adminId;
    if (createDto.notifyCoach !== false && recipientId) {
      await this.notificationService.createEvent({
        event: updating ? 'weekly_report_updated' : 'weekly_report_submitted',
        locale,
        payload: {
          reportId: saved.id,
          userId: user.id,
          userName: user.name,
          weekOf,
          type: 'weekly_report',
          url: `/dashboard/reports?tab=reports&report=${saved.id}`,
        },
        audience: NotificationAudience.USER,
        userId: recipientId,
        type: NotificationType.FORM_SUBMISSION,
      });
    }

    return saved;
  }

  async findUserReports(userId: string, page: number = 1, limit: number = 10) {
    const { take, skip } = this.normalizePagination(page, limit);

    const [reports, total] = await this.weeklyReportRepo.findAndCount({
      where: { userId },
      relations: ['reviewedBy'],
      order: { created_at: 'DESC' },
      take,
      skip,
    });

    return {
      items: reports,
      total,
      page,
      limit: take,
      hasMore: skip + take < total,
    };
  }

  async findAllReports(currentUser: User, userId?: string, page: number = 1, limit: number = 10) {
    const { take, skip } = this.normalizePagination(page, limit);

    let whereCondition: any = {};

    if (userId) {
      if (currentUser.role === UserRole.COACH && currentUser.id !== userId) {
        const athlete = await this.userRepo.findOne({
          where: { id: userId, coachId: currentUser.id },
        });
        if (!athlete) {
          throw new ForbiddenException('You can only view reports from your athletes');
        }
      }
      whereCondition.userId = userId;
    } else if (currentUser.role === UserRole.COACH) {
      whereCondition.user = { coachId: currentUser.id };
    } else if (currentUser.role === UserRole.ADMIN) {
      whereCondition.user = { adminId: currentUser.id };
    }

    const [reports, total] = await this.weeklyReportRepo.findAndCount({
      where: whereCondition,
      relations: ['user', 'reviewedBy'],
      order: { created_at: 'DESC' },
      take,
      skip,
    });

    return {
      items: reports,
      total,
      page,
      limit: take,
      hasMore: skip + take < total,
    };
  }

  async listStaffReports(currentUser: User, query: any) {
    const { page, take, skip } = this.normalizePagination(query?.page, query?.limit);
    const filters = query?.filters && typeof query.filters === 'object' ? query.filters : {};
    const sortBy = ['created_at', 'updated_at', 'weekOf'].includes(query?.sortBy) ? query.sortBy : 'created_at';
    const sortOrder = String(query?.sortOrder).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    const userId = typeof filters.userId === 'string' ? filters.userId.trim() : '';
    if (userId && !UUID_RE.test(userId)) throw new BadRequestException('Invalid userId filter');

    const scoped = () => {
      const qb = this.weeklyReportRepo.createQueryBuilder('wr').leftJoin('wr.user', 'u');
      if (currentUser.role === UserRole.ADMIN) qb.andWhere('(wr.adminId = :scopeId OR u.adminId = :scopeId)', { scopeId: currentUser.id });
      else if (currentUser.role === UserRole.COACH) qb.andWhere('(wr.coachId = :scopeId OR u.coachId = :scopeId)', { scopeId: currentUser.id });
      else if (typeof filters.adminId === 'string' && UUID_RE.test(filters.adminId)) qb.andWhere('wr.adminId = :adminId', { adminId: filters.adminId });
      return qb;
    };

    const list = scoped().addSelect(['u.id', 'u.name', 'u.email']);
    const search = String(query?.search ?? '').trim();
    if (search) list.andWhere('(u.name ILIKE :s OR u.email ILIKE :s OR CAST(wr.weekOf AS text) ILIKE :s)', { s: `%${search}%` });
    if (userId) list.andWhere('wr.userId = :userId', { userId });
    if (String(filters.reviewed) === 'true') list.andWhere('wr.reviewedAt IS NOT NULL');
    else if (String(filters.reviewed) === 'false') list.andWhere('wr.reviewedAt IS NULL');

    const [[records, total], scopeTotal, reviewed] = await Promise.all([
      list.orderBy(`wr.${sortBy}`, sortOrder).addOrderBy('wr.id', 'DESC').skip(skip).take(take).getManyAndCount(),
      scoped().getCount(),
      scoped().andWhere('wr.reviewedAt IS NOT NULL').getCount(),
    ]);

    return {
      total_records: total,
      current_page: page,
      per_page: take,
      records,
      stats: { total: scopeTotal, reviewed, unreviewed: scopeTotal - reviewed },
    };
  }

  private assertStaffAccess(report: WeeklyReport, currentUser: User) {
    const owner: any = report.user || {};
    if (currentUser.role === UserRole.CLIENT && report.userId !== currentUser.id) throw new ForbiddenException('Access denied');
    if (currentUser.role === UserRole.COACH && report.coachId !== currentUser.id && owner.coachId !== currentUser.id) throw new ForbiddenException('Access denied');
    if (currentUser.role === UserRole.ADMIN && report.adminId !== currentUser.id && owner.adminId !== currentUser.id) throw new ForbiddenException('Access denied');
  }

  /** The person themself, their admin, or a coach of the same organization. */
  async assertCanViewUser(userId: string, currentUser: User) {
    if (!UUID_RE.test(String(userId))) throw new BadRequestException('Invalid user id');
    if (currentUser.id === userId || currentUser.role === UserRole.SUPER_ADMIN) return;
    const target = await this.userRepo.findOne({ where: { id: userId } });
    if (!target) throw new NotFoundException('User not found');
    if (currentUser.role === UserRole.ADMIN && target.adminId === currentUser.id) return;
    if (currentUser.role === UserRole.COACH && (target.coachId === currentUser.id || (currentUser.adminId && target.adminId === currentUser.adminId))) return;
    throw new ForbiddenException('Access denied');
  }

  async findReportById(id: string, currentUser: User) {
    const report = await this.weeklyReportRepo.findOne({
      where: { id },
      relations: ['user', 'reviewedBy'],
    });

    if (!report) {
      throw new NotFoundException('Report not found');
    }

    this.assertStaffAccess(report, currentUser);
    return report;
  }

  // ✅ تحديث الملاحظة بدون لعب في isRead (isRead للعميل فقط)
  async updateFeedback(id: string, updateDto: { coachFeedback?: string }, currentUser: User, locale?: string) {
    const report = await this.weeklyReportRepo.findOne({
      where: { id },
      relations: ['user'],
    });

    if (!report) {
      throw new NotFoundException('Report not found');
    }

    this.assertStaffAccess(report, currentUser);

    const updateData: Partial<WeeklyReport> = {
      reviewedAt: new Date(),
      reviewedById: currentUser.id,
    };

    const feedback = typeof updateDto?.coachFeedback === 'string' ? updateDto.coachFeedback.trim() || null : undefined;
    const newNote = Boolean(feedback) && feedback !== report.coachFeedback;
    if (feedback !== undefined) updateData.coachFeedback = feedback;
    // كل ما الكوتش يكتب/يعدّل ملاحظة => تعتبر جديدة على العميل
    if (newNote) updateData.isRead = false;

    const updatedReport = await this.weeklyReportRepo.save({
      ...report,
      ...updateData,
    });

    if (newNote) {
      await this.notificationService.createEvent({
        event: 'weekly_report_feedback',
        locale,
        payload: {
          reportId: report.id,
          weekOf: report.weekOf,
          type: 'weekly_report_feedback',
          url: `${CLIENT_REPORT_URL}?tab=history&report=${report.id}`,
        },
        audience: NotificationAudience.USER,
        userId: report.userId,
        type: NotificationType.FORM_SUBMISSION,
      });
    }

    return updatedReport;
  }

  async deleteReport(id: string, currentUser: User) {
    const report = await this.weeklyReportRepo.findOne({ where: { id }, relations: ['user'] });
    if (!report) {
      throw new NotFoundException('Report not found');
    }
    this.assertStaffAccess(report, currentUser);

    await this.weeklyReportRepo.remove(report);
    return { message: 'Report deleted successfully' };
  }

  async getUserReportStats(userId: string) {
    const totalReports = await this.weeklyReportRepo.count({
      where: { userId },
    });

    const recentReport = await this.weeklyReportRepo.findOne({
      where: { userId },
      order: { created_at: 'DESC' },
    });

    const reportsWithFeedback = await this.weeklyReportRepo.count({
      where: { userId, coachFeedback: Not(IsNull()) },
    });

    return {
      totalReports,
      lastReportDate: recentReport?.created_at,
      reportsWithFeedback,
      feedbackRate: totalReports > 0 ? (reportsWithFeedback / totalReports) * 100 : 0,
    };
  }

  async markAsRead(id: string, userId: string) {
    const report = await this.weeklyReportRepo.findOne({
      where: { id, userId },
    });

    if (!report) {
      throw new NotFoundException('Report not found');
    }

    report.isRead = true;
    await this.weeklyReportRepo.save(report);

    return report;
  }

  // ✅ عدد التقارير غير المُراجَعة للأدمن (reviewedAt is null)
  async countUnreviewedReports(currentUser: User) {
    const own = currentUser.role === UserRole.COACH ? { coachId: currentUser.id } : { adminId: currentUser.id };
    const count = await this.weeklyReportRepo.count({ where: { ...own, reviewedAt: IsNull() } });
    return { count };
  }

  // ✅ عدد الملاحظات (feedback) غير المقروءة للعميل
  async countUnreadFeedbackForUser(userId: string) {
    const count = await this.weeklyReportRepo.count({
      where: {
        userId,
        coachFeedback: Not(In([''])), // also leaves out NULL: NULL NOT IN ('') is not true
        isRead: false,
      },
    });

    return { count };
  }

  /* ─── Report Config (per coach/admin) ─── */

  private async findConfig(ownerId: string) {
    return (await this.reportConfigRepo.findOne({ where: { coachId: ownerId } }))?.config ?? null;
  }

  /** The staff view: the settings plus when the last automatic message went out. */
  async getStaffReportConfig(ownerId: string) {
    const config = await this.findConfig(ownerId);
    if (!config) return null;
    const { _run, ...rest } = config;
    return { ...rest, lastRun: _run?.at ? { at: _run.at, step: _run.step, sent: _run.sent ?? 0 } : null };
  }

  /** What the client form needs. The schedule and the messages stay with the staff. */
  async getClientReportConfig(ownerId: string) {
    const config = await this.findConfig(ownerId);
    if (!config) return null;
    const { _run, notifications, ...rest } = config;
    return rest;
  }

  async saveReportConfig(ownerId: string, body: any) {
    const input = plainObject(body);
    if (!input) throw new BadRequestException('Invalid report settings');
    const { _run, lastRun, ...rest } = input;
    const before = await this.findConfig(ownerId);
    const next = normalizeSchedule(rest.notifications);
    const config: Record<string, any> = { ...rest, notifications: next };

    if (!before) {
      if (next.enabled) config._run = this.startingPoint(next);
      await this.reportConfigRepo.save(this.reportConfigRepo.create({ coachId: ownerId, config }));
    } else if (sameTiming(normalizeSchedule(before.notifications), next)) {
      // The scheduler may be writing _run right now: keep whatever the row holds.
      await this.reportConfigRepo.query(
        `UPDATE report_configs SET config = $1::jsonb || CASE WHEN config ? '_run' THEN jsonb_build_object('_run', config->'_run') ELSE '{}'::jsonb END, updated_at = now() WHERE "coachId" = $2`,
        [JSON.stringify(config), ownerId],
      );
    } else {
      config._run = { ...before._run, ...this.startingPoint(next) };
      await this.reportConfigRepo.update({ coachId: ownerId }, { config });
    }
    return this.getStaffReportConfig(ownerId);
  }

  /** A new schedule starts from its next send time; it never sends for a time that already passed. */
  private startingPoint(schedule: ReturnType<typeof normalizeSchedule>) {
    const { cycle, step } = dueStep(schedule, new Date());
    return { cycle, doneStep: step };
  }

  /* ─── Clients Report Status (paginated) ─── */

  async getClientsReportStatus(
    currentUser: User,
    page = 1,
    limit = 20,
    search = '',
    statusFilter = '',
  ) {
    const { take, skip } = this.normalizePagination(page, limit);

    // Same scope as the reports tab: an admin sees the whole gym, a coach sees their own clients.
    const clients = await this.userRepo.find({
      where: this.ownClients(currentUser) as any,
      select: ['id', 'name', 'email', 'phone', 'created_at'] as any,
      order: { name: 'ASC' } as any,
    });

    const latestRows = await this.weeklyReportRepo
      .createQueryBuilder('wr')
      .innerJoin('wr.user', 'u')
      .select('wr.userId', 'userId')
      .addSelect('MAX(wr.created_at)', 'lastReportAt')
      .where(`u.${currentUser.role === UserRole.COACH ? 'coachId' : 'adminId'} = :scopeId AND u.role = :role`, { scopeId: currentUser.id, role: UserRole.CLIENT })
      .groupBy('wr.userId')
      .getRawMany<{ userId: string; lastReportAt: string | Date }>();
    const latestByUser = new Map(latestRows.map(r => [r.userId, new Date(r.lastReportAt)]));

    const weekStart = new Date();
    weekStart.setDate(weekStart.getDate() - 7);
    weekStart.setHours(0, 0, 0, 0);

    const lateStart = new Date();
    lateStart.setDate(lateStart.getDate() - 14);
    lateStart.setHours(0, 0, 0, 0);

    const statusOf = (last: Date | undefined, joined: Date): ClientReportStatus => {
      if (!last) return joined >= weekStart ? 'pending' : 'late';
      if (last < lateStart) return 'late';
      return last >= weekStart ? 'submitted' : 'pending';
    };

    const allRows = clients.map(client => {
      const lastReportAt = latestByUser.get(client.id) ?? null;
      return {
        id: client.id,
        name: (client as any).name,
        email: (client as any).email,
        phone: (client as any).phone,
        status: statusOf(lastReportAt ?? undefined, new Date((client as any).created_at)),
        lastReportAt,
      };
    });

    const stats = { total: allRows.length, submitted: 0, pending: 0, late: 0 };
    for (const r of allRows) stats[r.status]++;

    const q = search?.trim().toLowerCase();
    const wanted = CLIENT_REPORT_STATUSES.includes(statusFilter as ClientReportStatus) ? statusFilter : '';
    const filtered = allRows.filter(r => (!wanted || r.status === wanted) && (!q || String(r.name || '').toLowerCase().includes(q) || String(r.email || '').toLowerCase().includes(q)));

    return {
      items: filtered.slice(skip, skip + take),
      total: filtered.length,
      page,
      limit: take,
      hasMore: skip + take < filtered.length,
      stats,
    };
  }

  /* ─── Send Reminder Notifications ─── */

  private ownClients(currentUser: User) {
    return currentUser.role === UserRole.COACH
      ? { coachId: currentUser.id, role: UserRole.CLIENT }
      : { adminId: currentUser.id, role: UserRole.CLIENT };
  }

  async sendReminderToClients(currentUser: User, ownerId: string, clientIds: string[], locale: string) {
    const ids = [...new Set(Array.isArray(clientIds) ? clientIds : [])].filter(id => typeof id === 'string' && UUID_RE.test(id));
    if (!ids.length) return { sent: 0 };

    const clients = await this.userRepo.findBy({ ...this.ownClients(currentUser), id: In(ids) } as any);
    if (!clients.length) return { sent: 0 };

    const ar = String(locale || '').toLowerCase().startsWith('ar');
    const custom = normalizeSchedule((await this.findConfig(ownerId))?.notifications).reminderMessage;
    const sent = await this.sendToClients(clients.map(c => c.id), 'reminder', custom, ar);
    return { sent };
  }

  private async sendToClients(clientIds: string[], kind: 'request' | 'reminder', custom: string, fallbackArabic: boolean, extra: Record<string, any> = {}) {
    const ar = custom ? isArabic(custom) : fallbackArabic;
    const title =
      kind === 'request'
        ? ar ? 'موعد التقرير الأسبوعي 📋' : 'Time for your weekly report 📋'
        : ar ? 'تذكير بالتقرير الأسبوعي 🔔' : 'Weekly Report Reminder 🔔';
    const message =
      custom ||
      (kind === 'request'
        ? ar ? 'حان موعد تقرير المتابعة الأسبوعي. املأه علشان مدربك يتابع تقدمك.' : 'It is time to send your weekly follow-up report so your coach can track your progress.'
        : ar
          ? 'لم نستلم تقرير المتابعة الأسبوعي منك بعد. يرجى إكماله في أقرب وقت للحفاظ على متابعتك مع مدربك. 🏋️'
          : 'Your weekly report has not been submitted yet. Please complete it as soon as possible.');

    let sent = 0;
    for (let i = 0; i < clientIds.length; i += SEND_BATCH) {
      const results = await Promise.allSettled(
        clientIds.slice(i, i + SEND_BATCH).map(userId =>
          this.notificationService.create({
            type: NotificationType.FORM_SUBMISSION,
            title,
            message,
            data: { type: `weekly_report_${kind}`, url: CLIENT_REPORT_URL, ...extra },
            audience: NotificationAudience.USER,
            userId,
          }),
        ),
      );
      for (const r of results) {
        if (r.status === 'fulfilled') sent++;
        else this.logger.warn(`weekly report ${kind} failed: ${(r.reason as any)?.message || r.reason}`);
      }
    }
    return sent;
  }

  /* ─── Automatic weekly request and reminders ─── */

  /** Called every minute. Each step of each gym goes out once, even with two server processes. */
  async runSchedules(now = new Date()) {
    if (this.schedulesRunning) return;
    this.schedulesRunning = true;
    try {
      const rows = await this.reportConfigRepo
        .createQueryBuilder('c')
        .where(`c.config->'notifications'->>'enabled' = 'true'`)
        .getMany();
      for (const row of rows) {
        try {
          await this.runSchedule(row, now);
        } catch (error: any) {
          this.logger.warn(`weekly report schedule for ${row.coachId}: ${error?.message || error}`);
        }
      }
    } finally {
      this.schedulesRunning = false;
    }
  }

  private async runSchedule(row: ReportConfig, now: Date) {
    const schedule = normalizeSchedule(row.config?.notifications);
    const due = dueStep(schedule, now);
    const run = row.config?._run ?? null;
    if (run?.cycle === due.cycle && Number(run.doneStep) >= due.step) return;
    if (due.lateMs > SCHEDULE_GRACE_MS) return;

    const claim = { ...run, cycle: due.cycle, doneStep: due.step };
    const claimed = await this.reportConfigRepo
      .createQueryBuilder()
      .update(ReportConfig)
      .set({ config: () => `jsonb_set(config, '{_run}', CAST(:claim AS jsonb))` })
      .where(`id = :id AND config->'_run' IS NOT DISTINCT FROM CAST(:old AS jsonb)`)
      .setParameters({ id: row.id, claim: JSON.stringify(claim), old: run ? JSON.stringify(run) : null })
      .execute();
    if (!claimed.affected) return;

    const clientIds = await this.clientsToAsk(row.coachId, due.since, now);
    const kind = due.step === 0 ? 'request' : 'reminder';
    const sent = await this.sendToClients(clientIds, kind, due.step === 0 ? schedule.initialMessage : schedule.reminderMessage, true, {
      cycle: due.cycle,
      step: due.step,
    });
    await this.reportConfigRepo.query(`UPDATE report_configs SET config = jsonb_set(config, '{_run}', (config->'_run') || $1::jsonb) WHERE id = $2`, [
      JSON.stringify({ at: now.toISOString(), step: due.step, sent }),
      row.id,
    ]);
    this.logger.log(`weekly report ${kind} (${due.cycle} #${due.step}) for ${row.coachId}: ${sent} client(s)`);
  }

  /** Active clients with a running subscription who have not sent a report since this week's request day. */
  private async clientsToAsk(ownerId: string, since: Date, now: Date) {
    const rows = await this.userRepo
      .createQueryBuilder('u')
      .select('u.id', 'id')
      .where('u.role = :role AND u.status = :status', { role: UserRole.CLIENT, status: UserStatus.ACTIVE })
      .andWhere('(u.adminId = :ownerId OR (u.adminId IS NULL AND u.coachId = :ownerId))', { ownerId })
      .andWhere('(u.subscriptionEnd IS NULL OR u.subscriptionEnd >= :today)', { today: now.toISOString().slice(0, 10) })
      .andWhere(qb => {
        const sent = qb.subQuery().select('1').from(WeeklyReport, 'wr').where('wr.userId = u.id AND wr.created_at >= :since').getQuery();
        return `NOT EXISTS ${sent}`;
      })
      .setParameter('since', since)
      .getRawMany<{ id: string }>();
    return rows.map(r => r.id);
  }

  private normalizePagination(pageInput?: number | string, limitInput?: number | string, maxLimit = 100) {
    const { page, take, skip } = parsePagination(pageInput, limitInput, { defaultLimit: 10, maxLimit });
    return { page, take, skip };
  }
}

// weekly-report/weekly-report.controller.ts
import { Controller, Post, Get, Put, Delete, Body, Param, Query, UseGuards, Request, BadRequestException, ForbiddenException } from '@nestjs/common';
import { WeeklyReportService } from './weekly-report.service';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'common/guards/roles.guard';
import { UserRole } from 'entities/global.entity';
import { Roles } from 'common/decorators/roles.decorator';
import { CRUD } from 'common/crud.service';

@Controller('weekly-reports')
@UseGuards(JwtAuthGuard, RolesGuard)
export class WeeklyReportController {
  constructor(private readonly weeklyReportService: WeeklyReportService) {}

  @Post()
  @Roles(UserRole.CLIENT)
  async create(@Request() req, @Body() createDto: any) {
    const locale = String(req?.body?.locale || req?.headers?.['x-locale'] || req?.headers?.['accept-language'] || 'en');
    return this.weeklyReportService.createReport(req.user.id, createDto, locale);
  }

  @Get()
  async findAll(@Request() req, @Query() query, @Query('page') page = '1', @Query('limit') limit = '10', @Query('userId') userId?: string) {
    if (req.user.role === UserRole.CLIENT) {
      return this.weeklyReportService.findUserReports(req.user.id, Number(page), Number(limit));
    } else {
      return this.weeklyReportService.listStaffReports(req.user, query);
    }
  }

  @Get('coach')
  @Roles(UserRole.COACH, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async findAllCoach(@Request() req, @Query() query: any) {
    return this.weeklyReportService.listStaffReports(req.user, query);
  }

  // ✅ عدّاد التقارير غير المراجَعة للأدمن
  @Get('admin/unreviewed/count')
  @Roles(UserRole.ADMIN, UserRole.COACH)
  async getAdminUnreviewedCount(@Request() req) {
    return this.weeklyReportService.countUnreviewedReports(req.user);
  }

  // ✅ عدّاد ملاحظات الكوتش غير المقروءة للعميل
  @Get('user/unread-feedback/count')
  @Roles(UserRole.CLIENT)
  async getUserUnreadFeedbackCount(@Request() req) {
    return this.weeklyReportService.countUnreadFeedbackForUser(req.user.id);
  }

  @Get(':id')
  async findOne(@Param('id') id: string, @Request() req) {
    return this.weeklyReportService.findReportById(id, req.user);
  }

  @Get('admins/:adminId/clients')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  async getAdminClients(@Param('adminId') adminId: string, @Query() query: any, @Request() req) {
    if (!adminId) throw new BadRequestException('adminId required');
    if (req.user.role === UserRole.ADMIN && req.user.id !== adminId) throw new ForbiddenException('Access denied');
    return this.weeklyReportService.listStaffReports(req.user, { ...query, filters: { adminId } });
  }

  @Get('users/:userId/weekly-reports')
  async getUserReports(@Param('userId') userId: string, @Query() query: any, @Request() req) {
    await this.weeklyReportService.assertCanViewUser(userId, req.user);
    return CRUD.findAll(this.weeklyReportService.weeklyReportRepo, 'p', query.search, query.page, query.limit, query.sortBy, query.sortOrder ?? 'DESC', [], ['weekOf'], { userId: userId });
  }

  // ✅ شلنا isRead من الـ DTO (العميل بس اللي يغيّر isRead)
  @Put(':id/feedback')
  @Roles(UserRole.COACH, UserRole.ADMIN)
  async updateFeedback(@Param('id') id: string, @Body() updateDto: { coachFeedback?: string }, @Request() req) {
    const locale = String(req?.body?.locale || req?.headers?.['x-locale'] || req?.headers?.['accept-language'] || 'en');
    return this.weeklyReportService.updateFeedback(id, updateDto, req.user, locale);
  }

  @Put(':id/read')
  @Roles(UserRole.CLIENT)
  async markAsRead(@Param('id') id: string, @Request() req) {
    return this.weeklyReportService.markAsRead(id, req.user.id);
  }

  @Delete(':id')
  @Roles(UserRole.ADMIN)
  async remove(@Param('id') id: string, @Request() req) {
    return this.weeklyReportService.deleteReport(id, req.user);
  }

  @Get('user/stats')
  @Roles(UserRole.CLIENT)
  async getUserStats(@Request() req) {
    return this.weeklyReportService.getUserReportStats(req.user.id);
  }

  // Returns the report config that applies to this client (from their admin's config)
  @Get('client/report-config')
  @Roles(UserRole.CLIENT)
  async getClientReportConfig(@Request() req) {
    const user = await this.weeklyReportService.userRepo.findOne({
      where: { id: req.user.id },
      select: ['id', 'adminId', 'coachId'] as any,
    });
    const ownerId = (user as any)?.adminId || (user as any)?.coachId;
    if (!ownerId) return null;
    return this.weeklyReportService.getClientReportConfig(ownerId);
  }

  @Get('coach/athletes-reports')
  @Roles(UserRole.COACH, UserRole.ADMIN)
  async getAthletesReports(@Request() req, @Query('page') page = '1', @Query('limit') limit = '10') {
    return this.weeklyReportService.findAllReports(req.user, undefined, Number(page), Number(limit));
  }
}

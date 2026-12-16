import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards, Request, Req } from '@nestjs/common';
import { NutritionService } from './nutrition.service';
import { CreateMealPlanDto } from './dto/create-meal-plan.dto';
import { LogMealDto } from './dto/log-meal.dto';
import { CreateSuggestionDto } from './dto/suggestion.dto';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { UpdateMealPlanDto } from './dto/update-meal-plan.dto';
import { PersonAccessGuard } from 'src/auth/guard/person-access.guard';

@Controller('nutrition')
@UseGuards(JwtAuthGuard, PersonAccessGuard)
export class NutritionController {
  constructor(private readonly nutritionService: NutritionService) {}

  // ========== MEAL PLANS MANAGEMENT (Coach/Admin) ==========
  @Post('meal-plans')
  createMealPlan(@Body() createDto: any, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.createMealPlan(createDto, req?.user, lang);
  }

  @Get('meal-plans')
  findAllMealPlans(@Request() req, @Query('user_id') user_id: any, @Query('search') search?: string, @Query('page') page: number = 1, @Query('limit') limit: number = 12, @Query('sortBy') sortBy: string = 'created_at', @Query('sortOrder') sortOrder: 'ASC' | 'DESC' = 'DESC', @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.findAllMealPlans(
      {
        q: search,
        page: Number(page) || 1,
        limit: Number(limit) || 12,
        sortBy,
        sortOrder,
      },
      { id: user_id ?? req.user.id, role: req.user.role },
      lang,
    );
  }

  @Get('meal-plans/:id')
  findMealPlanById(@Param('id') id: string, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.findMealPlanByIdSecure(id, req?.user, lang);
  }

  @Put('meal-plans/:id')
  updateMealPlan(@Param('id') id: string, @Body() updateDto: UpdateMealPlanDto, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.updateMealPlan(id, updateDto, req?.user, lang);
  }

  @Delete('meal-plans/:id')
  deleteMealPlan(@Param('id') id: string, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.deleteMealPlan(id, req?.user, lang);
  }

  @Post('meal-plans/:id/assign')
  assignMealPlan(@Param('id') id: string, @Body('userId') userId: string, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.assignMealPlan(id, userId, req?.user, lang);
  }

  // One person's version of a shared plan: the coach edits it without touching anyone else.
  @Get('meal-plans/:id/people/:userId')
  getPersonMealPlan(@Param('id') id: string, @Param('userId') userId: string, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.getPersonMealPlan(id, userId, req?.user, lang);
  }

  @Put('meal-plans/:id/people/:userId')
  savePersonMealPlan(@Param('id') id: string, @Param('userId') userId: string, @Body() body: any, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.savePersonMealPlan(id, userId, body, req?.user, lang);
  }

  @Post('meal-plans/:id/people/:userId/reset')
  resetPersonMealPlan(@Param('id') id: string, @Param('userId') userId: string, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.resetPersonMealPlan(id, userId, req?.user, lang);
  }

  @Get('meal-plans/:id/assignees')
  getMealPlanAssignees(@Param('id') id: string) {
    return this.nutritionService.getMealPlanAssignees(id);
  }

  // @Get('meal-plans/:id/assignments')
  // getPlanAssignments(@Param('id') id: string, @Request() req, @Query('lang') lang?: 'ar' | 'en') {
  //   return this.nutritionService.getPlanAssignmentsSecure(id, req?.user, lang);
  // }

  // ========== CLIENT MEAL PLAN ==========

  @Get('my/meal-plan')
  getClientMealPlan(@Request() req) {
    return this.nutritionService.getClientMealPlan(req.user.id);
  }

  /** The person edits the foods of one meal; a shared plan becomes their own version first. */
  @Put('my/meal-plan/meals')
  updateMyMeal(@Request() req, @Body() body: any, @Query('lang') lang?: 'ar' | 'en') {
    return this.nutritionService.updateMyMeal(req.user.id, body, lang);
  }

  @Get('my/meal-logs')
  getMealLogs(@Request() req, @Query('days') days?: number, @Query('userId') userId?: string, @Query('date') date?: string) {
    return this.nutritionService.getMealLogs(userId ?? req.user.id, days, date);
  }

  @Post('food-logs')
  logMeal(@Request() req, @Body() logDto: LogMealDto) {
    return this.nutritionService.logMeal(req.user.id, logDto);
  }

  // ========== SUGGESTIONS ==========

  @Post('meal-suggestions')
  createSuggestion(@Request() req, @Body() suggestionDto: CreateSuggestionDto) {
    return this.nutritionService.createSuggestion(req.user.id, suggestionDto);
  }

  @Post('suggestions')
  createSuggestionAlias(@Request() req, @Body() suggestionDto: CreateSuggestionDto) {
    return this.nutritionService.createSuggestion(req.user.id, suggestionDto);
  }

  // @Get('my/suggestions')
  // getMySuggestions(@Request() req, @Query('status') status?: string, @Query('page') page?: number, @Query('limit') limit?: number) {
  //   return this.nutritionService.getUserSuggestions(req.user.id, { status, page, limit });
  // }

  // @Get('suggestions')
  // getAllSuggestions(@Request() req, @Query('status') status?: string, @Query('clientId') clientId?: string, @Query('page') page?: number, @Query('limit') limit?: number) {
  //   return this.nutritionService.getAllSuggestions(req.user.id, { status, clientId, page, limit });
  // }

  // ========== STATISTICS ==========

  @Get('stats')
  getNutritionStats(@Request() req) {
    return this.nutritionService.getNutritionStats({
      id: req.user.id,
      role: req.user.role,
      adminId: req.user.adminId,
    });
  }

  @Get('progress/:clientId')
  getClientProgress(@Param('clientId') clientId: string, @Query('range') range?: number) {
    return this.nutritionService.getClientProgress(clientId, range);
  }

  // ========== AI INTEGRATION ==========

  @Post('ai/generate')
  generateWithAI(@Body('prompt') prompt: string, @Req() req: any) {
    return this.nutritionService.generateMealPlanWithAI(prompt, req?.user?.id);
  }
}
